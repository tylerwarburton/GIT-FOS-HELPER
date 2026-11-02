/**
 * The `gh` process layer — the only place this project spawns the GitHub CLI.
 *
 * This used to live inside `src/github/index.ts`. It was split out when discovery grew a rate
 * limiter (`./rate.ts`) and a star-band sweeper (`./discover.ts`): both need the raw runner, and
 * both are imported *by* `index.ts`, so leaving the runner there would have made the module graph
 * circular. `index.ts` re-exports everything here, so no caller outside `src/github/` changed.
 *
 * The contract that matters:
 *
 *   - `gh()` never rejects for a gh-level failure. A 404 from `gh api` is normal control flow
 *     during discovery; an exception would be a lie about what happened. Exit code, stdout,
 *     stderr, timeout and spawn-failure are all returned as data.
 *   - `ghOrThrow()` / `ghJson()` are for the cases where a non-zero exit genuinely is a failure —
 *     which is every write. A silently-swallowed non-zero on `gh pr create` is a PR that was never
 *     opened being recorded as submitted.
 *   - `ghApi()` keeps the tolerant null-returning shape but is now documented as a legacy
 *     convenience. Discovery no longer uses it: collapsing spawn failure, a 403 rate limit and a
 *     JSON parse error into one `null` is exactly what let a throttled research run report
 *     `ok:true, "qualified 0 repos"`. `ghFetch` in `./rate.ts` is the discriminating replacement.
 *
 * Prompts are disabled by environment (`GH_PROMPT_DISABLED`), never by hoping: a `gh` subcommand
 * that stops to ask "would you like to add a remote?" inside a background job hangs forever, which
 * is the same failure class the git runner's `GIT_TERMINAL_PROMPT=0` exists to kill.
 *
 * No token handling lives here. `gh` uses the operator's own stored credentials; this module never
 * reads, forwards or logs one.
 */

import { spawn } from "node:child_process";
import { killTree, killableSpawnOptions } from "../proc/kill.js";

/** Outcome of one `gh` invocation. A non-zero `code` is data, not an exception. */
export interface GhResult {
  /** Process exit code, or -1 when gh could not be spawned at all. */
  code: number;
  /** stdout, decoded UTF-8, NOT trimmed. */
  stdout: string;
  /** stderr, trimmed — diagnostics only. */
  stderr: string;
  /** True when the wall clock elapsed and the process tree was killed. */
  timedOut: boolean;
  /** True when the binary itself could not be launched (gh missing from PATH, EACCES, …). */
  spawnFailed: boolean;
}

export interface GhRunOptions {
  cwd?: string;
  /** Wall clock before the process tree is killed. Default 2 minutes. */
  timeoutMs?: number;
  /** Cooperative cancellation — routed through the same tree-kill as the timeout. */
  signal?: AbortSignal;
  /**
   * Text piped to the child's stdin. This is how a PR body reaches `--body-file -` without ever
   * becoming an argv entry: a body is multi-line, arbitrary-length, operator-edited markdown, and
   * argv is a fixed-size buffer with shell-hostile characters in it.
   */
  stdin?: string;
  /** Extra environment on top of the non-interactive base. */
  env?: Record<string, string>;
}

/** Thrown by `ghOrThrow`/`ghJson`; carries the full result so callers can inspect stderr. */
export class GhError extends Error {
  constructor(
    message: string,
    readonly args: readonly string[],
    readonly result: GhResult,
  ) {
    super(message);
    this.name = "GhError";
  }
}

export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;

/** The `gh` binary. `GH_BIN` overrides it for a non-PATH install. */
function ghBin(): string {
  return process.env.GH_BIN?.trim() || "gh";
}

/**
 * Environment for a `gh` child.
 *
 * Every interactive affordance is shut off. `GH_PROMPT_DISABLED` is the load-bearing one: several
 * write subcommands (`repo fork`, `pr create`) prompt when they detect a TTY-less-but-attached
 * terminal or an ambiguous remote, and a prompt in a detached worker is an infinite hang no wall
 * clock in the old code covered.
 */
function ghEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_PAGER: "cat",
    PAGER: "cat",
    NO_COLOR: "1",
    CLICOLOR: "0",
    ...extra,
  };
}

/**
 * Run `gh <args>` with no shell, capturing stdout, stderr and the exit code.
 *
 * Never rejects for a gh-level failure — a 404 from `gh api` is normal control flow. It only
 * rejects if the promise machinery itself breaks.
 */
export function gh(args: string[], opts: GhRunOptions = {}): Promise<GhResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<GhResult>((settle) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;

    // No shell: search query strings contain `>` and `..` that a Windows cmd.exe would mangle
    // (`pushed:>date` becomes a redirect), and a PR body would be a metacharacter minefield.
    const child = spawn(ghBin(), args, {
      cwd: opts.cwd,
      env: ghEnv(opts.env),
      // stdin is always a pipe and is always closed immediately below, whether or not there is
      // anything to write. A child that inherits a terminal can block on a prompt; a child whose
      // stdin is a pipe nobody closes blocks just as hard.
      stdio: ["pipe", "pipe", "pipe"],
      ...killableSpawnOptions(),
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const finish = (result: GhResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      settle(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);

    const onAbort = (): void => {
      killTree(child.pid);
    };
    if (opts.signal) {
      if (opts.signal.aborted) killTree(child.pid);
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      if (stderr.length < 1024 * 1024) stderr += d;
    });

    child.on("error", (err) => {
      finish({ code: -1, stdout, stderr: (err as Error).message, timedOut, spawnFailed: true });
    });

    child.on("close", (code) => {
      finish({ code: code ?? -1, stdout, stderr: stderr.trim(), timedOut, spawnFailed: false });
    });

    child.stdin.on("error", () => {
      /* EPIPE when gh exits early — the exit code is the real signal, not this. */
    });
    child.stdin.end(opts.stdin ?? "", "utf8");
  });
}

/** Human-readable failure for a `gh` result. Never includes stdin (it may be a whole PR body). */
export function describeFailure(args: readonly string[], r: GhResult): string {
  const cmd = `gh ${args.join(" ")}`;
  if (r.spawnFailed) {
    return `could not run gh (${r.stderr}). Is the GitHub CLI installed and on PATH? Command: ${cmd}`;
  }
  if (r.timedOut) {
    return (
      `${cmd} timed out and its process tree was killed. ` +
      `If gh was waiting on a prompt this is the correct outcome, not a network problem.`
    );
  }
  return `${cmd} exited ${r.code}: ${r.stderr || "(no stderr)"}`;
}

/**
 * Run gh and return trimmed stdout, throwing `GhError` on any failure.
 *
 * Use this for every write. A silently-swallowed non-zero exit on `gh pr create` is a PR that was
 * never opened being recorded as submitted.
 */
export async function ghOrThrow(args: string[], opts: GhRunOptions = {}): Promise<string> {
  const result = await gh(args, opts);
  if (result.code === 0) return result.stdout.trim();
  throw new GhError(describeFailure(args, result), args, result);
}

/** Run gh with `--json`-style output and parse it, throwing `GhError` on failure or bad JSON. */
export async function ghJson<T>(args: string[], opts: GhRunOptions = {}): Promise<T> {
  const out = await ghOrThrow(args, opts);
  try {
    return JSON.parse(out) as T;
  } catch {
    throw new GhError(
      `gh ${args.join(" ")} succeeded but did not return JSON: ${out.slice(0, 200)}`,
      args,
      { code: 0, stdout: out, stderr: "", timedOut: false, spawnFailed: false },
    );
  }
}

/**
 * Render an argv the operator can paste into a shell.
 *
 * Used by the submit stage's dry-run, whose entire promise is "this is the exact command that
 * would run". Quoting is display-oriented — the real invocation never goes through a shell.
 */
export function ghArgvString(args: readonly string[]): string {
  return ["gh", ...args].map(quoteForDisplay).join(" ");
}

/** Quote one argv entry for display. Not a security boundary — nothing is executed via a shell. */
export function quoteForDisplay(arg: string): string {
  if (arg.length > 0 && !/[\s"'`$&|<>;()*?\\]/.test(arg)) return arg;
  return `"${arg.replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * Run `gh api …` and return parsed JSON, or null on ANY error (404, rate limit, bad JSON).
 *
 * **Legacy convenience — not for discovery.** The tolerant shape is only correct where an absent
 * resource is a normal answer AND a throttled read is indistinguishable from one, which is
 * essentially only the fork lookup. It is the reason a rate-limited research run used to report
 * success with zero repos, so discovery now goes through `ghFetch` (./rate.ts) instead. Anything
 * that writes must use `ghOrThrow`/`ghJson`.
 */
export async function ghApi<T>(args: string[], opts: GhRunOptions = {}): Promise<T | null> {
  const result = await gh(["api", ...args], opts);
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    return null;
  }
}
