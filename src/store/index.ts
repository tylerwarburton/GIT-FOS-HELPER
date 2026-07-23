/**
 * Typed data-access layer over SQLite (better-sqlite3, synchronous).
 *
 * Row<->domain mapping lives here so the rest of the codebase only ever sees the types in
 * types.ts. JSON columns (health, target) are (de)serialized at this boundary.
 */

import Database from "better-sqlite3";
import { readFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type {
  Opportunity,
  OpportunityDraft,
  OpportunityStatus,
  Repo,
  RepoCandidate,
  RepoHealth,
  RepoStatus,
  RunRecord,
  Submission,
  SubmissionKind,
  SubmissionOutcome,
  PipelineStage,
} from "../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const SCHEMA_PATH = resolve(__dirname, "schema.sql");
export const DEFAULT_DB_PATH = resolve(REPO_ROOT, "data", "gfh.db");

/** ISO timestamp. Isolated so tests can stub it if needed. */
const now = (): string => new Date().toISOString();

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
}

// ---------------------------------------------------------------------------
// Mappers
// ---------------------------------------------------------------------------

function toRepo(r: RepoRow): Repo {
  return {
    id: r.id,
    fullName: r.full_name,
    url: r.url,
    stars: r.stars,
    primaryLanguage: r.primary_language,
    health: JSON.parse(r.health_json) as RepoHealth,
    qualifyScore: r.qualify_score,
    qualifyRationale: r.qualify_rationale,
    status: r.status as RepoStatus,
    lastSeenAt: r.last_seen_at,
    createdAt: r.created_at,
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
    target: JSON.parse(r.target_json) as Opportunity["target"],
    branchName: r.branch_name,
    status: r.status as OpportunityStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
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
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class Store {
  private db: Database.Database;

  constructor(dbPath: string = DEFAULT_DB_PATH) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("foreign_keys = ON");
    this.db.exec(readFileSync(SCHEMA_PATH, "utf8"));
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

  /** Count open (submitted-but-not-terminal) PRs for a repo — enforces one-PR-per-repo. */
  countOpenSubmissionsForRepo(repoId: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM submissions s
         JOIN opportunities o ON o.id = s.opportunity_id
         WHERE o.repo_id = ? AND s.outcome = 'pending'`,
      )
      .get(repoId) as { n: number };
    return row.n;
  }

  // --- submissions --------------------------------------------------------

  createSubmission(
    opportunityId: number,
    kind: SubmissionKind,
    prUrl: string | null,
  ): Submission {
    const info = this.db
      .prepare(
        `INSERT INTO submissions (opportunity_id, kind, pr_url, outcome, submitted_at)
         VALUES (?, ?, ?, 'pending', ?)`,
      )
      .run(opportunityId, kind, prUrl, now());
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

  // --- runs (audit) -------------------------------------------------------

  logRun(rec: Omit<RunRecord, "id" | "createdAt">): void {
    this.db
      .prepare(
        `INSERT INTO runs (stage, target, ok, tokens_in, tokens_out, cost_usd, duration_ms, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
  }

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
}
