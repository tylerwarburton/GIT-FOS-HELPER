/**
 * The qualify prompt — the one paid call in the research stage.
 *
 * This prompt was measured at **32,676 of Windows' 32,767-character `CreateProcess` limit — 99.7%
 * — at default configuration**, back when it travelled as a single argv entry. One extra
 * CONTRIBUTING.md in the next day's search results and `gfh research` would have died with a
 * synchronous `spawn ENAMETOOLONG`. Step 1 moved the prompt to `child.stdin`, which removed the
 * cliff; this file removes the *reason* the prompt was that size in the first place, because a
 * 32 KB prompt is still a 32 KB prompt whichever pipe it goes down.
 *
 * Three cuts, in order of size:
 *
 *  1. **The CONTRIBUTING excerpts are gone.** 2,000 characters per candidate — measured at
 *     21,789 of 31,502 prompt characters, **69.2% of the paid prompt** — existed to answer one
 *     boolean. `scanAiPolicy` (src/github/policy.ts) answers it deterministically for $0.00, and
 *     the prompt now carries a verdict plus, only when the verdict is "forbidden", one ≤180-char
 *     sentence of evidence. It also closes an unguarded prompt-injection surface: untrusted
 *     third-party prose was being concatenated straight into a paid prompt.
 *  2. **The candidate table is a table, not `JSON.stringify(…, null, 2)`.** Pretty-printed JSON
 *     spent roughly two-thirds of its characters on braces, quotes, repeated key names and
 *     indentation. One pipe-delimited line per repo carries the same facts.
 *  3. **The judging rubric moved to the system prompt.** The qualify tier replaces the ~26k-token
 *     default system prompt with `QUALIFY_SYSTEM_PROMPT` (~180 tokens), which already says how to
 *     judge. Repeating it here was paying twice for the same instruction. What remains is only
 *     what the system prompt cannot know: this operator's brief.
 *
 * The output contract shrank too. The model used to echo back each candidate's whole `health`
 * object so the merge step could read one field off it; every one of those characters was billed
 * as output and then discarded, because GitHub's facts are re-merged authoritatively anyway.
 */

import type { Brief } from "../config/brief.js";
import type { DiscoveredCandidate } from "../github/discover.js";
import { policyLine } from "../github/policy.js";
import { estimateTokens } from "../digest/index.js";

/** `y` / `n` / `?` — `?` is a real answer, and it is NOT the same as `n`. */
function flag(v: boolean | undefined): string {
  return v === true ? "y" : v === false ? "n" : "?";
}

/** Date only; the time of day has never changed a ranking and costs characters. */
function day(iso: string | undefined): string {
  return iso ? iso.slice(0, 10) : "?";
}

/** Keep a field from smuggling a row separator or a newline into the table. */
function cell(v: string | null | undefined): string {
  return (v ?? "?").replace(/[|\r\n]/g, " ").trim() || "?";
}

/** Column legend, emitted once instead of a repeated JSON key per candidate per field. */
const TABLE_HEADER =
  "repo | stars | language | lastPush | openIssues | contributing | prTemplate | ci | aiPolicy";

/**
 * One candidate, one line.
 *
 * Exported because the prompt-size measurement in the report is only meaningful if the thing
 * being measured is the thing that ships.
 */
export function candidateRow(c: DiscoveredCandidate): string {
  const h = c.candidate.health ?? {};
  return [
    c.candidate.fullName,
    c.candidate.stars,
    cell(c.candidate.primaryLanguage),
    day(h.lastPushedAt),
    h.openIssues ?? "?",
    flag(h.hasContributingGuide),
    flag(h.hasPrTemplate),
    flag(h.hasCi),
    c.aiPolicy.verdict,
  ].join(" | ");
}

/**
 * Build the qualify prompt.
 *
 * Discovery already pulled every fact here from the GitHub API and every AI-policy verdict from a
 * regex. The model's job is judgment and ranking — nothing in this prompt asks it to establish a
 * fact, and `ClaudeResearchAgent` discards any repository it names that discovery did not find.
 *
 * @param shortlistSize how many rows to ask for. Separate from the pool size on purpose: pool
 *        width is free breadth, shortlist width is what we pay output tokens for.
 */
export function buildQualifyPrompt(
  brief: Brief,
  candidates: DiscoveredCandidate[],
  shortlistSize: number = brief.maxReposPerRun,
): string {
  const rows = candidates.map(candidateRow).join("\n");

  // Evidence is emitted ONLY for candidates whose policy is not a plain "allowed", and only as
  // the one sentence the regex matched. This is the entire remnant of a 2,000-char-per-repo
  // excerpt, and it is why the prompt no longer scales with the size of other people's docs.
  const evidence = candidates
    .filter((c) => c.aiPolicy.verdict !== "allowed" && c.aiPolicy.quote)
    .map((c) => `- ${c.candidate.fullName}: ${policyLine(c.aiPolicy)}`)
    .join("\n");

  return `Rank these GitHub repositories as targets for a well-crafted external contribution.
Only rank repositories from the table; never introduce one that is not listed.

# Brief
- Preferred languages: ${brief.targetLanguages.join(", ") || "any"}
- Preferred domains: ${brief.targetDomains.join(", ") || "any"}
- Contribution types we will attempt: ${brief.contributionTypesEnabled.join(", ")}
- Return at most ${shortlistSize} repositories, best-first. Fewer is fine; do not pad.

# Candidates
Columns: ${TABLE_HEADER}
Values: y = yes, n = no, ? = unknown (a fact we could not read — do NOT treat it as "no").
aiPolicy is a deterministic scan of the project's CONTRIBUTING file, not your judgment.
${rows}
${evidence ? `\n# AI-policy evidence\n${evidence}\n` : ""}
# Drop, do not rank
- documentation-only mirrors, awesome-lists, course/book repos — code contributions do not apply
- anything that looks abandoned or hostile to outside contributors
${brief.excludeIfForbidsAi ? "- anything whose aiPolicy is \"forbidden\"\n" : ""}
# Output
JSON only, no prose and no code fences:
{"shortlist":[{"fullName":"owner/name","score":0,"rationale":"1-2 sentences","entryPoints":["subsystem or issue area worth investigating"]}]}
score is 0-100 overall suitability. Use the exact fullName from the table.`;
}

/**
 * The structured-output schema for `--json-schema`.
 *
 * Wired but OFF by default — see `ResearchOptions.useJsonSchema`. `--json-schema` exists on CLI
 * 2.1.218 and would retire the brace-counting extractor, but changing what a *paid* call returns
 * cannot be validated without spending money, and no live qualify call has ever been made from
 * the finished code. The schema ships so that turning it on is a flag, not a rewrite.
 */
export const QUALIFY_JSON_SCHEMA: object = {
  type: "object",
  additionalProperties: false,
  required: ["shortlist"],
  properties: {
    shortlist: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["fullName", "score", "rationale"],
        properties: {
          fullName: { type: "string" },
          score: { type: "integer", minimum: 0, maximum: 100 },
          rationale: { type: "string" },
          entryPoints: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

/**
 * What one qualify call is about to cost, computed for $0.00.
 *
 * `~4 chars/token` is the usual English approximation and is good enough for a pre-commitment
 * estimate; the authoritative figure still comes from the run envelope. This exists so
 * `gfh research --dry-run` and `POST /api/discover/preview` can put a number in front of the
 * operator *before* the spend, which is what makes the word "easily" in G1 true.
 */
export function estimateQualifyPrompt(prompt: string): {
  chars: number;
  approxInputTokens: number;
  /** Share of Windows' 32,767-char argv limit. Historical: the prompt now travels on stdin. */
  argvLimitPct: number;
} {
  const chars = prompt.length;
  return {
    chars,
    // The shared divisor, not a local one: see CHARS_PER_TOKEN in src/digest/index.ts for why
    // this surface and the digest/scan surface must not price the same prompt differently.
    approxInputTokens: estimateTokens(chars),
    argvLimitPct: Math.round((chars / 32_767) * 1000) / 10,
  };
}
