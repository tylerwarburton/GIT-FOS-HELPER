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
  /**
   * GitHub's declared repository size in KILOBYTES, from the search/enrichment payload.
   *
   * The one pre-clone signal for what Tier 0 is about to pull. Tier 0 is honestly $0.00 in tokens
   * and was silently unbounded in DISK: `scanRepo` → `digestRepo` → `ensureBaseClone` is a full
   * `git clone --filter=blob:none` with a 20-minute timeout and no size limit, so a 24-repo sweep
   * front-loads gigabytes before a single token is spent. `brief.maxCloneMb` is enforced against
   * this. Lives on the health JSON blob deliberately — no column, so no migration against the
   * operator's populated database.
   */
  sizeKb?: number;
}

/**
 * Deterministic, zero-token summary of a checked-out repo (Tier 0).
 *
 * Computed from `git ls-files` / `git log` / manifest sniffing — no model involved. It is the
 * input the scan tier reasons over *instead of* exploring a clone with tools, which is the
 * single biggest cost lever in the system. Fields are optional because the producers land
 * incrementally; `hash` is what the zero-call short circuit compares.
 */
export interface RepoDigest {
  /** Stable hash of the digest content — unchanged hash + existing findings ⇒ no scan call. */
  hash?: string;
  /** File-extension histogram, e.g. { ".go": 812 }. */
  extensions?: Record<string, number>;
  /** Top-level directories by file count. */
  directories?: Record<string, number>;
  /** Paths ranked by recent churn (last ~90 days). */
  churn?: string[];
  /** Detected project commands, sniffed from manifests and CI workflows. */
  commands?: { test?: string; lint?: string; build?: string };
  /** First ~N lines of the README. */
  readmeHead?: string;
  /** Largest tracked files, biggest first. */
  largestFiles?: string[];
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

  // --- research/scan context (added in schema v2) --------------------------
  /** Upstream default branch, resolved from the clone — the PR base. */
  defaultBranch: string | null;
  /**
   * Concrete places worth looking, from the qualify call. Previously generated, paid for, and
   * discarded because no column existed; it is the cheapest lever we have on analyze cost.
   */
  entryPoints: string[];
  /** Latest Tier-0 digest, or null if the repo has never been digested. */
  digest: RepoDigest | null;
  /** Hash of `digest` — the scan-tier zero-call short circuit. */
  digestHash: string | null;
  lastScannedAt: string | null; // ISO
  lastDeepAnalyzedAt: string | null; // ISO
  /** Skip this repo until this instant (rate limit, re-analysis cooldown). ISO. */
  cooldownUntil: string | null;
  /** Set once a repo is permanently out: it is never sent to a model again. */
  rejectReason: string | null;
  /**
   * Denormalised rollups. `runs` stays the source of truth — see Store.costByRepo().
   *
   * All three tiers that spend against a repo are represented. `generateCostUsd` was missing,
   * which meant this rollup under-reported by the cost of the single most expensive tier.
   */
  scanCostUsd: number;
  deepCostUsd: number;
  generateCostUsd: number;

  // --- the repo-level human gate (schema v3) --------------------------------
  /**
   * When a human signed this repo off as somewhere we may open a pull request.
   *
   * Null means generate REFUSES on every opportunity in this repo, before a worktree exists and
   * before a `claude` process is spawned. Qualifying a repo is a machine judgment about project
   * health; approving it for work is a human judgment about whether we should contribute here at
   * all, and the two are deliberately not the same signal.
   */
  workApprovedAt: string | null; // ISO
  workApprovedBy: string | null;
  /** Free-text note recorded verbatim on approve/unapprove — the audit trail for the gate. */
  workApprovalNote: string | null;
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

  // --- generate artifact (added in schema v2) -----------------------------
  /** The scan_findings row this was promoted from, if it came via the elect gate. */
  findingId: number | null;
  /** Isolated checkout this change lives in — never the shared analyze clone. */
  worktreePath: string | null;
  /** The two commits that bound the diff. `baseSha` is where the worktree branched. */
  baseSha: string | null;
  headSha: string | null;
  /** Path to the written unified patch under data/diffs/. */
  diffPath: string | null;
  filesChanged: number | null;
  insertions: number | null;
  deletions: number | null;
  /** Generate-stage metadata: commit message, summary, declared vs actually-touched files. */
  artifact: GenerateArtifactMeta | null;
  /** Validate-stage result: baseline/after command runs, regressions, self-review. */
  validation: Record<string, unknown> | null;
  prTitle: string | null;
  prBody: string | null;

  // --- magnitude, denormalised from the elected finding --------------------
  impact: number | null;
  effort: number | null;
  confidence: number | null;
  /**
   * When a human elected this opportunity for work. THE GATE: generate refuses without it, so no
   * tokens are ever spent producing a PR the operator did not intend to submit. Electing is free
   * and reversible; dismissing clears it.
   */
  electedAt: string | null; // ISO
  /** Who elected it — the audit half of the gate. */
  electedBy: string | null;

  // --- approval audit trail ------------------------------------------------
  approvedAt: string | null; // ISO
  approvedBy: string | null;
  /**
   * The head sha the human actually approved. Submit refuses when this no longer matches the
   * branch — an approval describes specific code, not a name.
   */
  approvedSha: string | null;
  /** Free-text note for approve / request-changes / discard, recorded verbatim. */
  decisionNote: string | null;
  /** Bounds a long generate run so a SIGKILL cannot strand `generating` forever. ISO. */
  leaseUntil: string | null;
}

/** What the generate stage records about the change it produced. */
export interface GenerateArtifactMeta {
  commitMessage?: string;
  summary?: string;
  /** Files the model *said* it touched. */
  filesTouched?: string[];
  /** Files git saw change that the model did not declare — surfaced as an amber warning. */
  undeclaredFiles?: string[];
  /** Set when the model declined in scope: `{ changed: false, reason }`. */
  reason?: string;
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

  // --- PR metadata (added in schema v2) -----------------------------------
  prNumber: number | null;
  headBranch: string | null;
  baseBranch: string | null;
  /** The fork we pushed to, e.g. "Tyler-RNG/rclone". */
  forkFullName: string | null;
  /**
   * True when submit ran in dry-run (the default): the argv and rendered body were logged and
   * nothing left the machine. Recorded so a rehearsal never reads as a PR that vanished.
   */
  dryRun: boolean;
}

/** What a submit attempt records. `dryRun` defaults true at the stage, not here. */
export interface SubmissionDraft {
  kind: SubmissionKind;
  prUrl?: string | null;
  prNumber?: number | null;
  headBranch?: string | null;
  baseBranch?: string | null;
  forkFullName?: string | null;
  dryRun?: boolean;
}

// ---------------------------------------------------------------------------
// Runs (audit / cost log)
// ---------------------------------------------------------------------------

export type PipelineStage =
  | "discover"
  | "qualify"
  | "scan" // cheap toolless assessment over the Tier-0 digest
  | "analyze"
  | "generate"
  | "validate"
  | "review" // adversarial self-review, deliberately a fresh session
  | "submit"
  | "track";

/** Live spends tokens; stub is the deterministic offline fixture path. */
export type RunMode = "live" | "stub";

/**
 * One audited call or stage execution.
 *
 * Everything after `createdAt` is optional so the existing `logRun` callers keep compiling while
 * the stages are retrofitted one at a time; reads always populate them (as `null` where unset).
 * Two of them carry real weight:
 *
 *  - `repoId` — `target` is free text, so before this column there was no way to ask what a
 *    given repo has cost. Per-repo rollups are the whole point.
 *  - `provider` — the one field that can prove G7 held on a call. `firstParty` means the
 *    subscription paid; anything else means billing moved and we want to see it in red.
 */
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

  // --- attribution + audit (added in schema v2) ---------------------------
  repoId?: number | null;
  opportunityId?: number | null;
  findingId?: number | null;
  jobId?: number | null;
  /** Invocation profile name from src/claude/profiles.ts (qualify, scan, deep, generate, …). */
  tier?: string | null;
  model?: string | null;
  /** Model provider: Claude reports `firstParty`; the Codex adapter records `openai`. */
  provider?: string | null;
  /** Minted before spawn, so `--resume` needs no output parsing. */
  sessionId?: string | null;
  mode?: RunMode | null;
  /** The `--max-budget-usd` ceiling this call was given. */
  budgetUsd?: number | null;
  cacheReadTokens?: number | null;
  cacheCreationTokens?: number | null;
  /** Envelope-level `is_error`, kept distinct from `ok`: an auth failure can exit 0. */
  isError?: boolean | null;
  /**
   * `apiKeySource` from the run's `system/init` event — "none" under the subscription.
   *
   * This is the G7 audit trail. NULL means the CLI never reported it, which is a different fact
   * from "reported and verified" and must stay distinguishable: a ledger full of NULLs means the
   * pre-spend gate had nothing to check on those runs.
   */
  apiKeySource?: string | null;
  /**
   * True when `costUsd` came from the local price heuristic rather than the CLI's own figure —
   * i.e. this run was aborted before its terminal envelope. Without this flag every budget query
   * silently mixes measured spend with a deliberately-inflated estimate.
   */
  costIsEstimate?: boolean | null;
}

/** Filter for `Store.listRuns`. All fields are optional and AND together. */
export interface RunQuery {
  limit?: number;
  stage?: PipelineStage;
  tier?: string;
  repoId?: number;
  opportunityId?: number;
  /**
   * Scope to one scan finding. This is how `deepVerifyFinding` answers "has this election already
   * been spent?" — without it, one human election funds an unbounded number of $0.75 runs.
   */
  findingId?: number;
  jobId?: number;
  /** ISO lower bound on created_at, inclusive. */
  since?: string;
}

// ---------------------------------------------------------------------------
// Cost rollups
// ---------------------------------------------------------------------------

export interface RepoCost {
  repoId: number | null;
  fullName: string | null;
  costUsd: number;
  runs: number;
}

export interface TierCost {
  tier: string | null;
  costUsd: number;
  runs: number;
}

export interface DailyCost {
  /** YYYY-MM-DD, UTC — created_at is stored as an ISO string. */
  day: string;
  costUsd: number;
  runs: number;
}

// ---------------------------------------------------------------------------
// Jobs — the durable spine (schema v2)
// ---------------------------------------------------------------------------

/**
 * Open-ended by design: the previous in-memory job type was a closed
 * `"research" | "analyze"` union and could not express a single new stage.
 */
export type JobKind =
  | "research"
  | "scan"
  | "analyze"
  | "generate"
  | "validate"
  | "submit"
  | "track";

export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** States a job will never leave. Used by the registry's boot sweep and by the UI. */
export const TERMINAL_JOB_STATES: JobState[] = ["succeeded", "failed", "cancelled"];

export interface Job {
  id: number;
  kind: JobKind;
  state: JobState;
  mode: RunMode;
  repoId: number | null;
  opportunityId: number | null;
  findingId: number | null;
  /** Human label for the job list, e.g. "analyze rclone/rclone". */
  label: string;
  /** Stage-specific arguments, opaque to the registry. */
  params: Record<string, unknown>;
  /**
   * Mutual-exclusion key, e.g. "repo:12" or "opp:7". Jobs sharing one never run concurrently:
   * two jobs on a repo share a `.git`, and `git worktree add`/`fetch` are not concurrency-safe.
   */
  resourceKey: string | null;
  /** The process that owns the job loop. */
  ownerPid: number | null;
  /** The spawned `claude`/`git` child — this is what gets tree-killed to stop spend. */
  childPid: number | null;
  sessionId: string | null;
  phase: string | null;
  progressDone: number;
  progressTotal: number | null;
  message: string;
  error: string | null;
  result: Record<string, unknown> | null;
  costUsd: number;
  /** NDJSON log under data/jobs/. */
  logPath: string | null;
  cancelRequested: boolean;
  attempt: number;
  queuedAt: string; // ISO
  startedAt: string | null; // ISO
  /** Last liveness stamp from the owning loop. */
  heartbeatAt: string | null; // ISO
  finishedAt: string | null; // ISO
}

/** What a caller supplies to enqueue a job; everything else is defaulted by the store. */
export interface JobDraft {
  kind: JobKind;
  label: string;
  mode?: RunMode;
  repoId?: number | null;
  opportunityId?: number | null;
  findingId?: number | null;
  params?: Record<string, unknown>;
  resourceKey?: string | null;
  attempt?: number;
}

// ---------------------------------------------------------------------------
// Scan findings — the Tier-2 assessment layer (schema v2)
// ---------------------------------------------------------------------------

/**
 * `proposed` → the scan tier suggested it. `elected` → a human authorised deep spend on it.
 * `promoted` → it became a criterion-gated Opportunity. `dismissed` → never show it again.
 *
 * The elect step is the funnel gate: expensive spend only ever follows a click.
 */
export type FindingStatus = "proposed" | "elected" | "dismissed" | "promoted";

/**
 * An *assessment* — "one of the biggest things to improve" — which is deliberately a different
 * kind of thing from an Opportunity. An Opportunity must carry an objective, machine-checkable
 * success criterion (DESIGN.md's anti-slop rule); a finding need not, and so must never be
 * allowed to leak into `opportunities` without passing through the elect + deep-verify gate.
 */
export interface ScanFinding {
  id: number;
  repoId: number;
  headline: string;
  /** Subsystem or area of the codebase, if the model could name one. */
  area: string | null;
  rationale: string;
  /** 1-5 scales. Magnitude is the thing G2 asks for and nothing recorded before. */
  impact: number;
  effort: number;
  confidence: number;
  suggestedType: ContributionType | null;
  /** Concrete paths a deep verify should start from — the cost lever. */
  entryPaths: string[];
  /** How one would check this is real, e.g. a command to run. */
  verifyHint: string | null;
  status: FindingStatus;
  /** Digest hash this assessment described — lets the UI mark stale findings. */
  digestHash: string;
  createdAt: string; // ISO
  updatedAt: string; // ISO
}

/** Scan-stage output before persistence. */
export type ScanFindingDraft = Pick<
  ScanFinding,
  "headline" | "rationale" | "impact" | "effort" | "confidence"
> &
  Partial<Pick<ScanFinding, "area" | "suggestedType" | "entryPaths" | "verifyHint">>;

// ---------------------------------------------------------------------------
// Discovery caches — the zero-call short circuits (schema v2)
// ---------------------------------------------------------------------------

/** Never `false` on a throttled fetch — a rate limit must not fabricate an unhealthy repo. */
export type AiPolicyVerdict = "allowed" | "forbidden" | "unknown";

/**
 * An enriched candidate, persisted BEFORE the qualify call.
 *
 * Two jobs: it is the seen-set/cooldown that stops every run re-enriching (~50 serial `gh`
 * spawns) repos it already knows, and it means an 8-minute qualify timeout no longer discards
 * ~30s of enrichment work.
 */
export interface CandidateCacheEntry {
  fullName: string;
  url: string;
  stars: number;
  primaryLanguage: string | null;
  health: RepoHealth;
  aiPolicy: AiPolicyVerdict | null;
  /** ≤400 chars of the matching sentence — evidence, not a 2,000-char excerpt. */
  aiPolicyQuote: string | null;
  /** Coarse repo shape from the prescan (monorepo, library, app…). */
  shape: string | null;
  /** Set ⇒ this candidate is never sent to a model again. */
  rejectReason: string | null;
  enrichedAt: string; // ISO
  lastQualifiedAt: string | null; // ISO
}

/**
 * Where the next discovery search should resume for one (language × star band).
 *
 * `sort=stars` with no `page` returns the same head of the distribution every run — which is why
 * all 11 live repos sit in a 52k-60k star band. Persisting the cursor is what makes consecutive
 * scans walk deeper instead of re-fetching the top.
 */
export interface ScanCursor {
  language: string;
  bandLo: number;
  bandHi: number;
  nextPage: number;
  updatedAt: string; // ISO
}
