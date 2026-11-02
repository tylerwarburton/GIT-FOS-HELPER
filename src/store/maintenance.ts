/**
 * Maintenance queries — the two things that need SQL but must not live in `Store`.
 *
 * `Store` is the typed data-access layer for the *pipeline*: repos, opportunities, runs, jobs,
 * submissions. Everything in this file is housekeeping around the edges of that, and it is
 * separated for two concrete reasons rather than for tidiness.
 *
 *  1. **The one-open-PR race needs its own transaction, not its own method.** `Orchestrator.submit`
 *     counts open submissions, then performs several awaits (a `gh` user lookup, a fork lookup, a
 *     push, a PR creation) before the row is inserted. Two concurrent live submits on one repo both
 *     pass the count and both open a pull request — the exact volume-spam failure `DESIGN.md:19`
 *     claims the state store prevents. That check has to happen *inside* a write transaction, as
 *     late as possible, on the same rows that record the claim. {@link assertOpenPrSlot} is that
 *     check.
 *
 *  2. **Prune is the only code in the tree that deletes anything.** Before this file there were no
 *     `DELETE` statements and no `rmSync` outside the git worktree helpers, while the tool wrote
 *     full-history clones (rclone alone is ~61 MB), a worktree per opportunity, a patch per
 *     generate, an NDJSON log per job, and a `.bak` per schema migration. Keeping the destructive
 *     code in one small, separately-readable file — where every path is derived, every path is
 *     asserted to live under `data/`, and the live database is refused by name — is the point.
 *
 * The connection here is deliberately a SECOND connection to the same file rather than a borrowed
 * `Store.db` (which is private, and rightly so). SQLite in WAL mode serializes writers across
 * connections, which is what makes the `BEGIN IMMEDIATE` below mean anything at all against a
 * submit running in another process.
 */

import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { CLONE_ROOT, DIFF_ROOT, WORKTREE_ROOT } from "../git/workspace.js";
import { JOB_LOG_ROOT } from "../jobs/log.js";
import { defaultDbPath } from "./index.js";

/** `data/` — the only directory anything here is allowed to touch. */
const DATA_ROOT = resolve(CLONE_ROOT, "..");

/**
 * Open a short-lived second connection.
 *
 * No migration is run: this file only ever reads columns that already exist, and a maintenance
 * command must never be the thing that upgrades the operator's schema behind their back.
 */
function openDb(dbPath: string): Database.Database {
  if (!existsSync(dbPath)) {
    throw new Error(
      `no database at ${dbPath}. Run 'gfh init' first — maintenance deliberately refuses to ` +
        `create one, because a freshly-created empty database makes every clone on disk look ` +
        `orphaned.`,
    );
  }
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  return db;
}

// ---------------------------------------------------------------------------
// The one-open-PR slot
// ---------------------------------------------------------------------------

/**
 * Thrown when a repo's open-PR budget is already taken at the moment of the write.
 *
 * Distinct from the orchestrator's pre-flight refusal because it means something different: the
 * pre-flight says "you may not start", this says "somebody else started while you were talking to
 * GitHub". It is raised before the fork/push/PR section, so nothing has left the machine.
 */
export class OpenPrSlotError extends Error {
  constructor(
    readonly repoId: number,
    readonly open: number,
    readonly cap: number,
  ) {
    super(
      `refusing to submit: this repository already has ${open} open submission(s) in flight and ` +
        `maxOpenPrsPerRepo is ${cap}. Another submit claimed the slot between the pre-flight ` +
        `check and the push. Wait for it to finish (gfh jobs), or raise maxOpenPrsPerRepo in ` +
        `config/brief.json if you genuinely want more than one open pull request per repo.`,
    );
    this.name = "OpenPrSlotError";
  }
}

/**
 * How long an opportunity may sit in `submitting` before it stops counting against the cap.
 *
 * A submit that is killed between "status = submitting" and its terminal write leaves a row that
 * would otherwise block every future submit to that repo forever, with no command to clear it.
 * A real submit is seconds to a couple of minutes of `gh` and `git`; thirty minutes is a wide
 * margin that still ages a crash out on its own.
 */
export const SUBMITTING_LEASE_MS = 30 * 60_000;

export interface OpenPrSlotCheck {
  repoId: number;
  /** The opportunity claiming the slot — it is excluded from the in-flight count. */
  opportunityId: number;
  /** `brief.maxOpenPrsPerRepo`. `null` is unlimited and skips the check entirely. */
  cap: number | null;
  /** Override for tests; defaults to the same database `Store` would open. */
  dbPath?: string;
}

/**
 * Re-assert the one-open-PR invariant inside a single write transaction, immediately before the
 * first irreversible call.
 *
 * Two kinds of claim count against the cap, and both have to, because they are the two halves of
 * one race:
 *
 *  - a `submissions` row that is `pending` and not a dry run — a pull request that is actually open;
 *  - **another opportunity in the same repo whose status is `submitting`** — a submit that is
 *    mid-flight right now. This is the half the old check could not see: the competing submit has
 *    not inserted its submissions row yet, precisely because it is still pushing.
 *
 * WHAT ACTUALLY MAKES THIS SOUND, because the obvious answer is wrong. This transaction only
 * READS: it runs two SELECTs, commits, and only then compares the count against the cap. On its
 * own `BEGIN IMMEDIATE` therefore guarantees nothing here — two processes serialize on the write
 * lock, each reads a count, and each releases the lock having recorded no claim of its own.
 *
 * The real invariant is the ORDERING at the caller: `Orchestrator.submit` commits
 * `status = 'submitting'` on the opportunity (src/orchestrator/index.ts, immediately before
 * `submitter.submit()`) and only then reaches this check. That committed row IS the claim; the
 * `inFlight` SELECT below is what sees a competitor's. `BEGIN IMMEDIATE` still earns its keep by
 * making the two SELECTs a single consistent read against concurrent writers — it is just not what
 * closes the race.
 *
 * DO NOT MOVE THAT WRITE AFTER THE SUBMITTER CALL. It looks like a pure crash-observability
 * detail, and the comment there justifies it on those grounds, but moving it silently reopens the
 * double-PR race while this transaction sits here still looking protective.
 *
 * When two do collide, both refuse — the correct direction to fail: an unopened pull request is
 * recoverable, a duplicate one is not.
 *
 * @throws OpenPrSlotError when the repo has no headroom left.
 */
export function assertOpenPrSlot(check: OpenPrSlotCheck): void {
  if (check.cap == null) return; // unlimited
  const db = openDb(check.dbPath ?? defaultDbPath());
  try {
    const since = new Date(Date.now() - SUBMITTING_LEASE_MS).toISOString();
    const count = db.transaction((): number => {
      const submissions = db
        .prepare(
          `SELECT COUNT(*) AS n FROM submissions s
             JOIN opportunities o ON o.id = s.opportunity_id
            WHERE o.repo_id = ? AND s.outcome = 'pending' AND s.dry_run = 0
              AND s.opportunity_id <> ?`,
        )
        .get(check.repoId, check.opportunityId) as { n: number };
      const inFlight = db
        .prepare(
          `SELECT COUNT(*) AS n FROM opportunities
            WHERE repo_id = ? AND id <> ? AND status = 'submitting'
              AND COALESCE(updated_at, '') >= ?`,
        )
        .get(check.repoId, check.opportunityId, since) as { n: number };
      return submissions.n + inFlight.n;
    }).immediate();

    if (count >= check.cap) throw new OpenPrSlotError(check.repoId, count, check.cap);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Prune
// ---------------------------------------------------------------------------

/** What kind of litter a candidate is. Used for `--only` filtering and for the printed summary. */
export type PruneKind = "worktree" | "clone" | "diff" | "job-log" | "backup";

export const PRUNE_KINDS: readonly PruneKind[] = ["worktree", "clone", "diff", "job-log", "backup"];

/** One thing prune would remove, with the evidence for why it is safe to remove it. */
export interface PruneCandidate {
  kind: PruneKind;
  path: string;
  bytes: number;
  /** Why this is litter. Printed verbatim — the operator approves the reason, not the path. */
  reason: string;
  /** An extra sentence worth reading before saying yes. */
  note?: string;
}

export interface PrunePlan {
  candidates: PruneCandidate[];
  totalBytes: number;
  /** Roots that did not exist, so the operator can tell "nothing to do" from "nothing scanned". */
  skippedRoots: string[];
  /** The database the plan was computed against. */
  dbPath: string;
}

export interface PruneOptions {
  dbPath?: string;
  /** Restrict to these kinds. Empty/absent means all of {@link PRUNE_KINDS}. */
  only?: PruneKind[];
  /** A job log is only litter once its job has been finished for this long. */
  logDays?: number;
}

/** Default retention for job logs: long enough to still be debugging last week's run. */
export const DEFAULT_LOG_RETENTION_DAYS = 14;

/**
 * Opportunity statuses whose worktree is finished with.
 *
 * Kept byte-identical to the `NOT IN (…)` list in `Store.listLiveWorktreePaths`, because
 * `gfh prune` prints candidates from here and then deletes through that. See {@link planPrune}.
 */
export const TERMINAL_OPPORTUNITY_STATUSES: readonly string[] = [
  "merged",
  "ignored",
  "withdrawn",
  "discarded",
];

/** Recursive size on disk. Best-effort: an unreadable entry contributes nothing rather than throwing. */
export function pathBytes(path: string): number {
  let total = 0;
  const stack = [path];
  while (stack.length > 0) {
    const p = stack.pop()!;
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      try {
        for (const e of readdirSync(p)) stack.push(resolve(p, e));
      } catch {
        /* unreadable directory — count what we have */
      }
    } else {
      total += st.size;
    }
  }
  return total;
}

/** Case-folded on Windows, boundary-aware everywhere. Same rule as `server/local.ts::isUnder`. */
function normalisePath(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/**
 * The database file itself and its WAL siblings, which must survive every prune.
 *
 * Derived from the *active* database path rather than hardcoded to `gfh.db`, so a run under
 * `GFH_DB=…/scratchpad/try.db` protects that file too instead of the operator's.
 */
function protectedPaths(dbPath: string): Set<string> {
  const db = resolve(dbPath);
  return new Set([db, `${db}-wal`, `${db}-shm`, `${db}-journal`].map(normalisePath));
}

/**
 * Work out what is safe to delete, without deleting any of it.
 *
 * Every candidate is a path this tool created, under `data/`, that no database row refers to any
 * more. The plan is the whole product: `gfh prune` prints it and stops unless `--yes` is given.
 */
export function planPrune(opts: PruneOptions = {}): PrunePlan {
  const dbPath = opts.dbPath ?? defaultDbPath();
  const kinds = new Set<PruneKind>(opts.only?.length ? opts.only : [...PRUNE_KINDS]);
  const logDays = opts.logDays ?? DEFAULT_LOG_RETENTION_DAYS;
  const protectedSet = protectedPaths(dbPath);
  const candidates: PruneCandidate[] = [];
  const skippedRoots: string[] = [];

  const db = openDb(dbPath);
  let liveWorktrees: Set<string>;
  let retiredWorktrees: Map<string, string>;
  let liveDiffs: Set<string>;
  let liveOppIds: Set<number>;
  let liveCloneDirs: Set<string>;
  let staleJobIds: Set<number>;
  let knownJobIds: Set<number>;
  try {
    const opps = db
      .prepare("SELECT id, status, worktree_path, diff_path FROM opportunities")
      .all() as {
      id: number;
      status: string;
      worktree_path: string | null;
      diff_path: string | null;
    }[];
    liveOppIds = new Set(opps.map((o) => o.id));
    // Deliberately the SAME predicate as `Store.listLiveWorktreePaths`, which is what `gfh prune`
    // passes to the git layer's reclaim. If the two definitions of "live" diverged, prune would
    // delete worktrees it never printed — the one thing a confirm-first command must not do.
    liveWorktrees = new Set(
      opps
        .filter((o) => o.worktree_path && !TERMINAL_OPPORTUNITY_STATUSES.includes(o.status))
        .map((o) => normalisePath(o.worktree_path!)),
    );
    // Path → the opportunity that recorded it, so a candidate's reason can name the row rather
    // than just saying "unreferenced" for two quite different situations.
    retiredWorktrees = new Map(
      opps
        .filter((o) => o.worktree_path && TERMINAL_OPPORTUNITY_STATUSES.includes(o.status))
        .map((o) => [normalisePath(o.worktree_path!), `opportunity #${o.id} is ${o.status}`]),
    );
    liveDiffs = new Set(opps.filter((o) => o.diff_path).map((o) => normalisePath(o.diff_path!)));

    const repos = db.prepare("SELECT full_name FROM repos").all() as { full_name: string }[];
    // The clone directory name is the repo's full name with the slash flattened — the same
    // derivation `clonePath()` uses, kept in sync by construction rather than by comment.
    liveCloneDirs = new Set(
      repos.map((r) => normalisePath(resolve(CLONE_ROOT, r.full_name.replace("/", "__")))),
    );

    const cutoff = new Date(Date.now() - logDays * 86_400_000).toISOString();
    const jobs = db
      .prepare("SELECT id, state, finished_at FROM jobs")
      .all() as { id: number; state: string; finished_at: string | null }[];
    knownJobIds = new Set(jobs.map((j) => j.id));
    staleJobIds = new Set(
      jobs
        // A terminal row with NO finish stamp is a job that was reaped rather than one that ended,
        // and its log is the only surviving account of what it was doing. Never aged out.
        .filter(
          (j) =>
            ["succeeded", "failed", "cancelled"].includes(j.state) &&
            j.finished_at != null &&
            j.finished_at < cutoff,
        )
        .map((j) => j.id),
    );
  } finally {
    db.close();
  }

  const add = (c: PruneCandidate): void => {
    if (protectedSet.has(normalisePath(c.path))) return;
    if (!normalisePath(c.path).startsWith(normalisePath(DATA_ROOT) + sep)) return;
    candidates.push(c);
  };

  // --- worktrees: a checkout no opportunity row points at any more ----------
  if (kinds.has("worktree")) {
    if (!existsSync(WORKTREE_ROOT)) skippedRoots.push(WORKTREE_ROOT);
    else {
      for (const repoDir of readdirSync(WORKTREE_ROOT, { withFileTypes: true })) {
        if (!repoDir.isDirectory()) continue;
        const abs = resolve(WORKTREE_ROOT, repoDir.name);
        const children = readdirSync(abs, { withFileTypes: true }).filter((e) => e.isDirectory());
        for (const oppDir of children) {
          const p = resolve(abs, oppDir.name);
          if (liveWorktrees.has(normalisePath(p))) continue;
          add({
            kind: "worktree",
            path: p,
            bytes: pathBytes(p),
            reason:
              retiredWorktrees.get(normalisePath(p)) ?? "no live opportunity records this worktree",
            note: "removed through `git worktree remove` so the clone's admin records stay consistent",
          });
        }
        if (children.length === 0) {
          add({ kind: "worktree", path: abs, bytes: 0, reason: "empty worktree directory" });
        }
      }
    }
  }

  // --- clones: a repo directory with no repo row ----------------------------
  if (kinds.has("clone")) {
    if (!existsSync(CLONE_ROOT)) skippedRoots.push(CLONE_ROOT);
    else {
      for (const entry of readdirSync(CLONE_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const p = resolve(CLONE_ROOT, entry.name);
        if (liveCloneDirs.has(normalisePath(p))) continue;
        add({
          kind: "clone",
          path: p,
          bytes: pathBytes(p),
          reason: "no repo row matches this clone directory",
          note: "re-cloned on demand; only the download is lost",
        });
      }
    }
  }

  // --- diffs: a patch artifact with no opportunity ---------------------------
  if (kinds.has("diff")) {
    if (!existsSync(DIFF_ROOT)) skippedRoots.push(DIFF_ROOT);
    else {
      for (const entry of readdirSync(DIFF_ROOT, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const p = resolve(DIFF_ROOT, entry.name);
        if (liveDiffs.has(normalisePath(p))) continue;
        const id = /^opp-(\d+)\.patch$/.exec(entry.name)?.[1];
        // A patch whose opportunity still exists but which the row does not name is NOT litter:
        // it is an artifact the database lost track of, and deleting it destroys the only copy of
        // a generated diff. Only patches whose opportunity is gone entirely are reaped.
        if (id != null && liveOppIds.has(Number(id))) continue;
        add({
          kind: "diff",
          path: p,
          bytes: pathBytes(p),
          reason: id == null ? "not a recognised patch artifact" : `opportunity #${id} no longer exists`,
        });
      }
    }
  }

  // --- job logs: finished long enough ago, or orphaned ------------------------
  if (kinds.has("job-log")) {
    if (!existsSync(JOB_LOG_ROOT)) skippedRoots.push(JOB_LOG_ROOT);
    else {
      // Logs are namespaced by an 8-char hash of the database path, so only this database's
      // subdirectory can be reasoned about — another directory belongs to another DB and is left
      // strictly alone.
      for (const dir of readdirSync(JOB_LOG_ROOT, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const abs = resolve(JOB_LOG_ROOT, dir.name);
        if (normalisePath(abs) !== normalisePath(jobLogDirFor(dbPath))) continue;
        for (const entry of readdirSync(abs, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".ndjson")) continue;
          const id = Number(entry.name.replace(/\.ndjson$/, ""));
          const p = resolve(abs, entry.name);
          if (!Number.isInteger(id)) continue;
          if (!knownJobIds.has(id)) {
            add({ kind: "job-log", path: p, bytes: pathBytes(p), reason: `job #${id} no longer exists` });
          } else if (staleJobIds.has(id)) {
            add({
              kind: "job-log",
              path: p,
              bytes: pathBytes(p),
              reason: `job #${id} finished more than ${logDays} day(s) ago`,
            });
          }
        }
      }
    }
  }

  // --- database backups the build left behind --------------------------------
  if (kinds.has("backup") && existsSync(DATA_ROOT)) {
    for (const entry of readdirSync(DATA_ROOT, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/\.bak(-wal|-shm|-journal)?$/.test(entry.name)) continue;
      const p = resolve(DATA_ROOT, entry.name);
      add({
        kind: "backup",
        path: p,
        bytes: pathBytes(p),
        reason: "database snapshot left by a migration or a repair pass",
        // Called out by name because IMPLEMENTATION-STATUS §1.5 uses this file as the ground
        // truth for the 11-repo / 4-opportunity / $4.3115 invariants. Losing it means the live
        // database can never again be checked against a known-good pre-build state.
        note: basename(p).startsWith("gfh.db.bak")
          ? "THIS IS THE PRE-BUILD SNAPSHOT used to verify the live database. Keep it unless you are certain."
          : undefined,
      });
    }
  }

  candidates.sort((a, b) => b.bytes - a.bytes);
  return {
    candidates,
    totalBytes: candidates.reduce((n, c) => n + c.bytes, 0),
    skippedRoots,
    dbPath,
  };
}

/**
 * Reproduce `src/jobs/log.ts`'s per-database log directory for an arbitrary database path.
 *
 * Imported rather than re-derived would be better, but `JOB_LOG_DIR` there is resolved once at
 * module load from `$GFH_DB` and cannot answer "where would the logs for *this* path be?".
 */
function jobLogDirFor(dbPath: string): string {
  return resolve(JOB_LOG_ROOT, createHash("sha256").update(resolve(dbPath)).digest("hex").slice(0, 8));
}

export interface PruneResult {
  removed: PruneCandidate[];
  failed: { candidate: PruneCandidate; error: string }[];
  bytesFreed: number;
}

/**
 * Delete everything in `candidates`.
 *
 * Each path is re-checked against `data/` and against the live database file immediately before
 * the `rmSync`, not only when the plan was built — the plan may have been printed, read and
 * confirmed minutes earlier, and a containment check is only worth anything at the moment of the
 * delete. Failures are collected rather than thrown: one locked worktree must not stop the rest.
 *
 * Worktrees are NOT removed here. `gfh prune` hands those to `removeWorktree()` first so git's
 * administrative records are reconciled; anything still listed afterwards falls through to a plain
 * directory removal.
 */
export function applyPrune(candidates: PruneCandidate[], dbPath?: string): PruneResult {
  const protectedSet = protectedPaths(dbPath ?? defaultDbPath());
  const dataPrefix = normalisePath(DATA_ROOT) + sep;
  const removed: PruneCandidate[] = [];
  const failed: { candidate: PruneCandidate; error: string }[] = [];

  for (const c of candidates) {
    const key = normalisePath(c.path);
    if (protectedSet.has(key) || !key.startsWith(dataPrefix)) {
      failed.push({ candidate: c, error: "refused: not a removable path under data/" });
      continue;
    }
    try {
      rmSync(c.path, { recursive: true, force: true });
      removed.push(c);
    } catch (err) {
      failed.push({ candidate: c, error: (err as Error).message });
    }
  }
  return { removed, failed, bytesFreed: removed.reduce((n, c) => n + c.bytes, 0) };
}

/** Human-readable size for the prune sheet. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}
