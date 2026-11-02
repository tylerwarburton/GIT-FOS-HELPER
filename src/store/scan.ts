/**
 * Store queries for the digest + two-tier analyze funnel (Step 9).
 *
 * WHY A SEPARATE FILE. `src/store/index.ts` is a 1,800-line single-connection class that four
 * stages and the HTTP server all depend on; growing it for every new stage is how it became one.
 * Everything here is a *read model* — a composed question the scan funnel asks, expressed over the
 * store's existing public methods rather than new SQL. The persistence primitives this needs
 * (`setRepoDigest`, `upsertFinding`, `hasFreshFindings`, `markRepoAnalyzed`, `addRepoCost`) already
 * landed with the schema in Step 2 and are used as-is.
 *
 * THE ZERO-CALL SHORT CIRCUIT LIVES HERE. `scanDecision()` is the function that decides whether a
 * repo costs $0.00 or ~$0.02 on this pass, and it is deliberately a pure decision object rather
 * than a boolean: the operator's console has to be able to say *why* a scan was skipped, and
 * "digest unchanged since 2026-07-24, 6 findings already on file" is a very different sentence from
 * "this repo is on cooldown".
 */

import type {
  FindingStatus,
  Opportunity,
  Repo,
  RepoStatus,
  RunMode,
  ScanFinding,
  ScanFindingDraft,
} from "../types.js";
import type { Store } from "./index.js";
import type { RepoDigestFull } from "../digest/index.js";

/**
 * Default gap before a repo is worth re-deep-analyzing.
 *
 * PLAN §9 calls for a `brief.reanalyzeCooldownDays` key. The brief module is owned elsewhere, so
 * this is the default the funnel uses until that key exists; every entry point accepts an override,
 * so wiring the brief later is a one-line change and no behaviour is hidden here.
 */
export const DEFAULT_REANALYZE_COOLDOWN_DAYS = 14;

/** Repo statuses the automatic scan tier is willing to spend two cents on. */
const SCANNABLE_STATUSES: readonly RepoStatus[] = ["qualified", "active"];

/**
 * Prefix that marks a finding as produced by the OFFLINE fixture scanner.
 *
 * Findings are keyed to the digest hash they were assessed against, and the short circuit is
 * `hash matches ⇒ spend nothing`. That was unsound across modes: a stub scan of a repo that HAS a
 * clone computes a perfectly real digest, persists the real hash, and writes synthetic `[STUB] …`
 * findings against it — after which a LIVE scan of that repo found "findings already on file for
 * this exact digest" and returned the fixtures as the repo's assessment, for $0.00, forever. Stub
 * is the console's default mode, so one click buried a real assessment.
 *
 * Namespacing the key rather than adding a column means a live `scanDecision` can never match a
 * stub row (the hashes are different strings), while a stub re-scan still short-circuits against
 * its own rows, so the offline chain keeps behaving identically.
 */
const STUB_DIGEST_PREFIX = "stub:";

/**
 * The `digest_hash` value a finding produced in `mode` must be stored under and looked up by.
 *
 * @param mode  the run mode that produced (or is about to produce) the finding
 * @param hash  the real Tier-0 digest hash of the clone
 */
export function findingDigestKey(mode: RunMode, hash: string): string {
  return mode === "stub" ? `${STUB_DIGEST_PREFIX}${hash}` : hash;
}

/**
 * Strip the mode namespace from a stored finding key, for display and freshness comparisons.
 *
 * The console asks "was this finding assessed against the digest currently on file?", which is a
 * question about the CLONE, not about which scanner ran. Comparing raw keys would paint every
 * stub-mode finding with the amber "the repo has moved since this was assessed" warning.
 */
export function baseDigestHash(key: string | null): string | null {
  if (key == null) return null;
  return key.startsWith(STUB_DIGEST_PREFIX) ? key.slice(STUB_DIGEST_PREFIX.length) : key;
}

// ---------------------------------------------------------------------------
// Digest persistence and narrowing
// ---------------------------------------------------------------------------

/**
 * Read back a persisted digest as the full Step-9 shape, or null when there is not one.
 *
 * `Repo.digest` is typed as the narrower `RepoDigest` because that type is shared with the UI, and
 * the column is JSON so the extra fields survive the round trip untouched. This is the one place
 * that narrowing happens, and it is a *validating* narrow: a digest written by an older producer
 * (no `version`, no `hash`) returns null, which makes the caller recompute rather than reason over
 * a shape half its fields are missing from.
 */
export function readDigest(repo: Repo): RepoDigestFull | null {
  const d = repo.digest as Partial<RepoDigestFull> | null;
  if (!d || typeof d !== "object") return null;
  if (typeof d.version !== "number" || typeof d.hash !== "string" || !d.hash) return null;
  if (typeof d.fullName !== "string" || typeof d.fileCount !== "number") return null;
  return d as RepoDigestFull;
}

/** Persist a digest and its hash. Thin, but it keeps `digest_hash` and `digest_json` in lockstep. */
export function saveDigest(store: Store, repoId: number, digest: RepoDigestFull): void {
  store.setRepoDigest(repoId, digest, digest.hash);
}

// ---------------------------------------------------------------------------
// The scan decision — the zero-call short circuit
// ---------------------------------------------------------------------------

/** Why a scan will or will not spend money on this pass. */
export type ScanDecisionReason =
  | "scan" // nothing on file for this digest — spend the ~$0.02
  | "digest-unchanged" // hash matches and findings exist — spend NOTHING
  | "not-scannable" // blacklisted, rejected, or a status we do not scan
  | "cooldown"; // scanned too recently

export interface ScanDecision {
  shouldScan: boolean;
  reason: ScanDecisionReason;
  /** A sentence the console and the CLI can print verbatim. */
  explanation: string;
  /** Findings already on file for this exact digest, when the answer is "spend nothing". */
  existing: ScanFinding[];
}

/**
 * Decide whether the scan tier should run for one repo.
 *
 * `force` exists for "the operator explicitly asked again" and is safe to expose on a single repo:
 * the scan tier is toolless haiku with a $0.05 ceiling. It is NOT the deep-verify gate, which is a
 * human election and has no bypass at all.
 *
 * `mode` is not decoration. The short circuit compares against findings recorded under the SAME
 * mode's key, so offline fixtures can never stand in for a paid assessment — see
 * `findingDigestKey`.
 */
export function scanDecision(
  store: Store,
  repo: Repo,
  digest: RepoDigestFull,
  opts: { force?: boolean; cooldownDays?: number; mode?: RunMode } = {},
): ScanDecision {
  const existing = store.listFindings(repo.id);
  const key = findingDigestKey(opts.mode ?? "live", digest.hash);
  const forDigest = existing.filter((f) => f.digestHash === key);

  if (!opts.force) {
    if (repo.status === "blacklisted" || repo.rejectReason) {
      return {
        shouldScan: false,
        reason: "not-scannable",
        explanation: repo.rejectReason
          ? `${repo.fullName} was rejected: ${repo.rejectReason}`
          : `${repo.fullName} is blacklisted`,
        existing,
      };
    }
    if (!SCANNABLE_STATUSES.includes(repo.status)) {
      return {
        shouldScan: false,
        reason: "not-scannable",
        explanation: `${repo.fullName} is "${repo.status}"; the scan tier only runs on ${SCANNABLE_STATUSES.join("/")}`,
        existing,
      };
    }
    if (repo.cooldownUntil && repo.cooldownUntil > new Date().toISOString()) {
      return {
        shouldScan: false,
        reason: "cooldown",
        explanation: `${repo.fullName} is on cooldown until ${repo.cooldownUntil}`,
        existing,
      };
    }
    // The short circuit that matters: an unchanged digest with findings already recorded means
    // NO call at all, not a cheap one. Re-asking a model the same question about the same bytes
    // buys a different wording of the same answer.
    if (forDigest.length > 0) {
      return {
        shouldScan: false,
        reason: "digest-unchanged",
        explanation:
          `${repo.fullName}: digest ${digest.hash} unchanged and ${forDigest.length} finding` +
          `${forDigest.length === 1 ? "" : "s"} already on file — scanned for $0.00`,
        existing: forDigest,
      };
    }
  }
  return {
    shouldScan: true,
    reason: "scan",
    explanation: `${repo.fullName}: digest ${digest.hash} is new — one toolless scan call`,
    existing,
  };
}

/** True when a repo is far enough past its last deep analyze to be worth paying for again. */
export function deepCooldownElapsed(
  repo: Repo,
  cooldownDays: number = DEFAULT_REANALYZE_COOLDOWN_DAYS,
): boolean {
  if (!repo.lastDeepAnalyzedAt) return true;
  const elapsedMs = Date.now() - Date.parse(repo.lastDeepAnalyzedAt);
  if (!Number.isFinite(elapsedMs)) return true;
  return elapsedMs >= cooldownDays * 86_400_000;
}

// ---------------------------------------------------------------------------
// Prompt context — what the model already knows, so it is not paid to repeat it
// ---------------------------------------------------------------------------

/** Headlines and titles already recorded, for the "do not repeat these" prompt blocks. */
export interface KnownWork {
  findingHeadlines: string[];
  opportunityTitles: string[];
}

export function knownWorkFor(store: Store, repoId: number): KnownWork {
  return {
    findingHeadlines: store.listFindings(repoId).map((f) => f.headline),
    opportunityTitles: store.listOpportunitiesByRepo(repoId).map((o) => o.title),
  };
}

// ---------------------------------------------------------------------------
// Findings: persist, elect, promote
// ---------------------------------------------------------------------------

/**
 * Persist a scan's output.
 *
 * `upsertFinding` is keyed on `(repo_id, headline)` and preserves a human decision, so a re-scan
 * refreshes wording and scores without ever resurrecting a dismissed finding or un-electing an
 * elected one.
 *
 * `digestHash` MUST be a `findingDigestKey`, not a bare digest hash: it is what the zero-call short
 * circuit matches on, and a stub row keyed to a real hash suppresses the paid scan that would have
 * produced a real assessment.
 */
export function recordFindings(
  store: Store,
  repoId: number,
  drafts: readonly ScanFindingDraft[],
  digestHash: string,
): ScanFinding[] {
  return drafts.map((d) => store.upsertFinding(repoId, d, digestHash));
}

/** Findings for a repo, optionally filtered — the console's ranked assessment list. */
export function findingsFor(store: Store, repoId: number, status?: FindingStatus): ScanFinding[] {
  return store.listFindings(repoId, status);
}

/**
 * Link a promoted opportunity back to the finding that funded it, and copy the magnitude across.
 *
 * DATA ONLY. It deliberately does NOT write `elected_at` on the opportunity: `setOpportunityMagnitude`
 * used to, which meant a machine-driven promotion silently satisfied the operator's #1 pre-spend
 * gate. Generate's election is a separate human act on the opportunity itself, and it stays that way.
 */
export function linkPromotedOpportunity(
  store: Store,
  opportunity: Opportunity,
  finding: ScanFinding,
): void {
  store.setOpportunityMagnitude(opportunity.id, {
    impact: finding.impact,
    effort: finding.effort,
    confidence: finding.confidence,
    findingId: finding.id,
  });
}

// ---------------------------------------------------------------------------
// Batch + cost rollup
// ---------------------------------------------------------------------------

/**
 * Repos the automatic tiers may sweep, cheapest-signal-first ordering.
 *
 * Ordered by qualify score descending so a capped batch spends its budget on the best-looking
 * repos rather than on whatever id order the table happens to have.
 */
export function scannableRepos(store: Store, opts: { limit?: number } = {}): Repo[] {
  const repos = SCANNABLE_STATUSES.flatMap((s) => store.listReposByStatus(s))
    .filter((r) => !r.rejectReason)
    .filter((r) => !r.cooldownUntil || r.cooldownUntil <= new Date().toISOString())
    .sort((a, b) => (b.qualifyScore ?? 0) - (a.qualifyScore ?? 0) || a.id - b.id);
  return opts.limit != null ? repos.slice(0, opts.limit) : repos;
}

/** Per-repo money, split the way the operator asks about it: "what did this repo cost me?" */
export interface RepoCostRollup {
  repoId: number;
  fullName: string;
  scanUsd: number;
  deepUsd: number;
  generateUsd: number;
  totalUsd: number;
  findings: number;
  opportunities: number;
  lastScannedAt: string | null;
  lastDeepAnalyzedAt: string | null;
  digestHash: string | null;
}

/**
 * Roll one repo's spend and funnel state into a single row.
 *
 * `costForRepo` (the `runs` aggregate) is authoritative for `totalUsd`; the three denormalised
 * per-tier columns on `repos` are what make the split cheap to render. They can disagree if a run
 * predates the rollup columns, which is why the total is not simply their sum.
 */
export function repoCostRollup(store: Store, repo: Repo): RepoCostRollup {
  return {
    repoId: repo.id,
    fullName: repo.fullName,
    scanUsd: repo.scanCostUsd,
    deepUsd: repo.deepCostUsd,
    generateUsd: repo.generateCostUsd,
    totalUsd: store.costForRepo(repo.id),
    findings: store.listFindings(repo.id).length,
    opportunities: store.listOpportunitiesByRepo(repo.id).length,
    lastScannedAt: repo.lastScannedAt,
    lastDeepAnalyzedAt: repo.lastDeepAnalyzedAt,
    digestHash: repo.digestHash,
  };
}
