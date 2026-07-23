-- GIT-FOS-HELPER state store. Everything is a work item moving through a status.
-- JSON blobs (health, target) are stored as TEXT and parsed in the data-access layer.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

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
