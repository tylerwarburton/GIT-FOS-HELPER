/**
 * `compareRuns` — the module that turns two sandbox runs into the two claims the operator asked
 * for: *this change adds or restores functionality*, and *this change breaks nothing*.
 *
 * ## Why a baseline exists at all
 *
 * Real OSS repositories are not green. They have tests that were already failing upstream, tests
 * that are flaky, and tests that skip depending on the environment. Running the suite only at the
 * generated head sha gives you a number you cannot interpret: a red suite might mean the change
 * broke something, or might mean the suite was red before anyone touched it. Both readings are
 * expensive to be wrong about — blocking on pre-existing red throws away a good change and a paid
 * generate; shipping on it puts a regression in front of a maintainer.
 *
 * So the runner executes **the same command set at two commits** — the pinned base sha and the
 * generated head sha — and this module diffs the two result sets:
 *
 *   fail@base → pass@head   = **fixed**          ← the only proof that functionality was restored
 *   pass@base → fail@head   = **regressed**      ← the only proof that something was broken
 *   fail@base → fail@head   = stillFailing       ← pre-existing red, NOT our problem, not a blocker
 *   pass@base → pass@head   = stillPassing       ← the bulk; proves nothing individually
 *   anything unresolved     = **inconclusive**   ← never silently rounded to pass or to regression
 *
 * A test that passes at both ends proves nothing was fixed. A test that fails at both ends proves
 * the change did not work. Only the flip is evidence, and only a baseline can show a flip.
 *
 * ## Why `inconclusive` is a first-class bucket
 *
 * Identical inputs do not always produce identical results. Timeouts, OOM kills, tests that exist
 * at one commit and not the other, and genuine flakiness all produce disagreements that are not
 * evidence of anything. Calling those "regressed" costs a re-generate; calling them "passing"
 * ships a bug. They get their own bucket with a stated reason, and `compareWithFlakeCheck` can
 * re-run the disagreeing side to try to resolve them before a human is asked to care.
 */

import type { Comparability, SandboxRunResult, TestOutcome } from "./types.js";

/** Per-test status, plus `absent` (the test does not exist at that commit) and `unknown`. */
export type SideStatus = "pass" | "fail" | "skip" | "absent" | "unknown";

/** One test's fate across the two runs. `key` is stable and is what Step 8 should persist. */
export interface TestRef {
  /** `${phaseId}::${testName}` — unique within a run and identical across runs. */
  key: string;
  phaseId: string;
  name: string;
  baseStatus: SideStatus;
  headStatus: SideStatus;
  /** Why it landed in the bucket it did. Written for a human, printed verbatim. */
  reason: string;
  /** True when this entry stands for a whole command rather than a named test. */
  coarse: boolean;
}

export interface Comparison {
  /** Failed at base, passes at head. The evidence that something was actually restored. */
  fixed: TestRef[];
  /** Passed at base, fails at head. **The blocker.** Must be surfaced unmissably. */
  regressed: TestRef[];
  /** Red before and red after — pre-existing breakage, explicitly not attributed to the change. */
  stillFailing: TestRef[];
  stillPassing: TestRef[];
  /** Unresolved: flaky, timed out, OOM-killed, or present at only one commit. */
  inconclusive: TestRef[];
  /** `per-command` means these buckets are exit-code granularity, not per-test. */
  comparability: Comparability;
  /** True when either side failed to build — the comparison is void, not clean. */
  setupFailed: { base: boolean; head: boolean };
  /**
   * False when either side was cut short by the wall clock, the memory cgroup or an abort.
   *
   * Separate from `setupFailed` because the remedies differ: a setup failure is a reproducible
   * fact about the repo, an incomplete run is "try again with a bigger box". Both void the
   * comparison, and `usable` folds both in — an empty `regressed` list from a suite nobody
   * watched must never read as green.
   */
  observedFully: { base: boolean; head: boolean };
  /** True when the comparison can be trusted as evidence at all. */
  usable: boolean;
  /** One line an operator can read without opening anything. */
  summary: string;
}

const UNRESOLVED: ReadonlySet<string> = new Set(["timeout", "oom", "docker-error", "aborted", "not-run"]);

/** A single side's view: key → status, with the display fields kept alongside. */
interface SideIndex {
  status: Map<string, SideStatus>;
  meta: Map<string, { phaseId: string; name: string; coarse: boolean; message?: string }>;
}

/**
 * Flatten a run into `key → status`.
 *
 * Phases whose reporter could not be parsed contribute exactly ONE synthetic entry standing for
 * the whole command (`<phase>::(command)`), so a coarse phase still participates in the diff
 * instead of vanishing — and `Comparison.comparability` tells the caller the granularity.
 */
function indexRun(run: SandboxRunResult): SideIndex {
  const status = new Map<string, SideStatus>();
  const meta = new Map<string, { phaseId: string; name: string; coarse: boolean; message?: string }>();

  for (const phase of run.phases) {
    const unresolved = UNRESOLVED.has(phase.killedBy);

    if (phase.parse.parsed && !unresolved) {
      for (const t of phase.tests) {
        const key = `${phase.id}::${t.name}`;
        status.set(key, t.status);
        meta.set(key, {
          phaseId: phase.id,
          name: t.name,
          coarse: false,
          ...(t.message !== undefined ? { message: t.message } : {}),
        });
      }
      continue;
    }

    // Coarse fallback — or a phase we cannot read a verdict from at all.
    const key = `${phase.id}::(command)`;
    status.set(key, unresolved ? "unknown" : phase.ok ? "pass" : "fail");
    meta.set(key, {
      phaseId: phase.id,
      name: `(command) ${phase.command}`,
      coarse: true,
      ...(unresolved ? { message: `phase ended: ${phase.killedBy}` } : {}),
    });
  }
  return { status, meta };
}

/**
 * Diff a baseline run against a head run.
 *
 * Pure and synchronous — no docker, no clock — so Step 8 can call it on cached results and so it
 * is trivially testable. Use `compareWithFlakeCheck` when you can afford to re-run.
 *
 * @param base result captured at the pinned base sha (ideally from the baseline cache)
 * @param head result captured at the generated head sha, with the SAME phase ids
 */
export function compareRuns(base: SandboxRunResult, head: SandboxRunResult): Comparison {
  const fixed: TestRef[] = [];
  const regressed: TestRef[] = [];
  const stillFailing: TestRef[] = [];
  const stillPassing: TestRef[] = [];
  const inconclusive: TestRef[] = [];

  const b = indexRun(base);
  const h = indexRun(head);
  const keys = new Set<string>([...b.status.keys(), ...h.status.keys()]);

  const setupFailed = { base: base.outcome === "setup-failed", head: head.outcome === "setup-failed" };
  const sandboxBroken = base.outcome === "sandbox-error" || head.outcome === "sandbox-error";
  const observedFully = {
    base: base.outcome !== "run-incomplete",
    head: head.outcome !== "run-incomplete",
  };

  for (const key of [...keys].sort()) {
    const baseStatus = b.status.get(key) ?? "absent";
    const headStatus = h.status.get(key) ?? "absent";
    const info = h.meta.get(key) ?? b.meta.get(key);
    const ref: TestRef = {
      key,
      phaseId: info?.phaseId ?? key.split("::")[0] ?? "?",
      name: info?.name ?? key,
      baseStatus,
      headStatus,
      coarse: info?.coarse ?? true,
      reason: "",
    };

    // Anything we could not observe at either end is unresolved by definition.
    if (baseStatus === "unknown" || headStatus === "unknown") {
      inconclusive.push({ ...ref, reason: `not observable (${baseStatus} at base, ${headStatus} at head) — timeout, OOM or docker error` });
      continue;
    }
    if (baseStatus === "absent") {
      if (headStatus === "fail") {
        regressed.push({ ...ref, reason: "new at head and FAILING — the change introduced a test that does not pass" });
      } else {
        inconclusive.push({ ...ref, reason: `not present at base (${headStatus} at head) — cannot prove it flipped; check it against the success criterion` });
      }
      continue;
    }
    if (headStatus === "absent") {
      inconclusive.push({ ...ref, reason: `${baseStatus} at base but ABSENT at head — renamed, deleted, or the suite never reached it` });
      continue;
    }

    if (baseStatus === "fail" && headStatus === "pass") {
      fixed.push({ ...ref, reason: "failed at base, passes at head — this is the flip that proves the fix" });
    } else if (baseStatus === "pass" && headStatus === "fail") {
      regressed.push({ ...ref, reason: "PASSED at base and FAILS at head — regression introduced by the change" });
    } else if (baseStatus === "fail" && headStatus === "fail") {
      stillFailing.push({ ...ref, reason: "failing at base and at head — pre-existing breakage, not attributable to the change" });
    } else if (baseStatus === "pass" && headStatus === "pass") {
      stillPassing.push({ ...ref, reason: "passing at both ends" });
    } else if (baseStatus === "skip" && headStatus === "skip") {
      stillPassing.push({ ...ref, reason: "skipped at both ends — unchanged, and not evidence of anything" });
    } else if (headStatus === "skip") {
      inconclusive.push({ ...ref, reason: `${baseStatus} at base but SKIPPED at head — a skip is not a pass; check why it stopped running` });
    } else {
      // skip → pass / skip → fail
      inconclusive.push({
        ...ref,
        reason:
          headStatus === "fail"
            ? "skipped at base but FAILS at head — it started running and did not pass"
            : "skipped at base, passes at head — it started running; not proof it was ever broken",
      });
    }
  }

  // `observedFully` is part of this conjunction, not a separate advisory field, because the one
  // call site that matters is a gate reading `usable && !regressed.length`.
  const usable =
    !sandboxBroken && !setupFailed.base && !setupFailed.head && observedFully.base && observedFully.head;
  const comparability = mergeComparability(base.comparability, head.comparability);

  return {
    fixed,
    regressed,
    stillFailing,
    stillPassing,
    inconclusive,
    comparability,
    setupFailed,
    observedFully,
    usable,
    summary: summarize({ fixed, regressed, stillFailing, stillPassing, inconclusive, comparability, setupFailed, observedFully, usable, sandboxBroken }),
  };
}

function mergeComparability(a: Comparability, b: Comparability): Comparability {
  if (a === b) return a;
  if (a === "per-command" || b === "per-command") return "mixed";
  return "mixed";
}

function summarize(c: {
  fixed: TestRef[];
  regressed: TestRef[];
  stillFailing: TestRef[];
  stillPassing: TestRef[];
  inconclusive: TestRef[];
  comparability: Comparability;
  setupFailed: { base: boolean; head: boolean };
  observedFully: { base: boolean; head: boolean };
  usable: boolean;
  sandboxBroken: boolean;
}): string {
  if (c.sandboxBroken) return "UNUSABLE — the sandbox itself failed; no claim can be made about the change.";
  if (!c.observedFully.base || !c.observedFully.head) {
    const which =
      !c.observedFully.base && !c.observedFully.head
        ? "both commits"
        : !c.observedFully.base
          ? "the base commit"
          : "the head commit";
    return (
      `UNUSABLE — a phase at ${which} was killed by the wall clock, the memory limit or an abort. ` +
      "The suite was not observed, so no claim can be made — this is NOT 'no regressions'."
    );
  }
  if (c.setupFailed.base && c.setupFailed.head) {
    return "UNUSABLE — the repo does not build in the sandbox at either commit. This is a SETUP failure, not a test failure.";
  }
  if (c.setupFailed.base) return "UNUSABLE — the base commit does not build, so there is no baseline to compare against.";
  if (c.setupFailed.head) return "BLOCKED — the head commit does not build. Setup failed, so no test result is meaningful.";

  const parts = [
    `${c.regressed.length} regressed`,
    `${c.fixed.length} fixed`,
    `${c.stillFailing.length} already failing`,
    `${c.stillPassing.length} unchanged`,
    `${c.inconclusive.length} inconclusive`,
  ];
  const grain = c.comparability === "per-test" ? "per-test" : `${c.comparability} granularity`;
  const verdict =
    c.regressed.length > 0
      ? "REGRESSIONS PRESENT"
      : c.fixed.length > 0
        ? "no regressions, and something genuinely flipped to passing"
        : "no regressions, but nothing flipped — this run does not prove the change fixed anything";
  return `${verdict} (${parts.join(", ")}; ${grain}).`;
}

/** Options for the flake-resolving wrapper. */
export interface FlakeCheckOptions {
  /**
   * Re-run one side. Must run the SAME phase set at the SAME commit as the original run — the
   * caller owns the worktree, so it owns the re-run.
   */
  rerun: (side: "base" | "head") => Promise<SandboxRunResult>;
  /** How many extra runs to spend on resolving disagreements. Default 1. */
  attempts?: number;
  /** Also re-check `fixed` entries. Default true — a "fix" that is actually flake is worse than
   *  a missed one, because it is the claim the whole change rests on. */
  verifyFixed?: boolean;
}

/**
 * `compareRuns` plus a bounded re-run to separate flaky from genuinely regressed.
 *
 * Cost-aware by construction: it re-runs only when there is something to resolve, and only up to
 * `attempts` times. Anything still disagreeing after the re-runs is moved to `inconclusive` with
 * the evidence in its reason — never silently promoted to a pass or demoted to a regression.
 *
 * A regression that reproduces on every re-run stays in `regressed`; one that passes on any
 * re-run is flaky by definition and becomes `inconclusive`.
 */
export async function compareWithFlakeCheck(
  base: SandboxRunResult,
  head: SandboxRunResult,
  opts: FlakeCheckOptions,
): Promise<Comparison & { rerunsSpent: number }> {
  const first = compareRuns(base, head);
  const attempts = Math.max(0, opts.attempts ?? 1);
  const verifyFixed = opts.verifyFixed !== false;

  const candidates = new Set<string>([
    ...first.regressed.map((r) => r.key),
    ...(verifyFixed ? first.fixed.map((r) => r.key) : []),
  ]);
  if (candidates.size === 0 || attempts === 0 || !first.usable) {
    return { ...first, rerunsSpent: 0 };
  }

  // Only the head side is re-run: a regression claim and a fix claim are both statements about
  // head behaviour, and the base side is the cached, amortised one we are trying not to repay.
  const observations = new Map<string, SideStatus[]>();
  let rerunsSpent = 0;
  for (let i = 0; i < attempts; i += 1) {
    const again = await opts.rerun("head");
    rerunsSpent += 1;
    const idx = indexRun(again);
    for (const key of candidates) observations.set(key, [...(observations.get(key) ?? []), idx.status.get(key) ?? "absent"]);
    if (
      again.outcome === "sandbox-error" ||
      again.outcome === "setup-failed" ||
      again.outcome === "run-incomplete"
    )
      break;
  }

  const regressed: TestRef[] = [];
  const fixed: TestRef[] = [];
  const inconclusive = [...first.inconclusive];

  // PARTITION ON WHAT WAS ACTUALLY SEEN, not on "no pass observed".
  //
  // `unknown` (the re-run timed out, was OOM-killed, or hit a docker error) and `absent` (the
  // re-run's setup failed, so the test never ran) are not observations of a failure. Lumping them
  // into the else branch made the wrapper print "reproduced on 1 re-run(s)" for a re-run that
  // observed nothing at all — a factual claim the run does not support, printed by
  // `formatComparison` to a human. Silence is not confirmation.
  const confirmations = (seen: SideStatus[]): { fail: number; pass: number; unobserved: number } => ({
    fail: seen.filter((s) => s === "fail").length,
    pass: seen.filter((s) => s === "pass").length,
    unobserved: seen.filter((s) => s === "unknown" || s === "absent").length,
  });

  for (const ref of first.regressed) {
    const seen = observations.get(ref.key) ?? [];
    const n = confirmations(seen);
    if (n.pass > 0) {
      inconclusive.push({
        ...ref,
        reason: `${ref.reason} — but it PASSED on re-run (${seen.join(", ")}); treating as FLAKY, not a confirmed regression`,
      });
    } else if (n.fail > 0) {
      regressed.push({ ...ref, reason: `${ref.reason} — reproduced on ${n.fail} re-run(s)` });
    } else {
      // Nothing was seen either way. Left in `regressed` would overstate the evidence; moved to
      // `fixed`/`stillPassing` would understate it. It is exactly unresolved.
      inconclusive.push({
        ...ref,
        reason:
          `${ref.reason} — but the re-run(s) did not observe this test (${seen.join(", ") || "no observations"}); ` +
          "the regression is neither confirmed nor cleared",
      });
    }
  }
  for (const ref of first.fixed) {
    const seen = verifyFixed ? (observations.get(ref.key) ?? []) : [];
    const n = confirmations(seen);
    if (!verifyFixed || seen.length === 0) {
      fixed.push(ref);
    } else if (n.pass === seen.length) {
      fixed.push(ref);
    } else if (n.fail > 0) {
      inconclusive.push({
        ...ref,
        reason: `${ref.reason} — but it did NOT pass consistently on re-run (${seen.join(", ")}); the fix is not proven`,
      });
    } else {
      // Only unknown/absent: the mirror image of the regressed case above.
      inconclusive.push({
        ...ref,
        reason:
          `${ref.reason} — but the re-run(s) did not observe this test (${seen.join(", ")}); ` +
          "the fix is neither confirmed nor cleared",
      });
    }
  }

  const merged: Comparison = {
    ...first,
    fixed,
    regressed,
    inconclusive,
  };
  return {
    ...merged,
    summary: summarize({ ...merged, sandboxBroken: false }),
    rerunsSpent,
  };
}

/**
 * Render a comparison as plain text for a CLI or a job log. Regressions come first and are
 * labelled in a way that cannot be skimmed past — that is the operator's "unmissable" requirement.
 */
export function formatComparison(c: Comparison, opts: { maxPerBucket?: number } = {}): string {
  const max = opts.maxPerBucket ?? 20;
  const lines: string[] = [c.summary];
  if (c.comparability !== "per-test") {
    lines.push(
      `NOTE: comparison granularity is ${c.comparability} — at least one command's reporter could not be parsed, ` +
        `so a "pass" there means only "exit code 0".`,
    );
  }
  const bucket = (title: string, refs: TestRef[]): void => {
    if (refs.length === 0) return;
    lines.push("", `${title} (${refs.length})`);
    for (const r of refs.slice(0, max)) lines.push(`  - ${r.key}: ${r.reason}`);
    if (refs.length > max) lines.push(`  … and ${refs.length - max} more`);
  };
  bucket("!! REGRESSED — passed at base, fails at head", c.regressed);
  bucket("++ FIXED — failed at base, passes at head", c.fixed);
  bucket("?? INCONCLUSIVE — unresolved, do not read as pass or fail", c.inconclusive);
  bucket("~~ ALREADY FAILING at base (not attributable to this change)", c.stillFailing);
  return lines.join("\n");
}
