/**
 * The contract between the job registry and the stages it runs.
 *
 * The old job model was a single mutable module-level object inside the HTTP server:
 * `{ running, kind, target, message, error }`. It died with the process (so a restart reported
 * "idle" while an orphaned `claude.exe` kept spending), it was invisible to the CLI (genuine
 * split-brain), it held exactly one job process-wide, and each new start overwrote the previous
 * job's error. Everything here exists to make those four properties impossible.
 *
 * Two interfaces, deliberately separated:
 *
 *  - `StageContext` is the narrow surface a *stage* needs — cancellation, progress, logging, cost
 *    and the child-pid hook. Stages depend only on this, so `runResearch()` can be called from a
 *    plain script with a detached no-op context and behave identically.
 *  - `JobContext` is what the registry hands a handler: a StageContext plus the durable row, the
 *    store, the brief and the budget engine.
 *
 * The child-pid hook is the load-bearing part. `setChildPid` persists the spawned process id to
 * the `jobs` row BEFORE the long await, because that pid — not the owner pid — is what a cancel
 * or a boot sweep tree-kills to stop orphaned spend.
 */

import type { ClaudeEvent } from "../claude/index.js";
import type { Brief } from "../config/brief.js";
import type { BudgetEngine } from "../budget/index.js";
import type { Store } from "../store/index.js";
import type { Job, JobDraft, JobKind, RunMode } from "../types.js";

/**
 * What a stage needs from its surroundings.
 *
 * Every method is fire-and-forget and must never throw: a UI/log failure cannot be allowed to
 * kill a run that is spending money.
 */
export interface StageContext {
  /** Aborted on cancel, on a job timeout, or on process shutdown. Pass to `ClaudeRunSpec`. */
  readonly signal: AbortSignal;
  /** "stub" never spends; "live" does. Recorded on every job and every run row. */
  readonly mode: RunMode;
  /** The durable job id, or null when a stage is invoked outside the spine. */
  readonly jobId: number | null;
  /** Coarse stage marker for the UI, e.g. "cloning", "qualifying". */
  phase(phase: string, message?: string): void;
  /** Progress within the phase. `total` null means indeterminate. */
  progress(done: number, total: number | null): void;
  /** One line into `data/jobs/<id>.ndjson` and out over SSE. */
  log(msg: string, fields?: Record<string, unknown>): void;
  /** Accumulate live spend so a cancelled or timed-out job still records what it cost. */
  addCost(usd: number): void;
  /** Persist the spawned child's pid — this is what a cancel tree-kills. */
  setChildPid(pid: number | undefined): void;
  /** Persist the minted session id before the spawn, so `--resume` needs no output parsing. */
  setSessionId(sessionId: string): void;
  /** Adapter for `ClaudeRunSpec.onEvent`: turns stream events into progress, log and cost. */
  onClaudeEvent(event: ClaudeEvent): void;
  /** Throw `JobCancelledError` if a cancel has been requested. Call between long steps. */
  throwIfCancelled(): void;
}

/** What the registry hands a job handler. */
export interface JobContext extends StageContext {
  readonly jobId: number;
  /** Snapshot of the row as claimed. Re-read via `store.getJob` for live fields. */
  readonly job: Job;
  readonly store: Store;
  readonly brief: Brief;
  readonly budget: BudgetEngine;
}

/** What a handler returns on success. `message` becomes the job's final one-line summary. */
export interface JobOutcome {
  message: string;
  result?: Record<string, unknown>;
}

/** A stage implementation, keyed by `JobKind` in the registry. */
export type JobHandler = (ctx: JobContext) => Promise<JobOutcome>;

/** What a caller enqueues. Identical to the store's draft; re-exported for a single import. */
export type JobSpec = JobDraft;

/**
 * Thrown when a job is cancelled.
 *
 * Distinct from a generic Error so the registry can finish the row as `cancelled` rather than
 * `failed` — a deliberate stop is not a defect, and conflating them makes the job list useless.
 */
export class JobCancelledError extends Error {
  constructor(message = "job cancelled") {
    super(message);
    this.name = "JobCancelledError";
  }
}

/** Thrown when a job kind has no registered handler — a wiring bug, surfaced loudly. */
export class UnknownJobKindError extends Error {
  constructor(readonly kind: JobKind) {
    super(`no handler registered for job kind "${kind}"`);
    this.name = "UnknownJobKindError";
  }
}

/**
 * A no-op StageContext for calling a stage outside the job spine.
 *
 * Used by direct/foreground code paths and by tests. It deliberately still carries an
 * AbortSignal, so cancellation plumbing is exercised on every path rather than only the one the
 * console happens to use.
 */
export function detachedContext(o: { mode?: RunMode; signal?: AbortSignal } = {}): StageContext {
  const signal = o.signal ?? new AbortController().signal;
  return {
    signal,
    mode: o.mode ?? "stub",
    jobId: null,
    phase: () => {},
    progress: () => {},
    log: () => {},
    addCost: () => {},
    setChildPid: () => {},
    setSessionId: () => {},
    onClaudeEvent: () => {},
    throwIfCancelled: () => {
      if (signal.aborted) throw new JobCancelledError();
    },
  };
}
