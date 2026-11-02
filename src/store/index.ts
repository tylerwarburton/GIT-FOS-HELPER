/**
 * Typed data-access layer over SQLite (better-sqlite3, synchronous).
 *
 * Row<->domain mapping lives here so the rest of the codebase only ever sees the types in
 * types.ts. JSON columns (health, target, digest, params, results) are (de)serialized at this
 * boundary — nothing outside this file should ever see a `_json` string.
 *
 * Schema evolution is `PRAGMA user_version`-based and lives in ./migrations.ts. The constructor
 * applies every pending migration inside a transaction before handing back a usable Store, so a
 * caller can never observe a half-migrated database. The old `CREATE TABLE IF NOT EXISTS`
 * re-exec was not a migration mechanism: against a populated database every statement no-ops,
 * so added columns silently never appeared.
 *
 * Cost accounting is a first-class concern here rather than an afterthought in the orchestrator.
 * `runs` is the single source of truth for money, and the rollups (`costByRepo`, `costByTier`,
 * `spentSince`) are the queries the budget layers are built on: without `runs.repo_id` there was
 * no way to answer "what has this repo already cost me?" before spending on it again.
 */

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type {
  AiPolicyVerdict,
  CandidateCacheEntry,
  ContributionType,
  DailyCost,
  FindingStatus,
  GenerateArtifactMeta,
  Job,
  JobDraft,
  JobKind,
  JobState,
  Opportunity,
  OpportunityDraft,
  OpportunityStatus,
  Repo,
  RepoCandidate,
  RepoCost,
  RepoDigest,
  RepoHealth,
  RepoStatus,
  RunMode,
  RunQuery,
  RunRecord,
  ScanCursor,
  ScanFinding,
  ScanFindingDraft,
  Submission,
  SubmissionDraft,
  SubmissionKind,
  SubmissionOutcome,
  TierCost,
  PipelineStage,
} from "../types.js";
import { migrate, SCHEMA_VERSION } from "./migrations.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
export const DEFAULT_DB_PATH = resolve(REPO_ROOT, "data", "gfh.db");

/**
 * Where the store opens by default: `$GFH_DB` if set, otherwise the operator's live database.
 *
 * The environment override exists because there was previously NO way for a test, a harness or an
 * exploratory script to avoid `data/gfh.db` — the constructor default was a module constant. The
 * consequence was not theoretical: the live database picked up a fixture repo that does not exist
 * on GitHub, two `[STUB]` opportunities and a job row labelled "planted orphan (boot-sweep test)",
 * because every agent that verified its work necessarily wrote into it. Anything that is not the
 * operator's own run should set GFH_DB to a temp file.
 */
export function defaultDbPath(): string {
  const override = process.env.GFH_DB?.trim();
  return override ? resolve(override) : DEFAULT_DB_PATH;
}

/** ISO timestamp. Isolated so tests can stub it if needed. */
const now = (): string => new Date().toISOString();

/**
 * Backing buffer for the synchronous sleep in `claimNextJob`'s busy retry.
 *
 * `Atomics.wait` is the only way to block a few milliseconds without going async — and the claim
 * MUST stay synchronous, because it is a single transaction and an await inside it would release
 * the lock. Node builtins only, no dependency.
 */
const BUSY_SLEEP = new Int32Array(new SharedArrayBuffer(4));

/**
 * Sentinel written into `runs.detail` between `startRun` and `completeRun`.
 *
 * It is what makes an interrupted call findable on the next boot: an open row is a call that was
 * spawned and never accounted for, which is exactly the class of spend that used to disappear.
 */
export const RUN_STARTED_DETAIL = "(running)";

// ---------------------------------------------------------------------------
// Row shapes (raw SQLite) — internal only.
// ---------------------------------------------------------------------------

interface RepoRow {
  id: number;
  full_name: string;
  url: string;
  stars: number;
  primary_language: string | null;
  health_json: string;
  qualify_score: number | null;
  qualify_rationale: string | null;
  status: string;
  last_seen_at: string;
  created_at: string;
  default_branch: string | null;
  entry_points_json: string;
  digest_json: string | null;
  digest_hash: string | null;
  last_scanned_at: string | null;
  last_deep_analyzed_at: string | null;
  cooldown_until: string | null;
  reject_reason: string | null;
  scan_cost_usd: number;
  deep_cost_usd: number;
  generate_cost_usd: number;
  work_approved_at: string | null;
  work_approved_by: string | null;
  work_approval_note: string | null;
}

interface OpportunityRow {
  id: number;
  repo_id: number;
  type: string;
  title: string;
  description: string;
  success_criterion: string;
  target_json: string;
  branch_name: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  finding_id: number | null;
  worktree_path: string | null;
  base_sha: string | null;
  head_sha: string | null;
  diff_path: string | null;
  files_changed: number | null;
  insertions: number | null;
  deletions: number | null;
  artifact_json: string | null;
  validation_json: string | null;
  pr_title: string | null;
  pr_body: string | null;
  impact: number | null;
  effort: number | null;
  confidence: number | null;
  elected_at: string | null;
  elected_by: string | null;
  approved_at: string | null;
  approved_by: string | null;
  approved_sha: string | null;
  decision_note: string | null;
  lease_until: string | null;
}

interface SubmissionRow {
  id: number;
  opportunity_id: number;
  kind: string;
  pr_url: string | null;
  outcome: string;
  maintainer_feedback: string | null;
  submitted_at: string;
  outcome_at: string | null;
  pr_number: number | null;
  head_branch: string | null;
  base_branch: string | null;
  fork_full_name: string | null;
  dry_run: number;
}

interface RunRow {
  id: number;
  stage: string;
  target: string;
  ok: number;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  duration_ms: number | null;
  detail: string | null;
  created_at: string;
  repo_id: number | null;
  opportunity_id: number | null;
  finding_id: number | null;
  job_id: number | null;
  tier: string | null;
  model: string | null;
  provider: string | null;
  session_id: string | null;
  mode: string;
  budget_usd: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  is_error: number;
  api_key_source: string | null;
  cost_is_estimate: number | null;
}

interface JobRow {
  id: number;
  kind: string;
  state: string;
  mode: string;
  repo_id: number | null;
  opportunity_id: number | null;
  finding_id: number | null;
  label: string;
  params_json: string;
  resource_key: string | null;
  owner_pid: number | null;
  child_pid: number | null;
  session_id: string | null;
  phase: string | null;
  progress_done: number;
  progress_total: number | null;
  message: string;
  error: string | null;
  result_json: string | null;
  cost_usd: number;
  log_path: string | null;
  cancel_requested: number;
  attempt: number;
  queued_at: string;
  started_at: string | null;
  heartbeat_at: string | null;
  finished_at: string | null;
}

interface FindingRow {
  id: number;
  repo_id: number;
  headline: string;
  area: string | null;
  rationale: string;
  impact: number;
  effort: number;
  confidence: number;
  suggested_type: string | null;
  entry_paths_json: string;
  verify_hint: string | null;
  status: string;
  digest_hash: string;
  created_at: string;
  updated_at: string;
}

interface CandidateRow {
  full_name: string;
  url: string;
  stars: number;
  primary_language: string | null;
  health_json: string;
  ai_policy: string | null;
  ai_policy_quote: string | null;
  shape: string | null;
  reject_reason: string | null;
  enriched_at: string;
  last_qualified_at: string | null;
}

interface CursorRow {
  language: string;
  band_lo: number;
  band_hi: number;
  next_page: number;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Mappers
// ---------------------------------------------------------------------------

/** Parse a JSON column defensively — a corrupt blob must not take the whole store down. */
function json<T>(raw: string | null | undefined, fallback: T): T {
  if (raw == null || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const bool = (v: number | null | undefined): boolean => v === 1;

function toRepo(r: RepoRow): Repo {
  return {
    id: r.id,
    fullName: r.full_name,
    url: r.url,
    stars: r.stars,
    primaryLanguage: r.primary_language,
    health: json<RepoHealth>(r.health_json, {}),
    qualifyScore: r.qualify_score,
    qualifyRationale: r.qualify_rationale,
    status: r.status as RepoStatus,
    lastSeenAt: r.last_seen_at,
    createdAt: r.created_at,
    defaultBranch: r.default_branch,
    entryPoints: json<string[]>(r.entry_points_json, []),
    digest: r.digest_json ? json<RepoDigest | null>(r.digest_json, null) : null,
    digestHash: r.digest_hash,
    lastScannedAt: r.last_scanned_at,
    lastDeepAnalyzedAt: r.last_deep_analyzed_at,
    cooldownUntil: r.cooldown_until,
    rejectReason: r.reject_reason,
    scanCostUsd: r.scan_cost_usd,
    deepCostUsd: r.deep_cost_usd,
    generateCostUsd: r.generate_cost_usd,
    workApprovedAt: r.work_approved_at,
    workApprovedBy: r.work_approved_by,
    workApprovalNote: r.work_approval_note,
  };
}

function toOpportunity(r: OpportunityRow): Opportunity {
  return {
    id: r.id,
    repoId: r.repo_id,
    type: r.type as Opportunity["type"],
    title: r.title,
    description: r.description,
    successCriterion: r.success_criterion,
    target: json<Opportunity["target"]>(r.target_json, { kind: "none" }),
    branchName: r.branch_name,
    status: r.status as OpportunityStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    findingId: r.finding_id,
    worktreePath: r.worktree_path,
    baseSha: r.base_sha,
    headSha: r.head_sha,
    diffPath: r.diff_path,
    filesChanged: r.files_changed,
    insertions: r.insertions,
    deletions: r.deletions,
    artifact: r.artifact_json ? json<GenerateArtifactMeta | null>(r.artifact_json, null) : null,
    validation: r.validation_json
      ? json<Record<string, unknown> | null>(r.validation_json, null)
      : null,
    prTitle: r.pr_title,
    prBody: r.pr_body,
    impact: r.impact,
    effort: r.effort,
    confidence: r.confidence,
    electedAt: r.elected_at,
    electedBy: r.elected_by,
    approvedAt: r.approved_at,
    approvedBy: r.approved_by,
    approvedSha: r.approved_sha,
    decisionNote: r.decision_note,
    leaseUntil: r.lease_until,
  };
}

function toSubmission(r: SubmissionRow): Submission {
  return {
    id: r.id,
    opportunityId: r.opportunity_id,
    kind: r.kind as SubmissionKind,
    prUrl: r.pr_url,
    outcome: r.outcome as SubmissionOutcome,
    maintainerFeedback: r.maintainer_feedback,
    submittedAt: r.submitted_at,
    outcomeAt: r.outcome_at,
    prNumber: r.pr_number,
    headBranch: r.head_branch,
    baseBranch: r.base_branch,
    forkFullName: r.fork_full_name,
    dryRun: bool(r.dry_run),
  };
}

function toRun(r: RunRow): RunRecord {
  return {
    id: r.id,
    stage: r.stage as PipelineStage,
    target: r.target,
    ok: bool(r.ok),
    tokensIn: r.tokens_in,
    tokensOut: r.tokens_out,
    costUsd: r.cost_usd,
    durationMs: r.duration_ms,
    detail: r.detail,
    createdAt: r.created_at,
    repoId: r.repo_id,
    opportunityId: r.opportunity_id,
    findingId: r.finding_id,
    jobId: r.job_id,
    tier: r.tier,
    model: r.model,
    provider: r.provider,
    sessionId: r.session_id,
    mode: r.mode as RunMode,
    budgetUsd: r.budget_usd,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    isError: bool(r.is_error),
    apiKeySource: r.api_key_source,
    costIsEstimate: r.cost_is_estimate == null ? null : bool(r.cost_is_estimate),
  };
}

function toJob(r: JobRow): Job {
  return {
    id: r.id,
    kind: r.kind as JobKind,
    state: r.state as JobState,
    mode: r.mode as RunMode,
    repoId: r.repo_id,
    opportunityId: r.opportunity_id,
    findingId: r.finding_id,
    label: r.label,
    params: json<Record<string, unknown>>(r.params_json, {}),
    resourceKey: r.resource_key,
    ownerPid: r.owner_pid,
    childPid: r.child_pid,
    sessionId: r.session_id,
    phase: r.phase,
    progressDone: r.progress_done,
    progressTotal: r.progress_total,
    message: r.message,
    error: r.error,
    result: r.result_json ? json<Record<string, unknown> | null>(r.result_json, null) : null,
    costUsd: r.cost_usd,
    logPath: r.log_path,
    cancelRequested: bool(r.cancel_requested),
    attempt: r.attempt,
    queuedAt: r.queued_at,
    startedAt: r.started_at,
    heartbeatAt: r.heartbeat_at,
    finishedAt: r.finished_at,
  };
}

function toFinding(r: FindingRow): ScanFinding {
  return {
    id: r.id,
    repoId: r.repo_id,
    headline: r.headline,
    area: r.area,
    rationale: r.rationale,
    impact: r.impact,
    effort: r.effort,
    confidence: r.confidence,
    suggestedType: r.suggested_type as ContributionType | null,
    entryPaths: json<string[]>(r.entry_paths_json, []),
    verifyHint: r.verify_hint,
    status: r.status as FindingStatus,
    digestHash: r.digest_hash,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toCandidate(r: CandidateRow): CandidateCacheEntry {
  return {
    fullName: r.full_name,
    url: r.url,
    stars: r.stars,
    primaryLanguage: r.primary_language,
    health: json<RepoHealth>(r.health_json, {}),
    aiPolicy: r.ai_policy as AiPolicyVerdict | null,
    aiPolicyQuote: r.ai_policy_quote,
    shape: r.shape,
    rejectReason: r.reject_reason,
    enrichedAt: r.enriched_at,
    lastQualifiedAt: r.last_qualified_at,
  };
}

const toCursor = (r: CursorRow): ScanCursor => ({
  language: r.language,
  bandLo: r.band_lo,
  bandHi: r.band_hi,
  nextPage: r.next_page,
  updatedAt: r.updated_at,
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * The single SQLite connection, and the only place SQL lives.
 *
 * Opening it migrates the schema (see ./migrations.ts) — synchronously, in the constructor, so no
 * caller can ever query a database that is behind the code. `runs` is the source of truth for
 * money and `jobs` for work in flight; everything the console and the CLI disagree about would be
 * a disagreement about these rows, which is why both read them directly rather than caching.
 */
export class Store {
  private db: Database.Database;

  /** Schema versions applied by this constructor — empty when the DB was already current. */
  readonly migrationsApplied: number[];

  /** The file this store is backed by. Surfaced so `gfh doctor` can name it. */
  readonly path: string;

  constructor(dbPath: string = defaultDbPath()) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.path = dbPath;
    this.db = new Database(dbPath);
    // Connection-level settings. These live here rather than in a migration because they are
    // per-connection, and journal_mode in particular cannot be changed inside a transaction.
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrationsApplied = migrate(this.db);
  }

  /** The schema version this database is now at. */
  schemaVersion(): number {
    return Number(this.db.pragma("user_version", { simple: true }) ?? 0);
  }

  /** The version this build of the code expects — compare in `gfh doctor`. */
  static get expectedSchemaVersion(): number {
    return SCHEMA_VERSION;
  }

  close(): void {
    this.db.close();
  }

  // --- repos --------------------------------------------------------------

  /** Insert a discovered candidate, or refresh an existing row's last_seen/stars. */
  upsertCandidate(c: RepoCandidate): Repo {
    const ts = now();
    const stmt = this.db.prepare(`
      INSERT INTO repos (full_name, url, stars, primary_language, health_json, status, last_seen_at, created_at)
      VALUES (@full_name, @url, @stars, @primary_language, @health_json, 'discovered', @ts, @ts)
      ON CONFLICT(full_name) DO UPDATE SET
        stars = excluded.stars,
        url = excluded.url,
        primary_language = excluded.primary_language,
        last_seen_at = excluded.last_seen_at
    `);
    stmt.run({
      full_name: c.fullName,
      url: c.url,
      stars: c.stars,
      primary_language: c.primaryLanguage,
      health_json: JSON.stringify(c.health ?? {}),
      ts,
    });
    return this.getRepoByFullName(c.fullName)!;
  }

  getRepoByFullName(fullName: string): Repo | null {
    const row = this.db
      .prepare("SELECT * FROM repos WHERE full_name = ?")
      .get(fullName) as RepoRow | undefined;
    return row ? toRepo(row) : null;
  }

  getRepo(id: number): Repo | null {
    const row = this.db.prepare("SELECT * FROM repos WHERE id = ?").get(id) as
      | RepoRow
      | undefined;
    return row ? toRepo(row) : null;
  }

  listReposByStatus(status: RepoStatus): Repo[] {
    return (
      this.db.prepare("SELECT * FROM repos WHERE status = ? ORDER BY qualify_score DESC").all(status) as RepoRow[]
    ).map(toRepo);
  }

  /** Every repo, highest qualify score first — powers list views and batch selection. */
  listRepos(): Repo[] {
    return (
      this.db
        .prepare("SELECT * FROM repos ORDER BY qualify_score DESC, stars DESC")
        .all() as RepoRow[]
    ).map(toRepo);
  }

  /** Record qualify results and advance to 'qualified'. */
  recordQualification(
    id: number,
    score: number,
    rationale: string,
    health: RepoHealth,
  ): void {
    this.db
      .prepare(
        `UPDATE repos SET qualify_score = ?, qualify_rationale = ?, health_json = ?, status = 'qualified', last_seen_at = ? WHERE id = ?`,
      )
      .run(score, rationale, JSON.stringify(health), now(), id);
  }

  setRepoStatus(id: number, status: RepoStatus): void {
    this.db.prepare("UPDATE repos SET status = ? WHERE id = ?").run(status, id);
  }

  /**
   * Persist the qualify call's suggested entry points.
   *
   * These were generated and paid for on every research run, then dropped because no column
   * existed. They are the cheapest lever on analyze cost: telling the analyzer where to look.
   */
  setRepoEntryPoints(id: number, entryPoints: string[]): void {
    this.db
      .prepare("UPDATE repos SET entry_points_json = ? WHERE id = ?")
      .run(JSON.stringify(entryPoints ?? []), id);
  }

  /** Record the upstream default branch (resolved from the clone) — the PR base. */
  setRepoDefaultBranch(id: number, defaultBranch: string): void {
    this.db.prepare("UPDATE repos SET default_branch = ? WHERE id = ?").run(defaultBranch, id);
  }

  /**
   * Store a Tier-0 digest and its hash.
   *
   * The hash is the zero-call short circuit: unchanged hash plus findings already on file means
   * the scan tier makes no model call at all, rather than a cheap one.
   */
  setRepoDigest(id: number, digest: RepoDigest, digestHash: string): void {
    this.db
      .prepare("UPDATE repos SET digest_json = ?, digest_hash = ? WHERE id = ?")
      .run(JSON.stringify(digest), digestHash, id);
  }

  /** Stamp a scan or deep-analyze completion, for cooldown and staleness checks. */
  markRepoAnalyzed(id: number, kind: "scan" | "deep", at: string = now()): void {
    const col = kind === "scan" ? "last_scanned_at" : "last_deep_analyzed_at";
    this.db.prepare(`UPDATE repos SET ${col} = ? WHERE id = ?`).run(at, id);
  }

  /** Skip this repo until `untilIso` (rate limit, re-analysis cooldown). */
  setRepoCooldown(id: number, untilIso: string | null): void {
    this.db.prepare("UPDATE repos SET cooldown_until = ? WHERE id = ?").run(untilIso, id);
  }

  /** Permanently take a repo out of the funnel with a recorded reason. */
  rejectRepo(id: number, reason: string): void {
    this.db
      .prepare("UPDATE repos SET reject_reason = ?, status = 'blacklisted' WHERE id = ?")
      .run(reason, id);
  }

  /**
   * Add to a repo's denormalised cost rollup.
   *
   * `runs` remains the source of truth (see `costByRepo`); this exists so a repo list can render
   * its own money without a correlated subquery per row.
   */
  addRepoCost(id: number, kind: "scan" | "deep" | "generate", usd: number): void {
    if (!Number.isFinite(usd) || usd === 0) return;
    // A closed union mapped to a fixed literal: `kind` reaches SQL as an identifier, so it must
    // never be able to carry caller text.
    const col: string =
      kind === "scan" ? "scan_cost_usd" : kind === "deep" ? "deep_cost_usd" : "generate_cost_usd";
    this.db.prepare(`UPDATE repos SET ${col} = ${col} + ? WHERE id = ?`).run(usd, id);
  }

  // --- the repo-level human gate (schema v3) -------------------------------

  /**
   * Sign a repo off as somewhere we may open a pull request.
   *
   * This is one of the two hard preconditions the generate stage checks BEFORE it creates a
   * worktree or spawns `claude`. It is deliberately separate from `status = 'qualified'`:
   * qualification is a machine judgment about project health, approval is a human judgment about
   * whether we should be contributing here at all. Cheap and reversible — approving spends
   * nothing, and `unapproveRepoForWork` takes it straight back.
   */
  approveRepoForWork(id: number, by: string | null = null, note: string | null = null): void {
    this.db
      .prepare(
        `UPDATE repos SET work_approved_at = ?, work_approved_by = ?, work_approval_note = ?
          WHERE id = ?`,
      )
      .run(now(), by, note, id);
  }

  /** Withdraw a repo's work approval. Generate refuses again from the next call onward. */
  unapproveRepoForWork(id: number, reason: string | null = null): void {
    this.db
      .prepare(
        `UPDATE repos SET work_approved_at = NULL, work_approved_by = NULL,
                          work_approval_note = COALESCE(?, work_approval_note)
          WHERE id = ?`,
      )
      .run(reason, id);
  }

  /** True when a human has signed this repo off for work. The generate gate reads this. */
  isRepoApprovedForWork(id: number): boolean {
    const row = this.db.prepare("SELECT work_approved_at FROM repos WHERE id = ?").get(id) as
      | { work_approved_at: string | null }
      | undefined;
    return row?.work_approved_at != null;
  }

  // --- opportunities ------------------------------------------------------

  createOpportunity(repoId: number, draft: OpportunityDraft): Opportunity {
    const ts = now();
    const info = this.db
      .prepare(
        `INSERT INTO opportunities (repo_id, type, title, description, success_criterion, target_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'identified', ?, ?)`,
      )
      .run(
        repoId,
        draft.type,
        draft.title,
        draft.description,
        draft.successCriterion,
        JSON.stringify(draft.target),
        ts,
        ts,
      );
    return this.getOpportunity(Number(info.lastInsertRowid))!;
  }

  getOpportunity(id: number): Opportunity | null {
    const row = this.db.prepare("SELECT * FROM opportunities WHERE id = ?").get(id) as
      | OpportunityRow
      | undefined;
    return row ? toOpportunity(row) : null;
  }

  listOpportunitiesByStatus(status: OpportunityStatus): Opportunity[] {
    return (
      this.db
        .prepare("SELECT * FROM opportunities WHERE status = ? ORDER BY created_at")
        .all(status) as OpportunityRow[]
    ).map(toOpportunity);
  }

  /** All opportunities for a repo, newest first — powers the UI drill-down. */
  listOpportunitiesByRepo(repoId: number): Opportunity[] {
    return (
      this.db
        .prepare("SELECT * FROM opportunities WHERE repo_id = ? ORDER BY created_at DESC")
        .all(repoId) as OpportunityRow[]
    ).map(toOpportunity);
  }

  /** Dedup guard: an existing opportunity with the same title on this repo, if any. */
  findOpportunityByTitle(repoId: number, title: string): Opportunity | null {
    const row = this.db
      .prepare("SELECT * FROM opportunities WHERE repo_id = ? AND title = ?")
      .get(repoId, title) as OpportunityRow | undefined;
    return row ? toOpportunity(row) : null;
  }

  setOpportunityStatus(id: number, status: OpportunityStatus): void {
    this.db
      .prepare("UPDATE opportunities SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now(), id);
  }

  setOpportunityBranch(id: number, branchName: string): void {
    this.db
      .prepare("UPDATE opportunities SET branch_name = ?, updated_at = ? WHERE id = ?")
      .run(branchName, now(), id);
  }

  /**
   * Elect an opportunity for work — the gate that unlocks generate spend.
   *
   * Electing is free, instant and reversible; it spends nothing and calls no model. That is the
   * point: the expensive stage is downstream of a click, so tokens are never burned producing a
   * PR the operator never intended to submit.
   *
   * Re-electing a previously dismissed row revives it (`ignored`/`discarded` → `identified`), so
   * "I changed my mind" is one command rather than a re-analysis.
   */
  electOpportunity(id: number, by: string | null = null): void {
    const ts = now();
    this.db
      .prepare(
        `UPDATE opportunities
            SET elected_at = ?, elected_by = ?,
                status = CASE WHEN status IN ('ignored','discarded') THEN 'identified' ELSE status END,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(ts, by, ts, id);
  }

  /**
   * Dismiss an opportunity: clear its election and take it out of the funnel.
   *
   * `ignored` is a status the analyze stage's title dedup already skips (`findOpportunityByTitle`
   * matches on any status), so a dismissed item is never re-surfaced by a later analyze run and
   * never re-costed. The reason is recorded verbatim in `decision_note`.
   */
  dismissOpportunity(id: number, reason: string, by: string | null = null): void {
    const ts = now();
    const note = by ? `dismissed by ${by}: ${reason}` : `dismissed: ${reason}`;
    this.db
      .prepare(
        `UPDATE opportunities
            SET status = 'ignored', elected_at = NULL, elected_by = NULL,
                decision_note = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(note, ts, id);
  }

  /**
   * Every worktree path the database still considers live.
   *
   * This is the `keepPaths` argument for the git layer's boot sweep (`pruneOrphans`). Passing it
   * is what distinguishes "reclaim the debris a SIGKILLed generate left behind" from "delete
   * every worktree on disk" — omitting it prunes nothing, and passing an empty set deletes
   * everything, so the set must come from here rather than being guessed.
   */
  listLiveWorktreePaths(): string[] {
    const rows = this.db
      .prepare(
        `SELECT worktree_path FROM opportunities
          WHERE worktree_path IS NOT NULL
            AND status NOT IN ('merged','ignored','withdrawn','discarded')`,
      )
      .all() as { worktree_path: string }[];
    return rows.map((r) => r.worktree_path);
  }

  /**
   * Record where a generate run will work, BEFORE the long model call.
   *
   * Committing the location first is what makes a crashed generate observable: without it, a
   * SIGKILLed run leaves an orphaned worktree with nothing in the database pointing at it.
   */
  setOpportunityWorkspace(
    id: number,
    w: { branchName: string; worktreePath: string; baseSha: string; leaseUntil?: string | null },
  ): void {
    this.db
      .prepare(
        `UPDATE opportunities
            SET branch_name = ?, worktree_path = ?, base_sha = ?, lease_until = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(w.branchName, w.worktreePath, w.baseSha, w.leaseUntil ?? null, now(), id);
  }

  /** Release a generate lease (success or failure) so the row is not stranded. */
  clearOpportunityLease(id: number): void {
    this.db
      .prepare("UPDATE opportunities SET lease_until = NULL, updated_at = ? WHERE id = ?")
      .run(now(), id);
  }

  /**
   * Persist the produced change: head sha, patch file, diffstat, and the generate metadata.
   *
   * The diff always comes from git, never from the model — this records what git actually saw.
   *
   * Any prior approval is cleared in the same statement: a new head commit logically voids an
   * approval of the old one, and leaving the stale sha behind would make the submit gate depend on
   * the status field alone to notice.
   */
  recordArtifact(
    id: number,
    a: {
      headSha: string;
      diffPath: string;
      filesChanged: number;
      insertions: number;
      deletions: number;
      meta?: GenerateArtifactMeta;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE opportunities
            SET head_sha = ?, diff_path = ?, files_changed = ?, insertions = ?, deletions = ?,
                artifact_json = ?,
                validation_json = NULL,
                approved_at = NULL, approved_by = NULL, approved_sha = NULL,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        a.headSha,
        a.diffPath,
        a.filesChanged,
        a.insertions,
        a.deletions,
        a.meta ? JSON.stringify(a.meta) : null,
        now(),
        id,
      );
  }

  /**
   * Record an honest no-op: generate ran, produced nothing, and said why.
   *
   * The escape hatch (`{"changed": false, "reason": …}`) is a first-class cheap outcome, not a
   * failure — the criterion may be stale, already satisfied, or impossible in scope. Any artifact
   * from a previous attempt is cleared at the same time, because the worktree that produced it has
   * just been removed and a diff path pointing at a deleted branch is worse than none.
   */
  recordNoChange(id: number, reason: string): void {
    this.db
      .prepare(
        `UPDATE opportunities
            SET artifact_json = ?, head_sha = NULL, diff_path = NULL,
                files_changed = 0, insertions = 0, deletions = 0, updated_at = ?
          WHERE id = ?`,
      )
      .run(JSON.stringify({ reason }), now(), id);
  }

  /** Store the validate stage's full result blob (baseline, after, regressions, self-review). */
  recordValidation(id: number, result: Record<string, unknown>): void {
    this.db
      .prepare("UPDATE opportunities SET validation_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(result), now(), id);
  }

  /** Clear evidence before a re-validation so a failed rerun cannot leave an old pass active. */
  clearOpportunityValidation(id: number): void {
    this.db
      .prepare("UPDATE opportunities SET validation_json = NULL, updated_at = ? WHERE id = ?")
      .run(now(), id);
  }

  /** Store the exact PR title/body the operator edited in the approve sheet. */
  setOpportunityPrText(id: number, title: string, body: string): void {
    this.db
      .prepare("UPDATE opportunities SET pr_title = ?, pr_body = ?, updated_at = ? WHERE id = ?")
      .run(title, body, now(), id);
  }

  /**
   * Copy magnitude from an elected finding onto the opportunity it was promoted into.
   *
   * DATA COPY ONLY. This used to also write `elected_at = COALESCE(elected_at, now())`, which
   * meant a machine-driven promotion silently satisfied the operator's #1 pre-spend gate: no
   * human, no `elected_by`, no assertion about the finding's status — and `missingGates` then
   * returned empty. It is `electOpportunity` alone that may write `elected_at`, and it takes the
   * human who did it. If a promoted finding should carry its election forward, the promoting code
   * must assert `finding.status === 'elected'` and call `electOpportunity(id, finding.electedBy)`
   * explicitly, so the audit trail names a person.
   */
  setOpportunityMagnitude(
    id: number,
    m: { impact: number | null; effort: number | null; confidence: number | null; findingId?: number | null },
  ): void {
    this.db
      .prepare(
        `UPDATE opportunities
            SET impact = ?, effort = ?, confidence = ?, finding_id = COALESCE(?, finding_id),
                updated_at = ?
          WHERE id = ?`,
      )
      .run(m.impact, m.effort, m.confidence, m.findingId ?? null, now(), id);
  }

  /**
   * Record a human decision and move the status in one statement.
   *
   * `approvedSha` is the load-bearing field: submit refuses when the branch has moved past it,
   * because an approval describes specific code, not a branch name.
   *
   * Leaving `approved` CLEARS the whole approval — sha, who and when. It used to COALESCE the sha
   * forward, so a rejected review kept the sha of the approval it had just revoked, and a
   * subsequent re-generate kept it too. That was harmless only because submit ANDs the sha check
   * with `status === "approved"`, i.e. the primary safety property depended on a second field
   * staying in sync by convention. One more `setOpportunityStatus(id, "approved")` call site
   * anywhere would have resurrected a dead approval.
   */
  recordDecision(
    id: number,
    d: {
      status: OpportunityStatus;
      approvedBy?: string | null;
      approvedSha?: string | null;
      note?: string | null;
    },
  ): void {
    const ts = now();
    const approving = d.status === "approved";
    this.db
      .prepare(
        `UPDATE opportunities
            SET status = ?,
                approved_at = CASE WHEN ? = 1 THEN ? ELSE NULL END,
                approved_by = CASE WHEN ? = 1 THEN COALESCE(?, approved_by) ELSE NULL END,
                approved_sha = CASE WHEN ? = 1 THEN COALESCE(?, approved_sha) ELSE NULL END,
                decision_note = COALESCE(?, decision_note),
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        d.status,
        approving ? 1 : 0,
        ts,
        approving ? 1 : 0,
        d.approvedBy ?? null,
        approving ? 1 : 0,
        d.approvedSha ?? null,
        d.note ?? null,
        ts,
        id,
      );
  }

  /** Count open (submitted-but-not-terminal) PRs for a repo — enforces one-PR-per-repo. */
  countOpenSubmissionsForRepo(repoId: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM submissions s
         JOIN opportunities o ON o.id = s.opportunity_id
         WHERE o.repo_id = ? AND s.outcome = 'pending' AND s.dry_run = 0`,
      )
      .get(repoId) as { n: number };
    return row.n;
  }

  /** Cumulative count for `maxOpportunitiesPerRepo` — the per-invocation cap never capped. */
  countOpportunitiesForRepo(repoId: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM opportunities WHERE repo_id = ?")
      .get(repoId) as { n: number };
    return row.n;
  }

  // --- submissions --------------------------------------------------------

  /**
   * Record a submission attempt.
   *
   * Two shapes: the original `(id, kind, prUrl)` positional form kept for existing callers, and
   * a draft form carrying the full PR metadata plus `dryRun` — a rehearsal must be recorded as a
   * rehearsal, never as a PR that silently vanished.
   */
  createSubmission(
    opportunityId: number,
    kind: SubmissionKind,
    prUrl: string | null,
  ): Submission;
  /** Record a submission attempt with full PR metadata. See the positional overload. */
  createSubmission(opportunityId: number, draft: SubmissionDraft): Submission;
  createSubmission(
    opportunityId: number,
    kindOrDraft: SubmissionKind | SubmissionDraft,
    prUrl: string | null = null,
  ): Submission {
    const d: SubmissionDraft =
      typeof kindOrDraft === "string" ? { kind: kindOrDraft, prUrl } : kindOrDraft;
    const info = this.db
      .prepare(
        `INSERT INTO submissions
           (opportunity_id, kind, pr_url, outcome, submitted_at,
            pr_number, head_branch, base_branch, fork_full_name, dry_run)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opportunityId,
        d.kind,
        d.prUrl ?? null,
        now(),
        d.prNumber ?? null,
        d.headBranch ?? null,
        d.baseBranch ?? null,
        d.forkFullName ?? null,
        d.dryRun ? 1 : 0,
      );
    return this.getSubmission(Number(info.lastInsertRowid))!;
  }

  getSubmission(id: number): Submission | null {
    const row = this.db.prepare("SELECT * FROM submissions WHERE id = ?").get(id) as
      | SubmissionRow
      | undefined;
    return row ? toSubmission(row) : null;
  }

  listSubmissionsByOutcome(outcome: SubmissionOutcome): Submission[] {
    return (
      this.db
        .prepare("SELECT * FROM submissions WHERE outcome = ? ORDER BY submitted_at")
        .all(outcome) as SubmissionRow[]
    ).map(toSubmission);
  }

  /** Every submission for one opportunity, newest first — the re-submission history. */
  listSubmissionsByOpportunity(opportunityId: number): Submission[] {
    return (
      this.db
        .prepare("SELECT * FROM submissions WHERE opportunity_id = ? ORDER BY submitted_at DESC")
        .all(opportunityId) as SubmissionRow[]
    ).map(toSubmission);
  }

  recordOutcome(
    id: number,
    outcome: SubmissionOutcome,
    feedback: string | null,
  ): void {
    this.db
      .prepare(
        "UPDATE submissions SET outcome = ?, maintainer_feedback = ?, outcome_at = ? WHERE id = ?",
      )
      .run(outcome, feedback, now(), id);
  }

  // --- runs (audit + cost) ------------------------------------------------

  /**
   * Append an audit row. Returns the new row id so a stage can attach it to a job.
   *
   * Every field beyond the original nine is optional, so existing callers are untouched while
   * stages are retrofitted to supply attribution (`repoId`, `tier`) and the G7 audit trail
   * (`provider`, `model`, `sessionId`, `isError`).
   */
  logRun(rec: Omit<RunRecord, "id" | "createdAt">): number {
    const info = this.db
      .prepare(
        `INSERT INTO runs
           (stage, target, ok, tokens_in, tokens_out, cost_usd, duration_ms, detail, created_at,
            repo_id, opportunity_id, finding_id, job_id, tier, model, provider, session_id,
            mode, budget_usd, cache_read_tokens, cache_creation_tokens, is_error,
            api_key_source, cost_is_estimate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.stage,
        rec.target,
        rec.ok ? 1 : 0,
        rec.tokensIn,
        rec.tokensOut,
        rec.costUsd,
        rec.durationMs,
        rec.detail,
        now(),
        rec.repoId ?? null,
        rec.opportunityId ?? null,
        rec.findingId ?? null,
        rec.jobId ?? null,
        rec.tier ?? null,
        rec.model ?? null,
        rec.provider ?? null,
        rec.sessionId ?? null,
        rec.mode ?? "live",
        rec.budgetUsd ?? null,
        rec.cacheReadTokens ?? null,
        rec.cacheCreationTokens ?? null,
        rec.isError ? 1 : 0,
        rec.apiKeySource ?? null,
        rec.costIsEstimate == null ? null : rec.costIsEstimate ? 1 : 0,
      );
    return Number(info.lastInsertRowid);
  }

  /**
   * Open a "started" audit row before a call spawns, and return its id.
   *
   * The row is `ok = 0` with a NULL cost until `completeRun` closes it. That asymmetry is
   * deliberate: a process killed mid-run leaves the row open, so an interrupted run is visible
   * as an interrupted run rather than vanishing without a trace or, worse, reading as a free
   * success. `detail` carries the RUN_STARTED sentinel so the boot sweep can find it.
   */
  startRun(rec: {
    stage: PipelineStage;
    target: string;
    tier?: string | null;
    mode?: RunMode | null;
    repoId?: number | null;
    opportunityId?: number | null;
    findingId?: number | null;
    jobId?: number | null;
    budgetUsd?: number | null;
  }): number {
    return this.logRun({
      stage: rec.stage,
      target: rec.target,
      ok: false,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      durationMs: null,
      detail: RUN_STARTED_DETAIL,
      tier: rec.tier ?? null,
      mode: rec.mode ?? "live",
      repoId: rec.repoId ?? null,
      opportunityId: rec.opportunityId ?? null,
      findingId: rec.findingId ?? null,
      jobId: rec.jobId ?? null,
      budgetUsd: rec.budgetUsd ?? null,
      isError: false,
    });
  }

  /**
   * Close a row opened by `startRun` with the call's real usage.
   *
   * Called on the success path AND on the failure path — a `ClaudeRunError` carries the usage it
   * observed before dying, and recording it is what stops the most expensive runs in the system
   * (the ones that time out) from being counted as $0.00 by the cap.
   */
  completeRun(
    id: number,
    patch: Partial<Omit<RunRecord, "id" | "createdAt" | "stage" | "target">>,
  ): void {
    this.db
      .prepare(
        `UPDATE runs
            SET ok = COALESCE(?, ok),
                tokens_in = COALESCE(?, tokens_in),
                tokens_out = COALESCE(?, tokens_out),
                cost_usd = COALESCE(?, cost_usd),
                duration_ms = COALESCE(?, duration_ms),
                detail = COALESCE(?, detail),
                tier = COALESCE(?, tier),
                model = COALESCE(?, model),
                provider = COALESCE(?, provider),
                session_id = COALESCE(?, session_id),
                budget_usd = COALESCE(?, budget_usd),
                cache_read_tokens = COALESCE(?, cache_read_tokens),
                cache_creation_tokens = COALESCE(?, cache_creation_tokens),
                is_error = COALESCE(?, is_error),
                api_key_source = COALESCE(?, api_key_source),
                cost_is_estimate = COALESCE(?, cost_is_estimate)
          WHERE id = ?`,
      )
      .run(
        patch.ok == null ? null : patch.ok ? 1 : 0,
        patch.tokensIn ?? null,
        patch.tokensOut ?? null,
        patch.costUsd ?? null,
        patch.durationMs ?? null,
        patch.detail ?? null,
        patch.tier ?? null,
        patch.model ?? null,
        patch.provider ?? null,
        patch.sessionId ?? null,
        patch.budgetUsd ?? null,
        patch.cacheReadTokens ?? null,
        patch.cacheCreationTokens ?? null,
        patch.isError == null ? null : patch.isError ? 1 : 0,
        patch.apiKeySource ?? null,
        patch.costIsEstimate == null ? null : patch.costIsEstimate ? 1 : 0,
        id,
      );
  }

  /**
   * Boot sweep for audit rows: mark every still-open `startRun` row as interrupted.
   *
   * Runs in the same sweep as `reapRunningJobs`. Without it a killed process leaves rows that
   * look eternally in-flight, and the operator cannot tell "running now" from "died in March".
   */
  reapStartedRuns(reason = "interrupted: process exited before the call completed"): number {
    const info = this.db
      .prepare("UPDATE runs SET detail = ?, is_error = 1 WHERE detail = ? AND ok = 0")
      .run(reason, RUN_STARTED_DETAIL);
    return info.changes;
  }

  /** Cumulative spend, optionally for one stage. The global budget gate reads this. */
  totalCostUsd(stage?: PipelineStage): number {
    const row = stage
      ? (this.db
          .prepare("SELECT COALESCE(SUM(cost_usd),0) AS c FROM runs WHERE stage = ?")
          .get(stage) as { c: number })
      : (this.db.prepare("SELECT COALESCE(SUM(cost_usd),0) AS c FROM runs").get() as {
          c: number;
        });
    return row.c;
  }

  /** Audit rows, newest first, filtered on any combination of the RunQuery fields. */
  listRuns(q: RunQuery = {}): RunRecord[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.stage) {
      where.push("stage = ?");
      params.push(q.stage);
    }
    if (q.tier) {
      where.push("tier = ?");
      params.push(q.tier);
    }
    if (q.repoId != null) {
      where.push("repo_id = ?");
      params.push(q.repoId);
    }
    if (q.opportunityId != null) {
      where.push("opportunity_id = ?");
      params.push(q.opportunityId);
    }
    if (q.findingId != null) {
      where.push("finding_id = ?");
      params.push(q.findingId);
    }
    if (q.jobId != null) {
      where.push("job_id = ?");
      params.push(q.jobId);
    }
    if (q.since) {
      where.push("created_at >= ?");
      params.push(q.since);
    }
    const sql =
      "SELECT * FROM runs" +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY created_at DESC, id DESC LIMIT ?";
    params.push(q.limit ?? 200);
    return (this.db.prepare(sql).all(...params) as RunRow[]).map(toRun);
  }

  /**
   * Total spend per repo, most expensive first.
   *
   * This is the query that could not exist before `runs.repo_id`: `target` is free text, so the
   * operator had no way to learn that rclone cost $4.31 before spending it a second time.
   * Rows with a null `repo_id` (research, discovery) are grouped under a null full name.
   */
  costByRepo(since?: string): RepoCost[] {
    const sql =
      `SELECT r.repo_id AS repo_id, p.full_name AS full_name,
              COALESCE(SUM(r.cost_usd),0) AS cost_usd, COUNT(*) AS runs
         FROM runs r LEFT JOIN repos p ON p.id = r.repo_id` +
      (since ? " WHERE r.created_at >= ?" : "") +
      " GROUP BY r.repo_id ORDER BY cost_usd DESC";
    const rows = (
      since ? this.db.prepare(sql).all(since) : this.db.prepare(sql).all()
    ) as { repo_id: number | null; full_name: string | null; cost_usd: number; runs: number }[];
    return rows.map((r) => ({
      repoId: r.repo_id,
      fullName: r.full_name,
      costUsd: r.cost_usd,
      runs: r.runs,
    }));
  }

  /** Total spend per invocation tier — the per-stage budget layer reads this. */
  costByTier(since?: string): TierCost[] {
    const sql =
      "SELECT tier, COALESCE(SUM(cost_usd),0) AS cost_usd, COUNT(*) AS runs FROM runs" +
      (since ? " WHERE created_at >= ?" : "") +
      " GROUP BY tier ORDER BY cost_usd DESC";
    const rows = (
      since ? this.db.prepare(sql).all(since) : this.db.prepare(sql).all()
    ) as { tier: string | null; cost_usd: number; runs: number }[];
    return rows.map((r) => ({ tier: r.tier, costUsd: r.cost_usd, runs: r.runs }));
  }

  /** Spend per UTC day, newest first — the `dailyUsd` budget layer and the spend chart. */
  costByDay(days = 30): DailyCost[] {
    const rows = this.db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day,
                COALESCE(SUM(cost_usd),0) AS cost_usd, COUNT(*) AS runs
           FROM runs GROUP BY day ORDER BY day DESC LIMIT ?`,
      )
      .all(days) as { day: string; cost_usd: number; runs: number }[];
    return rows.map((r) => ({ day: r.day, costUsd: r.cost_usd, runs: r.runs }));
  }

  /**
   * Spend since an ISO instant, optionally for one tier.
   *
   * `spentSince(startOfUtcDay())` is the daily cap; `spentSince(iso, "deep")` is the per-stage
   * cap. Both are pre-flight checks, so they must be cheap.
   */
  spentSince(sinceIso: string, tier?: string): number {
    const row = tier
      ? (this.db
          .prepare(
            "SELECT COALESCE(SUM(cost_usd),0) AS c FROM runs WHERE created_at >= ? AND tier = ?",
          )
          .get(sinceIso, tier) as { c: number })
      : (this.db
          .prepare("SELECT COALESCE(SUM(cost_usd),0) AS c FROM runs WHERE created_at >= ?")
          .get(sinceIso) as { c: number });
    return row.c;
  }

  /** Total spend attributed to one repo, straight from the audit log. */
  costForRepo(repoId: number): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(cost_usd),0) AS c FROM runs WHERE repo_id = ?")
      .get(repoId) as { c: number };
    return row.c;
  }

  // --- candidate cache (discovery dedup + cooldown) ------------------------

  /**
   * Persist an enriched candidate BEFORE the qualify call.
   *
   * Writing first means an 8-minute qualify timeout no longer discards ~30s of `gh` enrichment,
   * and the cooldown then covers every candidate enrichment touched rather than only the handful
   * that made the shortlist.
   */
  upsertCandidateCache(e: Omit<CandidateCacheEntry, "enrichedAt"> & { enrichedAt?: string }): void {
    this.db
      .prepare(
        `INSERT INTO candidate_cache
           (full_name, url, stars, primary_language, health_json, ai_policy, ai_policy_quote,
            shape, reject_reason, enriched_at, last_qualified_at)
         VALUES (@full_name, @url, @stars, @primary_language, @health_json, @ai_policy,
                 @ai_policy_quote, @shape, @reject_reason, @enriched_at, @last_qualified_at)
         ON CONFLICT(full_name) DO UPDATE SET
           url = excluded.url,
           stars = excluded.stars,
           primary_language = excluded.primary_language,
           health_json = excluded.health_json,
           ai_policy = COALESCE(excluded.ai_policy, candidate_cache.ai_policy),
           ai_policy_quote = COALESCE(excluded.ai_policy_quote, candidate_cache.ai_policy_quote),
           shape = COALESCE(excluded.shape, candidate_cache.shape),
           reject_reason = COALESCE(excluded.reject_reason, candidate_cache.reject_reason),
           enriched_at = excluded.enriched_at,
           last_qualified_at = COALESCE(excluded.last_qualified_at, candidate_cache.last_qualified_at)`,
      )
      .run({
        full_name: e.fullName,
        url: e.url,
        stars: e.stars,
        primary_language: e.primaryLanguage,
        health_json: JSON.stringify(e.health ?? {}),
        ai_policy: e.aiPolicy ?? null,
        ai_policy_quote: e.aiPolicyQuote ?? null,
        shape: e.shape ?? null,
        reject_reason: e.rejectReason ?? null,
        enriched_at: e.enrichedAt ?? now(),
        last_qualified_at: e.lastQualifiedAt ?? null,
      });
  }

  getCandidateCache(fullName: string): CandidateCacheEntry | null {
    const row = this.db
      .prepare("SELECT * FROM candidate_cache WHERE full_name = ?")
      .get(fullName) as CandidateRow | undefined;
    return row ? toCandidate(row) : null;
  }

  /** Mark a candidate as having been sent to the qualify call. */
  markCandidateQualified(fullName: string, at: string = now()): void {
    this.db
      .prepare("UPDATE candidate_cache SET last_qualified_at = ? WHERE full_name = ?")
      .run(at, fullName);
  }

  /**
   * The seen-set applied BEFORE enrichment: names enriched within `days`, plus anything
   * permanently rejected regardless of age (a set `reject_reason` means never again).
   */
  listKnownFullNames(days: number): Set<string> {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = this.db
      .prepare(
        "SELECT full_name FROM candidate_cache WHERE enriched_at >= ? OR reject_reason IS NOT NULL",
      )
      .all(cutoff) as { full_name: string }[];
    const set = new Set(rows.map((r) => r.full_name));
    for (const r of this.db.prepare("SELECT full_name FROM repos").all() as {
      full_name: string;
    }[]) {
      set.add(r.full_name);
    }
    return set;
  }

  // --- scan cursors (breadth actually advances) ---------------------------

  /** The page discovery should request next for this (language × star band). Defaults to 1. */
  getScanCursor(language: string, bandLo: number, bandHi: number): ScanCursor {
    const row = this.db
      .prepare("SELECT * FROM scan_cursors WHERE language = ? AND band_lo = ? AND band_hi = ?")
      .get(language, bandLo, bandHi) as CursorRow | undefined;
    return row
      ? toCursor(row)
      : { language, bandLo, bandHi, nextPage: 1, updatedAt: now() };
  }

  /** Advance (or reset) a band's cursor so the next run walks deeper, not over the same head. */
  setScanCursor(language: string, bandLo: number, bandHi: number, nextPage: number): void {
    this.db
      .prepare(
        `INSERT INTO scan_cursors (language, band_lo, band_hi, next_page, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(language, band_lo, band_hi) DO UPDATE SET
           next_page = excluded.next_page, updated_at = excluded.updated_at`,
      )
      .run(language, bandLo, bandHi, nextPage, now());
  }

  listScanCursors(): ScanCursor[] {
    return (
      this.db
        .prepare("SELECT * FROM scan_cursors ORDER BY language, band_lo")
        .all() as CursorRow[]
    ).map(toCursor);
  }

  // --- scan findings (the assessment layer) -------------------------------

  /**
   * Insert or refresh one assessment.
   *
   * Keyed on `(repo_id, headline)` so a re-scan updates in place rather than accumulating
   * near-duplicates. A finding already `elected`/`promoted`/`dismissed` keeps its status: a
   * cheap re-scan must never undo a human decision.
   */
  upsertFinding(repoId: number, draft: ScanFindingDraft, digestHash: string): ScanFinding {
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO scan_findings
           (repo_id, headline, area, rationale, impact, effort, confidence, suggested_type,
            entry_paths_json, verify_hint, status, digest_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?)
         ON CONFLICT(repo_id, headline) DO UPDATE SET
           area = excluded.area,
           rationale = excluded.rationale,
           impact = excluded.impact,
           effort = excluded.effort,
           confidence = excluded.confidence,
           suggested_type = excluded.suggested_type,
           entry_paths_json = excluded.entry_paths_json,
           verify_hint = excluded.verify_hint,
           digest_hash = excluded.digest_hash,
           updated_at = excluded.updated_at`,
      )
      .run(
        repoId,
        draft.headline,
        draft.area ?? null,
        draft.rationale,
        draft.impact,
        draft.effort,
        draft.confidence,
        draft.suggestedType ?? null,
        JSON.stringify(draft.entryPaths ?? []),
        draft.verifyHint ?? null,
        digestHash,
        ts,
        ts,
      );
    return this.findFindingByHeadline(repoId, draft.headline)!;
  }

  getFinding(id: number): ScanFinding | null {
    const row = this.db.prepare("SELECT * FROM scan_findings WHERE id = ?").get(id) as
      | FindingRow
      | undefined;
    return row ? toFinding(row) : null;
  }

  findFindingByHeadline(repoId: number, headline: string): ScanFinding | null {
    const row = this.db
      .prepare("SELECT * FROM scan_findings WHERE repo_id = ? AND headline = ?")
      .get(repoId, headline) as FindingRow | undefined;
    return row ? toFinding(row) : null;
  }

  /** Findings for a repo, highest impact first, optionally filtered by status. */
  listFindings(repoId: number, status?: FindingStatus): ScanFinding[] {
    const rows = status
      ? (this.db
          .prepare(
            "SELECT * FROM scan_findings WHERE repo_id = ? AND status = ? ORDER BY impact DESC, effort ASC",
          )
          .all(repoId, status) as FindingRow[])
      : (this.db
          .prepare(
            "SELECT * FROM scan_findings WHERE repo_id = ? ORDER BY impact DESC, effort ASC",
          )
          .all(repoId) as FindingRow[]);
    return rows.map(toFinding);
  }

  /**
   * Move a finding through the funnel gate.
   *
   * `elected` is the only door to expensive deep spend, and it is only ever opened by a human
   * clicking. That is what makes "money follows attention" a property of the schema.
   */
  setFindingStatus(id: number, status: FindingStatus): void {
    this.db
      .prepare("UPDATE scan_findings SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now(), id);
  }

  /** True when the repo's digest is unchanged and findings already exist — the zero-call path. */
  hasFreshFindings(repoId: number, digestHash: string): boolean {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM scan_findings WHERE repo_id = ? AND digest_hash = ?")
      .get(repoId, digestHash) as { n: number };
    return row.n > 0;
  }

  // --- validation baselines ------------------------------------------------

  /**
   * Cache a per-(repo, base_sha) baseline command run.
   *
   * The baseline is a property of the commit, not of the opportunity, so N opportunities on one
   * base pay for it once. Without it, a repo whose tests were already red upstream reads as "we
   * broke it" and every false rejection costs a full re-generate.
   */
  setValidationBaseline(repoId: number, baseSha: string, result: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO validation_baselines (repo_id, base_sha, result_json, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(repo_id, base_sha) DO UPDATE SET
           result_json = excluded.result_json, created_at = excluded.created_at`,
      )
      .run(repoId, baseSha, JSON.stringify(result), now());
  }

  getValidationBaseline(repoId: number, baseSha: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT result_json FROM validation_baselines WHERE repo_id = ? AND base_sha = ?")
      .get(repoId, baseSha) as { result_json: string } | undefined;
    return row ? json<Record<string, unknown> | null>(row.result_json, null) : null;
  }

  // --- jobs ----------------------------------------------------------------

  /** Enqueue a durable job. Returns the persisted row, whose id is the handle everywhere else. */
  createJob(draft: JobDraft): Job {
    const info = this.db
      .prepare(
        `INSERT INTO jobs
           (kind, state, mode, repo_id, opportunity_id, finding_id, label, params_json,
            resource_key, attempt, queued_at)
         VALUES (?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        draft.kind,
        draft.mode ?? "live",
        draft.repoId ?? null,
        draft.opportunityId ?? null,
        draft.findingId ?? null,
        draft.label,
        JSON.stringify(draft.params ?? {}),
        draft.resourceKey ?? null,
        draft.attempt ?? 1,
        now(),
      );
    return this.getJob(Number(info.lastInsertRowid))!;
  }

  getJob(id: number): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
    return row ? toJob(row) : null;
  }

  /** Jobs newest-first, optionally filtered by state and/or kind. */
  listJobs(q: { state?: JobState; kind?: JobKind; limit?: number } = {}): Job[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.state) {
      where.push("state = ?");
      params.push(q.state);
    }
    if (q.kind) {
      where.push("kind = ?");
      params.push(q.kind);
    }
    const sql =
      "SELECT * FROM jobs" +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY id DESC LIMIT ?";
    params.push(q.limit ?? 100);
    return (this.db.prepare(sql).all(...params) as JobRow[]).map(toJob);
  }

  /**
   * Atomically take the oldest runnable queued job and mark it running.
   *
   * "Runnable" excludes any job whose `resource_key` is already held by a running job: two jobs
   * on one repo share a `.git`, and `git worktree add`/`fetch` are not concurrency-safe. Jobs on
   * different repos are free to run in parallel. The SELECT and the UPDATE share a transaction
   * so two pumps can never claim the same row.
   *
   * IMMEDIATE, not deferred. A plain `db.transaction()` starts read-only and upgrades to a write
   * lock at the UPDATE; in WAL mode, if another connection committed in between, SQLite raises
   * SQLITE_BUSY_SNAPSHOT *immediately* — the busy timeout cannot retry it, because retrying would
   * mean silently reading a different snapshot. Two processes pumping one database produced ~35%
   * throws this way, and since every `pump()` call site is fire-and-forget those became
   * uncaughtException / unhandledRejection and killed the server with all its jobs. Taking the
   * write lock up front removes the upgrade entirely; the bounded retry below covers ordinary
   * contention.
   *
   * @param ownerPid  The process taking ownership (`process.pid`).
   * @param maxRunning Concurrency ceiling; the claim fails when it is already met.
   * @param only      Claim only this job id. `gfh work --job N` needs it: without it a worker
   *                  spawned for one job claims the OLDEST runnable job instead, which may be an
   *                  unrelated live job it then spends money on.
   * @param kinds     Restrict the claim to kinds the CALLER can actually run. Filtering here
   *                  rather than after the claim is what stops one unrunnable row from wedging
   *                  the whole queue: `jobs` is shared by every process, `gfh submit` writes
   *                  `submit` rows into it, and `gfh serve` deliberately binds no submit handler.
   *                  With `ORDER BY id ASC` the oldest queued submit row was claimed first on
   *                  every pass, released, and the pump gave up — so every runnable job BEHIND it
   *                  stayed queued forever. Not claiming it at all leaves the row untouched for a
   *                  worker that does know how, which is the outcome the release path wanted.
   */
  claimNextJob(
    ownerPid: number,
    maxRunning = 3,
    only?: number | null,
    kinds?: readonly JobKind[] | null,
  ): Job | null {
    const claim = this.db.transaction((): Job | null => {
      const running = this.db
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'running'")
        .get() as { n: number };
      if (running.n >= maxRunning) return null;

      // An empty list means "this caller can run nothing", which must claim nothing rather than
      // degrading to "no filter" — an `IN ()` that matched everything would be the worst outcome.
      if (kinds && kinds.length === 0) return null;
      const kindFilter = kinds ? ` AND kind IN (${kinds.map(() => "?").join(",")})` : "";

      const row = this.db
        .prepare(
          `SELECT * FROM jobs
            WHERE state = 'queued'
              AND cancel_requested = 0
              AND (? IS NULL OR id = ?)${kindFilter}
              AND (resource_key IS NULL OR resource_key NOT IN
                   (SELECT resource_key FROM jobs WHERE state = 'running' AND resource_key IS NOT NULL))
            ORDER BY id ASC LIMIT 1`,
        )
        .get(only ?? null, only ?? null, ...(kinds ?? [])) as JobRow | undefined;
      if (!row) return null;

      const ts = now();
      this.db
        .prepare(
          "UPDATE jobs SET state = 'running', owner_pid = ?, started_at = ?, heartbeat_at = ? WHERE id = ?",
        )
        .run(ownerPid, ts, ts, row.id);
      return this.getJob(row.id)!;
    }).immediate;

    // Ordinary contention (another process holding the write lock right now) IS retryable; a
    // failed claim must never be fatal, because the caller is a fire-and-forget pump.
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return claim();
      } catch (err) {
        lastErr = err;
        if (!/BUSY|locked/i.test((err as Error).message)) throw err;
        Atomics.wait(BUSY_SLEEP, 0, 0, 20 + Math.floor(Math.random() * 30));
      }
    }
    throw lastErr;
  }

  /** Persist the session id BEFORE spawning, so `--resume` never depends on parsing output. */
  setJobSession(id: number, sessionId: string): void {
    this.db.prepare("UPDATE jobs SET session_id = ? WHERE id = ?").run(sessionId, id);
  }

  /**
   * Record the spawned child's pid.
   *
   * This — not the owner pid — is what a cancel tree-kills. Without it a cancelled or crashed
   * job leaves an orphaned `claude.exe` that keeps spending with nothing watching it.
   */
  setJobChildPid(id: number, childPid: number | null): void {
    this.db.prepare("UPDATE jobs SET child_pid = ? WHERE id = ?").run(childPid, id);
  }

  setJobLogPath(id: number, logPath: string): void {
    this.db.prepare("UPDATE jobs SET log_path = ? WHERE id = ?").run(logPath, id);
  }

  /** Update phase/progress/message and stamp the heartbeat in one write. */
  updateJobProgress(
    id: number,
    p: { phase?: string; done?: number; total?: number | null; message?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE jobs
            SET phase = COALESCE(?, phase),
                progress_done = COALESCE(?, progress_done),
                progress_total = COALESCE(?, progress_total),
                message = COALESCE(?, message),
                heartbeat_at = ?
          WHERE id = ?`,
      )
      .run(p.phase ?? null, p.done ?? null, p.total ?? null, p.message ?? null, now(), id);
  }

  /** Liveness stamp from the owning loop — a watchdog reads it to spot a hung stage. */
  heartbeatJob(id: number): void {
    this.db.prepare("UPDATE jobs SET heartbeat_at = ? WHERE id = ?").run(now(), id);
  }

  /** Accumulate live spend from stream events, so cost survives a timeout or a cancel. */
  addJobCost(id: number, usd: number): void {
    if (!Number.isFinite(usd) || usd === 0) return;
    this.db.prepare("UPDATE jobs SET cost_usd = cost_usd + ? WHERE id = ?").run(usd, id);
  }

  /** Flag a cancel. The runner observes it and tree-kills `child_pid`. */
  requestJobCancel(id: number): boolean {
    const info = this.db
      .prepare(
        "UPDATE jobs SET cancel_requested = 1 WHERE id = ? AND state IN ('queued','running')",
      )
      .run(id);
    return info.changes > 0;
  }

  isJobCancelRequested(id: number): boolean {
    const row = this.db.prepare("SELECT cancel_requested FROM jobs WHERE id = ?").get(id) as
      | { cancel_requested: number }
      | undefined;
    return bool(row?.cancel_requested);
  }

  /** Move a job to a terminal state, recording the outcome and clearing the child pid. */
  finishJob(
    id: number,
    state: Extract<JobState, "succeeded" | "failed" | "cancelled">,
    o: { error?: string | null; result?: Record<string, unknown> | null } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE jobs
            SET state = ?, error = ?, result_json = ?, child_pid = NULL, finished_at = ?
          WHERE id = ?`,
      )
      .run(state, o.error ?? null, o.result ? JSON.stringify(o.result) : null, now(), id);
  }

  /**
   * DANGEROUS: fail every `running` job, ignoring liveness entirely.
   *
   * NEVER call this from a boot path. `gfh <stage> --background` spawns detached workers, so a
   * `running` row may belong to a live process that is nine minutes into a deep analyze and
   * actively spending — failing it would lose the row while the spend continues. The correct boot
   * sweep is `JobRegistry.reapOnBoot()`, which checks the owner pid AND the heartbeat.
   *
   * Kept only as an operator hammer for `gfh doctor` when the queue is genuinely wedged.
   */
  forceFailAllRunningJobs(reason = "force-failed by the operator"): Job[] {
    const stale = (
      this.db.prepare("SELECT * FROM jobs WHERE state = 'running'").all() as JobRow[]
    ).map(toJob);
    if (stale.length) {
      this.db
        .prepare(
          "UPDATE jobs SET state = 'failed', error = COALESCE(error, ?), finished_at = ? WHERE state = 'running'",
        )
        .run(reason, now());
    }
    return stale;
  }

  /**
   * Put a claimed job back on the queue, releasing its owner and resource key.
   *
   * The counterpart to `claimNextJob` for the case where the claiming process turns out not to be
   * able to run the job — a `kind` no handler in this process knows. The pump used to mark those
   * `failed`, destroying a request another worker (or a later build) could have served, directly
   * contradicting its own comment.
   */
  releaseJob(id: number): void {
    this.db
      .prepare(
        `UPDATE jobs SET state = 'queued', owner_pid = NULL, started_at = NULL, heartbeat_at = NULL
          WHERE id = ? AND state = 'running'`,
      )
      .run(id);
  }
}
