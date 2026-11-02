/**
 * Tier 2 — the cheap scan. ONE toolless Claude call over a Tier-0 digest, ~$0.01-0.02 per repo.
 *
 * THE TIER BOUNDARY, STATED ONCE (PLAN §4, and the reason this file exists):
 *
 *   Tier 0  digest        deterministic, $0.00           AUTOMATIC
 *   Tier 2  scan          1 toolless haiku call, ~$0.02  AUTOMATIC
 *   ────────────────────── human ELECTS a finding ──────────────────────
 *   Tier 3  deep verify   agentic sonnet, up to $0.75    REQUIRES A HUMAN
 *   Tier 3  generate      agentic sonnet, up to $1.50    REQUIRES A HUMAN (elect + repo approval)
 *
 * Everything above the line is cheap enough to run over the whole qualified pool unattended.
 * Everything below it costs real money per item and therefore sits behind a click. That line is
 * enforced in `Orchestrator.deepVerifyFinding` (it refuses a finding that is not `elected`) and in
 * `assertElectionGate` for generate — not here, because a prompt cannot enforce anything.
 *
 * WHAT THIS TIER IS NOT. It does not produce opportunities. Its output is an *assessment* and it
 * lands in `scan_findings`, a table the generate stage cannot read. The anti-slop rule — no
 * objective success criterion, no code — is untouched: the criterion is produced by the deep tier
 * confirming an elected finding against real source, and `coerceDraft` still throws out anything
 * that arrives without one.
 *
 * The Real+Stub pair follows the project convention: both implementations share `sanitizeFindings`,
 * so the stub cannot prove a path the real one does not take.
 */

import { tmpdir } from "node:os";
import { claudeSpecDefaults, type Brief } from "../config/brief.js";
import type { ContributionType, Repo, ScanFindingDraft } from "../types.js";
import { CONTRIBUTION_TYPES } from "../types.js";
import { ClaudeRunError, extractJson, type ClaudeUsage } from "../claude/index.js";
import { runStageClaude } from "../jobs/claude.js";
import { detachedContext, type StageContext } from "../jobs/types.js";
import type { RepoDigestFull } from "../digest/index.js";
import {
  buildScanPrompt,
  DEFAULT_MAX_FINDINGS,
  SCAN_JSON_SCHEMA,
  type ScanPromptContext,
} from "./scanPrompt.js";

export {
  buildScanPrompt,
  DEFAULT_MAX_FINDINGS,
  SCAN_JSON_SCHEMA,
  type ScanPromptContext,
} from "./scanPrompt.js";

/** What one scan produced, plus what it cost. Usage is `Partial` so an abort still reports spend. */
export interface ScanResult {
  findings: ScanFindingDraft[];
  usage: Partial<ClaudeUsage>;
  /** The prompt's size, for the cost-transparency surfaces. Free to compute, never estimated late. */
  promptChars: number;
}

/** Per-call knobs supplied by the orchestrator. */
export interface ScanOptions extends ScanPromptContext {
  ctx?: StageContext;
  /** Lowered `--max-budget-usd` when the cumulative cap leaves less headroom than the tier. */
  maxBudgetUsd?: number;
}

export interface Scanner {
  /**
   * Assess one repo from its digest. MUST NOT read the clone: the whole cost argument for this
   * tier is that the digest is the only input.
   */
  scan(
    repo: Repo,
    digest: RepoDigestFull,
    brief: Brief,
    opts?: ScanOptions,
  ): Promise<ScanResult>;
}

/**
 * The real scanner: one `--tools "" --system-prompt <~250 tok> --safe-mode` haiku call.
 *
 * No `cwd`, no `--add-dir`, no tools — deliberately, and it is worth being explicit about why. The
 * $4.31 baseline run was expensive because context acquisition was delegated to agentic tool use
 * inside a 61 MB clone. Handing this tier a cwd would let a future edit quietly re-open that door.
 */
export class ClaudeScanner implements Scanner {
  async scan(
    repo: Repo,
    digest: RepoDigestFull,
    brief: Brief,
    opts: ScanOptions = {},
  ): Promise<ScanResult> {
    const ctx = opts.ctx ?? detachedContext({ mode: "live" });
    const prompt = buildScanPrompt(repo, digest, brief, opts);
    ctx.phase("scan", `assessing ${repo.fullName} from its digest…`);
    ctx.log(`scan prompt: ${prompt.length} chars (digest hash ${digest.hash})`);

    const { text, usage } = await runStageClaude(
      prompt,
      {
        // See src/research/index.ts for why these are spread here.
        ...claudeSpecDefaults(brief, "scan"),
        tier: "scan",
        maxBudgetUsd: opts.maxBudgetUsd,
        // OUTSIDE ANY REPOSITORY, matching the qualify tier (src/research/index.ts). An omitted
        // `cwd` makes the child inherit the parent's, which for `gfh serve` or `gfh` on the
        // terminal is git-fos-helper's own checkout — so a call about a third-party repo would
        // sit in this project's context. Today the practical leak is nil (tools are disabled,
        // --safe-mode drops CLAUDE.md/skills/hooks, --setting-sources "" blocks .claude/), which
        // is exactly why it is worth pinning now: the moment this tier is given one tool, or a
        // future CLI reads anything from cwd despite --safe-mode, it starts paying for this
        // project's context on every repo of a 24-repo sweep.
        cwd: tmpdir(),
        // Structured output at the CLI boundary. The prompt still describes the shape, so a build
        // of the CLI that ignores the flag degrades to the tolerant parse rather than failing.
        jsonSchema: SCAN_JSON_SCHEMA,
      },
      ctx,
    );

    let value: { findings?: unknown };
    try {
      value = extractJson<{ findings?: unknown }>(text);
    } catch (err) {
      // Wrapped so the usage survives: a bare Error yields nothing to `usageFromError`, and the
      // run would be recorded at $0.00 despite having spent real money. Cheap tier, same rule.
      throw new ClaudeRunError(
        `scan returned unparseable JSON: ${(err as Error).message}`,
        usage,
        text,
        "parse",
      );
    }
    return {
      findings: sanitizeFindings(value.findings, opts.maxFindings ?? DEFAULT_MAX_FINDINGS),
      usage,
      promptChars: prompt.length,
    };
  }
}

/**
 * Offline fixture — exercises digest → scan → sanitize → `scan_findings` → elect for $0.00.
 *
 * The fixture is derived from the digest it is given rather than hardcoded, so a stub scan of a
 * real clone still produces plausible paths and the whole elect/deep-verify path can be walked
 * without a network or a token.
 */
export class StubScanner implements Scanner {
  async scan(
    repo: Repo,
    digest: RepoDigestFull,
    brief: Brief,
    opts: ScanOptions = {},
  ): Promise<ScanResult> {
    const ctx = opts.ctx ?? detachedContext({ mode: "stub" });
    ctx.phase("scan", "running the offline scan fixture…");
    const prompt = buildScanPrompt(repo, digest, brief, opts);
    const hot = digest.churn[0] ?? digest.entryPoints[0] ?? "src";
    const debtFile = digest.debt.topFiles[0]?.path ?? hot;

    // The second fixture is GATED ON THE FACT IT CLAIMS. It used to be emitted unconditionally,
    // so a repo with no debt markers produced "[STUB] 0 TODO/FIXME markers concentrated in
    // README.md" with a rationale arguing from their density — observed live and persisted to
    // scan_findings. CLAUDE.md §5 requires the stub to exercise the same downstream path so it
    // proves something about the real one; a finding no real scanner could produce means the
    // sanitizer, the persistence and the elect path had only ever been exercised against an
    // internally incoherent one. Both alternatives stay derived from the digest, which is the
    // right property of the design.
    const hasDebt = digest.debt.total > 0 && digest.debt.topFiles.length > 0;
    const second = hasDebt
      ? {
          headline: `[STUB] ${digest.debt.total} TODO/FIXME markers concentrated in ${debtFile}`,
          area: debtFile,
          rationale:
            "The maintainers have written down where the work is; the densest file is a cheap, " +
            "high-signal place for an outside contributor to start.",
          impact: 3,
          effort: 2,
          confidence: 4,
          suggestedType: "lint_test_docs",
          entryPaths: [debtFile],
          verifyHint: `grep -c "TODO\\|FIXME" ${debtFile}`,
        }
      : digest.commands.test == null
        ? {
            headline: "[STUB] no test command could be detected from the manifests",
            area: digest.manifests[0] ?? "the project root",
            rationale:
              "Nothing in the manifests or CI config declares how to run the suite, so a new " +
              "contributor cannot verify their own change. Documenting the command is the " +
              "cheapest possible unblock.",
            impact: 3,
            effort: 1,
            confidence: 4,
            suggestedType: "lint_test_docs",
            entryPaths: [digest.manifests[0] ?? "README.md"],
            verifyHint: "the documented command runs green from a clean checkout",
          }
        : {
            headline: `[STUB] ${digest.largestFiles[0] ?? hot} is the largest tracked file`,
            area: digest.largestFiles[0] ?? hot,
            rationale:
              "The single largest tracked file is where comprehension cost concentrates, and it " +
              "is a cheap place to look for a self-contained improvement.",
            impact: 2,
            effort: 2,
            confidence: 3,
            suggestedType: "lint_test_docs",
            entryPaths: [digest.largestFiles[0] ?? hot],
            verifyHint: digest.commands.test ?? "the project's own test command",
          };

    const raw = [
      {
        headline: `[STUB] ${hot} changes constantly and has no dedicated test`,
        area: hot,
        rationale:
          `${hot} is the most-changed path in the last ${digest.activity.windowDays} days ` +
          `(${digest.churnCounts[hot] ?? 0} commits) and the digest shows no matching test file. ` +
          `Churn without tests is where regressions come from.`,
        impact: 4,
        effort: 2,
        confidence: 3,
        suggestedType: "lint_test_docs",
        entryPaths: [hot],
        verifyHint: digest.commands.test ?? "the project's own test command",
      },
      second,
    ];
    return {
      findings: sanitizeFindings(raw, opts.maxFindings ?? DEFAULT_MAX_FINDINGS),
      usage: { costUsd: 0, model: "(stub)" },
      promptChars: prompt.length,
    };
  }
}

// ---------------------------------------------------------------------------
// Sanitize. The assessment gate — deliberately weaker than the anti-slop gate.
// ---------------------------------------------------------------------------

/** Longest headline kept. Also the `scan_findings` uniqueness key, so it must stay tight. */
const MAX_HEADLINE_CHARS = 120;
const MAX_RATIONALE_CHARS = 900;
const MAX_ENTRY_PATHS = 6;

/**
 * Validate raw scan output into persistable drafts.
 *
 * This is NOT the anti-slop gate and must not be mistaken for it. It enforces only that a finding
 * is *well-formed* — a headline, a rationale, three scores in range — because a finding is an
 * assessment and an assessment without a failing command is exactly what this tier is for. The
 * hard rule (an objective, machine-checkable success criterion) lives in `coerceDraft`, one tier
 * down, on the path that actually produces code.
 *
 * `suggestedType` is kept whenever it names a real contribution type, even one the brief has
 * disabled: it is a hint on an assessment, and filtering by the brief is the job of `sanitize` in
 * ./index.ts, at promotion time, where dropping something actually prevents work.
 */
export function sanitizeFindings(raw: unknown, max: number): ScanFindingDraft[] {
  if (!Array.isArray(raw)) return [];
  const out: ScanFindingDraft[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    const draft = coerceFinding(item);
    if (!draft) continue;
    const key = draft.headline.toLowerCase();
    if (seen.has(key)) continue; // upsertFinding is keyed on (repo, headline); dedupe before SQL
    seen.add(key);
    out.push(draft);
    if (out.length >= max) break;
  }
  return out;
}

/** One raw entry → a draft, or null if it is not well-formed. */
function coerceFinding(item: unknown): ScanFindingDraft | null {
  if (!item || typeof item !== "object") return null;
  const o = item as Record<string, unknown>;

  const headline = str(o.headline).slice(0, MAX_HEADLINE_CHARS);
  const rationale = str(o.rationale).slice(0, MAX_RATIONALE_CHARS);
  if (!headline || !rationale) return null;

  const impact = score(o.impact);
  const effort = score(o.effort);
  const confidence = score(o.confidence);
  // A missing score is not clamped to a default: "how big is this?" is the entire value of the
  // tier, and silently scoring an unscored finding 3/3/3 would put noise at the top of the list.
  if (impact == null || effort == null || confidence == null) return null;

  const suggested = str(o.suggestedType) as ContributionType;
  return {
    headline,
    rationale,
    impact,
    effort,
    confidence,
    area: str(o.area).slice(0, 120) || null,
    suggestedType: CONTRIBUTION_TYPES.includes(suggested) ? suggested : null,
    entryPaths: paths(o.entryPaths),
    verifyHint: str(o.verifyHint).slice(0, 300) || null,
  };
}

/** 1-5, integer, clamped. Anything non-numeric is a missing score, not a zero. */
function score(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.min(5, Math.max(1, Math.round(n)));
}

function paths(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((p) => str(p))
    .filter(Boolean)
    .slice(0, MAX_ENTRY_PATHS);
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
