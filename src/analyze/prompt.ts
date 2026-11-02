/**
 * Prompt construction for Tier 3 — deep verify. `claude -p` with read-only tools inside a clone.
 *
 * WHAT CHANGED HERE, AND WHY IT IS THE HEADLINE COST FIX. The measured $4.31 / 9m28s / four-nits
 * analyze run on rclone was produced by a version of this file that injected the repo NAME, the
 * type guidance and a count — and nothing else. Zero repository bytes. Every fact the model needed
 * about a 61 MB clone had to be recovered by agentic tool use, one paid turn at a time, starting
 * from nothing.
 *
 * This version opens with the Tier-0 digest (deterministic, ~1.2k tokens, $0.00 to produce) and a
 * "where to look" block assembled from the elected finding's entry paths, the entry points the
 * qualify call already paid for, and the digest's churn ranking. The model still verifies against
 * source — that is the whole point of this tier and the only way an objective success criterion
 * can be honest — but it starts oriented instead of blind.
 *
 * WHAT DID NOT CHANGE: the anti-slop rule. Every opportunity must still carry an objective,
 * verifiable success criterion, and `coerceDraft` still discards anything that arrives without
 * one. The cheap scan tier is allowed to speculate precisely so that this tier does not have to.
 */

import type { Brief } from "../config/brief.js";
import type { ContributionType, Repo, ScanFinding } from "../types.js";
import { renderDigest, type RepoDigestFull } from "../digest/index.js";

/** Human-readable guidance per contribution type, injected only for enabled types. */
const TYPE_GUIDANCE: Record<ContributionType, string> = {
  lint_test_docs:
    "lint_test_docs — a real lint error, a formatting violation the repo's own config flags, a missing/incorrect doc that contradicts the code, or an obviously absent test for existing behavior.",
  bug_fix:
    "bug_fix — a reproducible defect. The success criterion MUST be a failing (or newly-added, currently-failing) test that pins the bug, runnable with the project's own test command.",
  review_comment:
    "review_comment — a concrete, correct observation on an existing OPEN pull request (reference it in target). Only if you can point to the specific PR and line.",
  refactor_perf:
    "refactor_perf — do NOT propose these here unless explicitly reproducible via a benchmark or failing test. Speculative cleanups are forbidden.",
};

/** Everything the deep tier can be seeded with. All optional: the stage degrades, never fails. */
export interface AnalyzePromptContext {
  maxOpportunities: number;
  /** Tier-0 digest. Its absence is the pre-Step-9 behaviour and costs roughly 10x more. */
  digest?: RepoDigestFull | null;
  /**
   * The elected finding this run exists to confirm.
   *
   * Its presence changes the run's shape from "survey the repo" to "confirm ONE thing", which is
   * both cheaper and far more likely to end in something a maintainer wants. It is only ever set
   * when a human clicked Elect — see `Orchestrator.deepVerifyFinding`.
   */
  finding?: ScanFinding | null;
  /** Entry points from the qualify call (`repos.entry_points_json`). */
  entryPoints?: readonly string[];
  /** Opportunity titles already recorded for this repo — do not pay to rediscover them. */
  knownOpportunities?: readonly string[];
}

/**
 * Build the deep-analyze prompt.
 *
 * Claude runs headless inside the clone with a read-only tool allowlist (`--permission-mode plan`
 * makes that a flag, not a request), so it can read source and inspect the test setup to CONFIRM
 * the signal it reports.
 */
export function buildAnalyzePrompt(repo: Repo, brief: Brief, ctx: AnalyzePromptContext): string {
  const enabled = brief.contributionTypesEnabled;
  const guidance = enabled.map((t) => `- ${TYPE_GUIDANCE[t]}`).join("\n");
  const max = ctx.finding ? Math.min(ctx.maxOpportunities, 3) : ctx.maxOpportunities;
  const L: string[] = [];

  if (ctx.finding) {
    // Confirmation mode. Narrow, cheap, and the only mode a human ever pays for by election.
    L.push(
      `A human has ELECTED one assessment of ${repo.fullName} for verification. Your job is to`,
    );
    L.push("CONFIRM it against the real source, or report honestly that it does not hold.");
    L.push("");
    L.push("## The elected finding");
    L.push(`headline: ${ctx.finding.headline}`);
    if (ctx.finding.area) L.push(`area: ${ctx.finding.area}`);
    L.push(`rationale: ${ctx.finding.rationale}`);
    L.push(
      `scored impact ${ctx.finding.impact}/5, effort ${ctx.finding.effort}/5, ` +
        `confidence ${ctx.finding.confidence}/5 — by a cheap tier that could NOT see the source.`,
    );
    if (ctx.finding.verifyHint) L.push(`suggested check: ${ctx.finding.verifyHint}`);
    L.push("");
    L.push(
      "If the finding does not survive contact with the source, return {\"opportunities\": []}. " +
        "That is a SUCCESS, not a failure — it is the cheapest possible outcome and it is what",
    );
    L.push("stops the expensive stages from acting on a guess.");
  } else {
    L.push(
      `You are analyzing a cloned open-source repository (${repo.fullName}) to find a SMALL number`,
    );
    L.push("of high-quality, defensible contribution opportunities for an external contributor.");
  }

  L.push("");
  L.push(
    "You are running inside the repository's working directory with read-only tools. Use them to",
  );
  L.push(
    "read source and inspect the test/lint setup, and where feasible run the project's own tests",
  );
  L.push("or linter to CONFIRM the signal you report. Do not modify any files.");

  if (ctx.digest) {
    L.push("");
    L.push(
      "The block below was computed deterministically from this clone before you started. It is",
    );
    L.push(
      "accurate and it cost nothing — do not spend turns rediscovering it. Spend them verifying.",
    );
    L.push("");
    L.push(renderDigest(ctx.digest));
  }

  const look = whereToLook(ctx);
  if (look.length) {
    L.push("");
    L.push("## Where to look first");
    for (const l of look) L.push(`- ${l}`);
  }

  L.push("");
  L.push("# The one hard rule (anti-slop gate)");
  L.push(
    "Every opportunity you return MUST carry an OBJECTIVE, verifiable success criterion that",
  );
  L.push(
    "already fails or is already measurable today: a failing test, a currently-missing test for",
  );
  L.push(
    "existing behavior, a real lint/format error, a reproducible bug, or a build break. If you",
  );
  L.push(
    "cannot state a concrete pass/fail signal, DO NOT include the opportunity. Prefer returning",
  );
  L.push(
    'FEWER (even zero) opportunities over anything speculative. "This could be cleaner" is not an',
  );
  L.push("opportunity. A maintainer must be able to run one command and see the signal you describe.");
  if (ctx.digest?.commands.test || ctx.digest?.commands.lint) {
    L.push("");
    L.push(
      "Prefer the project's own detected commands above over a tool the project does not use — a" +
        " criterion phrased around a command that does not exist is unverifiable and will be" +
        " rejected downstream.",
    );
  }

  L.push("");
  L.push("# Contribution types allowed for this repo");
  L.push(guidance);

  L.push("");
  L.push("# Scope");
  L.push("- Keep each opportunity tightly scoped — a change a maintainer could review in minutes.");
  L.push(`- Return at most ${max} opportunities, best-first (most defensible first).`);
  L.push("- Reference the exact files/paths involved in the description so the criterion is checkable.");
  if (ctx.knownOpportunities?.length) {
    L.push("- These are ALREADY recorded for this repo. Do not return them again:");
    for (const t of ctx.knownOpportunities.slice(0, 25)) L.push(`  · ${t}`);
  }

  L.push("");
  L.push("# Output contract");
  L.push("Respond with ONLY a JSON object in exactly this shape (no prose, no markdown fences):");
  L.push("{");
  L.push('  "opportunities": [');
  L.push("    {");
  L.push(`      "type": "${enabled[0] ?? "bug_fix"}",`);
  L.push('      "title": "short imperative summary",');
  L.push(
    '      "description": "what the issue is and which files/paths it touches (2-5 sentences)",',
  );
  L.push(
    '      "successCriterion": "the exact objective signal + how to verify it, e.g. \'test tests/parser_test.js \\"handles empty input\\" fails on main; add it and the fix makes it pass\' or \'npm run lint flags no-unused-vars in src/foo.ts:42\'",',
  );
  L.push('      "target": { "kind": "issue" | "pr" | "none", "ref": "optional #123 or PR URL" }');
  L.push("    }");
  L.push("  ]");
  L.push("}");
  L.push(
    `"type" must be one of: ${enabled.join(", ")}. If you find nothing that meets the hard rule,`,
  );
  L.push('return {"opportunities": []}.');
  return L.join("\n");
}

/**
 * The orientation block, cheapest signal first.
 *
 * Ordering is deliberate: an elected finding's own entry paths beat the repo-wide entry points,
 * which beat a churn ranking, because each is a narrower and more recent statement of intent. All
 * three are already paid for, which is what makes this the best cost lever available to the tier.
 */
function whereToLook(ctx: AnalyzePromptContext): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (path: string, why: string): void => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    out.push(`${path} — ${why}`);
  };
  for (const p of ctx.finding?.entryPaths ?? []) add(p, "named by the elected finding");
  for (const p of ctx.entryPoints ?? []) add(p, "flagged during qualification");
  for (const p of (ctx.digest?.churn ?? []).slice(0, 5)) add(p, "most recent churn");
  for (const f of ctx.digest?.debt.topFiles.slice(0, 3) ?? []) {
    add(f.path, `${f.count} TODO/FIXME markers`);
  }
  return out.slice(0, 12);
}
