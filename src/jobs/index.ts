/**
 * The job subsystem's public face.
 *
 * One registry per process, holding one Store connection, shared by the HTTP server and by the
 * CLI. That singleton is what makes "terminal and browser see one reality" literal rather than
 * aspirational: `gfh jobs`, the console's job list, `gfh cancel 7` and the Cancel button are all
 * reads and writes of the same SQLite rows.
 *
 * The `enqueueX` helpers exist so the server and the CLI cannot drift on labels, resource keys or
 * mode. A job started from the browser and the same job started from the terminal must be
 * indistinguishable in the table, or the shared-reality property quietly stops being true.
 */

import { Store } from "../store/index.js";
import type { Job, JobKind, RunMode, ScanFinding } from "../types.js";
import { loadBrief, type Brief } from "../config/brief.js";
import {
  JobRegistry,
  RESEARCH_RESOURCE_KEY,
  opportunityResourceKey,
  repoResourceKey,
} from "./registry.js";
import { registerCoreHandlers } from "./handlers.js";

export { EventBus, type BusEvent, type BusListener } from "./bus.js";
export { JobLog, readJobLog, jobLogPath, JOB_LOG_ROOT, JOB_LOG_DIR } from "./log.js";
export type { JobLogEntry, JobLogSlice, JobLogLevel } from "./log.js";
export {
  JobRegistry,
  RESEARCH_RESOURCE_KEY,
  repoResourceKey,
  opportunityResourceKey,
  isPidAlive,
  isTerminal,
  mintSessionId,
} from "./registry.js";
export type { RegistryOptions } from "./registry.js";
export { runStageClaude } from "./claude.js";
export {
  JobCancelledError,
  UnknownJobKindError,
  detachedContext,
  type JobContext,
  type JobHandler,
  type JobOutcome,
  type JobSpec,
  type StageContext,
} from "./types.js";
export {
  registerCoreHandlers,
  researchHandler,
  analyzeHandler,
  generateHandler,
  scanHandler,
  validateHandler,
} from "./handlers.js";

let singleton: JobRegistry | null = null;

export interface GetRegistryOptions {
  store?: Store;
  maxConcurrent?: number;
  loadBrief?: () => Brief;
}

/**
 * The process-wide registry, created on first use with the core handlers already bound.
 *
 * Callers that need the boot sweep (the server, a CLI worker) must call `reapOnBoot()` themselves
 * — it is deliberately not automatic, because a short-lived read-only command like `gfh jobs`
 * must never reconcile rows a live server is running.
 */
export function getRegistry(o: GetRegistryOptions = {}): JobRegistry {
  if (singleton) return singleton;
  const briefLoader = o.loadBrief ?? (() => loadBrief());
  // Concurrency is a brief key rather than a constant, so an operator on a slower machine (or one
  // who wants strictly serial runs while watching costs) does not have to edit the source.
  let configured: number | undefined = o.maxConcurrent;
  if (configured == null) {
    try {
      configured = briefLoader().maxConcurrentJobs;
    } catch {
      /* an unreadable brief must not stop the registry booting; the default applies */
    }
  }
  singleton = new JobRegistry({
    store: o.store ?? new Store(),
    maxConcurrent: configured,
    loadBrief: briefLoader,
  });
  registerCoreHandlers(singleton);
  return singleton;
}

/** Drop the singleton (tests, and the CLI when it wants a clean second process). */
export function resetRegistry(): void {
  singleton = null;
}

/**
 * Queue a research run.
 *
 * `RESEARCH_RESOURCE_KEY` serializes them: two concurrent research runs would race on the shared
 * candidate cache and the scan cursors, so a second start queues behind the first instead of
 * being rejected with the 409 the console used to swallow.
 */
export function enqueueResearch(registry: JobRegistry, mode: RunMode): Job {
  return registry.enqueue({
    kind: "research",
    label: `research (${mode})`,
    mode,
    resourceKey: RESEARCH_RESOURCE_KEY,
  });
}

/**
 * Queue a deep analyze of one repo.
 *
 * The resource key is the repo, so ten qualified repos genuinely run three-at-a-time instead of
 * ten-sequential-clicks, while two jobs on the SAME repo still serialize — they share a `.git`,
 * and `git worktree add`/`fetch` are not concurrency-safe.
 */
export function enqueueAnalyze(
  registry: JobRegistry,
  repo: { id: number; fullName: string },
  mode: RunMode,
): Job {
  return registry.enqueue({
    kind: "analyze",
    label: `analyze ${repo.fullName} (${mode})`,
    mode,
    repoId: repo.id,
    params: { repoId: repo.id, fullName: repo.fullName },
    resourceKey: repoResourceKey(repo.id),
  });
}

/**
 * Queue a generate run for one elected opportunity.
 *
 * The resource key is the OPPORTUNITY, not the repo: each generate owns its own worktree, so two
 * opportunities in one repo may proceed at once, while two runs on the same opportunity can never
 * share (and corrupt) a checkout.
 *
 * `force` is the human-gate bypass and is CLI-only by construction — the parameter exists on this
 * helper, not on any HTTP route, and the server must never pass it. The gate is re-checked inside
 * the stage regardless, so an unforced job on an unelected opportunity fails before it spends.
 */
export function enqueueGenerate(
  registry: JobRegistry,
  opportunity: { id: number; title: string; repoId: number },
  mode: RunMode,
  o: { force?: boolean; allowRegenerate?: boolean } = {},
): Job {
  return registry.enqueue({
    kind: "generate",
    label: `generate #${opportunity.id} ${opportunity.title} (${mode})`,
    mode,
    repoId: opportunity.repoId,
    opportunityId: opportunity.id,
    // `force` is written ONLY here and only from the CLI. `JobRegistry.retry()` strips it, so a
    // bypass cannot be replayed by re-queueing a finished job over HTTP.
    params: {
      opportunityId: opportunity.id,
      force: o.force === true,
      allowRegenerate: o.allowRegenerate === true,
    },
    resourceKey: opportunityResourceKey(opportunity.id),
  });
}

/** Queue validation for one generated artifact; serialized with generate on the opportunity. */
export function enqueueValidate(
  registry: JobRegistry,
  opportunity: { id: number; title: string; repoId: number },
  mode: RunMode,
): Job {
  return registry.enqueue({
    kind: "validate",
    label: `validate #${opportunity.id} ${opportunity.title} (${mode})`,
    mode,
    repoId: opportunity.repoId,
    opportunityId: opportunity.id,
    params: { opportunityId: opportunity.id },
    resourceKey: opportunityResourceKey(opportunity.id),
  });
}

/**
 * Queue a Tier-2 scan of one repo.
 *
 * Keyed on the repo, like analyze, because a scan digests the shared clone and `git` is not
 * concurrency-safe on one `.git`. Batching N of these is therefore safe by construction: different
 * repos run in parallel up to `maxConcurrentJobs`, the same repo serializes.
 *
 * `force` re-asks the model about bytes it has already seen and so defeats the zero-call short
 * circuit. It is a per-repo, deliberate act: the batch route must never set it.
 */
export function enqueueScan(
  registry: JobRegistry,
  repo: { id: number; fullName: string },
  mode: RunMode,
  o: { force?: boolean } = {},
): Job {
  return registry.enqueue({
    kind: "scan",
    label: `scan ${repo.fullName}${o.force ? " (forced)" : ""} (${mode})`,
    mode,
    repoId: repo.id,
    params: { repoId: repo.id, fullName: repo.fullName, force: o.force === true },
    resourceKey: repoResourceKey(repo.id),
  });
}

/**
 * Queue a deep verify of one ELECTED finding.
 *
 * Filed as kind `analyze` with a `findingId`: it is the same tier, model, ceiling and repo
 * resource key as `gfh analyze`, and giving it its own kind would make every kind-filtered cost
 * query under-count the expensive tier. `analyzeHandler` — bound identically in every process —
 * dispatches on that `findingId`.
 *
 * The caller checks the election so the console can refuse before the click rather than leave a
 * red row in the history; `deepVerifyFinding` checks it again before it spends, which is the
 * enforcement point. There is deliberately no force parameter here or anywhere above it.
 */
export function enqueueDeepVerify(
  registry: JobRegistry,
  finding: ScanFinding,
  repo: { id: number; fullName: string },
  mode: RunMode,
  o: { allowReverify?: boolean } = {},
): Job {
  return registry.enqueue({
    kind: "analyze",
    label:
      `deep verify #${finding.id} ${finding.headline} — ${repo.fullName} (${mode})` +
      (o.allowReverify ? " [re-verify]" : ""),
    mode,
    repoId: repo.id,
    findingId: finding.id,
    // `allowReverify` is the second-spend authorisation and is written ONLY from the CLI's
    // `--reverify`. The server calls this helper without the option, and `JobRegistry.retry()`
    // strips it, so it cannot be replayed by re-queueing a finished row.
    params: {
      repoId: repo.id,
      findingId: finding.id,
      fullName: repo.fullName,
      allowReverify: o.allowReverify === true,
    },
    resourceKey: repoResourceKey(repo.id),
  });
}

/**
 * The `target` string the existing console renders and compares against ("repo#12").
 *
 * Kept as a derived view rather than a stored column so the new job model owes the old UI
 * nothing: when the console is rebuilt (Step 11) this function simply stops being called.
 */
export function legacyTargetFor(job: Pick<Job, "kind" | "repoId">): string {
  if (job.kind === "research") return "(research)";
  if (job.repoId != null) return `repo#${job.repoId}`;
  return job.kind;
}

/**
 * Job kinds this build has a handler for SOMEWHERE in the tree.
 *
 * Deliberately not the same question as "can THIS process run it": `registerCoreHandlers` binds
 * research/analyze/generate/validate/scan in every process, while `registerSubmitHandler` is called from
 * the `submit` CLI case and nowhere else — which is what keeps a submit row from ever executing
 * inside `gfh serve`. Ask `JobRegistry.registeredKinds()` when you need the per-process answer;
 * this list is the tree-wide inventory and exists so a new kind added to `src/types.ts` without a
 * handler is visible as a gap rather than as a job that queues and never runs.
 */
export const IMPLEMENTED_JOB_KINDS: JobKind[] = [
  "research",
  "analyze",
  "generate",
  "scan",
  "validate",
  "submit",
];
