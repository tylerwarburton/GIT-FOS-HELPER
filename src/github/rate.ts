/**
 * A rate-limit-aware `gh api` reader.
 *
 * `DESIGN.md:124` has always promised "GitHub rate limits backed off on 403/429". Until this
 * module there was no backoff anywhere in the tree, and worse: `ghApi` collapsed spawn failure,
 * a 403 rate limit, a 404 and a JSON parse error into a single `null`. Discovery treated that
 * `null` as "no results", so a throttled or unauthenticated run reported
 * `ok:true, "qualified 0 repos"` — a total failure rendered as a clean, cheap success. That is the
 * worst possible failure mode for a breadth stage, because it looks like the search space is empty
 * rather than like the tool is broken.
 *
 * Three things fix it, and all three depend on actually seeing the HTTP response:
 *
 *  1. **`gh api -i`** prints the status line and headers before the body, so `X-RateLimit-*` and
 *     `Retry-After` are readable without adding an HTTP client (which would also be a new
 *     dependency, and this project has exactly one). The body is still JSON on stdout.
 *  2. **A discriminated result.** `{ok:true,data,rate}` or `{ok:false,kind,status,message,rate}`
 *     where `kind` separates `not_found` (normal control flow during enrichment) from
 *     `rate_limited` / `auth` / `server` / `network` (all of which must reach the operator).
 *  3. **Exponential backoff with a bounded total wait.** 403-with-no-remaining, 429 and 5xx are
 *     retried; `Retry-After` and `X-RateLimit-Reset` are honoured when they are shorter than the
 *     cap. When the required wait exceeds the cap we FAIL LOUDLY rather than sleeping for the
 *     remainder of a 60-minute core-limit window inside a job the operator is watching.
 *
 * Secondary rate limits (GitHub's abuse detection) do not always set `X-RateLimit-Remaining: 0`,
 * so the classifier also reads the response body's `message` — that is the only signal for them.
 */

import { gh, type GhRunOptions } from "./gh.js";

/** One `X-RateLimit-*` reading. Every field is nullable: headers are advisory, not a contract. */
export interface RateSnapshot {
  /** "core", "search", "graphql" … — the bucket this call drew from. */
  resource: string | null;
  limit: number | null;
  remaining: number | null;
  used: number | null;
  /** Unix epoch seconds when the bucket refills. */
  resetEpoch: number | null;
}

/**
 * Why a read failed, in the only distinction that matters to a caller:
 * `not_found` is data; everything else is a defect the operator must see.
 */
export type GhFailureKind =
  | "not_found"
  | "rate_limited"
  | "auth"
  | "server"
  | "http"
  | "parse"
  | "spawn"
  | "timeout"
  | "cancelled";

export interface GhFetchSuccess<T> {
  ok: true;
  status: number;
  data: T;
  rate: RateSnapshot | null;
  attempts: number;
}

export interface GhFetchFailure {
  ok: false;
  /** HTTP status, or 0 when there was no HTTP response at all (spawn/timeout). */
  status: number;
  kind: GhFailureKind;
  message: string;
  rate: RateSnapshot | null;
  attempts: number;
  /** How long the server asked us to wait, when it said so. */
  retryAfterMs: number | null;
}

export type GhFetchResult<T> = GhFetchSuccess<T> | GhFetchFailure;

/**
 * Thrown by callers that must hard-fail on a bad read — the search path, specifically.
 *
 * Enrichment tolerates `not_found`; search does not tolerate anything, because an empty search
 * result and a throttled search result are indistinguishable downstream and one of them means
 * "stop and tell the operator".
 */
export class GhFetchError extends Error {
  constructor(
    message: string,
    readonly failure: GhFetchFailure,
  ) {
    super(message);
    this.name = "GhFetchError";
  }
}

export interface GhFetchOptions extends GhRunOptions {
  /** Query parameters, appended as `-f key=value` (gh's string-typed form). */
  params?: Record<string, string | number>;
  /** Total attempts including the first. Default 4. */
  maxAttempts?: number;
  /** Never sleep longer than this in one backoff step. Default 30s. */
  maxBackoffMs?: number;
  /** Give up (and report `rate_limited`) once cumulative sleeping would exceed this. Default 90s. */
  maxTotalWaitMs?: number;
  /** Base delay for the exponential schedule. Default 1s. */
  baseBackoffMs?: number;
  /** Injectable sleep so tests do not spend wall-clock seconds. */
  sleep?: (ms: number) => Promise<void>;
  /** Observability hook: called before each retry sleep. */
  onRetry?: (info: { attempt: number; waitMs: number; status: number; kind: GhFailureKind }) => void;
}

const DEFAULTS = {
  maxAttempts: 4,
  maxBackoffMs: 30_000,
  maxTotalWaitMs: 90_000,
  baseBackoffMs: 1_000,
};

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

/** A parsed HTTP response: the status line, lower-cased headers, and the raw body. */
export interface ParsedHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Split `gh api -i` output into status, headers and body.
 *
 * gh prints one header block per hop, so a redirect (GitHub issues them for renamed repos) yields
 * several. The LAST block is the one that produced the body, so blocks are consumed until the
 * remaining text no longer starts with a status line. Both CRLF and LF separators are accepted
 * because the wire format is CRLF but Windows tooling in the middle has been known to normalise.
 */
export function parseHttpResponse(raw: string): ParsedHttpResponse | null {
  let rest = raw.replace(/^﻿/, "");
  let status = 0;
  let headers: Record<string, string> = {};
  let sawAny = false;

  for (;;) {
    if (!/^HTTP\/[\d.]+\s+\d{3}/.test(rest)) break;
    const sep = /\r?\n\r?\n/.exec(rest);
    const blockEnd = sep ? sep.index : rest.length;
    const block = rest.slice(0, blockEnd);
    const lines = block.split(/\r?\n/);
    const statusLine = lines.shift() ?? "";
    status = Number(/^HTTP\/[\d.]+\s+(\d{3})/.exec(statusLine)?.[1] ?? 0);
    headers = {};
    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    sawAny = true;
    rest = sep ? rest.slice(sep.index + sep[0].length) : "";
  }

  if (!sawAny) return null;
  return { status, headers, body: rest };
}

const num = (v: string | undefined): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Read the `X-RateLimit-*` family out of a header map. Absent headers stay null, never 0. */
export function readRateSnapshot(headers: Record<string, string>): RateSnapshot | null {
  const limit = num(headers["x-ratelimit-limit"]);
  const remaining = num(headers["x-ratelimit-remaining"]);
  const used = num(headers["x-ratelimit-used"]);
  const resetEpoch = num(headers["x-ratelimit-reset"]);
  const resource = headers["x-ratelimit-resource"] ?? null;
  if (limit == null && remaining == null && resetEpoch == null && resource == null) return null;
  return { resource, limit, remaining, used, resetEpoch };
}

/** `Retry-After` in ms. Accepts both the seconds form and the HTTP-date form. */
export function retryAfterMs(headers: Record<string, string>, nowMs: number = Date.now()): number | null {
  const raw = headers["retry-after"];
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

/**
 * Classify a completed HTTP response.
 *
 * The 403 split is the subtle one: GitHub uses 403 both for "you are throttled" and for "you may
 * not read this". Only the first is retryable, and the discriminator is
 * `X-RateLimit-Remaining: 0` or a body message naming a rate limit — a secondary (abuse) limit
 * frequently leaves `remaining` untouched, so the body has to be read too.
 */
export function classifyStatus(
  status: number,
  rate: RateSnapshot | null,
  body: string,
): { kind: GhFailureKind; retryable: boolean } | null {
  if (status >= 200 && status < 300) return null;
  const message = messageFrom(body).toLowerCase();
  const mentionsLimit =
    message.includes("rate limit") ||
    message.includes("abuse detection") ||
    message.includes("secondary rate");

  if (status === 429) return { kind: "rate_limited", retryable: true };
  if (status === 403) {
    if (mentionsLimit || rate?.remaining === 0) return { kind: "rate_limited", retryable: true };
    return { kind: "auth", retryable: false };
  }
  if (status === 401) return { kind: "auth", retryable: false };
  if (status === 404 || status === 410) return { kind: "not_found", retryable: false };
  if (status === 422) return { kind: "http", retryable: false };
  if (status >= 500) return { kind: "server", retryable: true };
  return { kind: "http", retryable: false };
}

/** GitHub error bodies are `{"message": "...", "documentation_url": "..."}`. */
function messageFrom(body: string): string {
  try {
    const j = JSON.parse(body) as { message?: unknown };
    return typeof j.message === "string" ? j.message : "";
  } catch {
    return body.slice(0, 200);
  }
}

/**
 * The backoff for one failed attempt.
 *
 * Server-supplied timing wins when it is present and shorter than the cap; otherwise an
 * exponential schedule with ±20% jitter (so a bounded-concurrency pool that hits the limit
 * together does not retry in lockstep and hit it again).
 */
export function backoffDelayMs(
  attempt: number,
  o: {
    retryAfterMs?: number | null;
    resetEpoch?: number | null;
    baseMs?: number;
    maxMs?: number;
    nowMs?: number;
    jitter?: number;
  } = {},
): number {
  const base = o.baseMs ?? DEFAULTS.baseBackoffMs;
  const max = o.maxMs ?? DEFAULTS.maxBackoffMs;
  const now = o.nowMs ?? Date.now();

  const candidates: number[] = [base * 2 ** Math.max(0, attempt - 1)];
  if (o.retryAfterMs != null) candidates.push(o.retryAfterMs);
  if (o.resetEpoch != null) candidates.push(Math.max(0, o.resetEpoch * 1000 - now) + 1_000);

  // The server's instruction wins over our schedule when it asks for MORE time; our cap then
  // decides whether that wait is acceptable at all (the caller checks the total budget).
  const wanted = Math.max(...candidates);
  const jitterFactor = o.jitter ?? 0.8 + Math.random() * 0.4;
  return Math.min(max, Math.round(wanted * jitterFactor));
}

// ---------------------------------------------------------------------------
// The reader
// ---------------------------------------------------------------------------

/** The argv for one read. Exported so a dry-run can print exactly what it would have run. */
export function apiArgv(path: string, params: Record<string, string | number> = {}): string[] {
  const args = ["api", "-i", "-X", "GET", path];
  for (const [k, v] of Object.entries(params)) args.push("-f", `${k}=${String(v)}`);
  return args;
}

/**
 * Read one GitHub API endpoint, with rate-limit awareness and bounded retries.
 *
 * Returns a discriminated result and never throws for an HTTP-level outcome; use `ghFetchOrThrow`
 * where a failure must stop the stage.
 */
export async function ghFetch<T>(
  path: string,
  opts: GhFetchOptions = {},
): Promise<GhFetchResult<T>> {
  const maxAttempts = opts.maxAttempts ?? DEFAULTS.maxAttempts;
  const maxTotalWaitMs = opts.maxTotalWaitMs ?? DEFAULTS.maxTotalWaitMs;
  const sleep = opts.sleep ?? defaultSleep;
  const args = apiArgv(path, opts.params);

  let waited = 0;
  let last: GhFetchFailure = {
    ok: false,
    status: 0,
    kind: "spawn",
    message: "no attempt was made",
    rate: null,
    attempts: 0,
    retryAfterMs: null,
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.signal?.aborted) {
      return { ...last, kind: "cancelled", message: "cancelled", attempts: attempt - 1 };
    }
    const run = await gh(args, opts);

    if (run.spawnFailed) {
      // Not retryable: gh missing from PATH will still be missing in two seconds.
      return {
        ok: false,
        status: 0,
        kind: "spawn",
        message: `could not run gh (${run.stderr}). Is the GitHub CLI installed and on PATH?`,
        rate: null,
        attempts: attempt,
        retryAfterMs: null,
      };
    }
    if (run.timedOut) {
      last = {
        ok: false,
        status: 0,
        kind: "timeout",
        message: `gh api ${path} timed out; its process tree was killed`,
        rate: null,
        attempts: attempt,
        retryAfterMs: null,
      };
    } else {
      const parsed = parseHttpResponse(run.stdout);
      if (!parsed) {
        // No status line at all: gh failed before it ever spoke HTTP (not logged in, bad host).
        return {
          ok: false,
          status: 0,
          kind: run.code === 0 ? "parse" : "auth",
          message:
            `gh api ${path} produced no HTTP response ` +
            `(exit ${run.code}): ${run.stderr || run.stdout.slice(0, 200) || "(no output)"}`,
          rate: null,
          attempts: attempt,
          retryAfterMs: null,
        };
      }

      const rate = readRateSnapshot(parsed.headers);
      const verdict = classifyStatus(parsed.status, rate, parsed.body);

      if (!verdict) {
        try {
          return {
            ok: true,
            status: parsed.status,
            data: JSON.parse(parsed.body) as T,
            rate,
            attempts: attempt,
          };
        } catch {
          return {
            ok: false,
            status: parsed.status,
            kind: "parse",
            message: `gh api ${path} returned ${parsed.status} but the body was not JSON`,
            rate,
            attempts: attempt,
            retryAfterMs: null,
          };
        }
      }

      const ra = retryAfterMs(parsed.headers);
      last = {
        ok: false,
        status: parsed.status,
        kind: verdict.kind,
        message: `gh api ${path} → ${parsed.status} ${verdict.kind}: ${messageFrom(parsed.body) || run.stderr || "(no message)"}`,
        rate,
        attempts: attempt,
        retryAfterMs: ra,
      };
      if (!verdict.retryable) return last;
    }

    if (attempt === maxAttempts) break;

    const wait = backoffDelayMs(attempt, {
      retryAfterMs: last.retryAfterMs,
      resetEpoch: last.rate?.resetEpoch ?? null,
      baseMs: opts.baseBackoffMs,
      maxMs: opts.maxBackoffMs,
    });
    if (waited + wait > maxTotalWaitMs) {
      // Refusing to sleep out a 60-minute core window inside a watched job. The operator gets a
      // real error naming the reset time instead of a run that "found nothing".
      return {
        ...last,
        message:
          `${last.message}. Backing off would take longer than the ${Math.round(maxTotalWaitMs / 1000)}s ` +
          `budget for this call` +
          (last.rate?.resetEpoch
            ? ` (limit resets at ${new Date(last.rate.resetEpoch * 1000).toISOString()})`
            : "") +
          ". Re-run once the limit resets, or lower the pool size.",
      };
    }
    opts.onRetry?.({ attempt, waitMs: wait, status: last.status, kind: last.kind });
    waited += wait;
    await sleep(wait);
  }

  return last;
}

/** `ghFetch`, but a failure throws `GhFetchError`. For paths where zero results is not an answer. */
export async function ghFetchOrThrow<T>(path: string, opts: GhFetchOptions = {}): Promise<T> {
  const res = await ghFetch<T>(path, opts);
  if (res.ok) return res.data;
  throw new GhFetchError(res.message, res);
}

/**
 * Human-readable rate summary for a job log, e.g. `search 27/30, resets in 41s`.
 * Returns null when the headers carried nothing, so a caller can stay silent rather than
 * printing a line made of "unknown".
 */
export function describeRate(rate: RateSnapshot | null, nowMs: number = Date.now()): string | null {
  if (!rate) return null;
  const parts: string[] = [];
  if (rate.remaining != null && rate.limit != null) {
    parts.push(`${rate.resource ?? "api"} ${rate.remaining}/${rate.limit}`);
  }
  if (rate.resetEpoch != null) {
    const secs = Math.max(0, Math.round((rate.resetEpoch * 1000 - nowMs) / 1000));
    parts.push(`resets in ${secs}s`);
  }
  return parts.length ? parts.join(", ") : null;
}
