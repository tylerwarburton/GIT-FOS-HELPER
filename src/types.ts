/**
 * Shared domain vocabulary for the pipeline.
 *
 * Everything in the system is a work item moving through a status. These types are the
 * contract between stages; the SQLite store persists them and the orchestrator moves them
 * forward.
 */

// ---------------------------------------------------------------------------
// Contribution taxonomy
// ---------------------------------------------------------------------------

/** Ordered by defensibility — see DESIGN.md. Lower risk = earlier. */
export type ContributionType =
  | "lint_test_docs" // safe, objective, builds account history
  | "bug_fix" // reproducing failing test + fix — the flagship
  | "review_comment" // suggestions on an existing open PR
  | "refactor_perf"; // last; only on repos where we already merged

export const CONTRIBUTION_TYPES: ContributionType[] = [
  "lint_test_docs",
  "bug_fix",
  "review_comment",
  "refactor_perf",
];

// ---------------------------------------------------------------------------
// Repo
// ---------------------------------------------------------------------------

export type RepoStatus =
  | "discovered" // surfaced by discover, not yet qualified
  | "qualified" // passed qualify, eligible for analysis
  | "active" // currently in the per-repo pipeline
  | "paused" // temporarily skipped (rate limit, cooldown)
  | "blacklisted"; // never touch (policy forbids AI, operator opt-out, etc.)

/** Health/activity signals gathered during qualify. Used for ranking + rationale. */
export interface RepoHealth {
  contributorCount?: number;
  openIssues?: number;
  mergedPrsLast90d?: number;
  rejectedPrsLast90d?: number;
  hasContributingGuide?: boolean;
  hasPrTemplate?: boolean;
  hasCi?: boolean;
  /** True if templates/policy explicitly forbid AI-generated contributions. */
  forbidsAiContributions?: boolean;
  lastPushedAt?: string; // ISO
}

export interface Repo {
  id: number;
  fullName: string; // "owner/name"
  url: string;
  stars: number;
  primaryLanguage: string | null;
  health: RepoHealth;
  /** 0-100 qualify score from the research agent. */
  qualifyScore: number | null;
  /** Human-readable justification from the research agent. */
  qualifyRationale: string | null;
  status: RepoStatus;
  lastSeenAt: string; // ISO
  createdAt: string; // ISO
}

/** A discovered candidate before it becomes a persisted Repo row. */
export type RepoCandidate = Pick<
  Repo,
  "fullName" | "url" | "stars" | "primaryLanguage"
> & { health?: RepoHealth };

/** Research-agent output: a ranked candidate with reasoning + entry points. */
export interface ShortlistEntry {
  candidate: RepoCandidate;
  score: number; // 0-100
  rationale: string;
  /** Concrete places worth looking: issue refs, PR refs, subsystems. */
  suggestedEntryPoints: string[];
}

// ---------------------------------------------------------------------------
// Opportunity
// ---------------------------------------------------------------------------

export type OpportunityStatus =
  | "identified" // analyze found it; has a success criterion
  | "generating"
  | "generated" // branch + diff exist
  | "validating"
  | "validated" // tests/lint/build pass + self-review clean
  | "approved" // human said go
  | "submitting"
  | "submitted"
  | "merged"
  | "rejected"
  | "changes_requested"
  | "ignored"
  | "withdrawn"
  | "discarded"; // failed validation or human reject

export interface Opportunity {
  id: number;
  repoId: number;
  type: ContributionType;
  title: string;
  description: string;
  /**
   * The objective pass/fail signal that MUST exist before generate runs.
   * e.g. "test tests/foo_spec.js::handles-empty-input currently fails; will pass after fix".
   */
  successCriterion: string;
  /** Optional upstream reference this addresses (issue or PR). */
  target: { kind: "issue" | "pr" | "none"; ref?: string };
  branchName: string | null;
  status: OpportunityStatus;
  createdAt: string; // ISO
  updatedAt: string; // ISO
}

/** Analyze-stage output before persistence. */
export type OpportunityDraft = Pick<
  Opportunity,
  "type" | "title" | "description" | "successCriterion" | "target"
>;

// ---------------------------------------------------------------------------
// Submission
// ---------------------------------------------------------------------------

export type SubmissionKind = "pr" | "review_comment";

export type SubmissionOutcome =
  | "pending"
  | "merged"
  | "rejected"
  | "changes_requested"
  | "ignored";

export interface Submission {
  id: number;
  opportunityId: number;
  kind: SubmissionKind;
  prUrl: string | null;
  outcome: SubmissionOutcome;
  maintainerFeedback: string | null;
  submittedAt: string; // ISO
  outcomeAt: string | null; // ISO
}

// ---------------------------------------------------------------------------
// Runs (audit / cost log)
// ---------------------------------------------------------------------------

export type PipelineStage =
  | "discover"
  | "qualify"
  | "analyze"
  | "generate"
  | "validate"
  | "submit"
  | "track";

export interface RunRecord {
  id: number;
  stage: PipelineStage;
  target: string; // repo full name, opportunity id, etc.
  ok: boolean;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  durationMs: number | null;
  detail: string | null; // freeform note / error
  createdAt: string; // ISO
}
