/**
 * Read models for the six routed views — the shape of the console's data, in one place.
 *
 * WHY THESE ARE NOT INLINE IN THE ROUTER. `src/server/index.ts` is already a long router, and each
 * of these answers a question that takes five or six store calls to answer honestly ("what has this
 * repo cost me, split by tier, and how much of that was the free path?"). Assembling them here
 * means each HTTP route stays one line, and — more importantly — it means the browser makes ONE
 * request per view instead of six. The old console issued three requests per two-second tick and
 * opened a fresh `Store` for each; the fix is fewer, fatter, honest payloads.
 *
 * NOTHING HERE SPENDS ANYTHING. Every function is SQLite aggregates plus, in the discover case, the
 * persisted band cursors. No model call, no `gh` call, no filesystem write. The one genuinely
 * expensive read model in the console — `POST /api/discover/preview` — deliberately lives in the
 * router next to its cost warning, not here.
 *
 * A NOTE ON `null` CAPS. A cap of `null` means "no cap at this layer", and the views pass that
 * through untouched rather than substituting a number. The live brief spent weeks silently missing
 * `maxSpendTotalUsd`, and a UI that renders an absent cap as `$0.00` or as `∞` without saying which
 * is how that goes unnoticed for another month.
 */

import { startOfUtcDay, budgetFromBrief } from "../budget/index.js";
import { PROFILES, type Tier } from "../claude/index.js";
import {
  buildStarBands,
  maxSearchPage,
  resolveDiscoveryConfig,
  type StarBand,
} from "../github/discover.js";
import {
  baseDigestHash,
  readDigest,
  repoCostRollup,
  type RepoCostRollup,
} from "../store/scan.js";
import type { Brief } from "../config/brief.js";
import type { Store } from "../store/index.js";
import type { RepoDigestFull } from "../digest/index.js";
import type {
  DailyCost,
  Opportunity,
  Repo,
  RepoCost,
  RunRecord,
  ScanFinding,
  TierCost,
} from "../types.js";

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

/** Per-tier ceilings plus the headroom under the tightest cumulative cap. */
export interface BudgetView {
  ceilings: Record<string, number>;
  remainingUsd: number | null;
  totalCapUsd: number | null;
  dailyCapUsd: number | null;
  spentUsd: number;
  todayUsd: number;
}

/**
 * The numbers every spend button in the console needs.
 *
 * Falls back to the raw profile ceilings when the brief will not load, so a broken config degrades
 * one figure rather than taking the page down. The ceiling belongs in the BUTTON LABEL — "Deep
 * verify — up to $0.75" — because the click is the moment the operator decides to spend, and a
 * ceiling discovered afterwards is not a decision aid.
 */
export function budgetView(store: Store, brief: Brief | null): BudgetView {
  const tiers = Object.keys(PROFILES) as Tier[];
  const ceilings: Record<string, number> = {};
  for (const tier of tiers) ceilings[tier] = PROFILES[tier].maxBudgetUsd;

  const view: BudgetView = {
    ceilings,
    remainingUsd: null,
    totalCapUsd: null,
    dailyCapUsd: null,
    spentUsd: store.totalCostUsd(),
    todayUsd: store.spentSince(startOfUtcDay()),
  };
  if (!brief) return view;

  const budget = budgetFromBrief(store, brief);
  for (const tier of tiers) ceilings[tier] = budget.ceilingFor(tier);
  view.remainingUsd = budget.remainingUsd();
  view.totalCapUsd = budget.limits.totalUsd;
  view.dailyCapUsd = budget.limits.dailyUsd;
  return view;
}

// ---------------------------------------------------------------------------
// #/discover
// ---------------------------------------------------------------------------

/** One (language × star band) search cursor, as "page 3 of the 2k–10k band". */
export interface BandCursorView {
  language: string;
  bandLo: number;
  bandHi: number;
  nextPage: number;
  /** The highest page GitHub search will serve at this page size — the band's real depth. */
  maxPage: number;
  updatedAt: string | null;
  /** True once the cursor has walked past what search will return and rewound. */
  exhausted: boolean;
}

export interface DiscoverView {
  languages: string[];
  domains: string[];
  minStars: number;
  maxStars: number;
  requireContributingGuide: boolean;
  excludeIfForbidsAi: boolean;
  requireActiveWithinDays: number;
  bands: StarBand[];
  config: {
    poolSize: number;
    shortlistSize: number;
    perPage: number;
    passes: number;
    enrichConcurrency: number;
    requalifyAfterDays: number;
    maxSearchCalls: number;
  };
  cursors: BandCursorView[];
  /** Candidates enriched recently enough that a run would reuse them for zero `gh` calls. */
  knownCandidates: number;
  /** What one qualify call would be given as `--max-budget-usd`. */
  qualifyCeilingUsd: number;
  /** Repos already persisted, by status — the output side of the funnel's mouth. */
  repoCounts: Record<string, number>;
}

/**
 * Everything `#/discover` renders, including the visible scan-cursor position.
 *
 * The cursor is the single most operator-legible fact about breadth: `sort=stars` with no `page`
 * returns the same head of the distribution every run, which is why all 11 live repos sit in one
 * 52k–60k band. Showing "Go · 2,000–10,000 · page 3 of 40" is how the operator can see that
 * consecutive scans are actually walking deeper.
 */
export function discoverView(store: Store, brief: Brief): DiscoverView {
  const config = resolveDiscoveryConfig(brief);
  const bands = config.bands.length > 0 ? config.bands : buildStarBands(brief.minStars, brief.maxStars);
  const maxPage = maxSearchPage(config.perPage);
  const persisted = new Map(
    store.listScanCursors().map((c) => [`${c.language}|${c.bandLo}|${c.bandHi}`, c]),
  );

  const cursors: BandCursorView[] = [];
  const languages = brief.targetLanguages.length > 0 ? brief.targetLanguages : ["(any)"];
  for (const language of languages) {
    for (const band of bands) {
      const hit = persisted.get(`${language}|${band.lo}|${band.hi}`);
      cursors.push({
        language,
        bandLo: band.lo,
        bandHi: band.hi,
        nextPage: hit?.nextPage ?? 1,
        maxPage,
        updatedAt: hit?.updatedAt ?? null,
        exhausted: (hit?.nextPage ?? 1) > maxPage,
      });
    }
  }

  const repoCounts: Record<string, number> = {};
  for (const status of ["discovered", "qualified", "active", "paused", "blacklisted"] as const) {
    repoCounts[status] = store.listReposByStatus(status).length;
  }

  return {
    languages: brief.targetLanguages,
    domains: brief.targetDomains,
    minStars: brief.minStars,
    maxStars: brief.maxStars,
    requireContributingGuide: brief.requireContributingGuide,
    excludeIfForbidsAi: brief.excludeIfForbidsAi,
    requireActiveWithinDays: brief.requireActiveWithinDays,
    bands,
    config: {
      poolSize: config.poolSize,
      shortlistSize: config.shortlistSize,
      perPage: config.perPage,
      passes: config.passes,
      enrichConcurrency: config.enrichConcurrency,
      requalifyAfterDays: config.requalifyAfterDays,
      maxSearchCalls: config.maxSearchCalls,
    },
    cursors,
    knownCandidates: store.listKnownFullNames(config.requalifyAfterDays).size,
    qualifyCeilingUsd: budgetView(store, brief).ceilings.qualify ?? PROFILES.qualify.maxBudgetUsd,
    repoCounts,
  };
}

// ---------------------------------------------------------------------------
// #/repos
// ---------------------------------------------------------------------------

/** One row of the sortable repo table. A superset of `Repo`, never a replacement for it. */
export interface RepoRow extends Repo {
  opportunityCount: number;
  electedCount: number;
  findingCount: number;
  proposedFindingCount: number;
  costUsd: number;
}

/**
 * Decorate repos with the counts the table sorts on.
 *
 * Done server-side because the browser would otherwise need one request per repo to answer
 * "how many opportunities?" — which is what made the old console's expand-to-see-anything shape
 * feel like ten clicks instead of one screen.
 */
export function repoRows(store: Store, repos: readonly Repo[]): RepoRow[] {
  return repos.map((repo) => {
    const opportunities = store.listOpportunitiesByRepo(repo.id);
    const findings = store.listFindings(repo.id);
    return {
      ...repo,
      opportunityCount: opportunities.length,
      electedCount: opportunities.filter((o) => o.electedAt != null).length,
      findingCount: findings.length,
      proposedFindingCount: findings.filter((f) => f.status === "proposed").length,
      costUsd: store.costForRepo(repo.id),
    };
  });
}

// ---------------------------------------------------------------------------
// #/repo/:id
// ---------------------------------------------------------------------------

export interface RepoDetail {
  repo: Repo;
  opportunities: Opportunity[];
  /** Ranked assessment: highest impact first, with anything dismissed pushed to the bottom. */
  findings: ScanFinding[];
  /** The Tier-0 digest, validated back into its full shape. Null when never digested. */
  digest: RepoDigestFull | null;
  /** A digest exists on the row but predates the current format — recompute rather than trust it. */
  digestUnreadable: boolean;
  /** True when every finding was assessed against the digest currently on file. */
  findingsCurrent: boolean;
  cost: RepoCostRollup;
  /** Ceilings for the two buttons this screen owns: Scan and Deep verify. */
  ceilings: { scan: number; deep: number; generate: number };
  runs: RunRecord[];
}

/** Dismissed findings sort last; everything else keeps the store's impact/effort ranking. */
function rankFindings(findings: readonly ScanFinding[]): ScanFinding[] {
  const weight = (f: ScanFinding): number =>
    f.status === "dismissed" ? 3 : f.status === "promoted" ? 2 : f.status === "elected" ? 0 : 1;
  return [...findings].sort(
    (a, b) =>
      weight(a) - weight(b) ||
      b.impact - a.impact ||
      a.effort - b.effort ||
      b.confidence - a.confidence,
  );
}

/** Everything `#/repo/:id` renders, in one round trip. */
export function repoDetail(store: Store, repo: Repo, brief: Brief | null): RepoDetail {
  const findings = store.listFindings(repo.id);
  const digest = readDigest(repo);
  const budget = budgetView(store, brief);
  return {
    repo,
    opportunities: store.listOpportunitiesByRepo(repo.id),
    findings: rankFindings(findings),
    digest,
    digestUnreadable: digest == null && repo.digest != null,
    // Compared through `baseDigestHash` because a finding's key carries the mode namespace that
    // keeps stub fixtures out of the paid short circuit. The question this field answers is "has
    // the CLONE moved since these were assessed?", which the namespace has no bearing on.
    findingsCurrent:
      findings.length > 0 &&
      repo.digestHash != null &&
      findings.every((f) => baseDigestHash(f.digestHash) === baseDigestHash(repo.digestHash)),
    cost: repoCostRollup(store, repo),
    ceilings: {
      scan: budget.ceilings.scan ?? PROFILES.scan.maxBudgetUsd,
      deep: budget.ceilings.deep ?? PROFILES.deep.maxBudgetUsd,
      generate: budget.ceilings.generate ?? PROFILES.generate.maxBudgetUsd,
    },
    runs: store.listRuns({ repoId: repo.id, limit: 50 }),
  };
}

// ---------------------------------------------------------------------------
// #/spend
// ---------------------------------------------------------------------------

export interface SpendView {
  budget: BudgetView;
  byTier: TierCost[];
  byRepo: RepoCost[];
  byDay: DailyCost[];
  runs: RunRecord[];
  /**
   * Runs whose provider is anything but `firstParty`, or whose `apiKeySource` is anything but
   * "none". Zero is the only acceptable number and the console renders it in red when it is not —
   * this is the G7 audit trail made visible rather than merely persisted.
   */
  offSubscriptionRuns: number;
  /** Runs whose cost is the local estimate because they were aborted before the terminal envelope. */
  estimatedCostRuns: number;
}

/**
 * The whole `#/spend` screen in one payload: stacked-by-tier meter, today-vs-daily bar, per-repo
 * rollup and the runs ledger.
 *
 * `limit` is generous rather than paginated because the ledger is the audit trail and an operator
 * scrolling it is looking for the one red row.
 */
export function spendView(store: Store, brief: Brief | null, limit = 250): SpendView {
  const runs = store.listRuns({ limit });
  return {
    budget: budgetView(store, brief),
    byTier: store.costByTier(),
    byRepo: store.costByRepo(),
    byDay: store.costByDay(30),
    runs,
    offSubscriptionRuns: runs.filter(
      (r) =>
        (r.provider != null && r.provider !== "firstParty") ||
        (r.apiKeySource != null && r.apiKeySource !== "none"),
    ).length,
    estimatedCostRuns: runs.filter((r) => r.costIsEstimate === true).length,
  };
}
