/**
 * Discovery — the breadth engine. Tier 0: zero Claude tokens, `gh` and regex only.
 *
 * The previous implementation had four structural problems, and all four are visible in the live
 * database rather than inferred:
 *
 *  1. **It always returned the same repositories.** The pool was `Math.min(24, maxReposPerRun*2)`
 *     with `sort=stars` and *no `page` parameter*, so every run fetched the same head of the
 *     distribution. Live proof: all 11 persisted repos sit in a 52k–60k star band inside a
 *     configured `500..60000` range. **The 500–52,000 band, where the addressable work actually
 *     is, had never been scanned once.** The fix is a star-band sweep with a persisted per-band
 *     page cursor: consecutive runs walk *deeper* instead of re-fetching the top.
 *  2. **It never consulted the store.** No seen-set, no cooldown — every run re-enriched and
 *     re-sent repos it had already qualified. The seen-set is now applied BEFORE enrichment, so a
 *     known repo costs zero `gh` calls, not three.
 *  3. **It was all-or-nothing.** Nothing was persisted until the single qualify call returned, so
 *     an 8-minute timeout discarded ~30 seconds of enrichment. Candidates are now written to
 *     `candidate_cache` **as each one finishes**, and a candidate that was enriched but never
 *     qualified is re-offered from the cache on the next run at zero `gh` cost.
 *  4. **It reported success on failure.** `ghApi` collapsed spawn failure, a 403 rate limit and a
 *     404 into one `null`, so a throttled run logged `ok:true, "qualified 0 repos"`. Search now
 *     goes through `ghFetch`, which discriminates; a search failure with an empty pool is thrown.
 *
 * Two rate-limit realities shape the concurrency choices, and they are NOT the same budget:
 * search is **30 requests/minute**, enrichment draws on the **5,000/hour** core limit. So the
 * search loop stays deliberately serial with a pacing delay, while enrichment runs through a
 * bounded pool (default 6). Measured before: ~50 serial `gh` spawns, 26.0s for 20 candidates, at
 * roughly 1% of the available rate limit — pure spawn latency, spent one process at a time.
 */

import { setMaxListeners } from "node:events";
import type { Brief } from "../config/brief.js";
import type { RepoCandidate, RepoHealth } from "../types.js";
import type { DiscoveryStore } from "../store/discovery.js";
import {
  ghFetch,
  GhFetchError,
  describeRate,
  type GhFetchFailure,
  type GhFetchResult,
} from "./rate.js";
import { scanAiPolicy, type AiPolicyScan } from "./policy.js";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** One star band, both ends inclusive — GitHub's `stars:lo..hi` qualifier. */
export interface StarBand {
  lo: number;
  hi: number;
}

/**
 * A discovered candidate: GitHub facts plus the Tier-0 AI-policy verdict.
 *
 * `contributingExcerpt` is deliberately GONE. It was 69.2% of the paid qualify prompt (21,789 of
 * 31,502 measured characters) and existed to answer one boolean, which `scanAiPolicy` now answers
 * for $0.00 — see `./policy.ts`.
 */
export interface DiscoveredCandidate {
  candidate: RepoCandidate;
  /** Deterministic verdict + ≤400 chars of evidence. Never invented, never guessed. */
  aiPolicy: AiPolicyScan;
  /** Non-null ⇒ excluded at Tier 0 and never sent to a model on this run. */
  rejection: Rejection | null;
  /** True when this came from `candidate_cache` rather than a fresh set of `gh` calls. */
  fromCache: boolean;
  /** The band this candidate was found in — surfaced so the operator can see breadth moving. */
  band: StarBand | null;
}

/** What one (language × band) search did, for the operator-visible breadth report. */
export interface BandSweep {
  language: string;
  band: StarBand;
  page: number;
  /** Items the search returned. */
  found: number;
  /** Items that survived the seen-set and the blacklist. */
  fresh: number;
  /** True when the page came back empty and the cursor was rewound to 1. */
  exhausted: boolean;
}

export interface SweepStats {
  searchCalls: number;
  enrichCalls: number;
  freshEnriched: number;
  /** Candidates served from `candidate_cache` — enriched by an earlier run that never qualified. */
  reusedFromCache: number;
  skippedSeen: number;
  bands: BandSweep[];
  durationMs: number;
  /** Last rate-limit reading observed, rendered for a log line. */
  rate: string | null;
}

export interface SweepResult {
  /** Fit to send to the qualify call. */
  candidates: DiscoveredCandidate[];
  /**
   * Excluded at Tier 0. Never sent to a model on this run, but always shown to the operator —
   * a silent exclusion is indistinguishable from a search that found nothing.
   */
  rejected: DiscoveredCandidate[];
  stats: SweepStats;
  /** Non-fatal problems: a failed band, a throttled enrichment, a rewound cursor. */
  warnings: string[];
}

/**
 * Discovery's tunables.
 *
 * `poolSize` and `shortlistSize` are SEPARATE knobs. They used to be the same one
 * (`maxReposPerRun`, doubled and capped at 24), which meant asking for a wider shortlist also
 * widened the pool and vice versa, and the whole thing saturated at 12. Pool width is how much
 * breadth we buy for $0.00; shortlist width is how much the model is asked to return.
 */
export interface DiscoveryConfig {
  /** Candidates to enrich and offer to the qualify call. Zero Claude tokens; only `gh` time. */
  poolSize: number;
  /** Rows the qualify call is asked to return. Defaults to `brief.maxReposPerRun`. */
  shortlistSize: number;
  /** Star bands to stripe across. Derived from `minStars`/`maxStars` when not given. */
  bands: StarBand[];
  /** Results per search page. GitHub caps `page * per_page` at 1000 for search. */
  perPage: number;
  /** Skip a candidate enriched within this many days. */
  requalifyAfterDays: number;
  /** Concurrent `gh` enrichment calls. Core limit is 5,000/hr, so this is spawn-bound. */
  enrichConcurrency: number;
  /** Hard ceiling on search calls per run. Search is 30/min — this is the knob that respects it. */
  maxSearchCalls: number;
  /** Pacing between searches, to stay inside the 30/min search budget. */
  searchDelayMs: number;
  /** Passes over the band list. Two passes let a thin band be topped up by a rich one. */
  passes: number;
}

/** Everything discovery needs from its surroundings. All optional — it degrades, loudly. */
export interface DiscoveryOptions {
  /**
   * The seen-set, cache and cursors. Omit and the shared default store is opened lazily;
   * pass `null` to run genuinely stateless (every run re-enriches, cursors never advance).
   */
  store?: DiscoveryStore | null;
  signal?: AbortSignal;
  log?: (msg: string) => void;
  progress?: (done: number, total: number | null) => void;
  config?: Partial<DiscoveryConfig>;
  /** Write enriched candidates to the cache. Default true — enrichment is real work either way. */
  persist?: boolean;
  /** Advance the per-band page cursors. A preview sets this false so it does not skip a page. */
  advanceCursors?: boolean;
  /** Injectable sleep, so a test does not pay the search pacing delay. */
  sleep?: (ms: number) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Where the default bands are cut.
 *
 * 52,000 is not arbitrary: it is the bottom of the star band every repo the tool has ever
 * persisted sits in. Making it a boundary guarantees that the "already scanned" head of the
 * distribution is exactly one band, and the bands below it — which have never been touched — get
 * their own cursors and their own share of the pool.
 */
export const DEFAULT_BAND_BREAKPOINTS: readonly number[] = [2_000, 10_000, 52_000];

/** GitHub refuses `page * per_page > 1000` on the search endpoint. */
export const SEARCH_RESULT_CEILING = 1000;

/**
 * Cut `[min..max]` into bands at the default breakpoints.
 *
 * Breakpoints outside the range are dropped, so a brief of `500..1500` yields one band rather than
 * three empty ones, and `0..1e9` yields four.
 */
export function buildStarBands(
  min: number,
  max: number,
  breakpoints: readonly number[] = DEFAULT_BAND_BREAKPOINTS,
): StarBand[] {
  const lo = Math.max(0, Math.floor(min));
  const hi = Math.max(lo, Math.floor(max));
  const cuts = breakpoints.filter((b) => b > lo && b <= hi).sort((a, b) => a - b);
  const bands: StarBand[] = [];
  let start = lo;
  for (const cut of cuts) {
    if (cut - 1 < start) continue;
    bands.push({ lo: start, hi: cut - 1 });
    start = cut;
  }
  bands.push({ lo: start, hi });
  return bands;
}

/**
 * Resolve the effective discovery configuration.
 *
 * PLAN §Step 10 specifies `brief.scanPoolSize` / `perLanguageDepth`, but `src/config/brief.ts` is
 * owned by another step; until those keys exist, the defaults below are the contract and
 * `DiscoveryOptions.config` is the override path. Wiring the brief later is a two-line change
 * here — nothing else needs to move.
 */
export function resolveDiscoveryConfig(
  brief: Brief,
  overrides: Partial<DiscoveryConfig> = {},
): DiscoveryConfig {
  const bands = overrides.bands ?? buildStarBands(brief.minStars, brief.maxStars);
  const languages = Math.max(1, brief.targetLanguages.length);
  const base: DiscoveryConfig = {
    poolSize: brief.scanPoolSize,
    shortlistSize: Math.max(1, brief.maxReposPerRun),
    bands,
    perPage: brief.perLanguageDepth,
    requalifyAfterDays: 30,
    enrichConcurrency: 6,
    // One search per (language × band), capped so a wide brief cannot blow the 30/min budget.
    maxSearchCalls: Math.min(12, languages * bands.length),
    searchDelayMs: 1_200,
    passes: 2,
  };
  const merged: DiscoveryConfig = { ...base, ...overrides, bands };
  merged.poolSize = Math.max(1, Math.floor(merged.poolSize));
  merged.perPage = Math.min(100, Math.max(1, Math.floor(merged.perPage)));
  merged.enrichConcurrency = Math.max(1, Math.floor(merged.enrichConcurrency));
  merged.maxSearchCalls = Math.max(1, Math.floor(merged.maxSearchCalls));
  merged.passes = Math.max(1, Math.floor(merged.passes));
  return merged;
}

/** The highest page the search endpoint will serve for a given page size. */
export function maxSearchPage(perPage: number): number {
  return Math.max(1, Math.floor(SEARCH_RESULT_CEILING / Math.max(1, perPage)));
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** Only the fields discovery reads off a search hit. */
export interface SearchRepoItem {
  full_name: string;
  html_url: string;
  stargazers_count: number;
  language: string | null;
  pushed_at: string;
  open_issues_count: number;
  archived: boolean;
  fork: boolean;
  /** Repository size in KB, as GitHub reports it. Used to bound the Tier-0 clone. */
  size?: number;
}

interface SearchResponse {
  total_count?: number;
  items?: SearchRepoItem[];
}

interface CommunityProfile {
  health_percentage?: number;
  files?: {
    contributing?: { url?: string; html_url?: string } | null;
    pull_request_template?: { url?: string } | null;
  };
}

/**
 * Build the GitHub search qualifier string.
 *
 * The band, not the brief's full range, supplies `stars:` — that is what makes striping work at
 * all. Multiple `language:` qualifiers are AND-ed by GitHub, so languages are fanned out into
 * separate calls by the caller rather than joined here.
 */
export function buildSearchQuery(
  brief: Brief,
  o: { band?: StarBand; language?: string | null } = {},
): string {
  const band = o.band ?? { lo: brief.minStars, hi: brief.maxStars };
  const cutoff = new Date(Date.now() - brief.requireActiveWithinDays * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const parts = [
    `stars:${band.lo}..${band.hi}`,
    `pushed:>${cutoff}`,
    "archived:false",
    "is:public",
    "template:false",
  ];
  if (o.language) parts.push(`language:${o.language}`);
  return parts.join(" ");
}

/** One search request. Returns the raw hits; filtering happens in the caller. */
async function searchPage(
  brief: Brief,
  language: string | null,
  band: StarBand,
  page: number,
  perPage: number,
  signal?: AbortSignal,
): Promise<{ items: SearchRepoItem[]; rate: string | null }> {
  const res = await ghFetch<SearchResponse>("search/repositories", {
    params: {
      q: buildSearchQuery(brief, { band, language }),
      sort: "stars",
      order: "desc",
      per_page: perPage,
      page,
    },
    signal,
    // Search has its own 30/min bucket and its own reset; a short backoff budget keeps a
    // throttled band from stalling the whole sweep.
    maxTotalWaitMs: 45_000,
  });
  if (!res.ok) {
    throw new GhFetchError(
      `GitHub search failed for ${language ?? "any"} ${band.lo}..${band.hi} page ${page}: ${res.message}`,
      res,
    );
  }
  return { items: res.data.items ?? [], rate: describeRate(res.rate) };
}

// ---------------------------------------------------------------------------
// Enrichment
// ---------------------------------------------------------------------------

/**
 * Run `fn` over `items` with at most `limit` in flight, preserving input order in the output.
 *
 * Written rather than installed: this project's only runtime dependency is `better-sqlite3` and
 * that is a deliberate property (CLAUDE.md §2), not an oversight.
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const width = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Turn an API contents URL from a community profile into a `gh api` path.
 *
 * The old code hard-coded `contents/CONTRIBUTING.md`, which 404s for every project that keeps the
 * file in `.github/` or `docs/` — `cli/cli` is one. Using the URL the profile already handed us
 * means those variants stop yielding "has a contributing guide" with no evidence behind it. The
 * host check is not paranoia theatre: this is a URL from a third party's API response being turned
 * into a request, and it should only ever address GitHub's own API.
 */
export function contentsPathFromApiUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  const prefix = "https://api.github.com/";
  if (!url.startsWith(prefix)) return null;
  const path = url.slice(prefix.length);
  return path.length > 0 && !path.includes("..") ? path : null;
}

/** Decode a `contents` API response body. Returns null for anything that is not base64 text. */
function decodeContents(doc: { content?: string; encoding?: string } | null): string | null {
  if (!doc?.content || doc.encoding !== "base64") return null;
  try {
    return Buffer.from(doc.content, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Enrich one search hit into a candidate: community profile, CI presence, AI policy.
 *
 * **A failed read is recorded as UNKNOWN, never as false.** `RepoHealth`'s booleans are optional
 * precisely so a throttled run cannot fabricate an unhealthy repository and have the qualify call
 * penalise it for our rate limit. Only `not_found` — an answer, not a failure — writes a
 * definitive `false`.
 */
export async function enrichCandidate(
  item: SearchRepoItem,
  o: { signal?: AbortSignal; onCall?: () => void; onWarning?: (w: string) => void } = {},
): Promise<{ candidate: RepoCandidate; aiPolicy: AiPolicyScan; contributingPath: string | null }> {
  const [owner, name] = item.full_name.split("/");
  const health: RepoHealth = {
    openIssues: item.open_issues_count,
    lastPushedAt: item.pushed_at,
    // Free — it is already in the search payload. See RepoHealth.sizeKb for why it matters.
    ...(typeof item.size === "number" && item.size >= 0 ? { sizeKb: item.size } : {}),
  };

  const call = <T>(path: string): Promise<GhFetchResult<T>> => {
    o.onCall?.();
    return ghFetch<T>(path, { signal: o.signal, maxTotalWaitMs: 30_000 });
  };
  const note = (what: string, f: GhFetchFailure): void => {
    if (f.kind !== "not_found") o.onWarning?.(`${item.full_name}: ${what} unavailable (${f.kind})`);
  };

  // The profile and the workflow listing are independent; there is no reason to serialise them.
  const [profileRes, workflowRes] = await Promise.all([
    call<CommunityProfile>(`repos/${owner}/${name}/community/profile`),
    call<unknown>(`repos/${owner}/${name}/contents/.github/workflows`),
  ]);

  let contributingPath: string | null = null;
  if (profileRes.ok) {
    const files = profileRes.data.files ?? {};
    contributingPath = contentsPathFromApiUrl(files.contributing?.url);
    health.hasContributingGuide = Boolean(files.contributing);
    health.hasPrTemplate = Boolean(files.pull_request_template);
  } else if (profileRes.kind === "not_found") {
    health.hasContributingGuide = false;
    health.hasPrTemplate = false;
  } else {
    note("community profile", profileRes);
  }

  if (workflowRes.ok) health.hasCi = Array.isArray(workflowRes.data);
  else if (workflowRes.kind === "not_found") health.hasCi = false;
  else note("workflow listing", workflowRes);

  // The document is fetched ONLY so the regex can run over it. Nothing from it is ever
  // concatenated into a prompt beyond the ≤400-character matching sentence.
  let policyText: string | null = null;
  if (contributingPath) {
    const doc = await call<{ content?: string; encoding?: string }>(contributingPath);
    if (doc.ok) policyText = decodeContents(doc.data);
    else note("CONTRIBUTING", doc);
  }
  const aiPolicy = scanAiPolicy(policyText);
  // Only ever true on an explicit match; "unknown" leaves the flag false but the verdict visible.
  health.forbidsAiContributions = aiPolicy.verdict === "forbidden";

  return {
    candidate: {
      fullName: item.full_name,
      url: item.html_url,
      stars: item.stargazers_count,
      primaryLanguage: item.language,
      health,
    },
    aiPolicy,
    contributingPath,
  };
}

/**
 * Tier-0 rejection: why a candidate must not reach a paid call, and whether that is forever.
 *
 * The `permanent` split is load-bearing. `candidate_cache.reject_reason` is written with a
 * `COALESCE`, so once set it is **never cleared** — there is no `gfh unreject` and no store method
 * to undo it. That is exactly right for an anti-AI policy (respecting it is a safety property, and
 * a project that reverses it can be un-blacklisted by hand) and exactly wrong for anything
 * derived from a value that moves on its own: a repo can gain a CONTRIBUTING file next week, and
 * its star count changes daily. Permanently banning a repo because it was 480 stars on the day we
 * looked would be a silent, unrecoverable narrowing of the search space.
 *
 * So a non-permanent rejection excludes the candidate from *this* pool and is reported to the
 * operator, but is not persisted.
 */
export interface Rejection {
  reason: string;
  /** True ⇒ written to `candidate_cache.reject_reason`, and this repo is never sent to a model again. */
  permanent: boolean;
}

export function rejectionFor(
  candidate: RepoCandidate,
  aiPolicy: AiPolicyScan,
  brief: Brief,
): Rejection | null {
  if (brief.excludeIfForbidsAi && aiPolicy.verdict === "forbidden") {
    return {
      reason: `CONTRIBUTING forbids AI-assisted contributions (${aiPolicy.matchedPattern ?? "matched"})`,
      permanent: true,
    };
  }
  // Note `=== false`, not falsy: an UNKNOWN guide (a throttled or failed profile read) must never
  // reject. That is the whole point of the tri-state.
  if (brief.requireContributingGuide && candidate.health?.hasContributingGuide === false) {
    return { reason: "no CONTRIBUTING guide", permanent: false };
  }
  if (candidate.stars < brief.minStars || candidate.stars > brief.maxStars) {
    return {
      reason: `outside the ${brief.minStars}..${brief.maxStars} star range`,
      permanent: false,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Sweep GitHub for candidates: cache hydration, striped search, incremental enrichment.
 *
 * Zero Claude tokens. Everything expensive here is `gh` process latency, which is why the search
 * loop is paced and the enrichment loop is pooled.
 *
 * @throws GhFetchError when search fails and the pool is empty. A run that found nothing because
 *         it was throttled must NOT look like a run that found nothing because the search space
 *         was empty — that conflation is the bug this module exists to remove.
 */
export async function sweepCandidates(
  brief: Brief,
  opts: DiscoveryOptions = {},
): Promise<SweepResult> {
  const started = Date.now();
  const cfg = resolveDiscoveryConfig(brief, opts.config);
  const log = opts.log ?? ((): void => {});
  const sleep = opts.sleep ?? defaultSleep;
  const warnings: string[] = [];
  const warn = (msg: string): void => {
    if (warnings.length < 50 && !warnings.includes(msg)) warnings.push(msg);
    log(`[discover] ${msg}`);
  };

  // Every `gh` call attaches one `abort` listener to the caller's signal for the duration of the
  // child. With a pool of 6 × up to 3 calls each, plus retries, that crosses Node's default
  // warn-at-10 threshold and prints a MaxListenersExceededWarning that looks exactly like a leak.
  // It is not one — the listeners are `{once:true}` and removed on completion — so the limit is
  // raised to match the pool rather than the warning silenced.
  if (opts.signal) {
    try {
      setMaxListeners(Math.max(20, cfg.enrichConcurrency * 4), opts.signal);
    } catch {
      /* not fatal: this is a diagnostics knob, not behaviour. */
    }
  }

  const store = opts.store === undefined ? await defaultStore() : opts.store;
  const blacklist = new Set(brief.blacklist.map((s) => s.toLowerCase()));

  // --- 1. hydrate: candidates a previous run enriched but never got to qualify ----------------
  //
  // This is what makes incremental persistence pay for itself. Without it, a qualify timeout
  // would bank the enrichment into the cache and then the cooldown would hide those very repos
  // for `requalifyAfterDays` — work paid for and never used.
  const reused: DiscoveredCandidate[] = [];
  if (store) {
    for (const cached of store.pendingCandidates(cfg.requalifyAfterDays, cfg.poolSize)) {
      if (blacklist.has(cached.fullName.toLowerCase())) continue;
      const candidate: RepoCandidate = {
        fullName: cached.fullName,
        url: cached.url,
        stars: cached.stars,
        primaryLanguage: cached.primaryLanguage,
        health: cached.health,
      };
      const aiPolicy: AiPolicyScan = {
        verdict: cached.aiPolicy ?? "unknown",
        quote: cached.aiPolicyQuote,
        matchedPattern: null,
        noEvidence: cached.aiPolicy == null,
      };
      reused.push({
        candidate,
        aiPolicy,
        // THE SAME PREDICATE THE FRESH PATH RUNS. This was a hardcoded `null`, so the two halves
        // of one pool were filtered by different rules: `requireContributingGuide` and the star
        // range applied to freshly enriched candidates and silently stopped applying to cached
        // ones. Proven against real GitHub — a second preview served three repos from cache and
        // put all three into the paid qualify prompt with `hasContributingGuide: false`, i.e. the
        // entire shortlist was the set the filter existed to reject.
        //
        // The anti-AI check survived only by accident (a forbidden verdict is banked as a
        // `reject_reason`, and `pendingCandidates` skips those), and that coupling breaks on a
        // config change: with `excludeIfForbidsAi` off nothing is banked, so turning it back on
        // re-offered every AI-hostile repo cached while it was off. CLAUDE.md §8 says AI-hostile
        // policies are respected; that has to be true of both halves of the pool.
        rejection: rejectionFor(candidate, aiPolicy, brief),
        fromCache: true,
        band: null,
      });
    }
    if (reused.length) {
      log(`[discover] ${reused.length} candidate(s) reused from cache (enriched, never qualified)`);
    }
  }

  const seen = store ? store.knownFullNames(cfg.requalifyAfterDays) : new Set<string>();
  // Count only the cached candidates that SURVIVE the tier-0 filter. A rejected one is not going
  // into the paid prompt, so letting it consume a pool slot would silently shrink the shortlist.
  const reusedUsable = reused.filter((c) => c.rejection === null).length;
  const wanted = Math.max(0, cfg.poolSize - reusedUsable);

  // --- 2. search: one page per (language × band), cursor-driven -------------------------------
  const languages: (string | null)[] = brief.targetLanguages.length
    ? [...brief.targetLanguages]
    : [null];
  const plan: { language: string | null; band: StarBand }[] = [];
  // Band-major order: one pass touches every band before it revisits a language, so a rich
  // language cannot consume the whole pool out of the top band.
  for (const band of cfg.bands) for (const language of languages) plan.push({ language, band });

  const picked = new Map<string, { item: SearchRepoItem; band: StarBand }>();
  const bands: BandSweep[] = [];
  let searchCalls = 0;
  let skippedSeen = 0;
  let lastRate: string | null = null;
  let searchFailure: Error | null = null;
  const perEntryQuota = Math.max(1, Math.ceil(wanted / plan.length));

  outer: for (let pass = 0; pass < cfg.passes && wanted > 0; pass++) {
    for (const entry of plan) {
      if (picked.size >= wanted) break outer;
      if (searchCalls >= cfg.maxSearchCalls) break outer;
      if (opts.signal?.aborted) break outer;

      const langKey = entry.language ?? "*";
      const ceiling = maxSearchPage(cfg.perPage);
      const cursor = store ? store.nextPage(langKey, entry.band.lo, entry.band.hi) : 1 + pass;
      const page = cursor > ceiling ? 1 : cursor;
      if (cursor > ceiling) {
        warn(
          `${langKey} ${entry.band.lo}..${entry.band.hi}: page ${cursor} exceeds GitHub's ` +
            `${SEARCH_RESULT_CEILING}-result search ceiling; rewound to page 1`,
        );
      }

      if (searchCalls > 0 && cfg.searchDelayMs > 0) await sleep(cfg.searchDelayMs);
      searchCalls++;

      let items: SearchRepoItem[];
      try {
        const res = await searchPage(
          brief,
          entry.language,
          entry.band,
          page,
          cfg.perPage,
          opts.signal,
        );
        items = res.items;
        lastRate = res.rate ?? lastRate;
      } catch (err) {
        // A failed band is not automatically a failed run — but it is never silent, and if the
        // whole sweep comes back empty the error is rethrown below rather than reported as "0".
        searchFailure = err as Error;
        warn(`search failed: ${(err as Error).message}`);
        continue;
      }

      let fresh = 0;
      for (const item of items) {
        if (picked.size >= wanted) break;
        if (pass === 0 && fresh >= perEntryQuota) break;
        if (item.archived || item.fork) continue;
        if (blacklist.has(item.full_name.toLowerCase())) continue;
        if (picked.has(item.full_name)) continue;
        if (seen.has(item.full_name)) {
          skippedSeen++;
          continue;
        }
        picked.set(item.full_name, { item, band: entry.band });
        fresh++;
      }

      const exhausted = items.length === 0;
      bands.push({
        language: langKey,
        band: entry.band,
        page,
        found: items.length,
        fresh,
        exhausted,
      });
      if (store && opts.advanceCursors !== false) {
        // An empty page means we walked off the end of this band; rewind so the next run starts
        // over rather than paging into nothing forever.
        store.setNextPage(langKey, entry.band.lo, entry.band.hi, exhausted ? 1 : page + 1);
      }
    }
  }

  if (picked.size === 0 && reused.length === 0 && searchFailure) {
    // The headline fix for "a rate-limited run reports ok:true, qualified 0 repos".
    throw searchFailure;
  }

  log(
    `[discover] ${searchCalls} search call(s) across ${bands.length} band slice(s) → ` +
      `${picked.size} new candidate(s), ${skippedSeen} skipped by the seen-set` +
      (lastRate ? ` (${lastRate})` : ""),
  );

  // --- 3. enrichment: bounded concurrency, persisted as it goes -------------------------------
  const entries = [...picked.values()];
  let enrichCalls = 0;
  let done = 0;
  opts.progress?.(0, entries.length);

  const enriched = await mapConcurrent(entries, cfg.enrichConcurrency, async ({ item, band }) => {
    if (opts.signal?.aborted) return null;
    let result: DiscoveredCandidate;
    try {
      const { candidate, aiPolicy } = await enrichCandidate(item, {
        signal: opts.signal,
        onCall: () => {
          enrichCalls++;
        },
        onWarning: warn,
      });
      result = {
        candidate,
        aiPolicy,
        rejection: rejectionFor(candidate, aiPolicy, brief),
        fromCache: false,
        band,
      };
    } catch (err) {
      warn(`${item.full_name}: enrichment failed (${(err as Error).message})`);
      return null;
    }

    // Written HERE, one at a time — not after the qualify call. A timeout eight minutes from now
    // no longer discards this work, and the cooldown covers every repo we touched.
    if (store && opts.persist !== false) {
      try {
        store.saveCandidate({
          fullName: result.candidate.fullName,
          url: result.candidate.url,
          stars: result.candidate.stars,
          primaryLanguage: result.candidate.primaryLanguage,
          health: result.candidate.health ?? {},
          aiPolicy: result.aiPolicy.verdict,
          aiPolicyQuote: result.aiPolicy.quote,
          shape: null,
          // ONLY a permanent verdict is banked. A transient one (no guide today, star count on
          // the boundary) would otherwise become an unrecoverable ban with no way to clear it.
          rejectReason: result.rejection?.permanent ? result.rejection.reason : null,
        });
      } catch (err) {
        warn(`could not cache ${result.candidate.fullName}: ${(err as Error).message}`);
      }
    }
    opts.progress?.(++done, entries.length);
    return result;
  });

  const fresh = enriched.filter((c): c is DiscoveredCandidate => c !== null);
  const all = [...reused, ...fresh];
  const candidates = all.filter((c) => c.rejection === null);
  const rejected = all.filter((c) => c.rejection !== null);
  candidates.sort((a, b) => b.candidate.stars - a.candidate.stars);

  log(
    `[discover] pool of ${candidates.length} (${fresh.length} freshly enriched in ` +
      `${enrichCalls} gh call(s), ${reused.length} cached); ${rejected.length} rejected at tier 0`,
  );

  return {
    candidates,
    rejected,
    warnings,
    stats: {
      searchCalls,
      enrichCalls,
      freshEnriched: all.length - reused.length,
      reusedFromCache: reused.length,
      skippedSeen,
      bands,
      durationMs: Date.now() - started,
      rate: lastRate,
    },
  };
}

/**
 * The lazily-opened default store.
 *
 * Imported dynamically so `src/github/` never hard-requires `better-sqlite3` to be loadable — a
 * discovery unit test can pass `store: null` and exercise the band arithmetic with no native
 * module and no database file anywhere.
 */
async function defaultStore(): Promise<DiscoveryStore | null> {
  try {
    const mod = await import("../store/discovery.js");
    return mod.sharedDiscoveryStore();
  } catch {
    return null;
  }
}

/**
 * Back-compatible entry point: the enriched, non-rejected pool.
 *
 * `discoverCandidates(brief)` keeps its old shape so nothing outside this directory had to change,
 * but every behaviour behind it is new. Callers that want the band report, the rejections or the
 * rate-limit stats should call `sweepCandidates` directly.
 */
export async function discoverCandidates(
  brief: Brief,
  opts: DiscoveryOptions = {},
): Promise<DiscoveredCandidate[]> {
  const { candidates } = await sweepCandidates(brief, opts);
  return candidates;
}

/** One-line-per-band summary of a sweep, for a job log or the CLI. */
export function describeSweep(result: SweepResult): string {
  const bandBits = result.stats.bands
    .map((b) => `${b.language} ${b.band.lo}-${b.band.hi} p${b.page}: ${b.fresh}/${b.found}`)
    .join("  ");
  return (
    `${result.candidates.length} candidate(s), ${result.rejected.length} rejected, ` +
    `${result.stats.searchCalls} search + ${result.stats.enrichCalls} enrich calls in ` +
    `${(result.stats.durationMs / 1000).toFixed(1)}s` +
    (bandBits ? `\n  ${bandBits}` : "")
  );
}
