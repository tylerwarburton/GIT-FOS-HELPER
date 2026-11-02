/**
 * The docker process layer — the fourth and last `spawn` site in the tree.
 *
 * `CLAUDE.md` §1 notes that there are exactly three spawn sites (`claude`, `gh`, `git`) and that
 * the property is worth keeping greppable. This module adds `docker` and keeps the property: no
 * other file under `src/sandbox/` calls `spawn`, and nothing outside `src/sandbox/` calls docker.
 *
 * It mirrors `src/git/run.ts` deliberately — same result shape, same tree-kill, same
 * never-throw-on-exit-code contract — because the failure modes are the same ones:
 *
 *  1. **stdout AND stderr AND exit code, always.** `docker inspect` and `docker image inspect`
 *     are data commands; `docker run` returns the *container's* exit code, which is the single
 *     most load-bearing number in this module.
 *  2. **A wall clock with a tree-kill — plus a container reap.** This is the important
 *     difference from git: killing the `docker run` CLI does NOT stop the container, it only
 *     detaches from it. A hung test suite would keep burning CPU inside the WSL2 VM forever.
 *     Every container therefore gets an explicit `--name`, and `removeContainer()` is called on
 *     the timeout path. That is also why containers carry `--label gfh.sandbox=1`: `reapOrphans`
 *     can find and remove anything a hard-killed `gfh` process left behind.
 *  3. **A non-interactive environment.** `DOCKER_CLI_HINTS=false` stops the CLI printing
 *     advertising into captured output; `LC_ALL=C` keeps messages parseable.
 *
 * Environment values are inherited (docker needs `PATH`, `DOCKER_HOST`, `USERPROFILE`) but are
 * never logged — per the project's rule, names only.
 */

import { spawn } from "node:child_process";
import { killTree, killableSpawnOptions } from "../proc/kill.js";
import { SandboxUnavailableError } from "./types.js";

/** Outcome of one `docker` invocation. A non-zero `code` is data, not an exception. */
export interface DockerResult {
  /** Exit code, or -1 when docker could not be spawned at all. */
  code: number;
  stdout: string;
  stderr: string;
  /** True when the wall clock elapsed and the CLI's process tree was killed. */
  timedOut: boolean;
  /** True when the `docker` binary itself could not be launched. */
  spawnFailed: boolean;
  /** True when captured output exceeded `maxBytes`. */
  truncated: boolean;
  durationMs: number;
}

export interface DockerRunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Cap on each captured stream. Default 16 MB — enough for a full TAP stream to parse. */
  maxBytes?: number;
  /** Streamed output, for job logs. Called with already-decoded UTF-8 chunks. */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  /**
   * How many trailing argv elements are untrusted payload (`-c <target repo's command>`) rather
   * than docker flags, and must therefore be excluded from the banned-flag scan. See
   * `assertNoBannedArgs`.
   */
  untrustedTrailing?: number;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

/** Label stamped on every container, volume and image pull this module owns. */
export const GFH_LABEL = "gfh.sandbox";
export const GFH_LABEL_VALUE = "1";

/**
 * Flags that must never appear in an argv assembled here, with the reason. This mirrors
 * `BANNED_FLAGS` in the claude layer: an assertion in code beats a comment asking nicely,
 * because the failure mode is silent — a container with the docker socket mounted looks
 * exactly like a working sandbox right up until it is used to start a privileged sibling.
 */
const BANNED_ARG_PATTERNS: ReadonlyArray<{ test: (a: string) => boolean; why: string }> = [
  { test: (a) => a === "--privileged", why: "--privileged disables every isolation control this module sets" },
  { test: (a) => a.startsWith("--pid=host") || a === "--pid" , why: "host PID namespace defeats process isolation" },
  { test: (a) => a.includes("docker.sock"), why: "mounting the docker socket is root on the host daemon" },
  { test: (a) => a.includes("/var/run/docker"), why: "mounting the docker runtime directory is root on the host daemon" },
  { test: (a) => a.startsWith("--cap-add"), why: "capabilities are dropped wholesale; adding any back needs a deliberate change here" },
  { test: (a) => a === "--userns=host", why: "host user namespace defeats the non-root user" },
  { test: (a) => a.startsWith("--security-opt=apparmor=unconfined") || a === "apparmor=unconfined", why: "unconfined apparmor removes the default MAC profile" },
  { test: (a) => a.startsWith("seccomp=unconfined") || a === "--security-opt=seccomp=unconfined", why: "unconfined seccomp restores every syscall the default profile blocks" },
  // The four below are defence in depth today — `phase.network` is a boolean that only chooses
  // bridge/none and there is no caller-supplied extra-args channel — but they are the flags most
  // likely to be added by a future edit while debugging, and each one silently undoes a property
  // the isolation currently DEPENDS on. `--network host` would expose the operator's own
  // localhost services; a bind mount would reopen the writable channel back to the worktree that
  // copy-in exists to close. A container with either looks exactly like a working sandbox.
  { test: (a) => /^--net(work)?(=|$)/.test(a) && /host/.test(a), why: "host network namespace exposes the operator's localhost services and LAN" },
  { test: (a) => a === "-v" || a === "--volume" || a.startsWith("--volume=") || a.startsWith("-v=") || (a.startsWith("--mount") && a.includes("type=bind")), why: "a bind mount is a writable channel back to the host filesystem; the worktree is COPIED in precisely so no such channel exists" },
  { test: (a) => a === "--device" || a.startsWith("--device="), why: "a host device is a direct path out of the container" },
  { test: (a) => a === "--ipc=host" || a === "--uts=host" || a === "--cgroupns=host", why: "sharing a host namespace defeats the isolation this module claims" },
  { test: (a) => a.includes("label:disable"), why: "--security-opt label:disable removes SELinux confinement" },
];

/**
 * `--network` is passed as TWO argv elements (`["--network", "none"]`), so a per-element scan
 * cannot see `--network host`. This pairs adjacent elements before the scan so both the
 * `--flag=value` and the `--flag value` spellings are covered by one pattern list.
 */
function withPairedFlags(args: readonly string[]): string[] {
  const out = [...args];
  for (let i = 0; i < args.length - 1; i += 1) {
    const a = args[i];
    if (a !== undefined && a.startsWith("-") && !(args[i + 1] ?? "").startsWith("-")) {
      out.push(`${a}=${args[i + 1]}`);
    }
  }
  return out;
}

/**
 * Throw if an assembled docker argv contains anything that would undo the isolation.
 *
 * Exported so the sandbox spec builder can assert on caller-supplied extras too. Never remove
 * the call sites; this is the sandbox equivalent of the `--bare` assertion.
 *
 * `ignoreTrailing` exists because the last elements of a `docker run` argv are `-c <command>`,
 * where `<command>` is the *target repo's* test command — untrusted text that we are deliberately
 * about to execute inside the box. It is not a docker flag and must not be pattern-matched: a
 * project whose test script legitimately mentions `/var/run/docker` is not attacking us, and
 * refusing to validate it would be a baffling failure. Measured during verification: without this,
 * a probe command containing the string `docker.sock` was rejected before the container started.
 * The flag region — everything this module actually assembles — is still fully checked.
 */
export function assertNoBannedArgs(args: readonly string[], opts: { ignoreTrailing?: number } = {}): void {
  const region = opts.ignoreTrailing
    ? args.slice(0, Math.max(0, args.length - opts.ignoreTrailing))
    : args;
  const scan = withPairedFlags(region);
  for (const arg of scan) {
    for (const banned of BANNED_ARG_PATTERNS) {
      if (banned.test(arg)) {
        throw new SandboxUnavailableError(
          `refusing to run docker with ${arg}`,
          "This is a bug in src/sandbox — remove the flag rather than the assertion.",
          banned.why,
        );
      }
    }
  }
}

/**
 * Run `docker <args>` with no shell, capturing stdout, stderr and the exit code.
 *
 * Never rejects for a docker-level failure — "no such container", "image not found" and a test
 * suite exiting 1 are all normal control flow. Only the promise machinery breaking rejects.
 */
export function docker(args: string[], opts: DockerRunOptions = {}): Promise<DockerResult> {
  assertNoBannedArgs(args, { ignoreTrailing: opts.untrustedTrailing ?? 0 });
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const startedAt = Date.now();

  return new Promise<DockerResult>((settle) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let truncated = false;
    let done = false;

    const child = spawn("docker", args, {
      env: {
        ...process.env,
        DOCKER_CLI_HINTS: "false",
        LC_ALL: "C",
      },
      // stdin is /dev/null: `docker run` without -i must never inherit a terminal, and anything
      // inside the container that reads stdin gets EOF instead of blocking forever.
      stdio: ["ignore", "pipe", "pipe"],
      ...killableSpawnOptions(),
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const finish = (result: DockerResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      settle(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);

    const onAbort = (): void => {
      killTree(child.pid);
    };
    if (opts.signal) {
      if (opts.signal.aborted) killTree(child.pid);
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    // RETAIN THE TAIL, NOT THE HEAD. This used to discard every chunk after the cap was reached,
    // so on a 16 MB+ suite the "stdoutTail" the parsers see was actually bytes 0-16 MB — the head
    // — and `run.ts` then sliced the last 64 KB OF THAT. For `go test -json` and TAP the final
    // pass/fail events and the summary are at the END, so the tests that ran last lost their
    // verdicts, appeared at one commit and not the other, and landed in `inconclusive` with a
    // reason that blamed renaming. Line-oriented parsers tolerate a lost prefix far better than a
    // lost suffix.
    child.stdout.on("data", (d: string) => {
      opts.onOutput?.("stdout", d);
      stdout += d;
      if (stdout.length > maxBytes) {
        stdout = stdout.slice(stdout.length - maxBytes);
        truncated = true;
      }
    });
    child.stderr.on("data", (d: string) => {
      opts.onOutput?.("stderr", d);
      stderr += d;
      if (stderr.length > maxBytes) {
        stderr = stderr.slice(stderr.length - maxBytes);
        truncated = true;
      }
    });

    child.on("error", (err) => {
      finish({
        code: -1,
        stdout,
        stderr: err.message,
        timedOut,
        spawnFailed: true,
        truncated,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on("close", (code) => {
      finish({
        code: code ?? -1,
        stdout,
        stderr,
        timedOut,
        spawnFailed: false,
        truncated,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

/** What `dockerAvailability` found. Every field is safe to print. */
export interface DockerAvailability {
  /** The `docker` binary resolved and ran `--version`. */
  present: boolean;
  /** `docker info` succeeded, i.e. the daemon is actually up. */
  daemonReachable: boolean;
  cliVersion: string | null;
  serverVersion: string | null;
  /** e.g. "Docker Desktop" — how we know we are inside the WSL2 VM on Windows. */
  operatingSystem: string | null;
  storageDriver: string | null;
  /** Linux containers vs Windows containers. Windows containers cannot run our images. */
  osType: string | null;
  error: string | null;
}

/**
 * Probe docker without throwing. Two separate facts: the CLI existing and the daemon answering.
 * Docker Desktop being installed but stopped is by far the most common failure on this machine,
 * and it needs a different remedy from "docker is not installed at all".
 */
export async function dockerAvailability(timeoutMs = 20_000): Promise<DockerAvailability> {
  const base: DockerAvailability = {
    present: false,
    daemonReachable: false,
    cliVersion: null,
    serverVersion: null,
    operatingSystem: null,
    storageDriver: null,
    osType: null,
    error: null,
  };

  const version = await docker(["--version"], { timeoutMs });
  if (version.spawnFailed) {
    return { ...base, error: `docker CLI not found on PATH (${version.stderr.trim()})` };
  }
  if (version.code !== 0) {
    return { ...base, error: `docker --version exited ${version.code}: ${version.stderr.trim()}` };
  }
  const cliVersion = version.stdout.trim() || null;

  // A single templated `info` avoids the JSON dependency and keeps the parse trivial. `docker
  // info` is the honest liveness check — `docker --version` answers from the CLI alone and
  // succeeds happily while Docker Desktop is stopped.
  const info = await docker(
    ["info", "--format", "{{.ServerVersion}}\t{{.OperatingSystem}}\t{{.Driver}}\t{{.OSType}}"],
    { timeoutMs },
  );
  if (info.code !== 0) {
    return {
      ...base,
      present: true,
      cliVersion,
      error: `docker daemon not reachable: ${(info.stderr || info.stdout).trim().split("\n")[0] ?? ""}`,
    };
  }
  const [serverVersion, operatingSystem, storageDriver, osType] = info.stdout.trim().split("\t");
  return {
    present: true,
    daemonReachable: true,
    cliVersion,
    serverVersion: serverVersion ?? null,
    operatingSystem: operatingSystem ?? null,
    storageDriver: storageDriver ?? null,
    osType: osType ?? null,
    error: null,
  };
}

/**
 * Assert docker is usable, or throw a `SandboxUnavailableError` whose `remedy` names the exact
 * thing to start. There is no fallback path — see the class doc.
 */
export async function requireDocker(timeoutMs = 20_000): Promise<DockerAvailability> {
  const avail = await dockerAvailability(timeoutMs);
  if (!avail.present) {
    throw new SandboxUnavailableError(
      "docker is not installed (or not on PATH), so the sandbox cannot run",
      "Install Docker Desktop and reopen your shell. gfh will NOT run a third-party test suite " +
        "directly on your machine — that is the entire point of this stage.",
      avail.error ?? undefined,
    );
  }
  if (!avail.daemonReachable) {
    throw new SandboxUnavailableError(
      "the docker daemon is not responding, so the sandbox cannot run",
      "Start Docker Desktop and wait for the whale icon to stop animating, then re-run. " +
        "Verify with: docker info",
      avail.error ?? undefined,
    );
  }
  if (avail.osType && avail.osType !== "linux") {
    throw new SandboxUnavailableError(
      `docker is in ${avail.osType}-container mode; the sandbox images are Linux images`,
      "Right-click the Docker Desktop tray icon and choose \"Switch to Linux containers\".",
      `OSType=${avail.osType}`,
    );
  }
  return avail;
}

/**
 * `docker image inspect` size in bytes, or null when the image is not present locally.
 *
 * Measured caveat worth knowing before you quote this number: under Docker Desktop's containerd
 * image store `.Size` is the *content* (compressed) size, not the expanded on-disk size. On this
 * machine `python:3.12-slim` inspects at 43 MB and occupies 177 MB per `docker images`. Use
 * `imageDiskSize` for the figure an operator can reconcile against `docker images`.
 */
export async function imageSizeBytes(ref: string): Promise<number | null> {
  const res = await docker(["image", "inspect", ref, "--format", "{{.Size}}"], { timeoutMs: 30_000 });
  if (res.code !== 0) return null;
  const n = Number.parseInt(res.stdout.trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * The on-disk size as `docker images` renders it ("230MB"), or null when absent. A display
 * string rather than a number on purpose: it is the docker CLI's own figure, and reformatting
 * it would just invite it to disagree with what the operator sees when they check.
 */
export async function imageDiskSize(ref: string): Promise<string | null> {
  const res = await docker(["image", "ls", "--format", "{{.Size}}", ref], { timeoutMs: 30_000 });
  if (res.code !== 0) return null;
  const first = res.stdout.split("\n").map((s) => s.trim()).filter(Boolean)[0];
  return first ?? null;
}

/** True when the image already exists locally — a pull is a network round trip worth skipping. */
export async function imagePresent(ref: string): Promise<boolean> {
  return (await imageSizeBytes(ref)) !== null;
}

/** Result of `ensureImage`. `pulled` distinguishes a cache hit from a cold download. */
export interface EnsureImageResult {
  ref: string;
  present: boolean;
  pulled: boolean;
  sizeBytes: number | null;
  error?: string;
}

/**
 * Make sure `ref` is available locally, pulling once if it is not.
 *
 * Pull is the only outbound network this module performs on the operator's behalf, and it is
 * cached forever by the docker daemon — the cost is paid once per image, not once per run.
 */
export async function ensureImage(
  ref: string,
  opts: { pullIfMissing?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<EnsureImageResult> {
  const existing = await imageSizeBytes(ref);
  if (existing !== null) return { ref, present: true, pulled: false, sizeBytes: existing };
  if (opts.pullIfMissing === false) {
    return { ref, present: false, pulled: false, sizeBytes: null, error: "image not present locally and pulling is disabled" };
  }

  const pull = await docker(["pull", ref], {
    timeoutMs: opts.timeoutMs ?? 15 * 60 * 1000,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (pull.code !== 0) {
    return {
      ref,
      present: false,
      pulled: false,
      sizeBytes: null,
      error: `docker pull ${ref} exited ${pull.code}: ${(pull.stderr || pull.stdout).trim().split("\n").slice(-1)[0] ?? ""}`,
    };
  }
  const size = await imageSizeBytes(ref);
  return { ref, present: size !== null, pulled: true, sizeBytes: size };
}

/** State of a container after it exited — read before removal, which is why we do not use `--rm`. */
export interface ContainerState {
  exitCode: number | null;
  oomKilled: boolean;
  status: string | null;
}

/**
 * Read exit code and OOM flag from a stopped container.
 *
 * This is why the runner does not pass `--rm`: `--rm` deletes the container the instant it
 * exits, and with it the only place docker records `OOMKilled`. Without that flag a
 * memory-limit kill is indistinguishable from a plain SIGKILL (both surface as exit 137), and
 * "your test suite needs more than 2 GB" would get reported to the operator as "the change
 * broke the tests". Removal is instead guaranteed by a `finally` plus `reapOrphans`.
 */
export async function containerState(name: string): Promise<ContainerState> {
  const res = await docker(
    ["inspect", name, "--format", "{{.State.ExitCode}}\t{{.State.OOMKilled}}\t{{.State.Status}}"],
    { timeoutMs: 30_000 },
  );
  if (res.code !== 0) return { exitCode: null, oomKilled: false, status: null };
  const [code, oom, status] = res.stdout.trim().split("\t");
  const parsed = Number.parseInt(code ?? "", 10);
  return {
    exitCode: Number.isFinite(parsed) ? parsed : null,
    oomKilled: oom === "true",
    status: status ?? null,
  };
}

/** Force-remove a container and its anonymous volumes. Never throws; absence is success. */
export async function removeContainer(name: string): Promise<void> {
  await docker(["rm", "--force", "--volumes", name], { timeoutMs: 60_000 });
}

/** Create a labelled volume. Returns the name for symmetry with the reaper. */
export async function createVolume(name: string): Promise<string> {
  const res = await docker(
    ["volume", "create", "--label", `${GFH_LABEL}=${GFH_LABEL_VALUE}`, name],
    { timeoutMs: 60_000 },
  );
  if (res.code !== 0) {
    throw new SandboxUnavailableError(
      `could not create the sandbox scratch volume ${name}`,
      "Check that Docker Desktop has disk space available (Settings → Resources).",
      (res.stderr || res.stdout).trim(),
    );
  }
  return name;
}

/** Remove a volume. Never throws; a volume still attached to a container is reaped later. */
export async function removeVolume(name: string): Promise<void> {
  await docker(["volume", "rm", "--force", name], { timeoutMs: 60_000 });
}

/** What a reap actually removed. */
export interface ReapResult {
  containers: string[];
  volumes: string[];
  errors: string[];
}

/**
 * Remove every container and volume this module labelled, optionally only those older than
 * `olderThanMs`.
 *
 * Needed because the runner deliberately does not use `--rm` (see `containerState`) and because
 * a `gfh` process killed with SIGKILL cannot run its own `finally`. Safe to call at boot: the
 * label is specific to this tool, so it can never touch the operator's postgres or redis
 * containers, which do sit on this machine.
 */
export async function reapOrphans(olderThanMs?: number): Promise<ReapResult> {
  const out: ReapResult = { containers: [], volumes: [], errors: [] };
  const filter = `label=${GFH_LABEL}=${GFH_LABEL_VALUE}`;

  const ps = await docker(["ps", "--all", "--filter", filter, "--format", "{{.Names}}\t{{.CreatedAt}}"], {
    timeoutMs: 60_000,
  });
  if (ps.code === 0) {
    for (const line of ps.stdout.split("\n")) {
      const [name, createdAt] = line.trim().split("\t");
      if (!name) continue;
      if (olderThanMs != null && createdAt) {
        const age = Date.now() - Date.parse(createdAt.replace(/ [A-Z]{3,4}$/, ""));
        if (Number.isFinite(age) && age < olderThanMs) continue;
      }
      await removeContainer(name);
      out.containers.push(name);
    }
  } else {
    out.errors.push(`docker ps failed: ${ps.stderr.trim()}`);
  }

  const vols = await docker(["volume", "ls", "--filter", filter, "--format", "{{.Name}}"], {
    timeoutMs: 60_000,
  });
  if (vols.code === 0) {
    for (const name of vols.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
      await removeVolume(name);
      out.volumes.push(name);
    }
  } else {
    out.errors.push(`docker volume ls failed: ${vols.stderr.trim()}`);
  }

  return out;
}
