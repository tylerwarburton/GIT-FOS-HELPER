/**
 * Pipeline driver. Owns the state transitions between stages.
 *
 * Two things changed here when the job spine landed, and both are about money telling the truth.
 *
 * COST IS RECORDED ON EVERY PATH. Both stages previously hardcoded `costUsd: null` on failure and
 * `runResearch` hardcoded it on success too, so all three live qualify rows carried a NULL cost
 * and the cap was blind to an entire stage. Now every call opens a `runs` row before it spawns
 * (so a killed process still leaves a trace), and closes it from real usage on success, failure
 * AND timeout — a `ClaudeRunError` carries the usage it observed before dying, which is exactly
 * the spend that used to vanish. Attribution (`repo_id`, `tier`, `model`, `provider`,
 * `session_id`, cache tokens) goes in at the same time, so `costByRepo`/`costByTier` stop
 * bucketing everything under NULL.
 *
 * EVERY STAGE IS GATED. `runResearch` never called `assertWithinBudget` at all. Both stages now
 * go through the BudgetEngine, and the remaining headroom is pushed down into the call itself as
 * `--max-budget-usd`, so the cap bounds the run in progress rather than only the decision to
 * start one.
 *
 * The `ctx` parameter threaded through both stages is the job spine: cancellation, progress,
 * live cost, and persistence of the child pid. It is optional so a stage stays callable from a
 * plain script, which is what `detachedContext()` is for.
 */

import { existsSync } from "node:fs";
import type { Brief } from "../config/brief.js";
import type {
  FindingStatus,
  Opportunity,
  PipelineStage,
  Repo,
  RunMode,
  ScanFinding,
  Submission,
  SubmissionOutcome,
} from "../types.js";
import type { ClaudeUsage } from "../claude/index.js";
import { Store } from "../store/index.js";
import {
  BudgetEngine,
  budgetFromBrief,
  logClaudeRun,
  startClaudeRun,
  usageFromError,
  type RunAttribution,
} from "../budget/index.js";
import { ClaudeResearchAgent, StubResearchAgent, type ResearchAgent } from "../research/index.js";
import {
  ClaudeAnalyzer,
  ClaudeScanner,
  StubAnalyzer,
  StubScanner,
  type Analyzer,
  type Scanner,
} from "../analyze/index.js";
import { cloneRepo } from "../analyze/clone.js";
import { computeDigest, emptyDigest, type RepoDigestFull } from "../digest/index.js";
import {
  deepCooldownElapsed,
  knownWorkFor,
  linkPromotedOpportunity,
  readDigest,
  findingDigestKey,
  recordFindings,
  saveDigest,
  scanDecision,
  scannableRepos,
  type ScanDecision,
} from "../store/scan.js";
import {
  ClaudeGenerator,
  StubGenerator,
  assertElectionGate,
  assertLeaseFree,
  assertOpenPrHeadroom,
  assertTransition,
  canTransition,
  missingGates,
  ElectionGateError,
  GENERATE_LEASE_MS,
  type GenerateArtifact,
  type Generator,
} from "../generate/index.js";
import {
  GhSubmitter,
  StubSubmitter,
  buildSubmitPlan,
  outcomeFor,
  MissingArtifactError,
  NotApprovedError,
  type SubmitOptions,
  type SubmitOutcome,
  type Submitter,
} from "../submit/index.js";
import { viewPr } from "../github/index.js";
import { branchHeadSha, clonePath, isClean, removeWorktree } from "../git/index.js";
import { detachedContext, type StageContext } from "../jobs/types.js";
import {
  ModelValidator,
  StubValidator,
  type ValidationResult,
  type Validator,
} from "../validate/index.js";

export { BudgetError } from "../budget/index.js";
export {
  ElectionGateError,
  IllegalTransitionError,
  LeaseHeldError,
  OpenPrLimitError,
  missingGates,
  passesElectionGate,
  hasOpenPrHeadroom,
  type MissingGate,
} from "../generate/index.js";
export {
  ApprovalStaleError,
  AuthorIdentityError,
  DirtyWorktreeError,
  MissingArtifactError,
  NotApprovedError,
  resolveDryRun,
  previewSubmit,
  formatSubmitSheet,
  type SubmitPlan,
  type SubmitOutcome,
} from "../submit/index.js";

export interface OrchestratorDeps {
  store: Store;
  research: ResearchAgent;
  analyzer: Analyzer;
  /**
   * The cheap Tier-2 assessment stage. Optional so a direct constructor call does not have to know
   * about it; `scanRepo` falls back to the implementation matching `mode`, which means a stub
   * orchestrator can never accidentally spend here.
   */
  scanner?: Scanner;
  generator: Generator;
  /** Docker + fresh-session review in live mode; deterministic evidence in stub mode. */
  validator?: Validator;
  /**
   * How a submission actually reaches GitHub. Optional so a direct constructor call does not have
   * to know about it; `submit()` defaults to the real one, and dry-run — not a missing dependency
   * — is what keeps a default-constructed orchestrator safe.
   */
  submitter?: Submitter;
  budget: BudgetEngine;
  /** True when the Orchestrator opened the store and must therefore close it. */
  ownsStore?: boolean;
}

export interface OrchestratorOptions {
  /** Stub swaps both agents for offline fixtures. Defaults to false (live). */
  stub?: boolean;
  /** Reuse a caller's store (the job registry's) instead of opening a second connection. */
  store?: Store;
}

/**
 * Build an orchestrator.
 *
 * Passing `store` is what lets a job run against the registry's single connection rather than
 * opening its own — one process, one SQLite handle, no WAL contention between a job and the HTTP
 * request that is watching it.
 */
export function makeOrchestrator(brief: Brief, opts: OrchestratorOptions = {}): Orchestrator {
  const ownsStore = opts.store == null;
  const store = opts.store ?? new Store();
  const research: ResearchAgent = opts.stub ? new StubResearchAgent() : new ClaudeResearchAgent();
  const analyzer: Analyzer = opts.stub ? new StubAnalyzer() : new ClaudeAnalyzer();
  // Tier 2. Cheap enough to run unattended over the whole qualified pool — one toolless haiku
  // call against a deterministic digest, with a $0.05 ceiling — which is exactly why it may run
  // automatically while the deep tier below it may not.
  const scanner: Scanner = opts.stub ? new StubScanner() : new ClaudeScanner();
  // The stub generator is not a placeholder: it produces a real worktree, a real commit and a real
  // patch artifact without calling Claude, which is how the review/approve loop is exercised free.
  const generator: Generator = opts.stub ? new StubGenerator() : new ClaudeGenerator();
  const validator: Validator = opts.stub ? new StubValidator() : new ModelValidator();
  // In stub mode nothing may reach the network, so the submitter is swapped too — otherwise a
  // "stub" submit would still fork and push, which is exactly the surprise this mode exists to
  // remove.
  const submitter: Submitter = opts.stub ? new StubSubmitter() : new GhSubmitter();
  return new Orchestrator(
    {
      store,
      research,
      analyzer,
      scanner,
      generator,
      validator,
      submitter,
      budget: budgetFromBrief(store, brief),
      ownsStore,
    },
    brief,
    opts.stub ? "stub" : "live",
  );
}

/** What one generate attempt produced. A null artifact with a reason is an honest no-op. */
export interface GenerateResult {
  opportunity: Opportunity;
  artifact: GenerateArtifact | null;
  reason?: string;
}

/** Per-call knobs for `Orchestrator.generate`. */
export interface GenerateStageOptions {
  /**
   * Bypass the human election gate. **CLI ONLY.** There is no HTTP path that sets this, and none
   * must ever be added: the gate exists because the operator does not want tokens spent producing
   * a PR they never intended to submit, and a remotely-triggerable bypass is not a gate.
   */
  force?: boolean;
  /** Keep the worktree when the run fails, for debugging. Off by default. */
  keepWorktreeOnFailure?: boolean;
  /**
   * Authorise spending again on an opportunity that has already been generated.
   *
   * An election is a decision to spend, and it used to be unlimited: `elected_at` is never
   * cleared and `generated → generating` is a legal move, so one human click authorised as many
   * $1.50 agentic runs as the lifetime cap allowed. A re-generate is a genuinely useful action —
   * after "request changes", or when the first attempt declined — but it is a NEW decision to
   * spend, so it needs a new act rather than inheriting the first one.
   */
  allowRegenerate?: boolean;
}

/**
 * Thrown when generate is asked to spend again on work that has already been generated.
 *
 * Distinct from ElectionGateError because the remedy is different: the human gate was passed, the
 * question is whether they meant to pay for it twice.
 */
export class RegenerateNotAuthorisedError extends Error {
  constructor(
    readonly opportunityId: number,
    /** Prior generate runs that actually spent money. May be 0 when only an artifact exists. */
    readonly priorPaidRuns: number,
  ) {
    super(
      `opportunity #${opportunityId} has already been generated` +
        (priorPaidRuns > 0
          ? ` (${priorPaidRuns} prior generate run${priorPaidRuns === 1 ? "" : "s"} that spent money)`
          : " (an artifact is already recorded)") +
        `. An election authorises one generate, not an unlimited number — re-running costs the ` +
        `full tier ceiling again. Re-run deliberately with: ` +
        `gfh generate ${opportunityId} --regenerate`,
    );
    this.name = "RegenerateNotAuthorisedError";
  }
}

/** What the operator supplies when approving one generated diff. */
export interface ApproveOptions {
  /** Who approved it — the audit half of the gate. */
  by?: string | null;
  /** Free-text note, recorded verbatim on the opportunity. */
  note?: string | null;
  /** Operator-edited PR title. Written through before the approval is recorded. */
  prTitle?: string;
  /** Operator-edited PR body. Written through before the approval is recorded. */
  prBody?: string;
  /** CLI-only escape hatch for projects the Docker sandbox cannot validate. */
  allowUnvalidated?: boolean;
}

/** The recorded approval, plus everything the operator should have seen while making it. */
export interface ApproveResult {
  opportunity: Opportunity;
  /** The live branch head that was approved. Submit refuses once the branch moves past it. */
  approvedSha: string;
  warnings: string[];
}

/** Per-call knobs for `Orchestrator.submit`. */
export interface SubmitStageOptions {
  /** **Omit for a dry run.** Only an explicit `false` pushes anything. */
  dryRun?: boolean;
  /** Open the pull request as a draft. */
  draft?: boolean;
  /** `--force-with-lease` on the push, for re-submitting after a re-generate. */
  forcePush?: boolean;
  /** Push even though the commit author is unattributable. Deliberate, logged, never default. */
  allowSyntheticAuthor?: boolean;
  /** Open against upstream (default) or use the fork as a safe integration target. */
  target?: "upstream" | "fork";
}

/** What one submit attempt produced. A dry run still returns a plan and a recorded rehearsal. */
export interface SubmitResult {
  opportunity: Opportunity;
  outcome: SubmitOutcome;
  submission: Submission;
}

/** One submission whose upstream outcome changed during a track pass. */
export interface TrackResult {
  submission: Submission;
  outcome: SubmissionOutcome;
}

/**
 * What one Tier-2 pass produced.
 *
 * `spentUsd` is reported separately from `usage` because the interesting number for this tier is
 * usually **zero**: the digest-hash short circuit means a re-scan of an unchanged repo returns its
 * existing findings without a call at all, and the console needs to be able to say so.
 */
export interface ScanRepoResult {
  repo: Repo;
  digest: RepoDigestFull;
  findings: ScanFinding[];
  decision: ScanDecision;
  usage: Partial<ClaudeUsage>;
  spentUsd: number;
}

/** What one human-elected deep verification produced. */
export interface DeepVerifyResult {
  finding: ScanFinding;
  /** Criterion-gated opportunities the deep tier was able to prove. Empty is a valid outcome. */
  opportunities: Opportunity[];
  /** False when the finding did not survive contact with the source. Not a failure. */
  confirmed: boolean;
}

/**
 * Thrown when deep verify is asked to spend on a finding no human elected.
 *
 * Typed, and with no bypass anywhere: electing is free, instant and reversible, so the only thing
 * a `--force` here could buy is spending $0.75 by accident.
 */
export class FindingNotElectedError extends Error {
  constructor(
    readonly findingId: number,
    readonly status: FindingStatus,
  ) {
    super(
      `refusing to deep-verify finding #${findingId}: it is "${status}", not "elected". ` +
        `Deep verify is agentic and costs up to $0.75 per finding, so it only ever follows a ` +
        `human decision. Run \`gfh elect-finding ${findingId}\` (free) first.`,
    );
    this.name = "FindingNotElectedError";
  }
}

/**
 * Thrown when deep verify is asked to spend AGAIN on a finding it has already paid to verify.
 *
 * The exact counterpart of `RegenerateNotAuthorisedError`, and it exists for the same reason. A
 * finding that is not confirmed is deliberately left `elected` rather than dismissed — the machine
 * could not confirm it, which is information for the human, not a decision. But nothing counted
 * prior spend against that election, so `POST /api/findings/:id/deep-verify` could be re-issued
 * indefinitely and a retry of a finished row carried `findingId` over: every attempt a fresh
 * agentic sonnet run at the full ceiling, all funded by one click. An impatient double-click cost
 * $1.50.
 *
 * `--reverify` is CLI-only, exactly like `--regenerate` and `--force`: the second decision to spend
 * belongs on the command line, never on a route a browser can reach.
 */
export class ReverifyNotAuthorisedError extends Error {
  constructor(
    readonly findingId: number,
    /** Prior deep runs against this finding that actually spent money. */
    readonly priorPaidRuns: number,
    readonly priorSpendUsd: number,
  ) {
    super(
      `finding #${findingId} has already been deep-verified (${priorPaidRuns} prior run` +
        `${priorPaidRuns === 1 ? "" : "s"} costing $${priorSpendUsd.toFixed(4)}). An election ` +
        `authorises one verification, not an unlimited number — re-running costs the full $0.75 ` +
        `tier ceiling again. Re-run deliberately with: gfh deep-verify ${findingId} --reverify`,
    );
    this.name = "ReverifyNotAuthorisedError";
  }
}

/**
 * Thrown when a repo has already accumulated its full allowance of opportunities.
 *
 * Refusing loudly rather than returning an empty list is deliberate: the old behaviour was
 * indistinguishable from "analyzed successfully and found nothing", which is how an operator ends
 * up paying for a deep run whose output could not have been persisted anyway.
 */
export class OpportunityQuotaError extends Error {
  constructor(
    readonly fullName: string,
    readonly existing: number,
    readonly cap: number,
  ) {
    super(
      `${fullName} already has ${existing} of ${cap} allowed opportunities — refusing to spend on ` +
        `more. Dismiss or work through the existing ones, or raise maxOpportunitiesPerRepo in the brief.`,
    );
    this.name = "OpportunityQuotaError";
  }
}

/**
 * The pipeline, and the place every gate is enforced in one order.
 *
 * Stages are injected (`OrchestratorDeps`) rather than constructed here, which is what lets the
 * whole loop run in stub mode without a single paid call. `mode` is recorded on every run and job
 * row it writes; it does NOT decide whether money is spent — the injected agents do — so a stub
 * orchestrator with a live submitter is a contradiction the CLI refuses rather than one this
 * class silently resolves.
 */
export class Orchestrator {
  constructor(
    private deps: OrchestratorDeps,
    private brief: Brief,
    readonly mode: RunMode = "live",
  ) {}

  get store(): Store {
    return this.deps.store;
  }

  get budget(): BudgetEngine {
    return this.deps.budget;
  }

  /** Close the store only if this orchestrator opened it. */
  close(): void {
    if (this.deps.ownsStore) this.deps.store.close();
  }

  /**
   * Discover + qualify via the research agent, then persist. Each shortlist entry becomes
   * a repo row advanced to 'qualified' with its score, rationale, health signals and the
   * suggested entry points the call already paid for.
   */
  async runResearch(ctx: StageContext = detachedContext({ mode: this.mode })): Promise<Repo[]> {
    // The gate that never existed: breadth was ungated by design gap.
    this.deps.budget.assert("qualify", { stage: "qualify" });
    const ceiling = this.deps.budget.ceilingFor("qualify", 0, "qualify");

    const attribution: RunAttribution = {
      stage: "qualify",
      tier: "qualify",
      target: "(research)",
      mode: this.mode,
      jobId: ctx.jobId,
      budgetUsd: ceiling,
    };
    const startedAt = Date.now();
    const runId = startClaudeRun(this.deps.store, attribution);

    let result;
    try {
      result = await this.deps.research.discoverAndQualify(this.brief, {
        ctx,
        maxBudgetUsd: ceiling,
      });
    } catch (err) {
      // usageFromError is the fix for "failed and timed-out runs log $0.00".
      logClaudeRun(
        this.deps.store,
        attribution,
        {
          ok: false,
          usage: usageFromError(err),
          detail: (err as Error).message,
          durationMs: Date.now() - startedAt,
        },
        runId,
      );
      throw err;
    }

    const persisted: Repo[] = [];
    for (const entry of result.entries) {
      const repo = this.deps.store.upsertCandidate(entry.candidate);
      this.deps.store.recordQualification(
        repo.id,
        entry.score,
        entry.rationale,
        entry.candidate.health ?? {},
      );
      // Previously generated, paid for, and then dropped because no column existed. It is the
      // cheapest lever we have on analyze cost: telling the analyzer where to look.
      if (entry.suggestedEntryPoints?.length) {
        this.deps.store.setRepoEntryPoints(repo.id, entry.suggestedEntryPoints);
      }
      persisted.push(this.deps.store.getRepo(repo.id)!);
    }

    logClaudeRun(
      this.deps.store,
      attribution,
      {
        ok: true,
        usage: result.usage,
        detail: `qualified ${persisted.length} repos`,
        durationMs: Date.now() - startedAt,
      },
      runId,
    );
    return persisted;
  }

  // --- depth stages: the tiered funnel ------------------------------------
  //
  // WHICH TIERS ARE AUTOMATIC, AND WHICH REQUIRE A HUMAN. This is the whole architecture of
  // Step 9 and it is worth stating in one place, because every method below either sits above
  // the line or below it:
  //
  //   Tier 0  digestRepo()          deterministic, $0.00           AUTOMATIC — run it on anything
  //   Tier 2  scanRepo()            1 toolless haiku call, ~$0.02  AUTOMATIC — batchable
  //   ─────────────────── a human ELECTS a finding / an opportunity ───────────────────
  //   Tier 3  deepVerifyFinding()   agentic sonnet, up to $0.75    REFUSES an unelected finding
  //   Tier 3  generate()            agentic sonnet, up to $1.50    REFUSES without elect + repo approval
  //
  // The operator accepts automated repo discovery and automated opportunity discovery; what they
  // require a click for is DEPTH. Tier 0 and Tier 2 exist so that the click is an informed one:
  // by the time a human is asked which of eight ranked findings is worth $0.75, the system has
  // spent two cents, not four dollars, getting to the question.
  //
  // `analyzeRepo()` is the pre-existing repo-wide deep analyze and keeps its semantics: it is a
  // deliberate per-repo operator command, not something any sweep triggers, and no code path
  // enqueues it in bulk. What changed is that it now starts from the digest instead of from
  // nothing, which is the fix for the measured $4.31 / 9m28s / four-micro-nits baseline.

  /**
   * TIER 0 — compute and persist the deterministic digest for one repo. ZERO Claude tokens.
   *
   * Ensures the clone exists (reusing whatever is already on disk; it never fetches, so this stays
   * cheap enough to run over a whole pool) and derives languages, detected commands, CI, churn,
   * README/CONTRIBUTING structure, TODO density and dependency shape from it. The result is stored
   * on the repo row along with its hash, which is what later makes a re-scan free.
   */
  async digestRepo(
    repoId: number,
    ctx: StageContext = detachedContext({ mode: this.mode }),
    opts: { allowNetwork?: boolean } = {},
  ): Promise<{ repo: Repo; digest: RepoDigestFull; cloneDir: string; persisted: boolean }> {
    const repo = this.requireRepo(repoId);
    const cloneDir = clonePath(repo.fullName);
    // A stub run must stay offline (CLAUDE.md §5): it may digest a clone that already exists, but
    // it may never fetch one. Without this, `gfh analyze --stub` on a fixture repo reaches out to
    // github.com for a repository that does not exist.
    const allowNetwork = opts.allowNetwork ?? this.mode === "live";
    const cloneExists = existsSync(`${cloneDir}/.git`);
    if (!cloneExists && !allowNetwork) {
      const digest = emptyDigest(
        repo.fullName,
        "no local clone, and a stub run may not fetch one",
        repo.entryPoints,
      );
      ctx.log(`digest skipped for ${repo.fullName}: no clone on disk and this run is offline`);
      return { repo, digest, cloneDir, persisted: false };
    }

    // DISK BUDGET, checked only before a FIRST clone. Tier 0 is $0.00 in tokens but a full
    // `git clone --filter=blob:none` in disk, and nothing bounded it — so a 24-repo live sweep
    // front-loaded gigabytes before a token was spent. A repo already on disk is exempt (the cost
    // was already paid), and the refusal is treated exactly like the offline case: an empty digest
    // that is NOT persisted, so an over-cap repo cannot poison the zero-call short circuit and is
    // simply re-considered if the operator raises the cap.
    const capMb = this.brief.maxCloneMb;
    const sizeKb = repo.health?.sizeKb;
    if (!cloneExists && capMb != null && typeof sizeKb === "number" && sizeKb / 1024 > capMb) {
      const digest = emptyDigest(
        repo.fullName,
        `declared size ${(sizeKb / 1024).toFixed(0)} MB exceeds brief.maxCloneMb (${capMb} MB); not cloned`,
        repo.entryPoints,
      );
      ctx.log(
        `digest skipped for ${repo.fullName}: ${(sizeKb / 1024).toFixed(0)} MB over the ${capMb} MB ` +
          `clone cap — raise brief.maxCloneMb to assess it`,
      );
      return { repo, digest, cloneDir, persisted: false };
    }

    ctx.phase("digest", `digesting ${repo.fullName}…`);
    await cloneRepo(repo, { signal: ctx.signal });
    ctx.throwIfCancelled();
    const digest = await computeDigest(repo, cloneDir, {
      signal: ctx.signal,
      entryPoints: repo.entryPoints,
    });
    saveDigest(this.deps.store, repo.id, digest);
    ctx.log(
      `digest ${digest.hash}: ${digest.fileCount} files, test=${digest.commands.test ?? "none"}, ` +
        `${digest.activity.commits} commits/${digest.activity.windowDays}d`,
    );
    return { repo: this.deps.store.getRepo(repo.id)!, digest, cloneDir, persisted: true };
  }

  /**
   * TIER 2 — the cheap scan. One toolless call over the digest; ~$0.01-0.02 per repo.
   *
   * Automatic and safe to batch. Its output is an ASSESSMENT and lands in `scan_findings`, which
   * the generate stage cannot read — so nothing here can put unverified work in front of a code
   * generator. That separation is what lets this tier answer "what are the biggest things to
   * improve?" without weakening the anti-slop rule one tier down.
   *
   * The zero-call short circuit is checked BEFORE the budget gate and before any spawn: an
   * unchanged digest with findings already on file returns them for $0.00.
   */
  async scanRepo(
    repoId: number,
    ctx: StageContext = detachedContext({ mode: this.mode }),
    opts: { force?: boolean; maxFindings?: number } = {},
  ): Promise<ScanRepoResult> {
    const { repo, digest, persisted } = await this.digestRepo(repoId, ctx);
    if (!persisted) {
      ctx.log(`scanning ${repo.fullName} from an EMPTY digest — the assessment will be weak`);
    }

    // `mode` is threaded in because the short circuit must never let an offline fixture stand in
    // for a paid assessment: stub findings are keyed under their own namespace, so a live scan of
    // a stub-scanned repo still sees "nothing on file for this digest" and pays for the truth.
    const decision = scanDecision(this.deps.store, repo, digest, {
      force: opts.force,
      mode: this.mode,
    });
    if (!decision.shouldScan) {
      ctx.log(`scan skipped — ${decision.explanation}`);
      // Still stamp last_scanned_at: the repo WAS assessed on this pass, just for free.
      if (decision.reason === "digest-unchanged") this.deps.store.markRepoAnalyzed(repo.id, "scan");
      return { repo, digest, findings: decision.existing, decision, usage: {}, spentUsd: 0 };
    }

    this.deps.budget.assert("scan", { stage: "scan" });
    const ceiling = this.deps.budget.ceilingFor("scan", 0, "scan");
    const known = knownWorkFor(this.deps.store, repo.id);

    const attribution: RunAttribution = {
      stage: "scan",
      tier: "scan",
      target: repo.fullName,
      mode: this.mode,
      repoId: repo.id,
      jobId: ctx.jobId,
      budgetUsd: ceiling,
    };
    const startedAt = Date.now();
    const runId = startClaudeRun(this.deps.store, attribution);
    const scanner = this.scanner();

    let result;
    try {
      result = await scanner.scan(repo, digest, this.brief, {
        ctx,
        maxBudgetUsd: ceiling,
        maxFindings: opts.maxFindings,
        knownFindings: known.findingHeadlines,
        knownOpportunities: known.opportunityTitles,
      });
    } catch (err) {
      const usage = usageFromError(err);
      logClaudeRun(
        this.deps.store,
        attribution,
        { ok: false, usage, detail: (err as Error).message, durationMs: Date.now() - startedAt },
        runId,
      );
      if (usage?.costUsd) this.deps.store.addRepoCost(repo.id, "scan", usage.costUsd);
      throw err;
    }

    const findings = recordFindings(
      this.deps.store,
      repo.id,
      result.findings,
      findingDigestKey(this.mode, digest.hash),
    );
    logClaudeRun(
      this.deps.store,
      attribution,
      {
        ok: true,
        usage: result.usage,
        detail: `assessed ${findings.length} finding${findings.length === 1 ? "" : "s"} from a ${result.promptChars}-char digest prompt`,
        durationMs: Date.now() - startedAt,
      },
      runId,
    );
    if (result.usage.costUsd) this.deps.store.addRepoCost(repo.id, "scan", result.usage.costUsd);
    this.deps.store.markRepoAnalyzed(repo.id, "scan");
    return {
      repo: this.deps.store.getRepo(repo.id)!,
      digest,
      findings,
      decision,
      usage: result.usage,
      spentUsd: result.usage.costUsd ?? 0,
    };
  }

  /** Repos the automatic tiers may sweep. Free; the batch entry point reads this. */
  scannableRepos(limit?: number): Repo[] {
    return scannableRepos(this.deps.store, { limit });
  }

  /**
   * THE FUNNEL GATE — a human authorises deep spend on one assessment. Free, instant, reversible.
   *
   * Deliberately mirrors `electOpportunity`: same verb, same meaning, same asymmetry. Everything
   * before it is cheap and automatic; everything after it costs dollars per item.
   */
  electFinding(id: number): ScanFinding {
    const finding = this.requireFinding(id);
    if (finding.status === "promoted") return finding;
    this.deps.store.setFindingStatus(finding.id, "elected");
    return this.deps.store.getFinding(finding.id)!;
  }

  /** Dismiss an assessment so it is never re-proposed or spent on. Free. */
  dismissFinding(id: number): ScanFinding {
    const finding = this.requireFinding(id);
    this.deps.store.setFindingStatus(finding.id, "dismissed");
    return this.deps.store.getFinding(finding.id)!;
  }

  /**
   * TIER 3 — deep verify ONE elected finding against real source.
   *
   * REFUSES pre-spend on anything not `elected`. That refusal is the entire point of the method:
   * the deep tier is agentic sonnet with a $0.75 ceiling inside a stranger's repository, and the
   * operator's rule is that money follows attention. There is deliberately **no `force` flag** —
   * electing is free, instant and one call away, so a bypass would buy nothing but the ability to
   * spend without meaning to.
   *
   * Confirmation is a success even when it fails: a finding that does not survive contact with the
   * source returns `confirmed: false` and produces no opportunity, which is the cheapest possible
   * outcome and precisely what stops the generate stage acting on a guess.
   */
  async deepVerifyFinding(
    findingId: number,
    ctx: StageContext = detachedContext({ mode: this.mode }),
    opts: { allowReverify?: boolean } = {},
  ): Promise<DeepVerifyResult> {
    const finding = this.requireFinding(findingId);
    if (finding.status !== "elected") {
      throw new FindingNotElectedError(finding.id, finding.status);
    }
    // An election authorises ONE verification. A run that failed for free — a clone that could not
    // authenticate, a refusal — must not consume it, so only rows that actually cost money count;
    // that mirrors `RegenerateNotAuthorisedError` and keeps a transient failure from demanding a
    // flag the operator has no reason to expect.
    if (!opts.allowReverify) {
      const paidPrior = this.deps.store
        .listRuns({ findingId: finding.id, tier: "deep", limit: 50 })
        .filter((r) => (r.costUsd ?? 0) > 0);
      if (paidPrior.length > 0) {
        throw new ReverifyNotAuthorisedError(
          finding.id,
          paidPrior.length,
          paidPrior.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
        );
      }
    }
    const repo = this.requireRepo(finding.repoId);

    let opportunities = await this.runDeep(repo, ctx, { finding });
    if (opportunities.length > 0) {
      for (const opp of opportunities) {
        linkPromotedOpportunity(this.deps.store, opp, finding);
      }
      this.deps.store.setFindingStatus(finding.id, "promoted");
      // Re-read: the rows returned by `createOpportunity` predate the link, and a caller that
      // rendered them would show findingId/impact as null on the very screen whose job is to
      // explain which assessment paid for this work.
      opportunities = opportunities.map((o) => this.deps.store.getOpportunity(o.id)!);
    } else {
      // Left `elected`, not `dismissed`: the machine checked and could not confirm it, which is
      // information for the human, not a decision the machine gets to make on their behalf.
      ctx.log(`finding #${finding.id} was not confirmed against source — no opportunity created`);
    }
    return {
      finding: this.deps.store.getFinding(finding.id)!,
      opportunities,
      confirmed: opportunities.length > 0,
    };
  }

  /**
   * TIER 3 — repo-wide deep analyze: clone it, run `claude -p` to surface opportunities gated by
   * objective success criteria, persist them, and advance the repo to 'active'.
   *
   * Unchanged in shape and still a deliberate per-repo operator command. What is new is that it is
   * seeded with the Tier-0 digest and the entry points the qualify call already paid for, so the
   * model starts oriented instead of exploring a 61 MB clone from scratch — and that it refuses,
   * before cloning or spawning, once the repo has hit its cumulative opportunity quota.
   */
  async analyzeRepo(
    repoId: number,
    ctx: StageContext = detachedContext({ mode: this.mode }),
  ): Promise<Opportunity[]> {
    const repo = this.requireRepo(repoId);
    return this.runDeep(repo, ctx, {});
  }

  /**
   * The one deep-tier call site, shared by `analyzeRepo` and `deepVerifyFinding`.
   *
   * Ordering is the safety property: quota → budget → digest → spend. Every refusal happens before
   * anything is cloned, and every clone happens before anything is spawned.
   */
  private async runDeep(
    repo: Repo,
    ctx: StageContext,
    o: { finding?: ScanFinding },
  ): Promise<Opportunity[]> {
    if (repo.status === "blacklisted") {
      throw new Error(`refusing to analyze blacklisted repo ${repo.fullName}`);
    }
    // Cumulative, not per-invocation. The cap used to reset every run, so N analyses of one repo
    // could persist N x maxOpportunitiesPerRepo items — and each one is a future $1.50 generate.
    const already = this.deps.store.countOpportunitiesForRepo(repo.id);
    const remaining = this.brief.maxOpportunitiesPerRepo - already;
    if (remaining <= 0) throw new OpportunityQuotaError(repo.fullName, already, this.brief.maxOpportunitiesPerRepo);

    this.deps.budget.assert("deep", { stage: "analyze" });
    const ceiling = this.deps.budget.ceilingFor("deep", 0, "analyze");

    // Tier 0 first, and outside the paid run's timing: it is free, and its output is what makes
    // the paid part cheap. A digest failure must not fail the stage — analyze without one is
    // simply the old, more expensive behaviour, so it degrades rather than blocks.
    let digest: RepoDigestFull | null = readDigest(repo);
    try {
      const fresh = await this.digestRepo(repo.id, ctx);
      // Only a digest derived from a real clone replaces a stored one; the offline placeholder
      // must never overwrite real knowledge with "unknown".
      if (fresh.persisted) digest = fresh.digest;
    } catch (err) {
      ctx.log(`digest failed, falling back to an unseeded (more expensive) prompt: ${(err as Error).message}`);
    }
    if (!deepCooldownElapsed(repo, this.brief.reanalyzeCooldownDays)) {
      // Advisory, not a refusal: the operator asked for this repo by id, and a cooldown they can
      // neither see nor override would be worse than a paid run they chose.
      ctx.log(`note: ${repo.fullName} was deep-analyzed at ${repo.lastDeepAnalyzedAt} — re-paying`);
    }

    const attribution: RunAttribution = {
      stage: "analyze",
      tier: "deep",
      target: repo.fullName,
      mode: this.mode,
      repoId: repo.id,
      findingId: o.finding?.id ?? null,
      jobId: ctx.jobId,
      budgetUsd: ceiling,
    };
    const startedAt = Date.now();
    const runId = startClaudeRun(this.deps.store, attribution);

    let result;
    try {
      result = await this.deps.analyzer.analyze(repo, this.brief, {
        ctx,
        maxBudgetUsd: ceiling,
        digest,
        finding: o.finding ?? null,
        knownOpportunities: knownWorkFor(this.deps.store, repo.id).opportunityTitles,
        maxOpportunities: remaining,
      });
    } catch (err) {
      const usage = usageFromError(err);
      logClaudeRun(
        this.deps.store,
        attribution,
        {
          ok: false,
          usage,
          detail: (err as Error).message,
          durationMs: Date.now() - startedAt,
        },
        runId,
      );
      // A failed run still spent money against this repo; the rollup must show it.
      if (usage?.costUsd) this.deps.store.addRepoCost(repo.id, "deep", usage.costUsd);
      throw err;
    }

    // Persist, skipping any opportunity title we already recorded for this repo.
    const persisted: Opportunity[] = [];
    for (const draft of result.drafts) {
      if (this.deps.store.findOpportunityByTitle(repo.id, draft.title)) continue;
      persisted.push(this.deps.store.createOpportunity(repo.id, draft));
    }

    logClaudeRun(
      this.deps.store,
      attribution,
      {
        ok: true,
        usage: result.usage,
        detail:
          `identified ${persisted.length} opportunit${persisted.length === 1 ? "y" : "ies"}` +
          ` from a ${result.promptChars}-char prompt${digest ? ` (digest ${digest.hash})` : " (no digest)"}`,
        durationMs: Date.now() - startedAt,
      },
      runId,
    );
    if (result.usage.costUsd) this.deps.store.addRepoCost(repo.id, "deep", result.usage.costUsd);
    this.deps.store.markRepoAnalyzed(repo.id, "deep");

    if (repo.status === "qualified") this.deps.store.setRepoStatus(repo.id, "active");
    return persisted;
  }

  /** Mode-appropriate scanner. A stub orchestrator can never resolve to the paying one. */
  private scanner(): Scanner {
    return this.deps.scanner ?? (this.mode === "stub" ? new StubScanner() : new ClaudeScanner());
  }

  private requireFinding(id: number): ScanFinding {
    const finding = this.deps.store.getFinding(id);
    if (!finding) throw new Error(`no scan finding with id ${id}`);
    return finding;
  }

  /**
   * Throw a BudgetError if cumulative logged spend has reached the brief's cap.
   *
   * Kept for compatibility with existing callers; the layered engine is `this.budget`.
   */
  assertWithinBudget(stage: PipelineStage = "analyze"): void {
    this.deps.budget.assert(stage === "qualify" ? "qualify" : "deep", { stage });
  }

  // --- the human gates ----------------------------------------------------
  //
  // Discovery of repos and of opportunities is automatic. Deciding what gets WORKED ON is not.
  // Everything below is free, instant and reversible; none of it calls a model. That asymmetry is
  // the design: the expensive stage sits downstream of a human click, so tokens are never spent
  // producing a pull request the operator never intended to submit.

  /**
   * Elect an opportunity — the gate that unlocks generate spend on it.
   *
   * Costs nothing and calls nothing. Re-electing a dismissed opportunity revives it.
   */
  electOpportunity(id: number, by: string | null = null): Opportunity {
    const opp = this.requireOpportunity(id);
    this.deps.store.electOpportunity(opp.id, by);
    return this.deps.store.getOpportunity(opp.id)!;
  }

  /**
   * Dismiss an opportunity so it is never worked on or re-costed.
   *
   * The row moves to `ignored` and its election is cleared. Analyze's title dedup already skips
   * an existing row whatever its status, so a dismissed item is not re-surfaced by a later run.
   */
  dismissOpportunity(id: number, reason: string, by: string | null = null): Opportunity {
    const opp = this.requireOpportunity(id);
    assertTransition(opp.id, opp.status, "ignored");
    this.deps.store.dismissOpportunity(opp.id, reason, by);
    return this.deps.store.getOpportunity(opp.id)!;
  }

  /**
   * Sign a repo off as somewhere we may open a pull request.
   *
   * Distinct from `status = 'qualified'`, which is a machine judgment about project health. This
   * is the human one, and generate refuses on every opportunity in a repo that lacks it.
   */
  approveRepoForWork(repoId: number, by: string | null = null, note: string | null = null): Repo {
    const repo = this.requireRepo(repoId);
    if (repo.status === "blacklisted" || repo.rejectReason) {
      throw new Error(
        `refusing to approve blacklisted repo ${repo.fullName}` +
          (repo.rejectReason ? `: ${repo.rejectReason}` : ""),
      );
    }
    this.deps.store.approveRepoForWork(repo.id, by, note);
    return this.deps.store.getRepo(repo.id)!;
  }

  /** Withdraw a repo's work approval. Generate refuses again from the next call onward. */
  unapproveRepoForWork(repoId: number, reason: string | null = null): Repo {
    const repo = this.requireRepo(repoId);
    this.deps.store.unapproveRepoForWork(repo.id, reason);
    return this.deps.store.getRepo(repo.id)!;
  }

  // --- generate -----------------------------------------------------------

  /**
   * Turn one ELECTED opportunity into a committed, reviewable diff in its own worktree.
   *
   * The gate order below is not incidental — every refusal happens before the previous line could
   * have cost anything:
   *
   *   1. the human gates (elected + repo approved)  → no worktree, no process, zero tokens
   *   2. the lifecycle   (a legal transition)        → still free
   *   3. the lease       (nobody else is generating) → still free
   *   4. one-open-PR-per-repo                        → refuses to build what cannot ship
   *   5. the budget                                  → the last check before money moves
   *
   * Cost is recorded on BOTH paths: a `runs` row opens before the call and is closed from real
   * usage on success, failure and timeout alike, because a run that dies fifteen minutes into an
   * agentic session is exactly the spend that used to vanish.
   */
  async generate(
    opportunityId: number,
    ctx: StageContext = detachedContext({ mode: this.mode }),
    opts: GenerateStageOptions = {},
  ): Promise<GenerateResult> {
    const store = this.deps.store;
    const opp = this.requireOpportunity(opportunityId);
    const repo = this.requireRepo(opp.repoId);

    // 1. THE HUMAN GATES. First, so nothing downstream can ever run without them.
    const missing = missingGates(opp, repo);
    try {
      assertElectionGate(opp, repo, { force: opts.force, log: (msg) => ctx.log(msg) });
    } catch (err) {
      // A refusal leaves an audit row too. A --force BYPASS has always been recorded; a refusal
      // was not, so "what tried to run against my gates, from where, and how often" existed only
      // as a stderr line — and for the HTTP 409 path not even that. The row costs $0.00.
      this.logGateRefusal(opp, repo, ctx, err);
      throw err;
    }
    const forced = opts.force === true && missing.length > 0;

    // 2-3. Lifecycle and lease. A self-transition is legal, so a retry of a crashed run is fine
    // once its lease has expired.
    assertTransition(opp.id, opp.status, "generating");
    assertLeaseFree(opp);

    // 3b. An election authorises ONE generate. Spending again is a new decision, not an
    // inherited one — see RegenerateNotAuthorisedError.
    //
    // "Already generated" means it PRODUCED something or COST something. A run that failed for
    // free — a clone that could not authenticate, a refusal — must not consume the election, or
    // a transient failure would demand a `--regenerate` the operator has no reason to expect.
    if (!opts.allowRegenerate) {
      const paidPrior = store
        .listRuns({ opportunityId: opp.id, tier: "generate", limit: 50 })
        .filter((r) => (r.costUsd ?? 0) > 0);
      if (opp.headSha || paidPrior.length > 0) {
        throw new RegenerateNotAuthorisedError(opp.id, paidPrior.length);
      }
    }

    // 4. One open PR per repo. Checking it HERE rather than only at submit is the cost argument:
    // an unshippable change should cost $0.00, not $1.50. (DESIGN.md:19 has claimed this invariant
    // since day one; `countOpenSubmissionsForRepo` had zero readers until now.)
    assertOpenPrHeadroom(
      repo,
      store.countOpenSubmissionsForRepo(repo.id),
      this.brief.maxOpenPrsPerRepo,
    );

    // 5. Money.
    this.deps.budget.assert("generate", { stage: "generate" });
    const ceiling = this.deps.budget.ceilingFor("generate", 0, "generate");

    const attribution: RunAttribution = {
      stage: "generate",
      tier: "generate",
      target: `${repo.fullName}#${opp.id}`,
      mode: this.mode,
      repoId: repo.id,
      opportunityId: opp.id,
      findingId: opp.findingId,
      jobId: ctx.jobId,
      budgetUsd: ceiling,
    };
    const startedAt = Date.now();
    const runId = startClaudeRun(store, attribution);
    // Committed BEFORE the long call, so a crash is observable as a crash rather than as a row
    // that never moved.
    store.setOpportunityStatus(opp.id, "generating");

    let outcome;
    try {
      outcome = await this.deps.generator.generate(opp, repo, this.brief, {
        ctx,
        maxBudgetUsd: ceiling,
        keepWorktreeOnFailure: opts.keepWorktreeOnFailure,
        onWorkspace: (w) => {
          store.setOpportunityWorkspace(opp.id, {
            branchName: w.branchName,
            worktreePath: w.worktreePath,
            baseSha: w.baseSha,
            leaseUntil: new Date(Date.now() + GENERATE_LEASE_MS).toISOString(),
          });
          if (repo.defaultBranch !== w.defaultBranch) {
            store.setRepoDefaultBranch(repo.id, w.defaultBranch);
          }
        },
      });
    } catch (err) {
      logClaudeRun(
        store,
        attribution,
        {
          ok: false,
          usage: usageFromError(err),
          detail: this.detail(forced, (err as Error).message),
          durationMs: Date.now() - startedAt,
        },
        runId,
      );
      // A failed generate still spent money against this repo; the rollup must show it. Generate
      // is the priciest tier, and it was the one tier missing from `repos.*_cost_usd`.
      const failedUsage = usageFromError(err);
      if (failedUsage?.costUsd) store.addRepoCost(repo.id, "generate", failedUsage.costUsd);
      // The worktree is already gone (the generator cleans up); release the row so it is not
      // stranded in `generating` with a lease nobody holds.
      store.clearOpportunityLease(opp.id);
      store.setOpportunityStatus(opp.id, "identified");
      throw err;
    }

    store.clearOpportunityLease(opp.id);
    if (outcome.usage.costUsd) store.addRepoCost(repo.id, "generate", outcome.usage.costUsd);

    // The honest no-op: the model could not satisfy the criterion in scope, or produced nothing.
    // Recorded as a successful, cheap run — because that is what it is — and the opportunity goes
    // back to `identified` rather than being dressed up as a change.
    if (!outcome.artifact) {
      store.recordNoChange(opp.id, outcome.reason ?? "declined in scope");
      store.setOpportunityStatus(opp.id, "identified");
      logClaudeRun(
        store,
        attribution,
        {
          ok: true,
          usage: outcome.usage,
          detail: this.detail(forced, `no change: ${outcome.reason ?? "declined in scope"}`),
          durationMs: Date.now() - startedAt,
        },
        runId,
      );
      return { opportunity: store.getOpportunity(opp.id)!, artifact: null, reason: outcome.reason };
    }

    const a = outcome.artifact;
    store.setOpportunityBranch(opp.id, a.branch);
    store.recordArtifact(opp.id, {
      headSha: a.headSha,
      diffPath: a.diffPath,
      filesChanged: a.filesChanged,
      insertions: a.insertions,
      deletions: a.deletions,
      meta: {
        commitMessage: a.commitMessage,
        summary: a.summary,
        filesTouched: a.filesTouched,
        undeclaredFiles: a.undeclaredFiles,
      },
    });
    store.setOpportunityPrText(opp.id, a.prTitle, a.prBody);
    assertTransition(opp.id, "generating", "generated");
    store.setOpportunityStatus(opp.id, "generated");

    logClaudeRun(
      store,
      attribution,
      {
        ok: true,
        usage: outcome.usage,
        detail: this.detail(
          forced,
          `${a.filesChanged} file(s), +${a.insertions}/-${a.deletions}` +
            (a.undeclaredFiles.length ? ` · ${a.undeclaredFiles.length} undeclared` : ""),
        ),
        durationMs: Date.now() - startedAt,
      },
      runId,
    );
    return { opportunity: store.getOpportunity(opp.id)!, artifact: a };
  }

  // --- validate -----------------------------------------------------------

  /**
   * Compare the generated head with its pinned base in Docker, then run a fresh adversarial
   * review. The result is bound to `headSha`; generate clears it whenever the artifact changes.
   */
  async validate(
    opportunityId: number,
    ctx: StageContext = detachedContext({ mode: this.mode }),
  ): Promise<ValidationResult> {
    const store = this.deps.store;
    const opp = this.requireOpportunity(opportunityId);
    const repo = this.requireRepo(opp.repoId);
    if (!opp.worktreePath || !opp.branchName || !opp.headSha || !opp.baseSha) {
      throw new MissingArtifactError(opp.id, "no complete generated artifact is recorded");
    }
    if (!existsSync(opp.worktreePath)) {
      throw new MissingArtifactError(opp.id, `its worktree ${opp.worktreePath} is missing`);
    }
    assertTransition(opp.id, opp.status, "validating");
    const liveHead = await branchHeadSha(opp.worktreePath, opp.branchName);
    if (liveHead !== opp.headSha) {
      throw new Error(
        `opportunity #${opp.id} moved from ${opp.headSha.slice(0, 12)} to ${liveHead.slice(0, 12)}; ` +
          `re-generate the artifact before validating so the stored patch and test target agree`,
      );
    }
    if (!(await isClean(opp.worktreePath))) {
      throw new Error(`opportunity #${opp.id} worktree is dirty; validation only covers committed code`);
    }

    this.deps.budget.assert("review", { stage: "validate" });
    const ceiling = this.deps.budget.ceilingFor("review", 0, "validate");
    const attribution: RunAttribution = {
      stage: "validate",
      tier: "review",
      target: `${repo.fullName}#${opp.id}`,
      mode: this.mode,
      repoId: repo.id,
      opportunityId: opp.id,
      findingId: opp.findingId,
      jobId: ctx.jobId,
      budgetUsd: ceiling,
    };
    const startedAt = Date.now();
    const runId = startClaudeRun(store, attribution);
    store.setOpportunityStatus(opp.id, "validating");
    store.clearOpportunityValidation(opp.id);

    try {
      const outcome = await (this.deps.validator ?? new ModelValidator()).validate(
        opp,
        repo,
        this.brief,
        store,
        { ctx, maxBudgetUsd: ceiling },
      );
      store.recordValidation(opp.id, outcome.result as unknown as Record<string, unknown>);
      store.setOpportunityStatus(opp.id, outcome.result.passed ? "validated" : "generated");
      logClaudeRun(
        store,
        attribution,
        {
          ok: outcome.result.passed,
          usage: outcome.usage,
          detail: outcome.result.passed
            ? `passed; ${outcome.result.comparison.summary}`
            : `blocked; ${outcome.result.comparison.summary}; review=${outcome.result.selfReview.verdict}`,
          durationMs: Date.now() - startedAt,
        },
        runId,
      );
      return outcome.result;
    } catch (err) {
      store.setOpportunityStatus(opp.id, "generated");
      const failedUsage = usageFromError(err);
      logClaudeRun(
        store,
        attribution,
        {
          ok: false,
          usage: failedUsage,
          detail: (err as Error).message,
          durationMs: Date.now() - startedAt,
        },
        runId,
      );
      throw err;
    }
  }

  // --- the approve gate ---------------------------------------------------
  //
  // A DIFFERENT GATE FROM ELECT, and the two must never be conflated. Elect answers "should we
  // spend money working on this?" and is checked before generate. Approve answers "may THIS EXACT
  // DIFF be pushed to a stranger's repository?" and is checked before the network. The second one
  // is pinned to a commit sha precisely because the first one is not: a name survives an edit, a
  // sha does not.

  /**
   * Record a human approval of one generated diff.
   *
   * `approvedSha` is taken from the LIVE branch head rather than from the recorded artifact, so
   * what the operator approves is what is actually on disk. Submit then refuses the moment those
   * diverge (`ApprovalStaleError`), which is the core safety property of the whole system.
   *
   * Free, instant and reversible — it calls nothing and spends nothing.
   *
   * @throws MissingArtifactError when nothing has been generated yet.
   * @throws IllegalTransitionError when the opportunity is not in an approvable state.
   */
  async approveOpportunity(
    opportunityId: number,
    opts: ApproveOptions = {},
  ): Promise<ApproveResult> {
    const store = this.deps.store;
    const opp = this.requireOpportunity(opportunityId);
    const repo = this.requireRepo(opp.repoId);
    const warnings: string[] = [];

    if (!opp.worktreePath || !opp.branchName || !opp.headSha) {
      throw new MissingArtifactError(opp.id, "no generated branch or head commit is recorded");
    }
    if (!existsSync(opp.worktreePath)) {
      throw new MissingArtifactError(
        opp.id,
        `its worktree ${opp.worktreePath} is gone (a boot sweep or a manual clean reclaimed it)`,
      );
    }
    assertTransition(opp.id, opp.status, "approved");

    if (repo.status === "blacklisted" || repo.rejectReason) {
      throw new Error(
        `refusing to approve work in blacklisted repo ${repo.fullName}` +
          (repo.rejectReason ? `: ${repo.rejectReason}` : ""),
      );
    }
    if (!repo.workApprovedAt) {
      warnings.push(
        `${repo.fullName} is not approved for work; submit will refuse. Run: gfh approve-repo ${repo.id}`,
      );
    }

    // The BRANCH ref, not HEAD — submit pushes refs/heads/<branch>, so that is what an approval
    // must be pinned to. Also refuses a detached worktree, where the two can silently diverge.
    const headSha = await branchHeadSha(opp.worktreePath, opp.branchName);
    if (headSha !== opp.headSha) {
      warnings.push(
        `the branch head (${headSha.slice(0, 12)}) differs from the recorded artifact ` +
          `(${opp.headSha.slice(0, 12)}); approving what is actually on the branch. ` +
          `The stored patch under data/diffs/ is stale.`,
      );
    }
    if (!(await isClean(opp.worktreePath))) {
      warnings.push(
        `the worktree has uncommitted changes; they are NOT part of what you are approving and ` +
          `submit will refuse until they are committed or discarded.`,
      );
    }

    // The operator's edits to the PR text are part of the approval, not a separate act: the text
    // that was reviewed is the text that gets posted.
    if (opts.prTitle != null || opts.prBody != null) {
      store.setOpportunityPrText(
        opp.id,
        opts.prTitle ?? opp.prTitle ?? opp.title,
        opts.prBody ?? opp.prBody ?? "",
      );
    }

    // Validation is bound to a commit just like approval. A stale or failed result does not
    // authorize this head; the CLI-only override exists for projects the sandbox cannot build.
    let note = opts.note ?? null;
    const validation = opp.validation;
    const validationPassed = validation?.passed === true && validation.validatedHeadSha === headSha;
    if (!validationPassed && !opts.allowUnvalidated) {
      throw new Error(
        `opportunity #${opp.id} has no passing validation for ${headSha.slice(0, 12)}. ` +
          `Run: gfh validate ${opp.id}. If Docker cannot validate this project, review the ` +
          `evidence and override explicitly with --allow-unvalidated.`,
      );
    }
    if (!validationPassed) {
      const stamp = "approved without passing validation (--allow-unvalidated)";
      note = note ? `${note} — ${stamp}` : stamp;
      warnings.push(stamp + ".");
    }

    store.recordDecision(opp.id, {
      status: "approved",
      approvedBy: opts.by ?? null,
      approvedSha: headSha,
      note,
    });

    return { opportunity: store.getOpportunity(opp.id)!, approvedSha: headSha, warnings };
  }

  /**
   * Send a generated change back for another pass. **Keeps the worktree** so a re-generate builds
   * on the feedback instead of starting from a cold checkout.
   */
  requestChanges(opportunityId: number, note: string, by: string | null = null): Opportunity {
    const opp = this.requireOpportunity(opportunityId);
    assertTransition(opp.id, opp.status, "changes_requested");
    this.deps.store.recordDecision(opp.id, {
      status: "changes_requested",
      approvedBy: by,
      note,
    });
    return this.deps.store.getOpportunity(opp.id)!;
  }

  /**
   * Throw a generated change away. **Removes the worktree** — the counterpart to
   * `requestChanges`, and the reason the two are separate verbs rather than one with a flag.
   */
  async discardOpportunity(
    opportunityId: number,
    note: string,
    by: string | null = null,
  ): Promise<Opportunity> {
    const store = this.deps.store;
    const opp = this.requireOpportunity(opportunityId);
    const repo = this.requireRepo(opp.repoId);
    assertTransition(opp.id, opp.status, "discarded");

    if (opp.worktreePath && existsSync(opp.worktreePath)) {
      await removeWorktree(opp.worktreePath, opp.branchName, clonePath(repo.fullName));
    }
    store.clearOpportunityLease(opp.id);
    store.recordDecision(opp.id, { status: "discarded", approvedBy: by, note });
    return store.getOpportunity(opp.id)!;
  }

  // --- submit -------------------------------------------------------------

  /**
   * Push the branch and open the pull request. **Dry run unless told otherwise.**
   *
   * The gate order is the safety property and is deliberately front-loaded — every refusal below
   * happens before anything could have left the machine:
   *
   *   1. the repo is not blacklisted and IS approved for work    (policy)
   *   2. the opportunity is `approved`                            (the human gate)
   *   3. one open PR per repo                                     (a free SQL count)
   *   4. `approvedSha` still equals the live head sha             (the gate applies to THIS code)
   *   5. the worktree is clean and the author is attributable     (both in `buildSubmitPlan`)
   *
   * A dry run performs every one of them, renders the exact argv and body, records a `submissions`
   * row flagged `dry_run` (which does not consume the repo's one open-PR slot) and leaves the
   * status at `approved`. Only a live run advances to `submitted`.
   */
  async submit(
    opportunityId: number,
    ctx: StageContext = detachedContext({ mode: this.mode }),
    opts: SubmitStageOptions = {},
  ): Promise<SubmitResult> {
    const store = this.deps.store;
    const opp = this.requireOpportunity(opportunityId);
    const repo = this.requireRepo(opp.repoId);

    // 1. Policy. The repo-level human gate applies at submit as well as at generate: approval can
    // be withdrawn between the two, and the later check is the one that matters.
    if (repo.status === "blacklisted" || repo.rejectReason) {
      throw new Error(
        `refusing to submit to blacklisted repo ${repo.fullName}` +
          (repo.rejectReason ? `: ${repo.rejectReason}` : ""),
      );
    }
    if (!repo.workApprovedAt) {
      throw new Error(
        `${repo.fullName} is not approved for work — refusing to open a pull request there. ` +
          `Run: gfh approve-repo ${repo.id}`,
      );
    }

    // 2. The human gate.
    if (opp.status !== "approved") throw new NotApprovedError(opp.id, opp.status);

    // 3. One open PR per repo, at the submit boundary as well as the generate one. Generate
    // refuses to BUILD what cannot ship; this refuses to PUSH it. A free SQL count, so it runs
    // before the read-only GitHub lookups rather than after them.
    assertOpenPrHeadroom(
      repo,
      store.countOpenSubmissionsForRepo(repo.id),
      this.brief.maxOpenPrsPerRepo,
    );

    // 4-5. Sha freshness, cleanliness, authorship, the fork target and the exact text. All of it
    // is read-only; `buildSubmitPlan` cannot create, push or open anything.
    const submitOptions: SubmitOptions = {
      ctx,
      dryRun: opts.dryRun,
      draft: opts.draft,
      forcePush: opts.forcePush,
      allowSyntheticAuthor: opts.allowSyntheticAuthor,
      target: opts.target,
    };
    const plan = await buildSubmitPlan(opp, repo, this.brief, submitOptions);

    // Submit spends no Claude tokens, so it is not budget-gated — refusing a free, already-approved
    // action because an unrelated cap was reached would strand finished work. The headroom is
    // surfaced instead, because a cap reached mid-loop is still something to know about.
    const remaining = this.deps.budget.remainingUsd();
    if (remaining != null && remaining <= 0) {
      ctx.log(
        `⚠ the spend cap is exhausted (headroom $${remaining.toFixed(4)}). Submitting is free, ` +
          `but no further generate or analyze will run until the cap is raised.`,
      );
    }

    const attribution: RunAttribution = {
      stage: "submit",
      tier: null,
      target: `${repo.fullName}#${opp.id}`,
      mode: plan.dryRun ? "stub" : this.mode,
      repoId: repo.id,
      opportunityId: opp.id,
      findingId: opp.findingId,
      jobId: ctx.jobId,
    };
    const startedAt = Date.now();
    const runId = startClaudeRun(store, attribution);

    // Committed before the network call for TWO reasons, and the second one is load-bearing.
    // (a) a crash mid-push is then observable as exactly that. (b) this committed row IS the
    // one-open-PR claim that `assertOpenPrSlot` (src/store/maintenance.ts) counts: its `inFlight`
    // SELECT is how a competing process learns that a submit is already in the air. Moving this
    // write after `submitter.submit()` would reopen the double-PR race with that check still in
    // place and still looking protective.
    if (!plan.dryRun) {
      assertTransition(opp.id, opp.status, "submitting");
      store.setOpportunityStatus(opp.id, "submitting");
    }

    let outcome: SubmitOutcome;
    try {
      const submitter = this.deps.submitter ?? new GhSubmitter();
      outcome = await submitter.submit(plan, submitOptions);
    } catch (err) {
      if (!plan.dryRun) store.setOpportunityStatus(opp.id, "approved");
      logClaudeRun(
        store,
        attribution,
        { ok: false, detail: (err as Error).message, durationMs: Date.now() - startedAt },
        runId,
      );
      throw err;
    }

    // The first ever writer of the submissions table. A rehearsal is recorded AS a rehearsal —
    // never as a pull request that silently vanished — and `countOpenSubmissionsForRepo` excludes
    // it, so rehearsing never consumes the repo's one real slot.
    const submission = store.createSubmission(opp.id, {
      kind: "pr",
      prUrl: outcome.prUrl,
      prNumber: outcome.prNumber,
      headBranch: plan.branch,
      baseBranch: plan.baseBranch,
      forkFullName: outcome.plan.forkFullName,
      dryRun: outcome.dryRun,
    });

    if (!outcome.dryRun) {
      assertTransition(opp.id, "submitting", "submitted");
      store.setOpportunityStatus(opp.id, "submitted");
    } else if (!plan.dryRun) {
      // The plan was live but the submitter declined to go live — StubSubmitter always does. That
      // combination used to strand the row in `submitting` forever: the advance never ran and the
      // catch-block rollback never ran either. A submitter that will not push must not leave work
      // mid-flight.
      store.setOpportunityStatus(opp.id, "approved");
      ctx.log(
        `the submitter returned a dry run for a live plan (stub mode?); ` +
          `opportunity #${opp.id} was returned to "approved" rather than left in "submitting".`,
      );
    }

    logClaudeRun(
      store,
      attribution,
      {
        ok: true,
        detail: outcome.dryRun
          ? `dry run: would open a PR on ${plan.baseRepo} from ${plan.headRef ?? "(fork pending)"}`
          : `opened ${outcome.prUrl}`,
        durationMs: Date.now() - startedAt,
      },
      runId,
    );

    return { opportunity: store.getOpportunity(opp.id)!, outcome, submission };
  }

  /**
   * Poll open submissions and record their outcomes. Zero Claude tokens — `gh pr view` is a
   * read-only GET, which is the whole reason outcome tracking is cheap enough to run on a timer.
   *
   * A submission whose PR cannot currently be read is left alone: a transient failure must never
   * be written down as an outcome.
   */
  async trackSubmissions(
    ctx: StageContext = detachedContext({ mode: this.mode }),
  ): Promise<TrackResult[]> {
    const store = this.deps.store;
    const pending = store
      .listSubmissionsByOutcome("pending")
      .filter((s) => !s.dryRun && s.prUrl != null);
    const results: TrackResult[] = [];

    for (const submission of pending) {
      ctx.throwIfCancelled();
      const state = await viewPr(submission.prUrl!, { signal: ctx.signal });
      if (!state) {
        ctx.log(`could not read ${submission.prUrl} — leaving it pending`);
        continue;
      }
      const { outcome, feedback } = outcomeFor(state.state, state.reviewDecision);
      if (outcome === "pending") continue;

      store.recordOutcome(submission.id, outcome, feedback);
      const opp = store.getOpportunity(submission.opportunityId);
      const next =
        outcome === "merged" ? "merged" : outcome === "rejected" ? "rejected" : "changes_requested";
      if (opp && canTransition(opp.status, next)) store.setOpportunityStatus(opp.id, next);
      ctx.log(`${submission.prUrl} → ${outcome}`);
      results.push({ submission: store.getSubmission(submission.id)!, outcome });
    }
    return results;
  }

  // --- internals ----------------------------------------------------------

  /** A bypassed human gate is recorded on the audit row, not only in a log line that scrolls away. */
  private detail(forced: boolean, text: string): string {
    return forced ? `[--force: human gate bypassed] ${text}` : text;
  }

  /**
   * Record a zero-cost `runs` row for a generate that the human gates refused.
   *
   * Symmetry with `detail(forced, …)`: a bypass is permanently recorded, so a refusal should be
   * too. It is the only durable answer to "what has been trying to run against my gates" — a
   * question a CSRF probe or a buggy client makes worth asking. Never throws: failing to write an
   * audit row must not change the refusal the caller is about to receive.
   */
  private logGateRefusal(opp: Opportunity, repo: Repo, ctx: StageContext, err: unknown): void {
    try {
      const missing =
        err instanceof ElectionGateError ? err.missing.join(",") : (err as Error).message;
      logClaudeRun(
        this.deps.store,
        {
          stage: "generate",
          // NOT tier "generate": no invocation profile was ever selected, because nothing was
          // invoked. Tagging a refusal with the tier would also make it count as a prior generate
          // in the re-generate check below, and against `costByTier`.
          tier: null,
          target: `${repo.fullName}#${opp.id}`,
          mode: this.mode,
          repoId: repo.id,
          opportunityId: opp.id,
          findingId: opp.findingId,
          jobId: ctx.jobId,
          budgetUsd: 0,
        },
        {
          ok: false,
          usage: { costUsd: 0, costIsEstimate: false },
          detail: `gate refusal: ${missing}`,
          durationMs: 0,
        },
      );
    } catch {
      // An audit row is best-effort; the refusal itself is the safety property.
    }
  }

  private requireOpportunity(id: number): Opportunity {
    const opp = this.deps.store.getOpportunity(id);
    if (!opp) throw new Error(`no opportunity with id ${id}`);
    return opp;
  }

  private requireRepo(id: number): Repo {
    const repo = this.deps.store.getRepo(id);
    if (!repo) throw new Error(`no repo with id ${id}`);
    return repo;
  }

  // --- remaining seams (next builds) --------------------------------------
  // validate(opp)   → project tests/lint/build + adversarial self-review, then the `validated`
  //                   status becomes the precondition for approveOpportunity rather than the
  //                   recorded exception it is today.
}
