/**
 * Prompt construction for Tier 2 — the cheap toolless scan.
 *
 * WHAT MAKES THIS DIFFERENT FROM `./prompt.ts`. The deep-analyze prompt asks for criterion-gated
 * WORK ITEMS: every entry must already fail a command today. That rule is correct for generating a
 * pull request and structurally wrong for answering the operator's actual question, "what are the
 * biggest things to improve?" — a repo's biggest problem is rarely something with a failing test
 * sitting ready. So this tier asks for an ASSESSMENT instead, ranked by impact/effort/confidence,
 * and it is explicitly allowed to name things that have no failing command yet.
 *
 * That is only safe because of the gate downstream: a scan finding lands in `scan_findings`, which
 * is a different table from `opportunities` precisely so it cannot be generated from. It becomes
 * generate-eligible only after (a) a human ELECTS it and (b) the deep tier confirms it against
 * source and produces the objective success criterion `coerceDraft` demands. Money follows
 * attention; the assessment layer is where attention is cheap.
 *
 * COST SHAPE. The entire input is the Tier-0 digest — no clone, no tools, no repository bytes the
 * digest did not already summarise. Measured on rclone/rclone: digest 4,337 chars, whole prompt
 * ~5.5k chars ≈ 1.5k tokens, against the ~26k-token default system prompt this tier replaces and
 * the $4.31 agentic run it replaces. Everything appended here is therefore weighed against that
 * budget: nothing goes in the prompt that the model cannot act on.
 */

import type { Brief } from "../config/brief.js";
import type { ContributionType, Repo } from "../types.js";
import { renderDigest, type RepoDigestFull } from "../digest/index.js";

/** Context that keeps a re-scan from re-proposing what the operator has already seen. */
export interface ScanPromptContext {
  /** Headlines already in `scan_findings` for this repo, whatever their status. */
  knownFindings?: readonly string[];
  /** Titles already in `opportunities` — work already identified and possibly already done. */
  knownOpportunities?: readonly string[];
  /** Upper bound on findings requested. Defaults to the module's own cap. */
  maxFindings?: number;
}

/** Ceiling on how many findings one scan may return. */
export const DEFAULT_MAX_FINDINGS = 8;

/**
 * The `--json-schema` contract for the scan tier.
 *
 * Passing this makes the CLI validate the model's output before we ever see it, which is strictly
 * better than the tolerant `extractJson` brace-matching this project has relied on so far.
 * `extractJson` still runs afterwards — the schema constrains the *shape*, not the framing, and a
 * belt-and-braces parse costs nothing.
 *
 * Kept small on purpose: it travels in argv, and argv on Windows is capped at 32,767 characters
 * for the whole command line.
 */
export const SCAN_JSON_SCHEMA = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          headline: { type: "string" },
          area: { type: "string" },
          rationale: { type: "string" },
          impact: { type: "integer", minimum: 1, maximum: 5 },
          effort: { type: "integer", minimum: 1, maximum: 5 },
          confidence: { type: "integer", minimum: 1, maximum: 5 },
          suggestedType: { type: "string" },
          entryPaths: { type: "array", items: { type: "string" } },
          verifyHint: { type: "string" },
        },
        required: ["headline", "rationale", "impact", "effort", "confidence"],
      },
    },
  },
  required: ["findings"],
} as const;

/**
 * Build the Tier-2 scan prompt from a digest.
 *
 * The repo facts block is re-stated from the DB rather than trusted from the model's memory, in
 * keeping with the project's rule that GitHub facts are authoritative and model output is never
 * treated as fact.
 */
export function buildScanPrompt(
  repo: Repo,
  digest: RepoDigestFull,
  brief: Brief,
  ctx: ScanPromptContext = {},
): string {
  const max = ctx.maxFindings ?? DEFAULT_MAX_FINDINGS;
  const types = brief.contributionTypesEnabled.join(", ");
  const L: string[] = [];

  L.push(
    `Assess the repository ${repo.fullName} and rank the biggest things an outside contributor could improve.`,
  );
  L.push("");
  L.push("## Facts from the GitHub API (authoritative — do not contradict these)");
  L.push(factsLine(repo));
  L.push("");
  L.push(renderDigest(digest));

  if (ctx.knownFindings?.length) {
    L.push("");
    L.push("## Already assessed on a previous scan — do NOT repeat these");
    for (const h of ctx.knownFindings.slice(0, 25)) L.push(`- ${h}`);
  }
  if (ctx.knownOpportunities?.length) {
    L.push("");
    L.push("## Already identified as concrete work — do NOT repeat these");
    for (const t of ctx.knownOpportunities.slice(0, 25)) L.push(`- ${t}`);
  }

  L.push("");
  L.push("## What to return");
  L.push(
    `At most ${max} findings, best first. This is an ASSESSMENT, not a work order: a finding does`,
  );
  L.push(
    "NOT need a failing test today. A human reviews this list and elects which ones are worth",
  );
  L.push("verifying against source, so surfacing a real-but-unproven problem is useful and cheap,");
  L.push("while padding the list with generic advice wastes the one thing this stage is for.");
  L.push("");
  L.push("Score each finding 1-5:");
  L.push("- impact: how much a maintainer would care. 5 = they would thank you for the PR.");
  L.push("- effort: how much work it is. 1 = under an hour, 5 = a project.");
  L.push(
    "- confidence: how sure you are it is REAL given only this digest. Be honest — you cannot see",
  );
  L.push("  the source. A finding you inferred from a directory name is a 2, not a 4.");
  L.push("");
  L.push("Rules:");
  L.push(
    `- \`suggestedType\` must be one of: ${types} — or omitted if none fits. It is a hint, not a promise.`,
  );
  L.push(
    "- `entryPaths` must be paths that appear in this digest. Do not invent a path you have not seen.",
  );
  L.push(
    "- `verifyHint` is the single command or check that would confirm the finding. Prefer the",
  );
  L.push("  project's own detected commands over a tool the project does not use.");
  L.push(
    "- Nothing generic. 'Add more tests' and 'improve documentation' apply to every repository and",
  );
  L.push("  are worth nothing here. Anchor every finding to something in the digest.");
  L.push(
    "- Returning 2 sharp findings beats returning 8 padded ones. An empty list is a valid answer.",
  );
  L.push("");
  L.push("Respond with ONLY this JSON object (no prose, no markdown fences):");
  L.push('{"findings":[{');
  L.push('  "headline": "one imperative line, under 80 chars",');
  L.push('  "area": "subsystem or directory, e.g. backend/s3",');
  L.push('  "rationale": "why this matters and what in the digest points at it (2-4 sentences)",');
  L.push('  "impact": 1, "effort": 1, "confidence": 1,');
  L.push(`  "suggestedType": "${brief.contributionTypesEnabled[0] ?? "lint_test_docs"}",`);
  L.push('  "entryPaths": ["path/from/the/digest"],');
  L.push('  "verifyHint": "the command or check that would confirm it"');
  L.push("}]}");
  return L.join("\n");
}

/** One dense line of GitHub facts — the same signals qualification already paid to collect. */
function factsLine(repo: Repo): string {
  const h = repo.health;
  const bits: string[] = [
    `stars ${repo.stars}`,
    `language ${repo.primaryLanguage ?? "unknown"}`,
  ];
  if (h.openIssues != null) bits.push(`open issues ${h.openIssues}`);
  if (h.mergedPrsLast90d != null) bits.push(`PRs merged/90d ${h.mergedPrsLast90d}`);
  if (h.rejectedPrsLast90d != null) bits.push(`PRs closed unmerged/90d ${h.rejectedPrsLast90d}`);
  if (h.contributorCount != null) bits.push(`contributors ${h.contributorCount}`);
  if (h.hasContributingGuide != null) bits.push(`CONTRIBUTING ${h.hasContributingGuide}`);
  if (h.hasCi != null) bits.push(`CI ${h.hasCi}`);
  if (h.lastPushedAt) bits.push(`last push ${h.lastPushedAt.slice(0, 10)}`);
  return bits.join(" · ");
}

/** Exposed so `sanitizeFindings` and the deep tier agree on what a valid type string is. */
export function isContributionType(v: unknown, all: readonly ContributionType[]): boolean {
  return typeof v === "string" && (all as readonly string[]).includes(v);
}
