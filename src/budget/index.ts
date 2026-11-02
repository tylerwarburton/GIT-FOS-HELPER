/**
 * Cost gates and honest cost recording.
 *
 * Two separate jobs live here because they are two halves of the same failure.
 *
 * THE GATE. Spend used to be checked in exactly one place — a cumulative pre-flight in
 * `analyzeRepo` — which meant a run starting at $24.99 of a $25 cap finished at ~$29, and
 * `runResearch` never checked at all. `BudgetEngine.assert()` is the pre-flight for every stage,
 * and `ceilingFor()` turns "how much is left" into the per-call `--max-budget-usd` value, so the
 * cap bounds the run in progress rather than only the decision to start one.
 *
 * THE LEDGER. Failed and timed-out runs used to log $0.00 — which is precisely backwards, since
 * the most expensive runs in this system are the ones that die at the wall clock after fifteen
 * minutes of agentic tool use. Every `ClaudeRunError` now carries `.usage`, and `logClaudeRun`
 * pulls it on the failure path. A "started" row is written before the spawn, so a process killed
 * mid-run still leaves a trace instead of vanishing.
 *
 * Note on limits: all four layers — `brief.budgets.{totalUsd,dailyUsd,perStageUsd,perCallUsd}` —
 * are now read from the brief and wired in `budgetFromBrief`. The legacy top-level
 * `maxSpendTotalUsd` is still honoured as the total layer when `budgets.totalUsd` is absent, so
 * an existing config keeps working unchanged.
 */

import { PROFILES, type ClaudeUsage, type Tier } from "../claude/index.js";
import type { Brief } from "../config/brief.js";
import type { Store } from "../store/index.js";
import type { PipelineStage, RunMode } from "../types.js";

/** Raised when a stage would exceed a configured spend cap. Actionable by design. */
export class BudgetError extends Error {
  constructor(
    readonly spentUsd: number,
    readonly capUsd: number,
    /** Which layer tripped: "total", "daily", or a stage name. */
    readonly layer: string = "total",
  ) {
    super(
      `spend cap reached (${layer}): $${spentUsd.toFixed(4)} of $${capUsd.toFixed(2)} used. ` +
        `Raise the ${layer === "total" ? "maxSpendTotalUsd" : layer} budget in the brief to continue.`,
    );
    this.name = "BudgetError";
  }
}

/** The four enforcement layers. `null` means "no cap at this layer". */
export interface BudgetLimits {
  /** Cumulative spend across all runs, ever. */
  totalUsd: number | null;
  /** Spend since the start of the current UTC day. */
  dailyUsd: number | null;
  /** Cumulative spend per pipeline stage. */
  perStageUsd: Partial<Record<PipelineStage, number>>;
  /** Per-call ceiling; clamped down against the tier profile, never up. */
  perCallUsd: Partial<Record<Tier, number>>;
}

/** Start of the current UTC day, ISO — the `dailyUsd` layer's lower bound. */
export function startOfUtcDay(at: Date = new Date()): string {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())).toISOString();
}

/**
 * Pre-flight gates plus the per-call ceiling.
 *
 * Every method is a cheap SQL aggregate against `runs`, which is the single source of truth for
 * money. Nothing here caches: a cap must reflect spend that another process (a CLI worker, a
 * second browser tab) committed thirty seconds ago.
 */
export class BudgetEngine {
  constructor(
    private readonly store: Store,
    readonly limits: BudgetLimits,
  ) {}

  /**
   * Throw a BudgetError if starting a call on `tier` would breach any configured layer.
   *
   * @param tier  The invocation profile about to run.
   * @param o.stage        Pipeline stage, for the per-stage layer. REQUIRED: it used to default
   *                       to the tier name through an `as unknown as` cast, but Tier and
   *                       PipelineStage are different vocabularies — "deep" is not a stage — so
   *                       `assert("deep")` looked up a perStageUsd key an operator can never
   *                       configure and the cap silently did not apply to the priciest tier.
   * @param o.runSpentUsd  Money already spent inside the *current* run, so a multi-call stage
   *                       cannot walk past the cap one cheap call at a time.
   */
  assert(tier: Tier, o: { stage: PipelineStage; runSpentUsd?: number }): void {
    const runSpent = o.runSpentUsd ?? 0;

    if (this.limits.totalUsd != null) {
      const spent = this.store.totalCostUsd() + runSpent;
      if (spent >= this.limits.totalUsd) throw new BudgetError(spent, this.limits.totalUsd, "total");
    }

    if (this.limits.dailyUsd != null) {
      const spent = this.store.spentSince(startOfUtcDay()) + runSpent;
      if (spent >= this.limits.dailyUsd) throw new BudgetError(spent, this.limits.dailyUsd, "daily");
    }

    const stageCap = this.limits.perStageUsd[o.stage];
    if (stageCap != null) {
      const spent = this.store.totalCostUsd(o.stage) + runSpent;
      if (spent >= stageCap) throw new BudgetError(spent, stageCap, o.stage);
    }
  }

  /**
   * The `--max-budget-usd` value for one call: the tier's own ceiling, lowered by whatever
   * headroom the global cap actually leaves.
   *
   * IMPORTANT: the process layer clamps `spec.maxBudgetUsd` DOWN to the tier profile and never
   * up, so this can only ever tighten a call. Raising a ceiling above a tier default requires
   * `spec.profile.maxBudgetUsd`, which is deliberately harder to do by accident.
   */
  ceilingFor(tier: Tier, runSpentUsd = 0, stage?: PipelineStage): number {
    const tierCeiling = this.limits.perCallUsd[tier] ?? PROFILES[tier].maxBudgetUsd;
    const effectiveStage = stage ?? DEFAULT_STAGE_FOR_TIER[tier];
    const remaining = this.remainingUsd(effectiveStage);
    if (remaining == null) return tierCeiling;
    return Math.min(tierCeiling, Math.max(0, remaining - runSpentUsd));
  }

  /** Headroom under the tightest configured cumulative cap, or null when uncapped. */
  remainingUsd(stage?: PipelineStage): number | null {
    const caps: number[] = [];
    if (this.limits.totalUsd != null) caps.push(this.limits.totalUsd - this.store.totalCostUsd());
    if (this.limits.dailyUsd != null) {
      caps.push(this.limits.dailyUsd - this.store.spentSince(startOfUtcDay()));
    }
    const stageCap = stage ? this.limits.perStageUsd[stage] : null;
    if (stageCap != null) caps.push(stageCap - this.store.totalCostUsd(stage));
    if (caps.length === 0) return null;
    return Math.min(...caps);
  }
}

const DEFAULT_STAGE_FOR_TIER: Readonly<Record<Tier, PipelineStage>> = {
  qualify: "qualify",
  scan: "scan",
  deep: "analyze",
  generate: "generate",
  validate: "validate",
  review: "validate",
};

/**
 * Build a BudgetEngine from the operator's brief.
 *
 * All four layers are wired. Three of them used to be hardcoded null/{} because the `budgets`
 * block did not exist in `src/config/brief.ts`, which left the cumulative `maxSpendTotalUsd` as
 * the only brake in the system — with generate priced at $1.50 a call, that is roughly a dozen
 * unattended agentic runs between "one human click" and "cap reached". `budgets.totalUsd` wins
 * over the legacy top-level key when both are set; `gfh status` and `GET /api/status` surface
 * whichever resolved, so a cap is never silently absent.
 */
export function budgetFromBrief(store: Store, brief: Brief): BudgetEngine {
  return new BudgetEngine(store, {
    totalUsd: brief.budgets.totalUsd ?? brief.maxSpendTotalUsd,
    dailyUsd: brief.budgets.dailyUsd,
    perStageUsd: brief.budgets.perStageUsd as Partial<Record<PipelineStage, number>>,
    perCallUsd: brief.budgets.perCallUsd as Partial<Record<Tier, number>>,
  });
}

// ---------------------------------------------------------------------------
// Honest cost recording
// ---------------------------------------------------------------------------

/** Everything a run row needs that is known BEFORE the call starts. */
export interface RunAttribution {
  stage: PipelineStage;
  /** Invocation profile name — `runs.tier`, which is what `costByTier` buckets on. */
  tier?: Tier | string | null;
  /** Free-text label (repo full name, "(research)"). Kept for the existing UI. */
  target: string;
  mode: RunMode;
  repoId?: number | null;
  opportunityId?: number | null;
  findingId?: number | null;
  jobId?: number | null;
  /** The `--max-budget-usd` this call was given, so an abort is explicable after the fact. */
  budgetUsd?: number | null;
}

/** How a call ended. `usage` may be partial — an aborted run still knows what it spent. */
export interface RunOutcome {
  ok: boolean;
  usage?: Partial<ClaudeUsage> | null;
  detail?: string | null;
  durationMs?: number | null;
  /** Envelope-level failure, kept distinct from `ok`: an auth failure can still exit 0. */
  isError?: boolean;
}

/**
 * Write the "started" row before a call spawns.
 *
 * Without it a process killed mid-run leaves nothing at all: no trace, no cost, no evidence that
 * money was spent. The row is deliberately `ok = 0` with a null cost until it is completed, so an
 * abandoned row reads as an interrupted run rather than a successful free one.
 */
export function startClaudeRun(store: Store, a: RunAttribution): number {
  return store.startRun({
    stage: a.stage,
    target: a.target,
    tier: a.tier ?? null,
    mode: a.mode,
    repoId: a.repoId ?? null,
    opportunityId: a.opportunityId ?? null,
    findingId: a.findingId ?? null,
    jobId: a.jobId ?? null,
    budgetUsd: a.budgetUsd ?? null,
  });
}

/**
 * Complete (or, without a `runId`, create) an audit row from a call's real usage.
 *
 * This is the single helper every stage uses on BOTH paths. On failure, pass the caught error:
 * a `ClaudeRunError` carries the usage observed before it died, and pulling it here is the fix
 * for "failed and timed-out runs log $0.00".
 */
export function logClaudeRun(
  store: Store,
  a: RunAttribution,
  outcome: RunOutcome,
  runId?: number | null,
): number {
  const u = outcome.usage ?? {};
  const tokensIn = sumTokensIn(u);
  const patch = {
    ok: outcome.ok,
    tokensIn,
    tokensOut: u.outputTokens ?? null,
    costUsd: u.costUsd ?? null,
    durationMs: outcome.durationMs ?? u.durationMs ?? null,
    // Never null: `completeRun` COALESCEs, so a null here would leave the RUN_STARTED sentinel
    // in place and a finished call would read as still running.
    detail: outcome.detail ?? (outcome.ok ? "ok" : "failed"),
    model: u.model ?? null,
    provider: u.provider ?? null,
    sessionId: u.sessionId ?? null,
    cacheReadTokens: u.cacheReadTokens ?? null,
    cacheCreationTokens: u.cacheCreationTokens ?? null,
    isError: outcome.isError ?? !outcome.ok,
    // The G7 audit trail. Without these two the strongest evidence a run produces — which auth
    // source billed it, and whether its cost was measured or merely estimated — survived only in
    // a per-job NDJSON file, so no past run could be audited from the database.
    apiKeySource: u.apiKeySource ?? null,
    costIsEstimate: u.costIsEstimate ?? null,
  };
  if (runId != null) {
    store.completeRun(runId, patch);
    return runId;
  }
  return store.logRun({
    stage: a.stage,
    target: a.target,
    tier: a.tier ?? null,
    mode: a.mode,
    repoId: a.repoId ?? null,
    opportunityId: a.opportunityId ?? null,
    findingId: a.findingId ?? null,
    jobId: a.jobId ?? null,
    budgetUsd: a.budgetUsd ?? null,
    ...patch,
  });
}

/**
 * Pull whatever usage a thrown error knows about.
 *
 * `ClaudeRunError` is matched structurally rather than with `instanceof` so a rejection that
 * crossed a module boundary (or a wrapped error) still yields its cost instead of logging zero.
 */
export function usageFromError(err: unknown): Partial<ClaudeUsage> | null {
  if (!err || typeof err !== "object") return null;
  const u = (err as { usage?: unknown }).usage;
  if (!u || typeof u !== "object") return null;
  return u as Partial<ClaudeUsage>;
}

/**
 * Input tokens as billed, including cache traffic.
 *
 * The old code read only `usage.input_tokens`, which is why a $4.31 run recorded `tokens_in = 9`:
 * on an agentic run essentially all of the input is cache reads.
 */
function sumTokensIn(u: Partial<ClaudeUsage>): number | null {
  if (u.inputTokens == null && u.cacheReadTokens == null && u.cacheCreationTokens == null) {
    return null;
  }
  return (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheCreationTokens ?? 0);
}
