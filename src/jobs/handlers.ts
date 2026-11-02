/**
 * Stage handlers — the retrofit of research and analyze onto the job spine.
 *
 * These are deliberately thin. Everything durable (cost, cancellation, progress, the child pid)
 * is the registry's job; everything domain-shaped is the orchestrator's. A handler exists only to
 * unpack the job's params, call one orchestrator method, and phrase the result as a sentence the
 * console can render.
 *
 * Proving the spine against two stages that already worked, before anything new is built on it,
 * is the point of doing this now rather than after generate/validate/submit land.
 *
 * WHY EVERY HANDLER LIVES HERE AND NOT IN THE SERVER. `scanHandler` and the deep-verify dispatch
 * used to be bound only by `registerConsoleHandlers` in `src/server/jobkinds.ts`, i.e. only inside
 * `gfh serve`. That split was a live GATE A hole and a live hang, both proven:
 *
 *   - A deep verify is filed as `kind: "analyze"` carrying `findingId`. Every process that is not
 *     the server bound the PLAIN `analyzeHandler`, which reads `repoId` and ignores `findingId`.
 *     `pump()` claims by registered kind and `analyze` IS registered, so `gfh work` happily claimed
 *     a deep-verify row and ran `orch.analyzeRepo(repoId)` instead: same sonnet tier, same $0.75
 *     ceiling, and the election never consulted. A finding a human had DISMISSED produced two
 *     opportunities that way.
 *   - `scan` was registered nowhere outside the server, so a console-enqueued scan row could never
 *     run from the CLI and `gfh work`'s `drain()` waited forever on a queue that could not empty.
 *
 * The fix is not a second check bolted onto the server's copy; it is that there is only ONE binding
 * of each kind, in one place, so every process dispatches identically. A job row must mean the same
 * thing to every process that can claim it — that is the whole contract of a durable queue.
 */

import { makeOrchestrator, Orchestrator } from "../orchestrator/index.js";
import type { JobContext, JobOutcome } from "./types.js";
import type { JobRegistry } from "./registry.js";

/** Build an orchestrator bound to the job's mode and the registry's existing store connection. */
function orchestratorFor(ctx: JobContext): Orchestrator {
  return makeOrchestrator(ctx.brief, { stub: ctx.mode === "stub", store: ctx.store });
}

/** Discover + qualify. `resourceKey` serializes concurrent research runs (shared cursors/cache). */
export async function researchHandler(ctx: JobContext): Promise<JobOutcome> {
  const orch = orchestratorFor(ctx);
  const repos = await orch.runResearch(ctx);
  return {
    message: `qualified ${repos.length} repo${repos.length === 1 ? "" : "s"}`,
    result: {
      count: repos.length,
      repos: repos.map((r) => ({ id: r.id, fullName: r.fullName, score: r.qualifyScore })),
    },
  };
}

/**
 * TIER 2 — assess one repo from its Tier-0 digest.
 *
 * The message is phrased around what it cost, because the whole point of this tier is that a
 * re-scan of an unchanged repo costs nothing: "6 findings — $0.00, digest unchanged" and
 * "6 findings — $0.0071" are different facts and the job list must not blur them.
 */
export async function scanHandler(ctx: JobContext): Promise<JobOutcome> {
  const repoId = Number(ctx.job.repoId ?? ctx.job.params.repoId);
  if (!Number.isInteger(repoId) || repoId <= 0) {
    throw new Error(`scan job ${ctx.jobId} has no valid repoId`);
  }
  const orch = orchestratorFor(ctx);
  const result = await orch.scanRepo(repoId, ctx, { force: ctx.job.params.force === true });
  const n = result.findings.length;
  const plural = n === 1 ? "" : "s";
  const money =
    result.spentUsd > 0 ? `$${result.spentUsd.toFixed(4)}` : `$0.00 (${result.decision.reason})`;
  return {
    message: `${n} finding${plural} — ${money}`,
    result: {
      repoId,
      count: n,
      spentUsd: result.spentUsd,
      decision: result.decision.reason,
      explanation: result.decision.explanation,
      digestHash: result.digest.hash,
      findings: result.findings.map((f) => ({
        id: f.id,
        headline: f.headline,
        impact: f.impact,
        effort: f.effort,
        confidence: f.confidence,
        status: f.status,
      })),
    },
  };
}

/**
 * TIER 3 — a seeded deep verify of ONE elected finding.
 *
 * Reached only through `analyzeHandler`'s dispatch below, never registered directly: a deep verify
 * IS an `analyze` row (same tier, same model, same $0.75 ceiling, same repo resource key) and
 * filing it under its own kind would make every kind-filtered cost query under-count the expensive
 * tier. `deepVerifyFinding` throws `FindingNotElectedError` before any clone and before any spawn.
 */
async function deepVerifyOutcome(ctx: JobContext, findingId: number): Promise<JobOutcome> {
  const orch = orchestratorFor(ctx);
  // `allowReverify` is written only by the CLI's `--reverify`; no HTTP route sets it and
  // `JobRegistry.retry()` strips it, so a second paid verification can never be replayed.
  const result = await orch.deepVerifyFinding(findingId, ctx, {
    allowReverify: ctx.job.params.allowReverify === true,
  });
  const n = result.opportunities.length;
  return {
    message: result.confirmed
      ? `confirmed — ${n} opportunit${n === 1 ? "y" : "ies"} created`
      : "not confirmed against source — no opportunity created (this is a cheap, valid outcome)",
    result: {
      findingId,
      confirmed: result.confirmed,
      count: n,
      opportunities: result.opportunities.map((o) => ({ id: o.id, title: o.title, type: o.type })),
    },
  };
}

/**
 * Deep analyze of one repo, OR a deep verify of one elected finding when the row carries a
 * `findingId`.
 *
 * `repoId` comes off the job row (or its params), never off the request, so a queued job survives
 * a restart with everything it needs to run.
 *
 * The `findingId` dispatch is load-bearing and must stay in THIS function rather than in a wrapper
 * some processes bind and others do not — see the file header. Dropping a `findingId` on the floor
 * does not degrade to "a slightly different analyze"; it converts a gated, seeded, one-finding
 * verification into an ungated repo-wide agentic run at the same ceiling.
 */
export async function analyzeHandler(ctx: JobContext): Promise<JobOutcome> {
  const findingId = Number(ctx.job.findingId ?? ctx.job.params.findingId ?? 0);
  if (Number.isInteger(findingId) && findingId > 0) return deepVerifyOutcome(ctx, findingId);

  const repoId = Number(ctx.job.repoId ?? ctx.job.params.repoId);
  if (!Number.isInteger(repoId) || repoId <= 0) {
    throw new Error(`analyze job ${ctx.jobId} has no valid repoId`);
  }
  const orch = orchestratorFor(ctx);
  const opps = await orch.analyzeRepo(repoId, ctx);
  return {
    message: `identified ${opps.length} opportunit${opps.length === 1 ? "y" : "ies"}`,
    result: {
      count: opps.length,
      opportunities: opps.map((o) => ({ id: o.id, title: o.title, type: o.type })),
    },
  };
}

/**
 * Generate a committed diff for one elected opportunity.
 *
 * Two details are deliberate. `opportunityId` comes off the job row rather than a request, so a
 * queued job survives a restart with everything it needs. And `params.force` — the human-gate
 * bypass — is only ever set by the CLI: there is no HTTP path that writes it, and none must be
 * added, because a remotely-triggerable bypass of a human gate is not a gate.
 */
export async function generateHandler(ctx: JobContext): Promise<JobOutcome> {
  const opportunityId = Number(ctx.job.opportunityId ?? ctx.job.params.opportunityId);
  if (!Number.isInteger(opportunityId) || opportunityId <= 0) {
    throw new Error(`generate job ${ctx.jobId} has no valid opportunityId`);
  }
  const orch = orchestratorFor(ctx);
  const { artifact, reason } = await orch.generate(opportunityId, ctx, {
    force: ctx.job.params.force === true,
    allowRegenerate: ctx.job.params.allowRegenerate === true,
  });

  if (!artifact) {
    return {
      message: `no change produced — ${reason ?? "declined in scope"}`,
      result: { opportunityId, changed: false, reason: reason ?? null },
    };
  }
  return {
    message:
      `generated ${artifact.filesChanged} file(s), +${artifact.insertions}/-${artifact.deletions}` +
      (artifact.undeclaredFiles.length
        ? ` (⚠ ${artifact.undeclaredFiles.length} undeclared)`
        : ""),
    result: {
      opportunityId,
      changed: true,
      branch: artifact.branch,
      worktreePath: artifact.worktreePath,
      baseSha: artifact.baseSha,
      headSha: artifact.headSha,
      diffPath: artifact.diffPath,
      filesChanged: artifact.filesChanged,
      insertions: artifact.insertions,
      deletions: artifact.deletions,
      undeclaredFiles: artifact.undeclaredFiles,
    },
  };
}

/** Validate one generated artifact against its pinned base and persist the evidence. */
export async function validateHandler(ctx: JobContext): Promise<JobOutcome> {
  const opportunityId = Number(ctx.job.opportunityId ?? ctx.job.params.opportunityId);
  if (!Number.isInteger(opportunityId) || opportunityId <= 0) {
    throw new Error(`validate job ${ctx.jobId} has no valid opportunityId`);
  }
  const orch = orchestratorFor(ctx);
  const result = await orch.validate(opportunityId, ctx);
  return {
    message: result.passed
      ? `validation passed — ${result.comparison.summary}`
      : `validation blocked — ${result.comparison.summary}`,
    result: {
      opportunityId,
      passed: result.passed,
      validatedHeadSha: result.validatedHeadSha,
      baselineCached: result.baselineCached,
      regressions: result.regressions,
      reviewVerdict: result.selfReview.verdict,
    },
  };
}

/**
 * Bind every stage this build can run, in EVERY process.
 *
 * `submit` is the deliberate exception and is bound only by `registerSubmitHandler` from the
 * `submit` CLI case — that is what keeps a submit row from ever executing inside `gfh serve`, and
 * it is GATE B's structural half. `track` remains a synchronous, read-only poll command.
 *
 * Everything else is bound here and nowhere else. A kind registered in some processes and not
 * others is not a smaller version of a feature, it is a row that means two different things
 * depending on who claims it.
 */
export function registerCoreHandlers(registry: JobRegistry): void {
  registry.register("research", researchHandler);
  registry.register("analyze", analyzeHandler);
  registry.register("generate", generateHandler);
  registry.register("scan", scanHandler);
  registry.register("validate", validateHandler);
}
