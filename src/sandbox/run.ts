/**
 * `runInSandbox` — one commit, one throwaway container per phase, one comparable result set.
 *
 * ## The phase split, and why it is the whole design
 *
 * `npm ci` runs `postinstall`. `pip install` executes `setup.py` and PEP 517 build backends.
 * Dependency installation IS arbitrary code execution, and on a third-party repo it is the most
 * likely place hostile or merely careless code actually runs — more likely than the test command,
 * because a lifecycle hook runs unconditionally and nobody reads it. A sandbox that isolated only
 * `npm test` would be theatre. So installation happens inside the container too.
 *
 * But installation needs a package registry, and a test run must not have one:
 *
 *   setup phases → `--network bridge`  (must reach npm / proxy.golang.org / PyPI)
 *   test  phases → `--network none`    (no egress; also makes base and head reproducible)
 *
 * `runInSandbox` refuses a `test`-kind phase with `network: true`. The guarantee is structural,
 * not a convention a future caller can politely opt out of.
 *
 * ## Why state is a docker VOLUME and the worktree is COPIED, never bind-mounted
 *
 * The operator's worktrees live under `data/worktrees/` on the Windows filesystem and contain the
 * generated patch. A writable bind mount would let a hostile test run rewrite the very diff the
 * human is about to review — the one artifact the whole safety model rests on. So the worktree is
 * copied in with `docker cp` and the container's writable surface is an anonymous-ish labelled
 * volume that is destroyed with the run. Nothing the container writes can reach the host except
 * the explicit `copyOut` paths, and those land in a caller-chosen directory.
 *
 * Copy-in is not free (a few hundred ms for a typical repo) but it is bounded, and it removes an
 * entire class of "the sandbox wrote back into my repo" failure.
 *
 * ## Controls actually applied to every untrusted phase
 *
 *   --network none (test) · --read-only rootfs · non-root numeric --user · --cap-drop ALL ·
 *   --security-opt no-new-privileges · --pids-limit · --memory + --memory-swap (swap disabled) ·
 *   --cpus · --ulimit core=0 · --init (reap zombies) · writable tmpfs at /tmp only ·
 *   an explicit --name so a wall-clock kill can REMOVE the container rather than merely detach.
 *
 * The docker socket is never mounted and `--privileged` is unreachable: `assertNoBannedArgs`
 * checks every argv this module builds, including caller-supplied extras.
 *
 * ## Threat model, stated plainly
 *
 * This defends against a careless or opportunistically malicious lifecycle script running with
 * the operator's Windows privileges and reaching their files, credentials or network. It does not
 * claim to stop a determined attacker who has a kernel escape and is targeting this machine
 * specifically. On Windows that bar is meaningfully higher than it sounds: Docker Desktop runs
 * every container inside a WSL2 lightweight VM, so an escape lands in the VM, not on the Windows
 * user account.
 */

import { existsSync, mkdirSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import {
  assertNoBannedArgs,
  containerState,
  createVolume,
  docker,
  ensureImage,
  GFH_LABEL,
  GFH_LABEL_VALUE,
  imageSizeBytes,
  removeContainer,
  removeVolume,
  requireDocker,
} from "./docker.js";
import { git } from "../git/run.js";
import { parseTests } from "./parse.js";
import { detectToolchain, imageFor, toolchainEnv, UTILITY_IMAGE } from "./toolchain.js";
import {
  SandboxSpecError,
  SandboxUnavailableError,
  type Comparability,
  type KilledBy,
  type PhaseResult,
  type PhaseSpec,
  type SandboxLimits,
  type SandboxOutcome,
  type SandboxRunResult,
  type SandboxRunSpec,
  type Toolchain,
} from "./types.js";

/** Where the worktree is mounted inside every container. Stable, referenced by python phases. */
export const CONTAINER_WORKDIR = "/work/repo";
/** The writable scratch root. `/work/home` is HOME, `/work/out` is the copy-out drop. */
export const CONTAINER_SCRATCH = "/work";

interface ResolvedLimits {
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  tmpfsMb: number;
  setupTimeoutMs: number;
  testTimeoutMs: number;
  totalTimeoutMs: number;
  outputTailBytes: number;
  maxCaptureBytes: number;
}

function resolveLimits(l: SandboxLimits | undefined): ResolvedLimits {
  return {
    memoryMb: l?.memoryMb ?? 2048,
    cpus: l?.cpus ?? 2,
    pidsLimit: l?.pidsLimit ?? 512,
    tmpfsMb: l?.tmpfsMb ?? 512,
    setupTimeoutMs: l?.setupTimeoutMs ?? 15 * 60 * 1000,
    testTimeoutMs: l?.testTimeoutMs ?? 10 * 60 * 1000,
    totalTimeoutMs: l?.totalTimeoutMs ?? 40 * 60 * 1000,
    outputTailBytes: l?.outputTailBytes ?? 64 * 1024,
    maxCaptureBytes: l?.maxCaptureBytes ?? 16 * 1024 * 1024,
  };
}

/**
 * Refuse to run when the worktree is not actually at `spec.ref`.
 *
 * The check has to happen HERE, before copy-in, because copy-in deletes `.git` — after that the
 * container's contents cannot be attributed to a commit at all. Without it `ref` is an assertion
 * the cache trusts as evidence: `baselineKey` pins the source on that string, and a stale or
 * copy-pasted sha silently reuses a baseline computed from different bytes.
 *
 * A worktree that is not a git checkout at all (a fixture directory) is allowed through with no
 * complaint — the check is about disagreement, not about the absence of git.
 */
async function assertWorktreeAtRef(worktreePath: string, spec: SandboxRunSpec): Promise<void> {
  if (!spec.ref || spec.verifyRef === false) return;
  const r = await git(["rev-parse", "HEAD"], { cwd: worktreePath });
  const head = r.code === 0 ? r.stdout.trim() : "";
  if (!head) return;
  // Accept an abbreviation in either direction: callers legitimately pass a 12-char short sha.
  const a = head.toLowerCase();
  const b = spec.ref.trim().toLowerCase();
  if (a === b || a.startsWith(b) || b.startsWith(a)) return;
  throw new SandboxSpecError(
    `refusing to run: ${worktreePath} is at ${head} but the spec claims ref ${spec.ref}. The ` +
      `baseline cache is keyed on that sha, so running anyway would store or reuse a baseline ` +
      `computed from different source and report confident, wrong regressions. Resolve the sha ` +
      `with \`git -C <worktree> rev-parse HEAD\` and pass THAT, or set verifyRef: false if this ` +
      `directory is deliberately not a checkout.`,
  );
}

/** Container/volume names must match [a-zA-Z0-9][a-zA-Z0-9_.-]*; phase ids come from callers. */
function safeName(s: string): string {
  return s.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 40) || "x";
}

function tail(s: string, bytes: number): { text: string; truncated: boolean } {
  if (s.length <= bytes) return { text: s, truncated: false };
  return { text: s.slice(s.length - bytes), truncated: true };
}

/**
 * Keys that must never be forwarded into a container running third-party code.
 *
 * The whole point of the sandbox is that the code inside it does not get the operator's
 * credentials. `spec.env` is a convenience for `PYTEST_ADDOPTS`-style knobs, and it is a
 * genuinely easy mistake to pass a token through it. Names are checked, values are never read
 * or logged.
 */
const SECRET_KEY_PATTERN = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|_KEY$|COOKIE|SESSION)/i;

function assertSpec(spec: SandboxRunSpec): void {
  if (spec.phases.length === 0) {
    throw new SandboxSpecError("runInSandbox needs at least one phase");
  }
  const ids = new Set<string>();
  for (const p of spec.phases) {
    if (!p.id.trim()) throw new SandboxSpecError("every phase needs a non-empty id");
    if (ids.has(p.id)) {
      throw new SandboxSpecError(
        `duplicate phase id ${JSON.stringify(p.id)} — ids are the comparison namespace and must be unique`,
      );
    }
    ids.add(p.id);
    if (!p.command.trim()) throw new SandboxSpecError(`phase ${p.id} has an empty command`);
    if (p.kind === "test" && p.network) {
      // Structural, not advisory. See the module doc.
      throw new SandboxSpecError(
        `phase ${p.id} is a test phase and asks for network access. Test phases always run with ` +
          `--network none: egress makes the run non-reproducible, breaks base/head comparability, ` +
          `and is exactly what a hostile test wants. Move the network-dependent work into a setup phase.`,
      );
    }
  }
  for (const key of Object.keys(spec.env ?? {})) {
    if (SECRET_KEY_PATTERN.test(key)) {
      throw new SandboxSpecError(
        `refusing to forward environment variable ${key} into the sandbox: its name looks like a credential. ` +
          `Third-party test suites must never see the operator's secrets.`,
      );
    }
  }
  if ((spec.copyOut?.length ?? 0) > 0 && !spec.outDir) {
    throw new SandboxSpecError("copyOut was requested without an outDir to copy into");
  }
  if (!existsSync(spec.worktreePath) || !statSync(spec.worktreePath).isDirectory()) {
    throw new SandboxSpecError(`worktreePath does not exist or is not a directory: ${spec.worktreePath}`);
  }
}

/**
 * Run a set of phases against one checkout, inside throwaway containers.
 *
 * Throws `SandboxSpecError` for a malformed spec and `SandboxUnavailableError` when docker is
 * missing, stopped, or in Windows-container mode. **It never falls back to running the commands
 * on the host** — that would defeat the purpose of the stage entirely. Any other failure is
 * reported in the returned result as `outcome: "sandbox-error"`.
 *
 * @example
 * const { phases } = defaultPhases(worktree);
 * const head = await runInSandbox({ worktreePath: worktree, phases, ref: headSha, label: "head" });
 */
export async function runInSandbox(spec: SandboxRunSpec): Promise<SandboxRunResult> {
  assertSpec(spec);
  await requireDocker();

  const limits = resolveLimits(spec.limits);
  const worktreePath = resolve(spec.worktreePath);
  await assertWorktreeAtRef(worktreePath, spec);
  const toolchain: Toolchain = spec.toolchain ?? detectToolchain(worktreePath).toolchain;
  const imageSpec = imageFor(toolchain);
  const image = spec.image ?? imageSpec.ref;
  const label = spec.label ?? spec.ref?.slice(0, 12) ?? basename(worktreePath);

  const runId = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
  const volume = `gfh-sbx-${runId}`;
  const containers: string[] = [];
  const warnings: string[] = [];
  const copiedOut: string[] = [];
  const startedAt = new Date();

  // One abort controller fans the caller's signal and the total wall clock into every docker
  // call, so a run that blows its overall budget cannot be left half-alive.
  const controller = new AbortController();
  const onOuterAbort = (): void => controller.abort();
  spec.signal?.addEventListener("abort", onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => controller.abort(), limits.totalTimeoutMs);
  let totalTimedOut = false;
  const totalWatch = setTimeout(() => {
    totalTimedOut = true;
  }, limits.totalTimeoutMs);

  const phaseResults: PhaseResult[] = [];
  let sandboxError: string | null = null;

  try {
    // --- images -----------------------------------------------------------------------------
    const pulled = await ensureImage(image, {
      pullIfMissing: spec.pullIfMissing !== false,
      signal: controller.signal,
    });
    if (!pulled.present) {
      throw new SandboxUnavailableError(
        `the sandbox base image ${image} is not available`,
        `Pull it once with: docker pull ${image}`,
        pulled.error,
      );
    }
    if (pulled.pulled) warnings.push(`pulled ${image} (${formatBytes(pulled.sizeBytes)}) — cached for every later run`);

    const util = await ensureImage(UTILITY_IMAGE, {
      pullIfMissing: spec.pullIfMissing !== false,
      signal: controller.signal,
    });
    if (!util.present) {
      throw new SandboxUnavailableError(
        `the sandbox utility image ${UTILITY_IMAGE} is not available`,
        `Pull it once with: docker pull ${UTILITY_IMAGE}`,
        util.error,
      );
    }

    // --- scratch volume + copy-in -------------------------------------------------------------
    await createVolume(volume);
    const seedContainer = `gfh-sbx-${runId}-seed`;
    containers.push(seedContainer);
    await seedVolume({
      seedContainer,
      volume,
      worktreePath,
      user: imageSpec.user,
      includeGitDir: spec.includeGitDir === true,
      runId,
      signal: controller.signal,
    });

    // --- phases -------------------------------------------------------------------------------
    const env = { ...toolchainEnv(toolchain, limits.cpus), ...(spec.env ?? {}) };
    let aborted = false;

    for (const phase of spec.phases) {
      if (aborted || controller.signal.aborted) {
        phaseResults.push(notRun(phase, `gfh-sbx-${runId}-${safeName(phase.id)}`, controller.signal.aborted));
        continue;
      }
      const result = await runPhase({
        phase,
        runId,
        volume,
        image,
        user: imageSpec.user,
        env,
        limits,
        signal: controller.signal,
        ...(spec.onOutput ? { onOutput: spec.onOutput } : {}),
      });
      containers.push(result.containerName);
      phaseResults.push(result);
      spec.onPhase?.(result);

      if (phase.note) warnings.push(`${phase.id}: ${phase.note}`);
      if (result.killedBy === "oom") {
        warnings.push(
          `${phase.id} was OOM-killed at ${limits.memoryMb} MB — this is a LIMIT, not a test failure. ` +
            `Raise limits.memoryMb before reading anything into the result.`,
        );
      }
      if (result.killedBy === "timeout") {
        warnings.push(
          `${phase.id} hit its ${Math.round((phase.timeoutMs ?? (phase.kind === "setup" ? limits.setupTimeoutMs : limits.testTimeoutMs)) / 1000)}s wall clock and the container was removed — result is inconclusive, not failing`,
        );
      }
      if (!result.ok && !phase.continueOnFailure) {
        aborted = true;
        if (phase.kind === "setup") {
          warnings.push(`setup phase ${phase.id} failed; later phases were skipped (the repo is not buildable here)`);
        }
      }
    }

    // --- copy-out -----------------------------------------------------------------------------
    if (spec.copyOut?.length && spec.outDir) {
      mkdirSync(spec.outDir, { recursive: true });
      const cpContainer = `gfh-sbx-${runId}-cp`;
      containers.push(cpContainer);
      const got = await copyOutPaths({
        cpContainer,
        volume,
        paths: spec.copyOut,
        outDir: spec.outDir,
        runId,
        signal: controller.signal,
      });
      copiedOut.push(...got.copied);
      warnings.push(...got.warnings);
    }
  } catch (err) {
    if (err instanceof SandboxUnavailableError || err instanceof SandboxSpecError) throw err;
    sandboxError = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(totalWatch);
    spec.signal?.removeEventListener("abort", onOuterAbort);
    // Removal is guaranteed here rather than by `--rm`, because `--rm` would delete the
    // container before `docker inspect` could report OOMKilled. Anything this misses (a SIGKILL
    // of gfh itself) is swept by `reapOrphans`, which filters on the gfh.sandbox label.
    for (const name of containers) await removeContainer(name);
    await removeVolume(volume);
  }

  if (totalTimedOut) {
    warnings.push(`the run exceeded its total wall clock of ${Math.round(limits.totalTimeoutMs / 1000)}s and was aborted`);
  }

  const finishedAt = new Date();
  const outcome = decideOutcome(phaseResults, sandboxError);
  if (sandboxError) warnings.push(`sandbox error: ${sandboxError}`);

  return {
    outcome,
    ok: outcome === "ok",
    image,
    imageSizeBytes: await imageSizeBytes(image),
    toolchain,
    ref: spec.ref ?? null,
    label,
    phases: phaseResults,
    comparability: decideComparability(phaseResults),
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    warnings,
    resources: { volume, containers },
    copiedOut,
  };
}

/**
 * True when a phase stopped for a reason that says nothing about the code under test.
 *
 * A timeout, an OOM kill and an outer abort are all "we did not finish looking", not "we looked
 * and it was broken". Keeping the predicate in one exported place is deliberate: `decideOutcome`,
 * the baseline cache and `compareRuns` all have to agree on it, and they disagreed before — the
 * cache stored timed-out baselines forever because it only excluded `sandbox-error`.
 */
export function phaseUnobserved(p: Pick<PhaseResult, "killedBy">): boolean {
  return p.killedBy === "timeout" || p.killedBy === "oom" || p.killedBy === "aborted";
}

function decideOutcome(phases: PhaseResult[], sandboxError: string | null): SandboxOutcome {
  if (sandboxError) return "sandbox-error";
  if (phases.some((p) => p.killedBy === "docker-error")) return "sandbox-error";
  if (phases.length === 0) return "sandbox-error";
  // Checked BEFORE setup/test, because a kill is not evidence about either. A setup phase the
  // wall clock ended is not "this repo does not build here" — it is "we ran out of time to find
  // out" — and a test phase the memory cgroup ended is emphatically not "your change broke the
  // tests". Reporting either as a verdict is how a run that observed nothing gets read as green.
  if (phases.some(phaseUnobserved)) return "run-incomplete";
  // Setup is checked first and reported distinctly: "this repo does not build here" must never
  // be presented to a human as "your change broke the tests".
  if (phases.some((p) => p.kind === "setup" && !p.ok)) return "setup-failed";
  if (phases.some((p) => p.kind === "test" && !p.ok)) return "tests-failed";
  return "ok";
}

function decideComparability(phases: PhaseResult[]): Comparability {
  const tests = phases.filter((p) => p.kind === "test" && p.killedBy !== "not-run");
  if (tests.length === 0) return "per-command";
  const parsed = tests.filter((p) => p.parse.parsed).length;
  if (parsed === 0) return "per-command";
  if (parsed === tests.length) return "per-test";
  return "mixed";
}

function notRun(phase: PhaseSpec, containerName: string, aborted: boolean): PhaseResult {
  return {
    id: phase.id,
    kind: phase.kind,
    command: phase.command,
    network: phase.network,
    exitCode: null,
    killedBy: aborted ? "aborted" : "not-run",
    ok: false,
    durationMs: 0,
    stdoutTail: "",
    stderrTail: "",
    truncated: false,
    tests: [],
    parse: {
      reporter: "none",
      parsed: false,
      counts: { pass: 0, fail: 0, skip: 0 },
      note: aborted ? "run aborted before this phase" : "skipped because an earlier phase failed",
    },
    containerName,
  };
}

// -----------------------------------------------------------------------------------------------
// copy-in
// -----------------------------------------------------------------------------------------------

/**
 * Populate the scratch volume from the host worktree.
 *
 * Done by a short-lived *utility* container rather than by the phase containers, so the image
 * that runs untrusted commands never needs a root path: `docker cp` writes as uid 0, and the
 * copied tree has to be chowned to the unprivileged phase user afterwards. Splitting it keeps
 * `--user 65534` unconditional on the containers that matter.
 *
 * `.git` is deleted by default. A git *worktree*'s `.git` is a one-line file containing a Windows
 * host path, which is meaningless inside Linux; copying the real object store instead would add
 * tens of megabytes per run for something no test command needs.
 */
async function seedVolume(args: {
  seedContainer: string;
  volume: string;
  worktreePath: string;
  user: string;
  includeGitDir: boolean;
  runId: string;
  signal: AbortSignal;
}): Promise<void> {
  const script = [
    "set -e",
    "mkdir -p /work/home/.cache /work/out",
    args.includeGitDir ? "true" : 'if [ -e /work/repo/.git ]; then rm -rf /work/repo/.git; fi',
    `chown -R ${args.user.replace(":", ":")} /work`,
    "chmod 0775 /work /work/home /work/out",
  ].join("\n");

  const createArgs = [
    "create",
    "--name", args.seedContainer,
    "--label", `${GFH_LABEL}=${GFH_LABEL_VALUE}`,
    "--label", `gfh.run=${args.runId}`,
    "--network", "none",
    "--pids-limit", "128",
    "--memory", "256m",
    "--memory-swap", "256m",
    "--read-only",
    "--tmpfs", "/tmp:rw,size=16m,mode=1777",
    "--mount", `type=volume,source=${args.volume},target=${CONTAINER_SCRATCH}`,
    "--entrypoint", "/bin/sh",
    UTILITY_IMAGE,
    "-c", script,
  ];
  assertNoBannedArgs(createArgs);
  const created = await docker(createArgs, { timeoutMs: 60_000, signal: args.signal });
  if (created.code !== 0) {
    throw new Error(`could not create the copy-in container: ${(created.stderr || created.stdout).trim()}`);
  }

  // `docker cp <hostdir> <ctr>:/work/repo` with /work/repo absent creates it from the source
  // directory — the form that does not require the destination to exist first.
  const cp = await docker(["cp", args.worktreePath, `${args.seedContainer}:${CONTAINER_WORKDIR}`], {
    timeoutMs: 10 * 60 * 1000,
    signal: args.signal,
  });
  if (cp.code !== 0) {
    throw new Error(`docker cp of the worktree failed: ${(cp.stderr || cp.stdout).trim()}`);
  }

  const started = await docker(["start", "--attach", args.seedContainer], {
    timeoutMs: 5 * 60 * 1000,
    signal: args.signal,
  });
  if (started.code !== 0) {
    throw new Error(`preparing the sandbox workspace failed: ${(started.stderr || started.stdout).trim()}`);
  }
}

async function copyOutPaths(args: {
  cpContainer: string;
  volume: string;
  paths: string[];
  outDir: string;
  runId: string;
  signal: AbortSignal;
}): Promise<{ copied: string[]; warnings: string[] }> {
  const copied: string[] = [];
  const warnings: string[] = [];

  const createArgs = [
    "create",
    "--name", args.cpContainer,
    "--label", `${GFH_LABEL}=${GFH_LABEL_VALUE}`,
    "--label", `gfh.run=${args.runId}`,
    "--network", "none",
    "--read-only",
    "--mount", `type=volume,source=${args.volume},target=${CONTAINER_SCRATCH},readonly`,
    "--entrypoint", "/bin/sh",
    UTILITY_IMAGE,
    "-c", "true",
  ];
  assertNoBannedArgs(createArgs);
  const created = await docker(createArgs, { timeoutMs: 60_000, signal: args.signal });
  if (created.code !== 0) {
    warnings.push(`copy-out skipped: ${(created.stderr || created.stdout).trim()}`);
    return { copied, warnings };
  }

  // The contents of /work were produced by the UNTRUSTED phases, and `docker cp` resolves
  // symlinks and writes archive entries whose names the container chose. The destination is a
  // fresh per-run subdirectory of `outDir`, never `outDir` itself, so a container-chosen name
  // can only ever land inside a directory we made for this run — it cannot overwrite a sibling
  // artifact. A requested path containing `..` is refused outright rather than resolved.
  const dropDir = resolve(args.outDir, `copyout-${args.runId}`);
  mkdirSync(dropDir, { recursive: true });
  for (const p of args.paths) {
    if (!p.startsWith("/work/")) {
      warnings.push(`copy-out refused for ${p}: only paths under /work are readable`);
      continue;
    }
    if (p.split("/").includes("..")) {
      warnings.push(`copy-out refused for ${p}: path escapes are not permitted`);
      continue;
    }
    const res = await docker(["cp", `${args.cpContainer}:${p}`, dropDir], {
      timeoutMs: 2 * 60 * 1000,
      signal: args.signal,
    });
    if (res.code === 0) copied.push(resolve(dropDir, basename(p)));
    else warnings.push(`copy-out of ${p} failed: ${(res.stderr || res.stdout).trim().split("\n")[0] ?? ""}`);
  }
  return { copied, warnings };
}

// -----------------------------------------------------------------------------------------------
// one phase
// -----------------------------------------------------------------------------------------------

async function runPhase(args: {
  phase: PhaseSpec;
  runId: string;
  volume: string;
  image: string;
  user: string;
  env: Record<string, string>;
  limits: ResolvedLimits;
  signal: AbortSignal;
  onOutput?: (phaseId: string, stream: "stdout" | "stderr", chunk: string) => void;
}): Promise<PhaseResult> {
  const { phase, limits } = args;
  const containerName = `gfh-sbx-${args.runId}-${safeName(phase.id)}`;
  const timeoutMs =
    phase.timeoutMs ?? (phase.kind === "setup" ? limits.setupTimeoutMs : limits.testTimeoutMs);

  const envArgs: string[] = [];
  for (const [k, v] of Object.entries(args.env)) envArgs.push("--env", `${k}=${v}`);

  const runArgs = [
    "run",
    "--name", containerName,
    "--label", `${GFH_LABEL}=${GFH_LABEL_VALUE}`,
    "--label", `gfh.run=${args.runId}`,
    "--label", `gfh.phase=${phase.id}`,
    // The single most important flag in the file for a test phase.
    //
    // Residual risk worth stating rather than hiding: a `setup` phase gets docker's default
    // bridge, which reaches the internet AND the operator's LAN. `--internal` would block egress
    // entirely and `npm ci` would fail, so there is no version of "install dependencies" that is
    // network-free. What the split buys is that the window is narrow (one command, minutes) and
    // that the phase which runs the repo's OWN test code — the part most likely to be tailored
    // to whoever cloned it — has no network at all.
    "--network", phase.network ? "bridge" : "none",
    "--user", args.user,
    "--read-only",
    "--mount", `type=volume,source=${args.volume},target=${CONTAINER_SCRATCH}`,
    // `exec` is passed EXPLICITLY. Docker's --tmpfs default is `rw,noexec,nosuid,nodev`, and
    // noexec on /tmp does not harden anything here — it just breaks the toolchains. Measured:
    // `go test` links its test binary into /tmp/go-build*/ and execs it, so with the default
    // options every Go run failed with "fork/exec …/fx.test: permission denied", which would
    // have been reported to the operator as a build failure in the target repo. node-gyp and
    // pip's PEP 517 builds do the same thing. nosuid/nodev are kept: those cost nothing.
    "--tmpfs", `/tmp:rw,exec,nosuid,nodev,size=${limits.tmpfsMb}m,mode=1777`,
    "--workdir", CONTAINER_WORKDIR,
    "--memory", `${limits.memoryMb}m`,
    // Equal to --memory: swap disabled, so the memory ceiling is a real ceiling rather than a
    // signal to start thrashing the WSL2 VM's page file.
    "--memory-swap", `${limits.memoryMb}m`,
    "--cpus", String(limits.cpus),
    "--pids-limit", String(limits.pidsLimit),
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--ulimit", "core=0",
    "--ulimit", "nofile=8192:8192",
    // tini as pid 1: a test runner that leaks children would otherwise accumulate zombies
    // straight into the --pids-limit and fail for a reason that has nothing to do with the change.
    "--init",
    "--hostname", "sandbox",
    ...envArgs,
    // Bypass the image's own ENTRYPOINT (node:alpine has one) so the command is exactly ours.
    "--entrypoint", "/bin/sh",
    args.image,
    "-c", phase.command,
  ];
  // The last two elements are `-c <the target repo's own command>` — untrusted payload, not
  // docker flags. Everything this module assembled is still checked.
  assertNoBannedArgs(runArgs, { ignoreTrailing: 2 });

  const started = Date.now();
  const res = await docker(runArgs, {
    timeoutMs,
    signal: args.signal,
    maxBytes: limits.maxCaptureBytes,
    untrustedTrailing: 2,
    ...(args.onOutput
      ? { onOutput: (stream: "stdout" | "stderr", chunk: string) => args.onOutput?.(phase.id, stream, chunk) }
      : {}),
  });
  const durationMs = Date.now() - started;

  // Killing the `docker run` CLI only detaches; the container keeps running inside the VM. This
  // is the reap that makes the wall clock real.
  if (res.timedOut || args.signal.aborted) await removeContainer(containerName);

  const state = res.timedOut || args.signal.aborted ? null : await containerState(containerName);

  let killedBy: KilledBy = "none";
  let exitCode: number | null = null;
  if (res.timedOut) killedBy = "timeout";
  else if (args.signal.aborted) killedBy = "aborted";
  else if (res.spawnFailed || state?.status == null) killedBy = "docker-error";
  else if (state.oomKilled) killedBy = "oom";
  else exitCode = state.exitCode ?? res.code;

  const parsed = parseTests(phase.reporter ?? "auto", res.stdout, res.stderr);
  const out = tail(res.stdout, limits.outputTailBytes);
  const err = tail(res.stderr, limits.outputTailBytes);

  return {
    id: phase.id,
    kind: phase.kind,
    command: phase.command,
    network: phase.network,
    exitCode,
    killedBy,
    ok: killedBy === "none" && exitCode === 0,
    durationMs,
    stdoutTail: out.text,
    stderrTail: err.text,
    truncated: out.truncated || err.truncated || res.truncated,
    tests: parsed.tests,
    parse: parsed.report,
    containerName,
  };
}

function formatBytes(n: number | null): string {
  if (n == null) return "size unknown";
  const mb = n / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(0)} MB`;
}
