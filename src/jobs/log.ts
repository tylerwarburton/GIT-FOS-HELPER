/**
 * Per-job NDJSON logs under `data/jobs/<id>.ndjson`.
 *
 * A 9.5-minute agentic run used to be a black box: stdout was buffered inside the Claude wrapper
 * and parsed only on close, so the only observable state was a single `message` string set twice
 * per job. When the run failed, its output was gone.
 *
 * One file per job, append-only, one JSON object per line. NDJSON rather than plain text so the
 * console can render turn/tool events structurally, and byte-offset rather than line-offset
 * reads so `GET /api/jobs/:id/log?from=<byte>` is a cheap tail-follow that needs no server-side
 * cursor state — the client owns its position, exactly like `tail -f`.
 *
 * Writes are best-effort by design. A full disk or a locked file must degrade the observability
 * of a run, never kill the run itself.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readSync,
  openSync,
  closeSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");

/** Where job logs live. Inside `data/`, which is already gitignored. */
export const JOB_LOG_ROOT = resolve(REPO_ROOT, "data", "jobs");

/**
 * Per-database subdirectory for job logs.
 *
 * Job ids restart at 1 in every fresh database, so keying logs on the id alone made two databases
 * append into the same file: a stub job #18 from the live DB followed by a live generate #18 from
 * a copy, interleaved, with `readJobLog(18)` returning both. Harmless with exactly one database
 * in play and a live footgun for a test runner using temp DBs (and for anyone restoring a
 * backup). An 8-char hash of the resolved database path keeps the layout flat and readable while
 * making collisions impossible.
 */
function dbSlug(): string {
  const dbPath = process.env.GFH_DB?.trim() || resolve(REPO_ROOT, "data", "gfh.db");
  return createHash("sha256").update(resolve(dbPath)).digest("hex").slice(0, 8);
}

/** The directory this process writes job logs into. Resolved once — GFH_DB does not change. */
export const JOB_LOG_DIR = resolve(JOB_LOG_ROOT, dbSlug());

export type JobLogLevel = "info" | "warn" | "error" | "event";

/** One parsed log line. `raw` is kept so a corrupt line still renders as something. */
export interface JobLogEntry {
  at: string;
  level: JobLogLevel;
  msg: string;
  fields?: Record<string, unknown>;
  raw: string;
}

/** A slice of a job log, addressed by byte offset so clients can tail-follow. */
export interface JobLogSlice {
  /** Byte offset this slice started at. */
  from: number;
  /** Byte offset to pass as `from` on the next request. */
  next: number;
  /** Total size of the log file right now. */
  size: number;
  entries: JobLogEntry[];
}

/** Absolute path of a job's log file. Derived from the id — never from client input. */
export function jobLogPath(jobId: number): string {
  return resolve(JOB_LOG_DIR, `${jobId}.ndjson`);
}

/**
 * Append-only writer for one job.
 *
 * `appendFileSync` rather than a WriteStream: job logging is low-frequency (turns and tool calls,
 * not token deltas), and a synchronous append means a line written immediately before a crash is
 * actually on disk — which is the entire point of having a log for runs that die.
 */
export class JobLog {
  readonly path: string;
  private failed = false;

  /**
   * @param jobId   the row this log belongs to
   * @param attempt the job's attempt number. **1 truncates any existing file.**
   *
   * `dbSlug()` keys the directory on the resolved database PATH, which fixes cross-database
   * collision but not same-path RECREATION: delete and re-init a database (or restore a backup
   * over it) and job ids restart at 1 while `1.ndjson` survives, so `JobLog` appended the new run
   * onto the old one and `gfh logs 1` rendered two unrelated jobs back to back with no separator.
   * Reproduced deterministically — 3 lines, then 6 after a re-init — and it costs real time to
   * diagnose, because it looks exactly like a phantom concurrent run.
   *
   * Truncating on attempt 1 is the cheap half of the fix: a retry (attempt >= 2) still appends, so
   * one job's full history across attempts stays in one file, and a reused id can never inherit a
   * previous database's lines.
   */
  constructor(
    readonly jobId: number,
    attempt = 1,
  ) {
    this.path = jobLogPath(jobId);
    try {
      mkdirSync(JOB_LOG_DIR, { recursive: true });
      if (attempt <= 1 && existsSync(this.path)) writeFileSync(this.path, "", "utf8");
    } catch {
      this.failed = true;
    }
  }

  /** Append one entry. Never throws: losing a log line must not fail a paid run. */
  write(level: JobLogLevel, msg: string, fields?: Record<string, unknown>): JobLogEntry {
    const entry: JobLogEntry = {
      at: new Date().toISOString(),
      level,
      msg,
      ...(fields ? { fields } : {}),
      raw: "",
    };
    const line = JSON.stringify({ at: entry.at, level, msg, ...(fields ? { fields } : {}) });
    entry.raw = line;
    if (!this.failed) {
      try {
        appendFileSync(this.path, line + "\n", "utf8");
      } catch {
        this.failed = true;
      }
    }
    return entry;
  }
}

/**
 * Read a job log from a byte offset.
 *
 * Reads at most `maxBytes` so a runaway agentic log cannot be turned into a single enormous JSON
 * response by a client asking for `from=0`. A trailing partial line is dropped and `next` is
 * rewound to its start, so the caller never sees a half-written entry and never loses it either.
 */
export function readJobLog(jobId: number, from = 0, maxBytes = 256 * 1024): JobLogSlice {
  const path = jobLogPath(jobId);
  if (!existsSync(path)) return { from, next: from, size: 0, entries: [] };

  const size = statSync(path).size;
  const start = Math.max(0, Math.min(from, size));
  const length = Math.min(maxBytes, size - start);
  if (length <= 0) return { from: start, next: start, size, entries: [] };

  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(path, "r");
  let read = 0;
  try {
    read = readSync(fd, buf, 0, length, start);
  } finally {
    closeSync(fd);
  }

  let text = buf.subarray(0, read).toString("utf8");
  let consumed = read;
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline === -1) {
    // No complete line in this window — rewind entirely rather than emit a fragment.
    return { from: start, next: start, size, entries: [] };
  }
  if (lastNewline !== text.length - 1) {
    consumed = Buffer.byteLength(text.slice(0, lastNewline + 1), "utf8");
    text = text.slice(0, lastNewline + 1);
  }

  const entries: JobLogEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    entries.push(parseLogLine(line));
  }
  return { from: start, next: start + consumed, size, entries };
}

function parseLogLine(line: string): JobLogEntry {
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    return {
      at: typeof o.at === "string" ? o.at : "",
      level: (o.level as JobLogLevel) ?? "info",
      msg: typeof o.msg === "string" ? o.msg : line,
      fields: (o.fields as Record<string, unknown>) ?? undefined,
      raw: line,
    };
  } catch {
    return { at: "", level: "info", msg: line, raw: line };
  }
}
