/**
 * Discovery's view of the state store.
 *
 * Two reasons this is a separate file rather than more methods on `Store`.
 *
 * **Ownership.** `src/store/index.ts` is the single place SQL lives and it is edited by every
 * stage; discovery's queries are additive and belong somewhere they cannot collide. Everything
 * here is composed from the *public* `Store` API (`upsertCandidateCache`, `listKnownFullNames`,
 * `getScanCursor`, …) — the schema landed in migration v2 and needed no change for Step 10.
 *
 * **Testability, and the reason the interface exists at all.** `DiscoveryStore` is the narrow
 * contract `src/github/discover.ts` depends on: a seen-set, a candidate cache and a per-band page
 * cursor. A sweep can therefore be exercised against an in-memory implementation with no SQLite
 * file and no `data/` at all, which is what makes the star-band walk testable without touching the
 * operator's live database.
 *
 * The two behaviours worth stating explicitly, because they are what make breadth advance:
 *
 *  - **The seen-set is applied BEFORE enrichment.** Discovery previously never consulted the store
 *    at all, so every run re-enriched (~50 serial `gh` spawns) and re-sent repos it had already
 *    qualified. `knownFullNames(days)` is the cooldown, and it also covers every row in `repos`,
 *    so an already-qualified repo is never re-paid for.
 *  - **A `rejectReason` is permanent.** Once written, that candidate is never sent to a model
 *    again — the store's upsert COALESCEs the column, so it survives re-enrichment. That is the
 *    "zero-call short circuit" in PLAN §4, and it is why rejection is recorded as a *reason
 *    string* rather than a boolean: the operator has to be able to see why.
 */

import { Store } from "./index.js";
import type { AiPolicyVerdict, CandidateCacheEntry, RepoHealth } from "../types.js";

/**
 * What a candidate looks like on its way into the cache.
 *
 * `aiPolicy: "unknown"` is normalised to `null` on write so it can never overwrite a previously
 * determined verdict: a throttled or 404'd CONTRIBUTING fetch must not downgrade a repo we
 * already know forbids AI contributions.
 */
export interface CandidateWrite {
  fullName: string;
  url: string;
  stars: number;
  primaryLanguage: string | null;
  health: RepoHealth;
  aiPolicy: AiPolicyVerdict;
  aiPolicyQuote: string | null;
  shape: string | null;
  rejectReason: string | null;
}

/**
 * The narrow store contract discovery depends on.
 *
 * Every method is synchronous: these are prepared-statement reads against a local SQLite file,
 * measured in microseconds, and making them async would force the enrichment pool to interleave
 * database access with network waits for no benefit.
 */
export interface DiscoveryStore {
  /**
   * Names to skip before spending a single `gh` call on them: everything enriched within `days`,
   * everything ever rejected (regardless of age), and every repo already persisted.
   */
  knownFullNames(days: number): Set<string>;
  /** The cached record for one candidate, or null. */
  getCandidate(fullName: string): CandidateCacheEntry | null;
  /**
   * Candidates a previous run ENRICHED but never got to qualify — no `last_qualified_at`, no
   * `reject_reason`, still inside the cooldown window.
   *
   * This is the half of incremental persistence that makes the other half worth doing. Writing
   * candidates as they are enriched saves the work from an 8-minute qualify timeout, but the
   * cooldown would then hide those exact repos for `requalifyAfterDays` — paid for, banked, and
   * never used. Re-offering them costs zero `gh` calls.
   */
  pendingCandidates(days: number, limit: number): CandidateCacheEntry[];
  /** Persist an enriched candidate. Called AS IT IS ENRICHED, not at the end of the run. */
  saveCandidate(entry: CandidateWrite): void;
  /** Record that a candidate was sent to the qualify call (drives the cooldown). */
  markQualified(fullName: string): void;
  /** The page this (language × band) should request next. 1 when never swept. */
  nextPage(language: string, bandLo: number, bandHi: number): number;
  /** Persist the page the next run should start from. */
  setNextPage(language: string, bandLo: number, bandHi: number, page: number): void;
}

/**
 * Most `candidate_cache` rows one hydration pass will look at.
 *
 * `listKnownFullNames` also returns every row in `repos`, and the set only grows, so the scan is
 * bounded rather than left to walk a table that gets longer every run. 500 lookups of a prepared
 * statement against a local file is sub-millisecond work; the bound exists to keep it that way in
 * a year, not because it is expensive today.
 */
const MAX_HYDRATION_LOOKUPS = 500;

/** Adapt a real `Store` to the discovery contract. */
export function discoveryStore(store: Store): DiscoveryStore {
  return {
    knownFullNames: (days) => store.listKnownFullNames(days),
    getCandidate: (fullName) => store.getCandidateCache(fullName),
    pendingCandidates: (days, limit) => {
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      const out: CandidateCacheEntry[] = [];
      let looked = 0;
      for (const fullName of store.listKnownFullNames(days)) {
        if (out.length >= limit || looked >= MAX_HYDRATION_LOOKUPS) break;
        looked++;
        const c = store.getCandidateCache(fullName);
        // A name with no cache row is a `repos` entry: already qualified, by definition.
        if (!c) continue;
        if (c.rejectReason != null || c.lastQualifiedAt != null) continue;
        if (c.enrichedAt < cutoff) continue;
        out.push(c);
      }
      return out;
    },
    saveCandidate: (e) =>
      store.upsertCandidateCache({
        fullName: e.fullName,
        url: e.url,
        stars: e.stars,
        primaryLanguage: e.primaryLanguage,
        health: e.health,
        // "unknown" → null so the store's COALESCE keeps whatever we learned on a previous run.
        aiPolicy: e.aiPolicy === "unknown" ? null : e.aiPolicy,
        aiPolicyQuote: e.aiPolicyQuote,
        shape: e.shape,
        rejectReason: e.rejectReason,
        lastQualifiedAt: null,
      }),
    markQualified: (fullName) => store.markCandidateQualified(fullName),
    nextPage: (language, lo, hi) => store.getScanCursor(language, lo, hi).nextPage,
    setNextPage: (language, lo, hi, page) => store.setScanCursor(language, lo, hi, page),
  };
}

/**
 * An in-memory `DiscoveryStore`.
 *
 * Not a stub of a paid path — nothing here spends money — but the same idea: it lets the star-band
 * walk, the seen-set and the cursor arithmetic be exercised end to end with no database file, and
 * therefore with no way to touch `data/gfh.db`.
 */
export function memoryDiscoveryStore(
  seed: { known?: Iterable<string>; cursors?: Record<string, number> } = {},
): DiscoveryStore & { candidates: Map<string, CandidateWrite>; cursors: Map<string, number> } {
  const known = new Set(seed.known ?? []);
  const candidates = new Map<string, CandidateWrite>();
  const cursors = new Map<string, number>(Object.entries(seed.cursors ?? {}));
  const key = (l: string, lo: number, hi: number): string => `${l}|${lo}|${hi}`;

  return {
    candidates,
    cursors,
    knownFullNames: () => new Set(known),
    getCandidate: (fullName) => {
      const c = candidates.get(fullName);
      return c ? { ...c, enrichedAt: new Date(0).toISOString(), lastQualifiedAt: null } : null;
    },
    pendingCandidates: (_days, limit) =>
      [...candidates.values()]
        .filter((c) => c.rejectReason == null)
        .slice(0, limit)
        .map((c) => ({ ...c, enrichedAt: new Date(0).toISOString(), lastQualifiedAt: null })),
    saveCandidate: (e) => {
      candidates.set(e.fullName, e);
      known.add(e.fullName);
    },
    markQualified: () => {},
    nextPage: (l, lo, hi) => cursors.get(key(l, lo, hi)) ?? 1,
    setNextPage: (l, lo, hi, page) => {
      cursors.set(key(l, lo, hi), page);
    },
  };
}

// ---------------------------------------------------------------------------
// The lazily-opened default store
// ---------------------------------------------------------------------------

let shared: Store | null = null;

/**
 * The process-wide `Store` discovery falls back to when no caller supplied one.
 *
 * The research stage is reached two ways: through the orchestrator (which owns a `Store` but has
 * never passed one down — `StageContext` deliberately carries no store) and from a plain script.
 * Rather than have discovery silently lose its seen-set and its cursors whenever the caller did
 * not thread a store through, it opens the default one lazily and caches it. `Store`'s constructor
 * resolves `GFH_DB` itself, so a run pointed at a throwaway database still gets a throwaway
 * candidate cache — test isolation is preserved without this module knowing anything about it.
 *
 * `better-sqlite3` in WAL mode tolerates a second connection from the same process; the store is
 * cached so there is at most one.
 */
export function sharedDiscoveryStore(): DiscoveryStore {
  shared ??= new Store();
  return discoveryStore(shared);
}

/** Drop the cached connection (tests, and any code that repoints `GFH_DB` mid-process). */
export function closeSharedDiscoveryStore(): void {
  shared?.close();
  shared = null;
}
