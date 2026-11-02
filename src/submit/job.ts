/**
 * Submit on the job spine — a durable row, a log file, a cancel, and a per-repo mutex.
 *
 * Submit was the last stage still running as a bare foreground call: no `jobs` row, no
 * `data/jobs/<id>.ndjson`, no cancel, and — the part that actually mattered — no `resource_key`.
 * The consequence was a live TOCTOU on the one-open-PR invariant. `Orchestrator.submit` counts
 * open submissions, then awaits a `gh api user`, a fork lookup, several git reads, a push and a PR
 * creation before the submissions row is written. Two concurrent submits on one repo both pass the
 * count. That was survivable *only* because submit could not run concurrently with itself — the
 * invariant was being protected by a missing feature, which is not a safety property.
 *
 * This file adds the row without adding an HTTP path, and the distinction is deliberate:
 *
 *   - `registerSubmitHandler()` is called **only** by `gfh submit`. `registerCoreHandlers()` binds
 *     research/analyze/generate and nothing else, so the web console's registry has no submit
 *     handler at all. `JobRegistry.pump()` releases a claimed job whose kind it cannot run, so a
 *     submit row can never execute inside `gfh serve`, inside `gfh work`, or via
 *     `POST /api/jobs/:id/retry`. **The only way to open a pull request remains a human typing
 *     `gfh submit … --live` in a terminal.**
 *   - `resourceKey` is the REPO, not the opportunity. Two submits to one repository must serialize
 *     — that is the whole invariant — and submit also shares a clone with analyze and generate.
 *     The claim is a single `BEGIN IMMEDIATE` transaction inside the store, so the serialization
 *     holds across processes, not just across calls in this one.
 *
 * The transactional half of the fix lives in `store/maintenance.ts::assertOpenPrSlot`, called from
 * `GhSubmitter` immediately before the first irreversible call. The mutex here makes the race rare;
 * that check makes it impossible.
 *
 * Neither gate is touched. Everything in `Orchestrator.submit` — status `approved`, the
 * `approvedSha` pin, the clean-worktree check, the attributable-author check, dry-run-by-default —
 * runs exactly as before, because this file calls that method rather than reimplementing it.
 */

import { makeOrchestrator } from "../orchestrator/index.js";
import { repoResourceKey, type JobRegistry } from "../jobs/registry.js";
import type { JobContext, JobOutcome } from "../jobs/types.js";
import type { Job, RunMode } from "../types.js";

/** The knobs `gfh submit` accepts, persisted on the job row so the handler is self-contained. */
export interface SubmitJobParams {
  opportunityId: number;
  /** **Defaults to true everywhere.** Only an explicit `--live` writes false. */
  dryRun: boolean;
  draft: boolean;
  forcePush: boolean;
  allowSyntheticAuthor: boolean;
  target: "upstream" | "fork";
}

/** Read the params back off a job row, defaulting every unsafe option to its safe value. */
export function submitParamsFrom(job: Job): SubmitJobParams {
  const p = job.params;
  return {
    opportunityId: Number(job.opportunityId ?? p.opportunityId),
    // `=== false` and not `!== true`: a row whose params were lost, truncated or hand-edited
    // rehearses. A submit job must never become live by absence.
    dryRun: p.dryRun !== false,
    draft: p.draft === true,
    forcePush: p.forcePush === true,
    allowSyntheticAuthor: p.allowSyntheticAuthor === true,
    target: p.target === "fork" ? "fork" : "upstream",
  };
}

/**
 * Run one submit job.
 *
 * Thin by design, exactly like the research/analyze/generate handlers: unpack the row, call the
 * one orchestrator method that owns the gates, and phrase the result as a sentence.
 */
export async function submitHandler(ctx: JobContext): Promise<JobOutcome> {
  const params = submitParamsFrom(ctx.job);
  if (!Number.isInteger(params.opportunityId) || params.opportunityId <= 0) {
    throw new Error(`submit job ${ctx.jobId} has no valid opportunityId`);
  }

  const orch = makeOrchestrator(ctx.brief, { stub: ctx.mode === "stub", store: ctx.store });
  const { outcome, submission } = await orch.submit(params.opportunityId, ctx, {
    dryRun: params.dryRun,
    draft: params.draft,
    forcePush: params.forcePush,
    allowSyntheticAuthor: params.allowSyntheticAuthor,
    target: params.target,
  });

  return {
    message: outcome.dryRun
      ? `dry run complete — nothing left this machine`
      : `submitted — ${outcome.prUrl}`,
    result: {
      opportunityId: params.opportunityId,
      dryRun: outcome.dryRun,
      prUrl: outcome.prUrl,
      prNumber: outcome.prNumber,
      submissionId: submission.id,
      baseRepo: outcome.plan.baseRepo,
      headRef: outcome.plan.headRef,
    },
  };
}

/**
 * Bind the submit handler to a registry.
 *
 * **Call this only from `gfh submit`.** It is deliberately absent from `registerCoreHandlers`, so
 * the server and the generic `gfh work` worker cannot execute a submit row. See the module comment.
 */
export function registerSubmitHandler(registry: JobRegistry): void {
  registry.register("submit", submitHandler);
}

/**
 * Queue a submit for one approved opportunity.
 *
 * `mode` is the run mode (`stub` swaps in a submitter that never reaches the network); `dryRun` is
 * an independent axis — a *live-mode* submit still rehearses unless `--live` was passed. Both
 * default to the harmless value and both are recorded on the row.
 */
export function enqueueSubmit(
  registry: JobRegistry,
  opportunity: { id: number; repoId: number; title: string },
  repo: { id: number; fullName: string },
  mode: RunMode,
  params: Omit<SubmitJobParams, "opportunityId">,
): Job {
  return registry.enqueue({
    kind: "submit",
    label:
      `submit #${opportunity.id} → ${repo.fullName}` +
      (params.dryRun ? " (dry run)" : " (LIVE — opens a pull request)"),
    mode,
    repoId: repo.id,
    opportunityId: opportunity.id,
    params: { opportunityId: opportunity.id, ...params },
    // The REPO, not the opportunity: two submits to one repository must never overlap, and submit
    // also shares the clone with analyze and generate.
    resourceKey: repoResourceKey(repo.id),
  });
}
