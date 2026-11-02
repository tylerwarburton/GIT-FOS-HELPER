/**
 * Schema migrations, ordered and versioned by `PRAGMA user_version`.
 *
 * WHY THIS EXISTS
 * ---------------
 * The store used to `exec()` a schema.sql full of `CREATE TABLE IF NOT EXISTS` on every open.
 * That is not a migration mechanism — it is a *first-run* mechanism. Against an already
 * populated database (the operator's live `data/gfh.db`: 11 repos, 4 opportunities, 4 runs,
 * $4.31 of recorded spend) every `CREATE TABLE IF NOT EXISTS` silently no-ops, so a new column
 * added to that file would never appear and the very next query referencing it would die with
 * `no such column`. Every later step of the plan needs new columns. So the ordering mechanism
 * has to land before the columns do.
 *
 * SHAPE OF THE MECHANISM
 * ----------------------
 * `user_version` is a 32-bit integer in the SQLite file header. It costs nothing to read, it is
 * transactional, and it needs no bookkeeping table of its own. The runner walks MIGRATIONS in
 * ascending order, skips anything at or below the current version, and applies the rest — each
 * one inside a single transaction that also bumps the version. A crash mid-migration therefore
 * rolls back completely: the database is always exactly at some declared version, never between
 * two of them. Re-opening the database re-runs nothing.
 *
 * WHY ALL THE FORWARD DDL IS IN ONE MIGRATION
 * -------------------------------------------
 * v2 deliberately adds every column and table that plan steps 3-12 will need — worktrees,
 * diffs, approval audit, jobs, findings, caches, cost attribution — *ahead of their consumers*.
 * Columns are free until something writes them; a migration sequence that grows one step at a
 * time is not. Landing it in one shot means every later step is pure application code with zero
 * schema churn, and the operator migrates their live database exactly once.
 *
 * WHY THE SQL IS INLINE TS AND NOT A .sql FILE
 * --------------------------------------------
 * `readFileSync(resolve(__dirname, "schema.sql"))` resolved to `dist/store/schema.sql`, which
 * `tsc` never emits — so `node dist/cli.js` died with ENOENT while `npm run build` reported
 * success. Inlining the DDL as template literals makes the compiled output self-contained and
 * removes an entire class of packaging bug.
 */

/** One ordered, transactional schema step. `up` entries are exec'd in array order. */
export interface Migration {
  version: number;
  /** Human note for `gfh doctor` / logs. */
  label: string;
  up: string[];
}

// ---------------------------------------------------------------------------
// v1 — the original schema, verbatim.
//
// This is a byte-for-behaviour copy of the deleted schema.sql (minus its PRAGMA lines, which
// are connection-level settings and belong in the Store constructor, not in a transaction).
// Against the live database every statement is a no-op, which is exactly the point: an existing
// v0 file is *declared* to be at v1 without being touched, and only then do the v2 ALTERs run.
// ---------------------------------------------------------------------------

const V1_CORE = `
CREATE TABLE IF NOT EXISTS repos (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name          TEXT NOT NULL UNIQUE,
  url                TEXT NOT NULL,
  stars              INTEGER NOT NULL DEFAULT 0,
  primary_language   TEXT,
  health_json        TEXT NOT NULL DEFAULT '{}',
  qualify_score      INTEGER,
  qualify_rationale  TEXT,
  status             TEXT NOT NULL DEFAULT 'discovered',
  last_seen_at       TEXT NOT NULL,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_repos_status ON repos(status);

CREATE TABLE IF NOT EXISTS opportunities (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id            INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  type               TEXT NOT NULL,
  title              TEXT NOT NULL,
  description        TEXT NOT NULL,
  success_criterion  TEXT NOT NULL,
  target_json        TEXT NOT NULL DEFAULT '{"kind":"none"}',
  branch_name        TEXT,
  status             TEXT NOT NULL DEFAULT 'identified',
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_opp_repo ON opportunities(repo_id);
CREATE INDEX IF NOT EXISTS idx_opp_status ON opportunities(status);

CREATE TABLE IF NOT EXISTS submissions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  opportunity_id      INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL,
  pr_url              TEXT,
  outcome             TEXT NOT NULL DEFAULT 'pending',
  maintainer_feedback TEXT,
  submitted_at        TEXT NOT NULL,
  outcome_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_sub_opp ON submissions(opportunity_id);
CREATE INDEX IF NOT EXISTS idx_sub_outcome ON submissions(outcome);

CREATE TABLE IF NOT EXISTS runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  stage        TEXT NOT NULL,
  target       TEXT NOT NULL,
  ok           INTEGER NOT NULL,
  tokens_in    INTEGER,
  tokens_out   INTEGER,
  cost_usd     REAL,
  duration_ms  INTEGER,
  detail       TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_stage ON runs(stage);
`;

// ---------------------------------------------------------------------------
// v2 — the entire forward schema.
//
// Split into one exec block per table so a failure names the table it failed on. All of them run
// inside the SAME transaction, so the whole of v2 is still atomic.
//
// SQLite constraint worth knowing: `ALTER TABLE … ADD COLUMN` may carry a REFERENCES clause only
// when the column's default is NULL, and may carry NOT NULL only with a non-NULL constant
// default. Every statement below respects both.
// ---------------------------------------------------------------------------

/**
 * repos — research context that today is generated, paid for, and thrown away.
 *
 * `entry_points_json` is the headline fix: `ShortlistEntry.suggestedEntryPoints` is produced by
 * the qualify call and dropped at the persistence boundary because no column existed. It is the
 * cheapest available lever on analyze cost — telling the analyzer where to look — and we were
 * buying it and binning it.
 *
 * `digest_hash` is the zero-call short circuit: an unchanged digest with findings already on
 * file means the scan tier makes NO call at all, rather than a cheap one.
 *
 * `scan_cost_usd` / `deep_cost_usd` are a denormalised per-repo rollup. `runs` remains the
 * source of truth (see `costByRepo()`); these exist so a repo list can render its own money
 * without a join per row, and are maintained by `Store.addRepoCost`.
 */
const V2_REPOS = `
ALTER TABLE repos ADD COLUMN default_branch TEXT;
ALTER TABLE repos ADD COLUMN entry_points_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE repos ADD COLUMN digest_json TEXT;
ALTER TABLE repos ADD COLUMN digest_hash TEXT;
ALTER TABLE repos ADD COLUMN last_scanned_at TEXT;
ALTER TABLE repos ADD COLUMN last_deep_analyzed_at TEXT;
ALTER TABLE repos ADD COLUMN cooldown_until TEXT;
ALTER TABLE repos ADD COLUMN reject_reason TEXT;
ALTER TABLE repos ADD COLUMN scan_cost_usd REAL NOT NULL DEFAULT 0;
ALTER TABLE repos ADD COLUMN deep_cost_usd REAL NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_repos_scanned ON repos(last_scanned_at);
`;

/**
 * opportunities — the G3 artifact and the G4 approval audit trail.
 *
 * Everything a human needs to review a change locally lives here: where the worktree is, which
 * two commits bound the diff, where the patch file was written, and how big it is. The approval
 * triple (`approved_at`/`approved_by`/`approved_sha`) is what lets submit refuse a stale
 * approval — the instant the branch moves past `approved_sha`, the human's "go" no longer
 * describes the code being pushed.
 *
 * `impact`/`effort`/`confidence` are denormalised from the elected `scan_findings` row so the
 * opportunity screen can render magnitude without a join, and so an opportunity that came from
 * the deep tier directly (no finding) can still carry one.
 *
 * `lease_until` bounds a generate run: a SIGKILLed generate leaves `generating` in the database
 * forever otherwise, and no `finally` block can promise to clean that up.
 *
 * NOTE, deliberately: no `UNIQUE (repo_id, title)` index. The live database is populated and an
 * un-deduplicated unique index can fail mid-migration and brick the store on the very first
 * migrated open. The JS-side dedup in `findOpportunityByTitle` stays authoritative; the index
 * below is a plain lookup index, not a constraint.
 */
const V2_OPPORTUNITIES = `
ALTER TABLE opportunities ADD COLUMN finding_id INTEGER;
ALTER TABLE opportunities ADD COLUMN worktree_path TEXT;
ALTER TABLE opportunities ADD COLUMN base_sha TEXT;
ALTER TABLE opportunities ADD COLUMN head_sha TEXT;
ALTER TABLE opportunities ADD COLUMN diff_path TEXT;
ALTER TABLE opportunities ADD COLUMN files_changed INTEGER;
ALTER TABLE opportunities ADD COLUMN insertions INTEGER;
ALTER TABLE opportunities ADD COLUMN deletions INTEGER;
ALTER TABLE opportunities ADD COLUMN artifact_json TEXT;
ALTER TABLE opportunities ADD COLUMN validation_json TEXT;
ALTER TABLE opportunities ADD COLUMN pr_title TEXT;
ALTER TABLE opportunities ADD COLUMN pr_body TEXT;
ALTER TABLE opportunities ADD COLUMN impact INTEGER;
ALTER TABLE opportunities ADD COLUMN effort INTEGER;
ALTER TABLE opportunities ADD COLUMN confidence INTEGER;
ALTER TABLE opportunities ADD COLUMN elected_at TEXT;
ALTER TABLE opportunities ADD COLUMN approved_at TEXT;
ALTER TABLE opportunities ADD COLUMN approved_by TEXT;
ALTER TABLE opportunities ADD COLUMN approved_sha TEXT;
ALTER TABLE opportunities ADD COLUMN decision_note TEXT;
ALTER TABLE opportunities ADD COLUMN lease_until TEXT;
CREATE INDEX IF NOT EXISTS idx_opp_repo_title ON opportunities(repo_id, title);
`;

/**
 * runs — cost attribution and the G7 audit trail.
 *
 * `target` is free text, so today there is literally no way to ask "what has rclone cost me?"
 * — the operator cannot learn that a repo cost $4.31 before spending it a second time.
 * `repo_id` makes the rollup a GROUP BY.
 *
 * `provider` is the one field that can *prove* G7 held on a given call (`firstParty` vs
 * anything else). It was being parsed and discarded. `is_error` is the envelope-level failure
 * flag, kept distinct from `ok`: an auth failure can exit 0 with `is_error: true`, and
 * collapsing the two is how that gets recorded as a clean success.
 *
 * Cache tokens matter more than they look: a $4.31 run logged `tokens_in = 9` because only
 * `usage.input_tokens` was read and the cache columns did not exist.
 */
const V2_RUNS = `
ALTER TABLE runs ADD COLUMN repo_id INTEGER REFERENCES repos(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN opportunity_id INTEGER REFERENCES opportunities(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN finding_id INTEGER;
ALTER TABLE runs ADD COLUMN job_id INTEGER;
ALTER TABLE runs ADD COLUMN tier TEXT;
ALTER TABLE runs ADD COLUMN model TEXT;
ALTER TABLE runs ADD COLUMN provider TEXT;
ALTER TABLE runs ADD COLUMN session_id TEXT;
ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'live';
ALTER TABLE runs ADD COLUMN budget_usd REAL;
ALTER TABLE runs ADD COLUMN cache_read_tokens INTEGER;
ALTER TABLE runs ADD COLUMN cache_creation_tokens INTEGER;
ALTER TABLE runs ADD COLUMN is_error INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_runs_repo    ON runs(repo_id);
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at);
CREATE INDEX IF NOT EXISTS idx_runs_tier    ON runs(tier);
`;

/**
 * submissions — PR metadata for the submit stage.
 *
 * The table has existed since day one with zero writers. These columns are what a real
 * `gh pr create` needs to record afterwards, plus `dry_run`: submit defaults to dry-run, and a
 * dry run must be recorded as such rather than looking like a PR that quietly vanished.
 */
const V2_SUBMISSIONS = `
ALTER TABLE submissions ADD COLUMN pr_number INTEGER;
ALTER TABLE submissions ADD COLUMN head_branch TEXT;
ALTER TABLE submissions ADD COLUMN base_branch TEXT;
ALTER TABLE submissions ADD COLUMN fork_full_name TEXT;
ALTER TABLE submissions ADD COLUMN dry_run INTEGER NOT NULL DEFAULT 0;
`;

/**
 * Tier-0 caches — the zero-Claude-token short circuits that make breadth affordable.
 *
 * `candidate_cache` is the seen-set and cooldown discovery has never had: every run currently
 * re-enriches (~50 serial `gh` spawns) and re-sends repos it already qualified. It is written
 * BEFORE the qualify call so a timeout does not discard the enrichment work, and a set
 * `reject_reason` means a candidate is never sent to a model again.
 *
 * `scan_cursors` is why breadth actually advances: `sort=stars` with no `page` returns the same
 * head of the distribution every run — all 11 live repos sit in a 52k-60k star band. Persisting
 * a page cursor per (language, star band) makes consecutive scans walk deeper.
 */
const V2_CACHES = `
CREATE TABLE IF NOT EXISTS candidate_cache (
  full_name         TEXT PRIMARY KEY,
  url               TEXT NOT NULL,
  stars             INTEGER NOT NULL DEFAULT 0,
  primary_language  TEXT,
  health_json       TEXT NOT NULL DEFAULT '{}',
  ai_policy         TEXT,
  ai_policy_quote   TEXT,
  shape             TEXT,
  reject_reason     TEXT,
  enriched_at       TEXT NOT NULL,
  last_qualified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cand_enriched ON candidate_cache(enriched_at);

CREATE TABLE IF NOT EXISTS scan_cursors (
  language   TEXT NOT NULL,
  band_lo    INTEGER NOT NULL,
  band_hi    INTEGER NOT NULL,
  next_page  INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (language, band_lo, band_hi)
);
`;

/**
 * scan_findings — the Tier-2 assessment layer.
 *
 * This is the decisive modelling choice of the whole plan: an *assessment* ("the biggest things
 * to improve") is different in kind from a *criterion-gated work item*. Mixing them into
 * `opportunities` would dissolve DESIGN.md's anti-slop rule, which requires every opportunity to
 * carry an objective, machine-checkable success criterion.
 *
 * Keeping them apart also makes "money follows attention" a schema property rather than a
 * convention: findings are cheap and plentiful, and expensive deep spend only ever happens after
 * an operator moves one to `elected`.
 *
 * `digest_hash` is stamped on the finding so a re-scan can tell "this assessment describes the
 * tree as it is now" from "this assessment is stale".
 */
const V2_FINDINGS = `
CREATE TABLE IF NOT EXISTS scan_findings (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id          INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  headline         TEXT NOT NULL,
  area             TEXT,
  rationale        TEXT NOT NULL,
  impact           INTEGER NOT NULL,
  effort           INTEGER NOT NULL,
  confidence       INTEGER NOT NULL,
  suggested_type   TEXT,
  entry_paths_json TEXT NOT NULL DEFAULT '[]',
  verify_hint      TEXT,
  status           TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed','elected','dismissed','promoted')),
  digest_hash      TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (repo_id, headline)
);
CREATE INDEX IF NOT EXISTS idx_find_repo ON scan_findings(repo_id, status);
`;

/**
 * jobs — the durable job spine.
 *
 * Today job state is one in-memory module singleton: it dies with the process, the CLI cannot
 * see a server-started job, and after a restart the console cheerfully reports "idle" while an
 * orphaned `claude.exe` keeps spending. Putting the record in SQLite is what makes terminal and
 * browser see one shared reality.
 *
 * `child_pid` specifically — not just the owner pid — because the child is what you tree-kill to
 * stop spend. `session_id` is minted before spawn so `--resume` needs no output parsing.
 * `resource_key` ('repo:12', 'opp:7') is what makes parallel breadth safe: two jobs on one repo
 * share a `.git`, and `git worktree add`/`fetch` are not concurrency-safe, so same-resource jobs
 * serialise while different repos run in parallel.
 */
const V2_JOBS = `
CREATE TABLE IF NOT EXISTS jobs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  kind             TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'queued',
  mode             TEXT NOT NULL DEFAULT 'live',
  repo_id          INTEGER,
  opportunity_id   INTEGER,
  finding_id       INTEGER,
  label            TEXT NOT NULL,
  params_json      TEXT NOT NULL DEFAULT '{}',
  resource_key     TEXT,
  owner_pid        INTEGER,
  child_pid        INTEGER,
  session_id       TEXT,
  phase            TEXT,
  progress_done    INTEGER NOT NULL DEFAULT 0,
  progress_total   INTEGER,
  message          TEXT NOT NULL DEFAULT '',
  error            TEXT,
  result_json      TEXT,
  cost_usd         REAL NOT NULL DEFAULT 0,
  log_path         TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  attempt          INTEGER NOT NULL DEFAULT 1,
  queued_at        TEXT NOT NULL,
  started_at       TEXT,
  heartbeat_at     TEXT,
  finished_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);
CREATE INDEX IF NOT EXISTS idx_jobs_resource ON jobs(resource_key, state);
CREATE INDEX IF NOT EXISTS idx_jobs_queued ON jobs(queued_at);
`;

/**
 * validation_baselines — per (repo, base_sha) baseline test/lint/build results.
 *
 * Without a baseline, a repo whose tests were already red upstream reads as "we broke it", and
 * every false rejection costs a full re-generate. The baseline is a property of the commit, not
 * of the opportunity, so caching it here means N opportunities on one base commit pay for it
 * once.
 */
const V2_BASELINES = `
CREATE TABLE IF NOT EXISTS validation_baselines (
  repo_id     INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  base_sha    TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (repo_id, base_sha)
);
`;

/**
 * v3 — the human gates that must be passed BEFORE generate spends a token.
 *
 * The operator's directive: discovery of repos and of opportunities may be automatic, but a human
 * must pick which opportunities are acted on, and must have signed off on the repo, before any
 * generate tokens are spent. Generate is the first expensive operator-facing spend in the
 * pipeline, so the gate is enforced there — and a gate is only enforceable if its state is
 * durable, which means columns.
 *
 * Two independent gates, deliberately not collapsed into one:
 *   - `opportunities.elected_at` / `elected_by` — a human chose THIS work item. (v2 already added
 *     `elected_at` for the scan-finding funnel; `elected_by` is the audit half it was missing.)
 *   - `repos.work_approved_at` / `work_approved_by` / `work_approval_note` — a human signed off on
 *     the REPO as somewhere we may open a pull request at all. Electing an opportunity on a repo
 *     nobody approved must not be enough, because the repo-level judgment (does this project want
 *     outside contributions? does its policy allow AI assistance?) is a different question from
 *     "is this a good change?".
 *
 * This is a NEW migration rather than an edit to v2 because v2 has already run against the
 * operator's live database. Published migrations are immutable; the runner only ever appends.
 */
const V3_HUMAN_GATES = `
ALTER TABLE opportunities ADD COLUMN elected_by TEXT;
ALTER TABLE repos ADD COLUMN work_approved_at TEXT;
ALTER TABLE repos ADD COLUMN work_approved_by TEXT;
ALTER TABLE repos ADD COLUMN work_approval_note TEXT;
CREATE INDEX IF NOT EXISTS idx_repos_work_approved ON repos(work_approved_at);
`;

/**
 * v4 — the G7 audit columns and the third cost bucket.
 *
 * `api_key_source` is the single strongest piece of evidence a run produces that billing stayed
 * on the subscription: it is what the pre-spend gate reads, and until now it existed only in a
 * per-job NDJSON file that is neither queryable nor written for non-job runs. Persisting it means
 * a past run can actually be audited rather than merely having been checked at the time.
 *
 * `cost_is_estimate` separates money the CLI measured from the deliberately-inflated local
 * heuristic an aborted run falls back to. Without it every budget query silently mixes the two.
 *
 * `generate_cost_usd` completes the per-repo rollup, which previously had a column for scan and
 * deep and nothing for the most expensive tier in the system.
 */
const V4_AUDIT_COLUMNS = `
ALTER TABLE runs ADD COLUMN api_key_source TEXT;
ALTER TABLE runs ADD COLUMN cost_is_estimate INTEGER;
ALTER TABLE repos ADD COLUMN generate_cost_usd REAL NOT NULL DEFAULT 0;
`;

/** Every migration, ascending. Never renumber or edit a published entry — only append. */
export const MIGRATIONS: Migration[] = [
  { version: 1, label: "initial schema", up: [V1_CORE] },
  {
    version: 2,
    label: "forward schema: artifacts, approval audit, jobs, findings, caches, cost attribution",
    up: [
      V2_REPOS,
      V2_OPPORTUNITIES,
      V2_RUNS,
      V2_SUBMISSIONS,
      V2_CACHES,
      V2_FINDINGS,
      V2_JOBS,
      V2_BASELINES,
    ],
  },
  {
    version: 3,
    label: "human gates: per-repo work approval + opportunity election audit",
    up: [V3_HUMAN_GATES],
  },
  {
    version: 4,
    label: "G7 audit trail: runs.api_key_source, runs.cost_is_estimate, repos.generate_cost_usd",
    up: [V4_AUDIT_COLUMNS],
  },
];

/** The version a freshly-migrated database ends up at. */
export const SCHEMA_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1]!.version;

/** Minimal surface of better-sqlite3 the runner needs — keeps this module trivially testable. */
export interface MigratableDb {
  pragma(source: string, options?: { simple?: boolean }): unknown;
  exec(sql: string): unknown;
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R;
}

/**
 * Apply every migration newer than the database's `user_version`, each in its own transaction.
 *
 * Idempotent: calling it on an up-to-date database does nothing and touches no pages. Ordered:
 * migrations run ascending, and a failure aborts before any later one starts. Atomic per
 * migration: the version bump shares the transaction with the DDL, so the file is never left
 * describing a version it does not actually have.
 *
 * @param db      An open database (better-sqlite3 `Database`).
 * @param verbose Optional sink for one line per applied migration.
 * @returns The versions actually applied, in order — empty when already current.
 */
export function migrate(db: MigratableDb, verbose?: (msg: string) => void): number[] {
  const current = Number(db.pragma("user_version", { simple: true }) ?? 0);
  const applied: number[] = [];
  let at = current;

  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    const run = db.transaction(() => {
      for (const stmt of m.up) db.exec(stmt);
      db.exec(`PRAGMA user_version = ${m.version}`);
    });
    try {
      run();
    } catch (err) {
      throw new Error(
        `migration v${m.version} (${m.label}) failed and was rolled back; ` +
          `database remains at v${at}: ${(err as Error).message}`,
        { cause: err },
      );
    }
    at = m.version;
    applied.push(m.version);
    verbose?.(`migrated to schema v${m.version} — ${m.label}`);
  }

  return applied;
}
