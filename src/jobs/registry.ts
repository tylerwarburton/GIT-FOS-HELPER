/**
 * The durable job registry — G6's spine.
 *
 * What it replaces: one mutable object living inside `src/server/index.ts`, guarded by
 * `if (job.running) return`. That design had four fatal properties. State died with the process,
 * so a restart reported "idle" while an orphaned `claude.exe` kept spending. The CLI could not
 * see or join a server-started job. Exactly one job could run process-wide, so ten qualified
 * repos were ten sequential clicks each locking the whole console for nine and a half minutes.
 * And each start overwrote the previous job's error, so there was no history.
 *
 * The fix is to keep every byte of job state in the `jobs` table and treat this class as a pump
 * over it. Two consequences fall out for free:
 *
 *  - CLI and browser see ONE reality, because they read the same rows. `gfh jobs` and the
 *    console's job list are the same query; `gfh cancel 7` and the Cancel button set the same
 *    flag on the same row.
 *  - Concurrency becomes a property of a SQL transaction rather than of a boolean. `claimNextJob`
 *    picks the oldest queued row whose `resource_key` is not already held by a running job, all
 *    inside one transaction, so two pumps — even in two processes — cannot claim the same row and
 *    two jobs on one repo can never run at once. Different repos run in parallel, which is what
 *    makes batch breadth safe: two jobs on one repo share a `.git`, and `git worktree add`/`fetch`
 *    are not concurrency-safe.
 *
 * The boot sweep is liveness-aware rather than unconditional. The plan assumed a single process,
 * where every `running` row is stale on restart by definition. `gfh <stage> --background` spawns
 * a detached worker, so that assumption no longer holds: a second process starting up must not
 * reap the rows a live server is actively running. We therefore require BOTH a live `owner_pid`
 * AND a fresh `heartbeat_at` before sparing a row.
 *
 * The heartbeat half is not decoration. Requiring only a live pid meant that after a reboot —
 * when Windows readily reassigns pids — a dead job's `owner_pid` frequently pointed at an
 * unrelated live process, and the row was then spared FOREVER: it held its `resource_key` against
 * every future job on that repo, and three such rows filled the concurrency limit and froze the
 * queue outright, with no in-product way to recover. A stale heartbeat is the difference between
 * "a live worker owns this" and "a dead worker's pid was recycled", and only the first is a
 * reason not to reap.
 */

import { randomUUID } from "node:crypto";
import { killTree } from "../proc/kill.js";
import { pruneOrphans } from "../git/index.js";
import { budgetFromBrief, type BudgetEngine } from "../budget/index.js";
import { loadBrief as loadBriefDefault, type Brief } from "../config/brief.js";
import { DEFAULT_DB_PATH, type Store } from "../store/index.js";
import type { ClaudeEvent } from "../claude/index.js";
import type { Job, JobKind, JobState, RunMode } from "../types.js";
import { TERMINAL_JOB_STATES } from "../types.js";
import { EventBus } from "./bus.js";
import { JobLog } from "./log.js";
import {
  JobCancelledError,
  UnknownJobKindError,
  type JobContext,
  type JobHandler,
  type JobOutcome,
  type JobSpec,
} from "./types.js";

export interface RegistryOptions {
  store: Store;
  /** Jobs running at once ACROSS ALL PROCESSES; enforced inside `claimNextJob`'s transaction. */
  maxConcurrent?: number;
  /** Re-read per job so a brief edit takes effect without a restart. */
  loadBrief?: () => Brief;
  bus?: EventBus;
  /** How often to stamp the heartbeat and poll for a cross-process cancel. */
  heartbeatMs?: number;
  /** Wall clock after which a job is aborted regardless of stage. 0 disables. */
  jobTimeoutMs?: number;
}

/** Why a job's AbortController fired. The three cases are NOT the same outcome. */
export type AbortReason = "operator" | "watchdog" | "shutdown";

/** One job this process is currently running. */
interface ActiveJob {
  job: Job;
  controller: AbortController;
  log: JobLog;
  childPid: number | undefined;
  /**
   * Set before `controller.abort()`. Without it a job killed by the one-hour watchdog was written
   * down as `cancelled` with the error "run cancelled" — indistinguishable from a button the
   * operator pressed, for the single most expensive failure mode in the system.
   */
  abortReason?: AbortReason;
}

const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_HEARTBEAT_MS = 3_000;
const DEFAULT_JOB_TIMEOUT_MS = 60 * 60_000;
/** Cap on how often a progress change is pushed over SSE; log lines are never throttled. */
const JOB_EVENT_THROTTLE_MS = 250;
/**
 * How stale a heartbeat may be before the owning process is presumed dead. Generous — 20x the
 * heartbeat interval — because reaping a live job is far worse than reaping a dead one late.
 */
const STALE_HEARTBEAT_MS = 60_000;
/** How often the registry pumps and re-sweeps on its own, independent of any caller. */
const SWEEP_INTERVAL_MS = 5_000;

/**
 * Read a `ClaudeRunError`'s `kind` off a caught value.
 *
 * Structural, like `usageFromError`: a rejection that crossed a module boundary still yields its
 * kind. Persisting it is what lets `retry()` refuse to re-run a "g7" stop, which means billing
 * left the subscription and is never something to retry blindly.
 */
export function errorKindOf(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const kind = (err as { kind?: unknown }).kind;
  return typeof kind === "string" ? kind : null;
}

/** True if a process with this pid exists. EPERM means it exists and is not ours. */
export function isPidAlive(pid: number | null | undefined): boolean {
  if (pid == null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when a job row's heartbeat is old enough that its owner is presumed dead. */
export function isHeartbeatStale(
  job: Pick<Job, "heartbeatAt" | "startedAt">,
  now = Date.now(),
  staleMs = STALE_HEARTBEAT_MS,
): boolean {
  // A row claimed but not yet heartbeated falls back to started_at; both are written by the same
  // statement in `claimNextJob`, so one of them is always present on a running row.
  const stamp = job.heartbeatAt ?? job.startedAt;
  if (!stamp) return true;
  const at = Date.parse(stamp);
  if (!Number.isFinite(at)) return true;
  return now - at > staleMs;
}

/**
 * The durable job pump. One instance per process; every byte of state it reports lives in the
 * `jobs` table, so the CLI and the browser observe the same reality rather than two guesses.
 */
export class JobRegistry {
  private readonly handlers = new Map<JobKind, JobHandler>();
  private readonly active = new Map<number, ActiveJob>();
  private readonly maxConcurrent: number;
  private readonly heartbeatMs: number;
  private readonly jobTimeoutMs: number;
  private readonly loadBrief: () => Brief;
  private lastJobEventAt = new Map<number, number>();
  private pumpScheduled = false;
  private stopped = false;
  private sweepTimer: NodeJS.Timeout | null = null;
  private restrictToJob: number | null = null;

  readonly bus: EventBus;
  readonly store: Store;
  readonly ownerPid = process.pid;

  constructor(o: RegistryOptions) {
    this.store = o.store;
    this.bus = o.bus ?? new EventBus();
    this.maxConcurrent = Math.max(1, o.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.heartbeatMs = o.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.jobTimeoutMs = o.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    this.loadBrief = o.loadBrief ?? (() => loadBriefDefault());
  }

  /**
   * Pump (and re-sweep) on a timer until `shutdown()`.
   *
   * Event-driven pumping alone is not enough: it fires on enqueue, cancel, retry and the end of a
   * LOCAL job, so a job unblocked by a job finishing in ANOTHER process was never noticed until
   * some unrelated request happened to pump. `gfh work --job N` had the sharper version of the
   * same bug — it pumped exactly once and then polled the row forever, leaving a detached worker
   * alive and idle while telling the operator their job was running.
   *
   * @param ref Keep the process alive on this timer. False (the default) for a server, which has
   *            its own listener holding the loop open; true for a foreground worker.
   */
  startSweeper(ref = false): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.reapStale();
      this.safePump();
    }, SWEEP_INTERVAL_MS);
    if (!ref) this.sweepTimer.unref?.();
  }

  /**
   * Pump, swallowing (but reporting) any error.
   *
   * Every pump call site is fire-and-forget — a bare `setImmediate`, or the tail of a deliberately
   * voided promise — so an exception from `claimNextJob` became an uncaughtException or an
   * unhandledRejection and, under Node 22, terminated the process along with every in-flight job.
   * A claim failure must never be fatal.
   */
  safePump(): void {
    try {
      this.pump();
    } catch (err) {
      console.error(`[jobs] pump failed (will retry): ${(err as Error).message}`);
    }
  }

  /**
   * Claim only this job id, never any other.
   *
   * `gfh <stage> --background` spawns a worker FOR ONE JOB. Without this restriction that worker
   * pumps the whole queue and can claim — and spend on — an unrelated live job the operator did
   * not ask it to run.
   */
  restrictTo(jobId: number | null): void {
    this.restrictToJob = jobId;
  }

  /** Bind a handler to a job kind. Later registrations replace earlier ones. */
  register(kind: JobKind, handler: JobHandler): void {
    this.handlers.set(kind, handler);
  }

  /** Kinds this process can actually run — a queued job of any other kind will wait. */
  registeredKinds(): JobKind[] {
    return [...this.handlers.keys()];
  }

  /**
   * Persist a job and try to start it immediately.
   *
   * Returns the row, not a promise: enqueueing is the point of the design. `POST /api/research`
   * responds with a job id in microseconds instead of holding a socket for nine minutes, and the
   * 409 mutex the console used to hit simply does not exist — a second start queues.
   */
  enqueue(spec: JobSpec): Job {
    const job = this.store.createJob(spec);
    this.publishJob(job.id, true);
    // Deferred, not immediate: a synchronous pump would start (and possibly finish) the job
    // inside this call, before the caller has had a chance to subscribe to the bus — which is
    // how a foreground CLI run loses its first log lines. It also keeps `enqueue` re-entrant-safe.
    this.schedulePump();
    return job;
  }

  /** Pump on the next turn of the event loop. See `enqueue`. */
  private schedulePump(): void {
    if (this.stopped || this.pumpScheduled) return;
    this.pumpScheduled = true;
    setImmediate(() => {
      this.pumpScheduled = false;
      this.safePump();
    });
  }

  /**
   * Request cancellation, from anywhere.
   *
   * Four cases, because a job can be owned by this process, by another live process, by a dead
   * process, or by nobody yet:
   *
   *  - queued            → flag it and finish it immediately; nothing has spawned.
   *  - running, ours     → flag it and abort the controller, which tree-kills the child.
   *  - running, live pid → flag it only; the owner's heartbeat poll picks it up within seconds.
   *  - running, dead pid → flag it, tree-kill the recorded child pid, and finish the row. This is
   *                        the path that stops an orphaned `claude.exe` from spending forever
   *                        after its parent died.
   */
  cancel(id: number): boolean {
    const job = this.store.getJob(id);
    if (!job) return false;
    if (TERMINAL_JOB_STATES.includes(job.state)) return false;

    this.store.requestJobCancel(id);

    const mine = this.active.get(id);
    if (mine) {
      mine.log.write("warn", "cancel requested");
      mine.abortReason = "operator";
      mine.controller.abort();
      this.publishJob(id, true);
      return true;
    }

    if (job.state === "queued") {
      this.store.finishJob(id, "cancelled", { error: "cancelled before it started" });
      this.publishJob(id, true);
      this.pump();
      return true;
    }

    // running, but not in this process.
    if (isPidAlive(job.ownerPid)) {
      this.publishJob(id, true);
      return true; // its owner will observe the flag on the next heartbeat.
    }
    const kill = killTree(job.childPid ?? undefined);
    this.store.finishJob(id, "cancelled", {
      error: `cancelled; owning process ${job.ownerPid ?? "?"} was gone (kill: ${kill.method})`,
    });
    this.publishJob(id, true);
    this.pump();
    return true;
  }

  /**
   * Re-queue a finished job as a fresh attempt.
   *
   * The session id is carried over so a stage that supports `--resume` can continue rather than
   * re-pay for the context it already bought.
   *
   * BYPASS FLAGS DO NOT SURVIVE A RE-QUEUE. `params` used to be spread verbatim, and
   * `params.force` is exactly what `generateHandler` feeds into the human-election gate — so
   * `POST /api/jobs/:id/retry`, which takes no body and does no filtering, re-ran a forced LIVE
   * generate on an opportunity a human may since have dismissed. The gate is documented as
   * CLI-only and unreachable over HTTP; that was true of *writing* the flag and false of copying
   * it. `--force` is a one-shot decision about one invocation, so the retry starts from the
   * gates being enforced and the operator can force it again from the CLI if they mean it.
   *
   * The same argument applies verbatim to `allowRegenerate` and `allowReverify`. Both are "yes, I
   * mean to pay the tier ceiling a SECOND time" — a decision about one invocation, not a property
   * of the row. A retry that carried them would turn one authorisation into an unbounded loop of
   * $0.75/$1.50 runs from a button that takes no body.
   */
  retry(id: number, o: { allowG7?: boolean } = {}): Job | null {
    const job = this.store.getJob(id);
    if (!job || !TERMINAL_JOB_STATES.includes(job.state)) return null;
    // A "g7" failure means billing left the claude.ai subscription. Re-running it would spend on
    // a metered key again, so it is not a transient error and one click must not repeat it.
    if (!o.allowG7 && job.result?.["errorKind"] === "g7") return null;
    const {
      force: _droppedForce,
      allowRegenerate: _droppedRegenerate,
      allowReverify: _droppedReverify,
      ...safeParams
    } = job.params;
    const next = this.store.createJob({
      kind: job.kind,
      label: job.label,
      mode: job.mode,
      repoId: job.repoId,
      opportunityId: job.opportunityId,
      findingId: job.findingId,
      params: { ...safeParams, retryOf: job.id, resumeSessionId: job.sessionId ?? undefined },
      resourceKey: job.resourceKey,
      attempt: job.attempt + 1,
    });
    this.publishJob(next.id, true);
    this.safePump();
    return next;
  }

  /** True when this job was allowed to skip the human election gate. See `retry`. */
  static wasForced(job: Job): boolean {
    return job.params.force === true;
  }

  /**
   * Reconcile rows left `running` by a process that is no longer alive.
   *
   * This is what makes "jobs survive a restart" true rather than aspirational: the console can
   * never again report "idle" for a job it will never finish, and any surviving child process is
   * reaped rather than left spending. Also closes any `runs` row left open by `startRun`.
   */
  reapOnBoot(): Job[] {
    const reaped = this.reapStale();
    this.store.reapStartedRuns();

    // Reclaim worktrees on disk that no live opportunity points at — a SIGKILLed generate leaves
    // one behind, and a `finally` block can never guarantee otherwise.
    //
    // TWO GUARDS, because this call DELETES DIRECTORIES. `keepPaths` must come from the store
    // (omitting it prunes nothing; passing an empty array means "delete every worktree"), and
    // the sweep only runs against the DEFAULT database. `data/worktrees` is shared by every
    // process on this machine, but the set of live worktrees is a property of one database — so
    // a temp/test store opened via GFH_DB would legitimately report zero live worktrees and
    // thereby delete the operator's real, in-progress work. A test must never be able to do that.
    if (this.store.path === DEFAULT_DB_PATH) {
      const keepPaths = this.store.listLiveWorktreePaths();
      void pruneOrphans({ keepPaths }).catch((err: unknown) => {
        console.warn(`[jobs] worktree prune skipped: ${(err as Error).message}`);
      });
    }
    return reaped;
  }

  /**
   * Fail every `running` row whose owner is gone, and reap its child.
   *
   * Runs on boot AND on the sweep timer, because a row can go stale while a long-lived server is
   * up (a detached worker crashing), and a boot-only sweep would leave it holding its resource key
   * and a concurrency slot until the next restart.
   *
   * A row is spared only when its owner is a DIFFERENT live pid AND its heartbeat is fresh. The
   * pid test alone is not sufficient — see the module comment on pid reuse.
   */
  reapStale(): Job[] {
    const running = this.store.listJobs({ state: "running", limit: 1000 });
    const reaped: Job[] = [];
    for (const job of running) {
      if (this.active.has(job.id)) continue; // ours, and running right now.
      const foreignAndLive =
        job.ownerPid != null && job.ownerPid !== this.ownerPid && isPidAlive(job.ownerPid);
      if (foreignAndLive && !isHeartbeatStale(job)) continue;

      const kill = killTree(job.childPid ?? undefined);
      const why = foreignAndLive
        ? `its heartbeat went stale (last seen ${job.heartbeatAt ?? job.startedAt ?? "never"}); ` +
          `pid ${job.ownerPid} is alive but is not this job — most likely the pid was reused`
        : `the process running this job (pid ${job.ownerPid ?? "?"}) exited`;
      this.store.finishJob(job.id, "failed", {
        error:
          `interrupted: ${why}. ` +
          (kill.attempted
            ? `Its claude child (pid ${job.childPid}) was tree-killed via ${kill.method}.`
            : "No child process was recorded."),
      });
      reaped.push(job);
      this.publishJob(job.id, true);
    }
    return reaped;
  }

  /**
   * Claim and start as many queued jobs as the concurrency limit allows.
   *
   * Safe to call from anywhere at any time — every claim is a single SQLite transaction, so the
   * worst case of an over-eager call is one wasted SELECT.
   */
  pump(): void {
    if (this.stopped) return;
    for (;;) {
      if (this.active.size >= this.maxConcurrent) return;
      // Ask only for kinds this process has a handler for. A row of any other kind is left
      // QUEUED and unclaimed for a worker that knows how to run it — same outcome the release
      // branch below wanted, without the head-of-line block it caused: `claimNextJob` orders by
      // id ASC, so one unrunnable row (a `submit`, which `gfh serve` never binds) used to be
      // claimed, released and the pump abandoned on every single pass, stranding every runnable
      // job behind it. Observed for real: four queued stub jobs sat untouched behind two submits.
      const job = this.store.claimNextJob(
        this.ownerPid,
        this.maxConcurrent,
        this.restrictToJob,
        [...this.handlers.keys()],
      );
      if (!job) return;
      if (!this.handlers.has(job.kind)) {
        // Unreachable via the filter above, kept as the belt to its braces: a claim that somehow
        // yields a kind we cannot run must put the row back rather than fail it, because
        // destroying the request is the outcome this branch exists to prevent.
        //
        // `return`, not `continue`: releasing it makes it queued again, so the very next
        // iteration would re-claim the same row and spin. The sweep timer retries it later.
        this.store.releaseJob(job.id);
        this.publishJob(job.id, true);
        return;
      }
      this.start(job);
    }
  }

  /** Jobs this process is currently running. */
  activeIds(): number[] {
    return [...this.active.keys()];
  }

  /**
   * Stop claiming new work, without touching anything already running.
   *
   * This is what makes `gfh <stage> --background` safe. The parent process enqueues a row and
   * spawns a detached worker; without a pause its own deferred pump would claim the job first,
   * start spending, and then exit — orphaning the `claude` child it just started. Pausing before
   * the enqueue means the parent is a writer only, and the worker is the sole runner.
   */
  pause(): void {
    this.stopped = true;
  }

  /** Resume claiming work after `pause()`. */
  resume(): void {
    this.stopped = false;
    this.safePump();
  }

  /**
   * Resolve once a job reaches a terminal state.
   *
   * Polls the row rather than waiting on an in-process promise, so it works for a job another
   * process is running — which is exactly what `gfh logs <id> -f` and a foreground CLI run need.
   *
   * The poll timer is deliberately NOT unref'd: it is the thing keeping a foreground CLI process
   * alive while a stub job finishes on the microtask queue. Unreffing it makes node exit with the
   * promise still pending and the result never printed.
   *
   * Each tick also pumps. Waiting used to be purely passive, so a job that was blocked at the
   * moment the caller pumped — by a busy resource key, or by the concurrency limit — was never
   * claimed and `gfh work --job N` waited forever while reporting that the job was running.
   */
  waitFor(id: number, pollMs = 200): Promise<Job> {
    return new Promise((resolve, reject) => {
      const check = (): void => {
        this.safePump();
        const job = this.store.getJob(id);
        if (!job) {
          clearInterval(timer);
          reject(new Error(`no job with id ${id}`));
          return;
        }
        if (TERMINAL_JOB_STATES.includes(job.state)) {
          clearInterval(timer);
          resolve(job);
        }
      };
      const timer = setInterval(check, pollMs);
      check();
    });
  }

  /**
   * Resolve when nothing this process CAN run is queued and nothing is running. Used by `gfh work`.
   *
   * "Can run" is the load-bearing qualifier. `pump()` correctly leaves a row of an unregistered
   * kind queued, but this loop used to wait on the raw queued count — so one job of a kind this
   * process does not bind (a `submit` row, or anything added to `JobKind` before its handler) made
   * `gfh work` hang forever with no output. Verified: a queued `scan` row before that kind was
   * bound in `registerCoreHandlers` produced a `gfh work` that printed nothing and never returned.
   *
   * Abandoning is announced rather than silent: a future unhandled kind should degrade to one
   * warning line, not to a wedged terminal.
   *
   * @returns the queued jobs it declined to wait for, so the caller can report them.
   */
  async drain(pollMs = 250): Promise<Job[]> {
    for (;;) {
      this.safePump();
      const queued = this.store.listJobs({ state: "queued", limit: 200 });
      const runnable = queued.filter((j) => this.handlers.has(j.kind));
      const running = this.store.listJobs({ state: "running", limit: 1 }).length;
      if (runnable.length === 0 && running === 0) {
        return queued.filter((j) => !this.handlers.has(j.kind));
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * Stop pumping and abort everything this process owns.
   *
   * Called from SIGINT/SIGTERM so Ctrl-C on the server does not leave a spending child behind.
   */
  shutdown(reason = "server shutting down"): void {
    this.stopped = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const [id, a] of this.active) {
      a.log.write("warn", reason);
      this.store.requestJobCancel(id);
      a.abortReason = "shutdown";
      a.controller.abort();
      killTree(a.childPid);
    }
  }

  // --- internals -----------------------------------------------------------

  private start(job: Job): void {
    const controller = new AbortController();
    const log = new JobLog(job.id, job.attempt);
    const active: ActiveJob = { job, controller, log, childPid: undefined };
    this.active.set(job.id, active);
    this.store.setJobLogPath(job.id, log.path);
    void this.execute(active);
  }

  private async execute(active: ActiveJob): Promise<void> {
    const { job, controller, log } = active;
    const store = this.store;
    const startedAt = Date.now();

    log.write("info", `job ${job.id} started`, {
      kind: job.kind,
      mode: job.mode,
      label: job.label,
      attempt: job.attempt,
      resourceKey: job.resourceKey,
    });
    this.publishLog(job.id, "info", `job ${job.id} started (${job.kind}, ${job.mode})`);
    this.publishJob(job.id, true);

    // Cross-process cancellation and liveness in one timer: the heartbeat proves this process is
    // alive (so another worker's boot sweep leaves the row alone) and the poll picks up a
    // `cancel_requested` flag set by the CLI or a second server.
    const heartbeat = setInterval(() => {
      try {
        store.heartbeatJob(job.id);
        if (store.isJobCancelRequested(job.id) && !controller.signal.aborted) {
          log.write("warn", "cancel requested (observed via the jobs table)");
          active.abortReason ??= "operator";
          controller.abort();
        }
        if (this.jobTimeoutMs > 0 && Date.now() - startedAt > this.jobTimeoutMs) {
          log.write("error", `job exceeded the ${this.jobTimeoutMs}ms watchdog`);
          store.requestJobCancel(job.id);
          active.abortReason = "watchdog";
          controller.abort();
        }
      } catch {
        // A transient SQLite lock must not kill the run it is supposed to be watching.
      }
    }, this.heartbeatMs);
    heartbeat.unref?.();

    let outcome: JobOutcome | null = null;
    let failure: unknown = null;
    try {
      const handler = this.handlers.get(job.kind);
      if (!handler) throw new UnknownJobKindError(job.kind);
      const ctx = this.makeContext(active);
      outcome = await handler(ctx);
    } catch (err) {
      failure = err;
    } finally {
      clearInterval(heartbeat);
    }

    // Belt and braces: if the handler returned or threw while a child was still recorded, that
    // child is an orphan by definition. Kill it before the row goes terminal.
    if (active.childPid != null) killTree(active.childPid);

    const durationMs = Date.now() - startedAt;
    if (failure == null && outcome) {
      store.updateJobProgress(job.id, { message: outcome.message, phase: "done" });
      store.finishJob(job.id, "succeeded", { result: outcome.result ?? null });
      log.write("info", outcome.message, { durationMs });
      this.publishLog(job.id, "info", outcome.message);
    } else {
      const aborted = controller.signal.aborted || failure instanceof JobCancelledError;
      const raw = failure instanceof Error ? failure.message : String(failure);
      // A watchdog kill is NOT a cancellation. Both arrive here as an aborted signal carrying
      // "run cancelled", so without the recorded reason a job that hit a one-hour wall clock
      // after burning a full deep-tier budget read as something the operator did on purpose.
      const watchdog = active.abortReason === "watchdog";
      const cancelled = aborted && !watchdog;
      const message = watchdog ? `timed out after ${this.jobTimeoutMs}ms: ${raw}` : raw;
      store.updateJobProgress(job.id, { message: cancelled ? "cancelled" : "failed" });
      store.finishJob(job.id, cancelled ? "cancelled" : "failed", {
        error: message,
        // The failure KIND is what a retry must branch on: kind "g7" means billing left the
        // subscription and must never be re-run blindly. It is otherwise lost — the row keeps
        // only a message string.
        result: errorKindOf(failure) ? { errorKind: errorKindOf(failure) } : null,
      });
      log.write(cancelled ? "warn" : "error", message, { durationMs });
      this.publishLog(job.id, cancelled ? "warn" : "error", message);
    }

    this.active.delete(job.id);
    this.lastJobEventAt.delete(job.id);
    this.publishJob(job.id, true);
    this.safePump();
  }

  /** Build the JobContext handed to a handler. All of its methods are non-throwing. */
  private makeContext(active: ActiveJob): JobContext {
    const { job, controller, log } = active;
    const store = this.store;
    const brief = this.loadBrief();
    const budget: BudgetEngine = budgetFromBrief(store, brief);
    // Cost arrives from the stream as a CUMULATIVE snapshot per call, not as deltas; track the
    // last value seen for the call in flight so multiple calls in one job sum correctly.
    let lastCallCost = 0;

    const safe = (fn: () => void): void => {
      try {
        fn();
      } catch {
        // Progress plumbing must never be able to fail a paid run.
      }
    };

    const ctx: JobContext = {
      jobId: job.id,
      job,
      store,
      brief,
      budget,
      mode: job.mode as RunMode,
      signal: controller.signal,

      phase: (phase, message) =>
        safe(() => {
          store.updateJobProgress(job.id, { phase, message });
          log.write("info", message ?? phase, { phase });
          this.publishJob(job.id);
          this.publishLog(job.id, "info", message ?? phase);
        }),

      progress: (done, total) =>
        safe(() => {
          store.updateJobProgress(job.id, { done, total });
          this.publishJob(job.id);
        }),

      log: (msg, fields) =>
        safe(() => {
          log.write("info", msg, fields);
          this.publishLog(job.id, "info", msg, fields);
        }),

      addCost: (usd) =>
        safe(() => {
          if (!Number.isFinite(usd) || usd <= 0) return;
          store.addJobCost(job.id, usd);
          this.bus.publish("cost", { jobId: job.id, deltaUsd: usd });
          this.publishJob(job.id);
        }),

      setChildPid: (pid) =>
        safe(() => {
          active.childPid = pid;
          store.setJobChildPid(job.id, pid ?? null);
        }),

      setSessionId: (sessionId) =>
        safe(() => {
          store.setJobSession(job.id, sessionId);
        }),

      onClaudeEvent: (event: ClaudeEvent) =>
        safe(() => {
          switch (event.t) {
            case "init":
              lastCallCost = 0;
              ctx.setSessionId(event.sessionId);
              const engine = event.engine ?? "claude";
              log.write("event", `${engine} session ${event.sessionId} (${event.model})`, {
                apiKeySource: event.apiKeySource,
                engine,
              });
              this.publishLog(
                job.id,
                "event",
                `${engine} ${event.model} · session ${event.sessionId}` +
                  (engine === "claude"
                    ? ` · apiKeySource=${event.apiKeySource ?? "(not reported)"}`
                    : " · saved CLI auth"),
              );
              break;
            case "env":
              // The G7 scrub report. It reaches the job log and the browser rather than only a
              // console.warn, because the two modes that matter — a detached `--background`
              // worker (stdio: "ignore") and a long-lived server — both write stdout to nowhere
              // anyone reads, which made "a metered key is sitting in your shell" invisible.
              log.write("warn", event.message, {
                stripped: event.stripped,
                forwarded: event.forwardedNotable,
              });
              this.publishLog(job.id, "warn", event.message);
              break;
            case "turn":
              store.updateJobProgress(job.id, { done: event.n, message: `turn ${event.n}` });
              this.publishJob(job.id);
              break;
            case "tool": {
              const line = `tool ${event.name} ${event.preview}`.trim();
              log.write("event", line, { tool: event.name });
              this.publishLog(job.id, "event", line);
              break;
            }
            case "text":
              // Deliberately not logged: without --include-partial-messages these are whole
              // assistant blocks, and an agentic run would drown the log in prose.
              break;
            case "usage": {
              const total = event.usage.costUsd;
              if (typeof total === "number" && Number.isFinite(total)) {
                const delta = total - lastCallCost;
                lastCallCost = total;
                if (delta > 0) ctx.addCost(delta);
              }
              break;
            }
          }
        }),

      throwIfCancelled: () => {
        if (controller.signal.aborted) throw new JobCancelledError();
      },
    };
    return ctx;
  }

  /** Publish a job row over SSE. Throttled unless `force`, so a chatty run cannot flood clients. */
  private publishJob(id: number, force = false): void {
    if (!force) {
      const last = this.lastJobEventAt.get(id) ?? 0;
      if (Date.now() - last < JOB_EVENT_THROTTLE_MS) return;
    }
    this.lastJobEventAt.set(id, Date.now());
    const job = this.store.getJob(id);
    if (job) this.bus.publish("job", job);
  }

  private publishLog(
    jobId: number,
    level: string,
    msg: string,
    fields?: Record<string, unknown>,
  ): void {
    this.bus.publish("log", { jobId, level, msg, fields, at: new Date().toISOString() });
  }
}

/** A resource key for a repo — jobs sharing one never run concurrently. */
export function repoResourceKey(repoId: number): string {
  return `repo:${repoId}`;
}

/** A resource key for one opportunity's worktree. */
export function opportunityResourceKey(opportunityId: number): string {
  return `opp:${opportunityId}`;
}

/**
 * Research touches the shared candidate cache and the scan cursors, so two research runs must
 * serialize even though they name no repo.
 */
export const RESEARCH_RESOURCE_KEY = "research";

/** Mint a session id up front. Exported so a caller can persist it before enqueueing. */
export function mintSessionId(): string {
  return randomUUID();
}

/** Narrowing helper for callers that only care whether a job is done. */
export function isTerminal(state: JobState): boolean {
  return TERMINAL_JOB_STATES.includes(state);
}
