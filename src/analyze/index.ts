/**
 * Analyze stage — Tier 3 deep verify, and the anti-slop gate.
 *
 * Per repo (or per elected finding): clone it, run `claude -p` with read-only tools inside the
 * clone to surface concrete contribution opportunities, and keep only those carrying an OBJECTIVE
 * success criterion — a failing test, a lint error, a reproducible bug. Research picks welcoming
 * repos; the cheap scan tier says what is worth looking at; this stage proves it.
 *
 * WHERE THIS SITS IN THE FUNNEL (PLAN §4). Tier 0 (digest) and Tier 2 (scan) are cheap and run
 * automatically. This tier is neither: it is agentic sonnet inside a stranger's repository with a
 * per-call ceiling measured in dollars, so when it is driven by a scan finding it runs ONLY on a
 * finding a human elected. `Orchestrator.deepVerifyFinding` enforces that; nothing in this file
 * can, and pretending otherwise in a comment would be worse than useless.
 *
 * The digest is what makes this tier affordable. It arrives pre-computed via `AnalyzeOptions`, so
 * the model starts knowing the languages, the test command, the churn and the entry points instead
 * of paying for a dozen agentic turns to rediscover them inside a 61 MB clone. That single change
 * is the direct answer to the measured $4.31 / 9m28s / four-micro-nits baseline.
 *
 * Two implementations behind one interface (mirrors src/research and src/analyze/scan.ts):
 *   - ClaudeAnalyzer: clones + runs the headless CLI with tools in the working tree.
 *   - StubAnalyzer:   deterministic fixture so the pipeline runs end-to-end offline.
 * Both share `sanitize`, so the anti-slop gate cannot be bypassed by swapping implementations.
 */

import { claudeSpecDefaults, type Brief } from "../config/brief.js";
import type { ContributionType, OpportunityDraft, Repo, ScanFinding } from "../types.js";
import { CONTRIBUTION_TYPES } from "../types.js";
import { ClaudeRunError, extractJson, type ClaudeUsage } from "../claude/index.js";
import { runStageClaude } from "../jobs/claude.js";
import { detachedContext, type StageContext } from "../jobs/types.js";
import type { RepoDigestFull } from "../digest/index.js";
import { cloneRepo } from "./clone.js";
import { buildAnalyzePrompt } from "./prompt.js";

export { buildAnalyzePrompt, type AnalyzePromptContext } from "./prompt.js";
export {
  ClaudeScanner,
  StubScanner,
  sanitizeFindings,
  buildScanPrompt,
  DEFAULT_MAX_FINDINGS,
  SCAN_JSON_SCHEMA,
  type Scanner,
  type ScanResult,
  type ScanOptions,
  type ScanPromptContext,
} from "./scan.js";

/**
 * Usage surfaced from the underlying Claude call, for cost accounting + budget guards.
 *
 * An alias of `Partial<ClaudeUsage>` so nothing is dropped in transit: cache tokens (which
 * dominate an agentic run — ignoring them is why a $4.31 run recorded `tokens_in = 9`), the
 * provider that proves G7 held, and the session id that makes a resume possible.
 */
export type AnalyzeUsage = Partial<ClaudeUsage>;

export interface AnalyzeResult {
  drafts: OpportunityDraft[];
  usage: AnalyzeUsage;
  /** Prompt size in characters — free to measure, and the only honest input-cost signal we have. */
  promptChars: number;
}

/** Per-call knobs supplied by the orchestrator (cancellation, progress, the budget ceiling). */
export interface AnalyzeOptions {
  ctx?: StageContext;
  /** Lowered `--max-budget-usd` when the cumulative cap leaves less headroom than the tier. */
  maxBudgetUsd?: number;
  /**
   * Tier-0 digest, computed and persisted by the orchestrator. Optional so the stage still runs
   * without one — that is exactly the (much more expensive) pre-Step-9 behaviour.
   */
  digest?: RepoDigestFull | null;
  /** The elected finding this run must confirm. Set ONLY on the human-gated deep-verify path. */
  finding?: ScanFinding | null;
  /** Titles already recorded for this repo, so the model is not paid to rediscover them. */
  knownOpportunities?: readonly string[];
  /** Cap on opportunities requested. Defaults to `brief.maxOpportunitiesPerRepo`. */
  maxOpportunities?: number;
}

export interface Analyzer {
  /** Surface opportunities for one qualified repo. Bounded by brief.maxOpportunitiesPerRepo. */
  analyze(repo: Repo, brief: Brief, opts?: AnalyzeOptions): Promise<AnalyzeResult>;
}

/**
 * The real analyzer: a clone plus one agentic `deep`-tier call — the stage that spends the most
 * money per invocation, and therefore the one whose prompt is worth the most care.
 */
export class ClaudeAnalyzer implements Analyzer {
  async analyze(repo: Repo, brief: Brief, opts: AnalyzeOptions = {}): Promise<AnalyzeResult> {
    const ctx = opts.ctx ?? detachedContext({ mode: "live" });
    ctx.phase("clone", `cloning ${repo.fullName}…`);
    // The signal matters here: a first clone of a large repo runs for minutes, and this is the
    // one long step before the only other cancellation checkpoint on the next line.
    // Idempotent — the orchestrator has usually already ensured this clone in order to digest it.
    const cwd = await cloneRepo(repo, { signal: ctx.signal });
    ctx.throwIfCancelled();

    const prompt = buildAnalyzePrompt(repo, brief, {
      maxOpportunities: opts.maxOpportunities ?? brief.maxOpportunitiesPerRepo,
      digest: opts.digest ?? null,
      finding: opts.finding ?? null,
      entryPoints: repo.entryPoints,
      knownOpportunities: opts.knownOpportunities,
    });
    ctx.phase("analyze", `analyzing ${repo.fullName}…`);
    ctx.log(
      `deep prompt: ${prompt.length} chars` +
        (opts.digest ? ` (digest ${opts.digest.hash} included)` : " (NO DIGEST — expect higher cost)") +
        (opts.finding ? ` · confirming finding #${opts.finding.id}` : ""),
    );
    // Tier "deep" replaces the old two-flag invocation (`--permission-mode bypassPermissions`
    // and a 15-minute wall clock, which was the ONLY bound on a run measured at $4.31). It
    // pins the model, restricts tools to a read-only set so "do not modify any files" is a
    // flag rather than a request, and carries a real per-call ceiling.
    //   untrustedCwd: the clone is a third party's repository — `--setting-sources ""` stops
    //   its .claude/ directory from injecting settings, hooks or MCP servers into our run.
    const { text, usage } = await runStageClaude(
      prompt,
      {
        // See src/research/index.ts for why these are spread here — the brief's models/binPath
        // keys reached no spawn site until now.
        ...claudeSpecDefaults(brief, "deep"),
        tier: "deep",
        cwd,
        addDirs: [cwd],
        untrustedCwd: true,
        maxBudgetUsd: opts.maxBudgetUsd,
      },
      ctx,
    );
    // Wrapped in a ClaudeRunError carrying the usage. `extractJson` throws a bare Error, and a
    // bare Error yields nothing to `usageFromError`, so `logClaudeRun` wrote cost_usd = null and
    // `completeRun`'s COALESCE left the started row's NULL in place: a deep run that succeeded,
    // cost real money and merely wrapped its answer badly was recorded as $0.00 — and the budget
    // gate then under-counted on the next call. This is the exact defect this layer exists to fix.
    let value: { opportunities?: unknown };
    try {
      value = extractJson<{ opportunities?: unknown }>(text);
    } catch (err) {
      throw new ClaudeRunError(
        `analyze returned unparseable JSON: ${(err as Error).message}`,
        usage,
        text,
        "parse",
      );
    }
    return {
      drafts: sanitize(value.opportunities, brief, opts.maxOpportunities),
      usage,
      promptChars: prompt.length,
    };
  }
}

/** Offline fixture — exercises the full analyze → persist → UI path without spend. */
export class StubAnalyzer implements Analyzer {
  async analyze(repo: Repo, brief: Brief, opts: AnalyzeOptions = {}): Promise<AnalyzeResult> {
    const ctx = opts.ctx ?? detachedContext({ mode: "stub" });
    ctx.phase("analyze", "running the offline analyze fixture…");
    // Built, but not spent on: proves the digest/finding threading compiles and is measurable on
    // the free path, which is where the prompt-size numbers in the cost report come from.
    const prompt = buildAnalyzePrompt(repo, brief, {
      maxOpportunities: opts.maxOpportunities ?? brief.maxOpportunitiesPerRepo,
      digest: opts.digest ?? null,
      finding: opts.finding ?? null,
      entryPoints: repo.entryPoints,
      knownOpportunities: opts.knownOpportunities,
    });
    const raw = [
      {
        type: "bug_fix",
        title: "[STUB] Parser drops trailing whitespace on multiline input",
        description:
          "src/parser.ts trims each line before joining, silently discarding significant trailing whitespace in fenced blocks.",
        successCriterion:
          "Add test 'parser preserves trailing whitespace in fenced blocks' — fails on main, passes after fix.",
        target: { kind: "none" },
      },
      {
        type: "lint_test_docs",
        title: "[STUB] Missing test for empty-config default path",
        description:
          "config.ts has an untested default branch when the config file is absent.",
        successCriterion: "npm test shows the default-path branch uncovered; new test exercises it.",
        target: { kind: "none" },
      },
    ];
    return {
      drafts: sanitize(raw, brief, opts.maxOpportunities),
      usage: { costUsd: 0, model: "(stub)" },
      promptChars: prompt.length,
    };
  }
}

// ---------------------------------------------------------------------------
// Sanitize: enforce the anti-slop invariants regardless of which analyzer ran.
// ---------------------------------------------------------------------------

function sanitize(raw: unknown, brief: Brief, max?: number): OpportunityDraft[] {
  if (!Array.isArray(raw)) return [];
  const enabled = new Set(brief.contributionTypesEnabled);
  const limit = Math.max(1, Math.min(max ?? brief.maxOpportunitiesPerRepo, brief.maxOpportunitiesPerRepo));
  const out: OpportunityDraft[] = [];

  for (const item of raw) {
    const draft = coerceDraft(item);
    if (!draft) continue;
    if (!enabled.has(draft.type)) continue; // respect the brief's allowed types
    out.push(draft);
    if (out.length >= limit) break;
  }
  return out;
}

/** Validate one raw entry into an OpportunityDraft, or null if it fails the hard rule. */
function coerceDraft(item: unknown): OpportunityDraft | null {
  if (!item || typeof item !== "object") return null;
  const o = item as Record<string, unknown>;

  const type = o.type as ContributionType;
  const title = str(o.title);
  const description = str(o.description);
  const successCriterion = str(o.successCriterion);

  // The gate: a real type, a title, and — non-negotiable — an objective success criterion.
  if (!CONTRIBUTION_TYPES.includes(type)) return null;
  if (!title || !description || !successCriterion) return null;

  const target = coerceTarget(o.target);
  // Per-type target assertion: a review_comment with nothing to comment ON is not actionable, and
  // it would sail through every downstream check to die at submit with no PR to attach to.
  if (type === "review_comment" && target.kind !== "pr") return null;

  return { type, title, description, successCriterion, target };
}

function coerceTarget(raw: unknown): OpportunityDraft["target"] {
  if (raw && typeof raw === "object") {
    const t = raw as Record<string, unknown>;
    const kind = t.kind;
    if (kind === "issue" || kind === "pr") {
      const ref = str(t.ref);
      return ref ? { kind, ref } : { kind: "none" };
    }
  }
  return { kind: "none" };
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
