/**
 * The sandbox vocabulary — every shape the rest of the pipeline (Step 8, validate) sees.
 *
 * This file is types only, on purpose. `src/validate/` will import from `../sandbox/index.js`
 * and should never need to know that the implementation is a `docker` CLI spawn; keeping the
 * nouns in one dependency-free module makes that boundary checkable by eye.
 *
 * Two distinctions in here carry the whole design and are worth reading before the code:
 *
 *  1. **`PhaseKind` splits `setup` from `test`.** A repo whose `npm ci` fails is *unbuildable*,
 *     which is a completely different fact from *the change broke a test*. Conflating them
 *     makes every dependency-resolution hiccup look like a regression and burns a re-generate.
 *     `SandboxOutcome` therefore has a distinct `setup-failed` value, and `setup` is also the
 *     only kind permitted to hold `network: true` (see `PhaseSpec.network`).
 *
 *  2. **`TestOutcome[]` versus `parsed: false`.** Proving "breaks nothing" needs a *set* of named
 *     results at base and at head to diff. When we can parse a reporter we get that; when we
 *     cannot, the honest answer is one coarse pass/fail for the whole command, and the result
 *     says so (`SandboxRunResult.comparability === "per-command"`) rather than pretending.
 */

/** Language ecosystems the runner knows how to image and install for. */
export type Toolchain = "node" | "go" | "python" | "unknown";

/**
 * Reporter formats `parseTests` understands. `auto` sniffs the output; `none` disables parsing
 * and forces coarse per-command comparison for that phase.
 */
export type ReporterKind = "auto" | "tap" | "go-json" | "pytest" | "none";

/** `setup` = get the repo buildable (network allowed). `test` = observe behaviour (network off). */
export type PhaseKind = "setup" | "test";

/** One command to run inside the container, in order. */
export interface PhaseSpec {
  /** Stable identifier used as the comparison namespace: `${id}::${testName}`. Keep it constant
   *  between the base run and the head run or nothing lines up. */
  id: string;
  kind: PhaseKind;
  /** Passed verbatim to `sh -c` inside the container. */
  command: string;
  /**
   * Egress. **Only a `setup` phase may set this true**; `runInSandbox` throws on a `test` phase
   * with network, because a test run that can reach the internet is neither reproducible nor
   * comparable between base and head, and is the one place hostile code most wants to be.
   */
  network: boolean;
  /** How to turn stdout into named results. Default `auto`. */
  reporter?: ReporterKind;
  /** Per-phase wall clock. Falls back to `SandboxLimits.setupTimeoutMs` / `testTimeoutMs`. */
  timeoutMs?: number;
  /**
   * When true a non-zero exit does not abort the remaining phases. Correct for `lint`, wrong
   * for `install` — a failed install makes every later phase meaningless noise.
   */
  continueOnFailure?: boolean;
  /** Free-text note surfaced to the operator, e.g. "scripts could not be skipped". */
  note?: string;
}

/** Resource ceilings. Defaults are deliberately generous enough to build a real OSS repo. */
export interface SandboxLimits {
  /** `--memory` / `--memory-swap` (swap pinned equal, so the limit is real). Default 2048. */
  memoryMb?: number;
  /** `--cpus`. Default 2. */
  cpus?: number;
  /** `--pids-limit`. Default 512 — a fork bomb is the cheapest denial of service there is. */
  pidsLimit?: number;
  /** tmpfs size for `/tmp`. Default 512 MB. */
  tmpfsMb?: number;
  /** Wall clock for a `setup` phase. Default 15 min — `npm ci` on a cold cache is slow. */
  setupTimeoutMs?: number;
  /** Wall clock for a `test` phase. Default 10 min. */
  testTimeoutMs?: number;
  /** Wall clock for the whole run including image pull and copy-in. Default 40 min. */
  totalTimeoutMs?: number;
  /** How much of each stream is retained in the result. Default 64 KB per stream. */
  outputTailBytes?: number;
  /** Cap on the buffer handed to the reporter parsers. Default 16 MB. */
  maxCaptureBytes?: number;
}

/** Why a phase stopped. `not-run` means an earlier phase failed and we skipped this one. */
export type KilledBy = "none" | "timeout" | "oom" | "docker-error" | "aborted" | "not-run";

/** One named result inside a phase. */
export interface TestOutcome {
  /** Reporter-reported name, ancestors joined with " > " where the format nests. */
  name: string;
  status: "pass" | "fail" | "skip";
  durationMs?: number;
  /** First line of the failure message, when the reporter gives one. Never used for identity. */
  message?: string;
}

/** What the parser managed to do with a phase's output — the honesty flag. */
export interface ParseReport {
  /** Reporter actually used after `auto` sniffing. */
  reporter: Exclude<ReporterKind, "auto">;
  /** False ⇒ comparison for this phase is coarse (exit code only). */
  parsed: boolean;
  /** Counts, for a quick sanity check against the runner's own summary lines. */
  counts: { pass: number; fail: number; skip: number };
  /** Why parsing was skipped or partial. Surfaced to the operator verbatim. */
  note?: string;
}

/** The result of one command inside the container. */
export interface PhaseResult {
  id: string;
  kind: PhaseKind;
  command: string;
  network: boolean;
  /** Container exit code; null when the phase never ran or docker itself failed. */
  exitCode: number | null;
  killedBy: KilledBy;
  /** True when `exitCode === 0`. A skipped phase is not ok. */
  ok: boolean;
  durationMs: number;
  /** Tail of stdout, byte-capped per `SandboxLimits.outputTailBytes`. */
  stdoutTail: string;
  stderrTail: string;
  /** True when the tails omit earlier output. */
  truncated: boolean;
  tests: TestOutcome[];
  parse: ParseReport;
  /** `gfh-sbx-<runId>-<phaseId>` — the name used to reap the container if we have to kill it. */
  containerName: string;
}

/** Coarse (`per-command`) versus fine (`per-test`) comparability of a whole run. */
export type Comparability = "per-test" | "per-command" | "mixed";

export type SandboxOutcome =
  /** Every phase exited 0. */
  | "ok"
  /** A `setup` phase failed: the repo is unbuildable here. NOT a test failure. */
  | "setup-failed"
  /** Setup succeeded, a `test` phase reported failures. */
  | "tests-failed"
  /**
   * A phase was killed by the wall clock, the memory cgroup, or an outer abort.
   *
   * DISTINCT FROM `tests-failed`, and that distinction is the whole point of the outcome enum.
   * `PhaseResult.ok` is `killedBy === "none" && exitCode === 0`, so a timed-out or OOM-killed test
   * phase used to land in the same bucket as a genuine assertion failure — measured: `sleep 300`
   * under an 8s ceiling reported `tests-failed`, and so did a 400 MB allocation under a 64 MB
   * limit. `compareRuns` then returned `usable: true, regressed: []`, so a gate written the obvious
   * way (`if (usable && !regressed.length) approve`) read "we never observed the suite" as "the
   * change is safe". That is the one claim this whole stage exists to make, and it must not be
   * derivable from a run that observed nothing.
   */
  | "run-incomplete"
  /** Docker itself failed — no statement about the repo can be made. */
  | "sandbox-error";

/** Everything one containerised run of one commit produced. */
export interface SandboxRunResult {
  outcome: SandboxOutcome;
  /** Convenience: `outcome === "ok"`. */
  ok: boolean;
  /** Image reference actually used. */
  image: string;
  /** `docker image inspect` size in bytes, or null when it could not be read. */
  imageSizeBytes: number | null;
  toolchain: Toolchain;
  /** Commit the worktree was at, when the caller supplied it. Part of the baseline cache key. */
  ref: string | null;
  /** Human label for logs: "base@a1b2c3d" / "head@f00ba12". */
  label: string;
  phases: PhaseResult[];
  comparability: Comparability;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** Non-fatal things the operator should read: skipped-script fallbacks, missing lockfiles… */
  warnings: string[];
  /** Container/volume names created, so an interrupted run can be reaped by hand. */
  resources: { volume: string; containers: string[] };
  /** Files copied back out of the container, as absolute host paths. */
  copiedOut: string[];
}

/** Input to `runInSandbox`. */
export interface SandboxRunSpec {
  /** Host directory copied INTO the container. Never bind-mounted writable. */
  worktreePath: string;
  /** Ordered commands. At least one; `test` phases must have `network: false`. */
  phases: PhaseSpec[];
  /** Explicit image ref. Omit to derive from `toolchain` (which is itself detected if omitted). */
  image?: string;
  toolchain?: Toolchain;
  limits?: SandboxLimits;
  signal?: AbortSignal;
  /** Extra environment inside the container. Values are never logged. */
  env?: Record<string, string>;
  /** Commit sha this worktree is at. Recorded on the result and used in the baseline cache key. */
  ref?: string;
  /**
   * Verify `ref` against the worktree's actual HEAD before anything is copied in. Default TRUE.
   *
   * `ref` was a caller-supplied string that nothing checked, while `baselineKey` treated it as the
   * pin for the source contents — so the cache was keyed on a PROMISE rather than on evidence, and
   * it cannot be checked after the fact because `.git` is deleted during copy-in. A Step-8 bug that
   * passes the default-branch name, a sha captured before a `git fetch`, or the head sha by
   * copy-paste would then hit a baseline computed from different source and produce a confident,
   * wrong fixed/regressed list — repo-wide, because sharing the baseline across every opportunity
   * is the entire point of the key.
   *
   * Set false only when the worktree deliberately is not a git checkout (a fixture directory).
   */
  verifyRef?: boolean;
  /** Log label; defaults to `ref` or the worktree basename. */
  label?: string;
  /** Container paths to copy back out after the last phase (reports, coverage…). */
  copyOut?: string[];
  /** Host directory for `copyOut`. Required if `copyOut` is non-empty. */
  outDir?: string;
  /**
   * Copy `.git` in as well. Default false: a git *worktree*'s `.git` is a file containing a
   * Windows host path (`gitdir: C:/…`), which is meaningless inside a Linux container, and
   * dragging the object store in costs tens of megabytes per run for nothing.
   */
  includeGitDir?: boolean;
  /** Pull the image if it is not already local. Default true. */
  pullIfMissing?: boolean;
  /** Streaming progress for the job log; called once per phase as it completes. */
  onPhase?: (result: PhaseResult) => void;
  /** Optional line-level progress from inside the container (stdout+stderr, already decoded). */
  onOutput?: (phaseId: string, stream: "stdout" | "stderr", chunk: string) => void;
}

/**
 * Docker is missing, not running, or refused an operation we cannot proceed without.
 *
 * This is a *typed* error and not a boolean because the only acceptable response is to stop.
 * There is deliberately no host fallback anywhere in this module: running a stranger's
 * `npm test` directly on the operator's Windows account is the exact thing the sandbox exists
 * to prevent, so "degrade gracefully" here means "fail loudly with the command to fix it".
 */
export class SandboxUnavailableError extends Error {
  constructor(
    message: string,
    /** Literal next action for the operator — printed by the CLI as-is. */
    readonly remedy: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

/** A phase spec that violates an invariant (network on a test phase, banned docker flag, …). */
export class SandboxSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxSpecError";
  }
}
