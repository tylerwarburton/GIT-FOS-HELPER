/**
 * The sandbox — container isolation for running a stranger's build and test suite.
 *
 * `PLAN.md` §8 assumed `brief.sandbox: "none"` with a loud warning. This module exists because
 * the operator chose the other branch of that decision: Step 8 (validate) executes third-party
 * lifecycle scripts and test suites, which is arbitrary code execution by design, and no model
 * tool-allowlist bounds it — an allowlist constrains the *model*, not the `postinstall` hook the
 * model's `npm test` invokes. Import from here; the file split is an implementation detail.
 *
 * REACHABILITY. The full validate wiring is Step 8, but this module is no longer dead surface:
 * `gfh doctor` (src/cli.ts) calls `sandboxDoctor`, `formatDoctorReport` and `reapOrphans`, so the
 * isolation posture can be exercised — and orphaned containers reaped — before validate lands. The
 * read-only claude tiers deliberately have NO Bash (src/claude/profiles.ts), so `runInSandbox` is
 * the only path by which a third party's own commands ever execute; a host shell is not a smaller
 * version of that boundary, it is its absence.
 *
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * 1. THE PHASE SPLIT: install WITH network, test WITHOUT
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 *
 * The single most important design point in the module, and the easiest one to get wrong:
 *
 *   **`npm ci` and `pip install` RUN ARBITRARY CODE.** `postinstall` hooks, `setup.py`, PEP 517
 *   build backends. Dependency installation is not a preamble to the dangerous part — it *is*
 *   the most likely place hostile code in a third-party repo actually runs, because a lifecycle
 *   hook runs unconditionally and nobody reviews it.
 *
 * Isolating only the test command would leave the front door open, so installation happens inside
 * the container too. But installing needs a package registry and a test run must not have one:
 *
 *     setup phases  → --network bridge   (npm / proxy.golang.org / PyPI must be reachable)
 *     test  phases  → --network none     (no egress; and identical conditions at base and head)
 *
 * `runInSandbox` **refuses** a `test`-kind phase that asks for network. The guarantee is
 * structural rather than a convention a future caller can opt out of. Where the ecosystem
 * supports skipping lifecycle scripts we pass the flag (`npm ci --ignore-scripts`,
 * `yarn --mode=skip-build`); where it cannot (pip, always) the result says so in `warnings`
 * instead of implying a safety property that is not there. `--ignore-scripts` reduces exposure;
 * the container is the actual boundary.
 *
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * 2. THE BASE-VS-HEAD MODEL: what makes "breaks nothing" provable instead of asserted
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 *
 * A single run at the generated head sha cannot answer either question the operator cares about.
 * Real OSS repos have pre-existing failing tests, flaky tests and environment-dependent skips, so
 * a red suite at head is equally consistent with "we broke it" and "it was already red". And a
 * green suite at head is equally consistent with "we fixed the bug" and "the bug was never
 * exercised".
 *
 * The answer is to run **the same command set at two commits** and diff the results:
 *
 *     fail@base → pass@head  =  fixed         ← the ONLY evidence functionality was restored
 *     pass@base → fail@head  =  regressed     ← the ONLY evidence something was broken
 *     fail@base → fail@head  =  stillFailing  ← pre-existing red; not attributable to us
 *     pass@base → pass@head  =  stillPassing
 *     unresolved             =  inconclusive  ← never rounded to a pass or to a regression
 *
 * Hence three properties the interface is built around:
 *
 *   - **Structured, comparable results.** Per-test pass/fail/skip WITH NAMES, parsed from
 *     node:test TAP, `go test -json` and pytest's `-rA` summary. Where a reporter cannot be
 *     parsed the result falls back to one coarse entry per command and sets
 *     `comparability: "per-command"` so the caller knows the diff is exit-code granularity — an
 *     honest coarse answer beats a confident wrong regression list, which costs a re-generate.
 *
 *   - **A cacheable baseline.** `withBaseline` keys on `(repo, base sha, command set + image)` and
 *     nothing else, so every opportunity on a repo shares one base run. Without this, honest
 *     validation costs two full suite runs per opportunity and the cost constraint kills it.
 *
 *   - **Flakiness handled explicitly.** `compareWithFlakeCheck` re-runs the head side for
 *     disagreeing tests only, and anything still unresolved becomes `inconclusive` with the
 *     evidence in its reason string.
 *
 * Setup failure is reported as its own outcome (`setup-failed`), distinct from `tests-failed`. An
 * unbuildable repo must never be shown to a human as a broken change.
 *
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * 3. WHAT THIS DEFENDS AGAINST, STATED HONESTLY
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 *
 * Threat model: a careless or opportunistically malicious lifecycle script in a third-party repo
 * running with the operator's Windows privileges and reaching their files, credentials or
 * network. NOT a determined attacker with a kernel exploit targeting this machine.
 *
 * Controls, all applied to every untrusted phase: `--network none` on tests · `--read-only` root
 * filesystem with a writable tmpfs at /tmp only · non-root numeric `--user` · `--cap-drop ALL` ·
 * `--security-opt no-new-privileges` · `--pids-limit` · `--memory` with swap disabled · `--cpus` ·
 * `--init` · a wall clock that REMOVES the container (killing the `docker run` CLI merely
 * detaches from it) · every container labelled `gfh.sandbox=1` so `reapOrphans` can sweep
 * anything an interrupted run left behind. The docker socket is never mounted and `--privileged`
 * is unreachable — `assertNoBannedArgs` checks every argv this module builds.
 *
 * The worktree is **copied in**, never bind-mounted writable: `data/worktrees/` holds the
 * generated patch a human is about to review, and a hostile test run must not be able to rewrite
 * the artifact the safety model rests on.
 *
 * On Windows this is stronger than "just a container": Docker Desktop runs everything inside a
 * WSL2 lightweight VM, so an escape lands in the VM rather than on the Windows account.
 *
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * 4. NO HOST FALLBACK, EVER
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 *
 * If docker is missing or stopped, every entry point throws `SandboxUnavailableError` carrying a
 * `remedy` string naming the exact thing to start. There is deliberately no code path that runs
 * the commands on the host instead: silently degrading to "run a stranger's `npm test` on the
 * operator's account" would defeat the entire purpose of the stage.
 *
 * @example Step 8's shape
 * ```ts
 * const { detection, phases } = defaultPhases(baseWorktree);
 * const key = { repoKey: repo.fullName, baseSha, image: imageFor(detection.toolchain).ref, phases };
 * const { result: base } = await withBaseline(key, cache, () =>
 *   runInSandbox({ worktreePath: baseWorktree, phases, ref: baseSha, label: "base" }));
 * const head = await runInSandbox({ worktreePath: headWorktree, phases, ref: headSha, label: "head" });
 * const cmp = compareRuns(base, head);
 * if (cmp.regressed.length > 0) { /* block: this change breaks something *\/ }
 * ```
 */

export {
  runInSandbox,
  CONTAINER_WORKDIR,
  CONTAINER_SCRATCH,
} from "./run.js";

export {
  detectToolchain,
  defaultPhases,
  imageFor,
  toolchainEnv,
  IMAGES,
  UTILITY_IMAGE,
  type Detection,
  type ImageSpec,
} from "./toolchain.js";

export {
  compareRuns,
  compareWithFlakeCheck,
  formatComparison,
  type Comparison,
  type FlakeCheckOptions,
  type SideStatus,
  type TestRef,
} from "./compare.js";

export {
  baselineKey,
  withBaseline,
  FileBaselineCache,
  BASELINE_FORMAT_VERSION,
  type BaselineCache,
  type BaselineKeyInput,
  type BaselineLookup,
  type CachedBaseline,
} from "./baseline.js";

export {
  sandboxDoctor,
  formatDoctorReport,
  type DoctorOptions,
  type DoctorReport,
  type ImageStatus,
  type Probe,
} from "./doctor.js";

export {
  dockerAvailability,
  requireDocker,
  reapOrphans,
  ensureImage,
  imageSizeBytes,
  imagePresent,
  GFH_LABEL,
  GFH_LABEL_VALUE,
  type DockerAvailability,
  type EnsureImageResult,
  type ReapResult,
} from "./docker.js";

export {
  parseTests,
  parseTap,
  parseGoJson,
  parsePytest,
  type ParseResult,
} from "./parse.js";

export {
  SandboxSpecError,
  SandboxUnavailableError,
  type Comparability,
  type KilledBy,
  type ParseReport,
  type PhaseKind,
  type PhaseResult,
  type PhaseSpec,
  type ReporterKind,
  type SandboxLimits,
  type SandboxOutcome,
  type SandboxRunResult,
  type SandboxRunSpec,
  type TestOutcome,
  type Toolchain,
} from "./types.js";
