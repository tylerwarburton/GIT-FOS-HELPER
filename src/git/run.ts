/**
 * The git process runner — the single place the pipeline shells out to `git`.
 *
 * Why this file exists at all: the previous helper (src/analyze/clone.ts) resolved only
 * `{ code, stderr }` and threw stdout away, which made every *interesting* git command —
 * `diff`, `rev-parse`, `status --porcelain`, `worktree list` — structurally unusable. Every
 * data-returning operation in the generate/review path depends on stdout, so capturing it is
 * the precondition for G3/G4, not a nicety.
 *
 * Three hardening properties live here, and nowhere else:
 *
 *  1. **stdout AND stderr AND exit code, always.** Callers decide what a non-zero exit means;
 *     `git()` never throws on it. `gitOrThrow()` is the opinionated wrapper for the common case.
 *  2. **A timeout with a tree-kill.** `cloneRepo` had neither. git spawns helpers (credential
 *     managers, `git-remote-https`, ssh); killing only the parent leaves those holding locks
 *     under data/repos/ and the UI pinned in "running" forever.
 *  3. **A non-interactive environment.** `GIT_TERMINAL_PROMPT=0` plus neutered askpass hooks.
 *     A private/renamed repo makes git prompt for credentials; with stdin piped-and-never-written
 *     that prompt blocks *forever*, and no wall-clock in the old code covered it. This is the
 *     single highest-value line in the module.
 *
 * Deliberately dependency-free: node:child_process only, per the project's near-zero-dep rule.
 *
 * Process termination is NOT implemented here. It lives in `src/proc/kill.ts`, which is the one
 * tree-kill in the tree (the claude layer uses it too). This module re-exports `killTree` purely
 * so `../git/index.js` stays a complete facade for git consumers.
 */

import { spawn } from "node:child_process";
import { killTree, killableSpawnOptions } from "../proc/kill.js";

export { killTree, type KillTreeResult } from "../proc/kill.js";

/** Outcome of one `git` invocation. Non-zero `code` is data, not an exception. */
export interface GitResult {
  /** Process exit code, or -1 when git could not be spawned at all. */
  code: number;
  /** Everything git wrote to stdout, decoded as UTF-8 and NOT trimmed (diffs are whitespace-significant). */
  stdout: string;
  /** Everything git wrote to stderr, trimmed — it is only ever used for diagnostics. */
  stderr: string;
  /** True when the wall-clock elapsed and the process tree was killed. */
  timedOut: boolean;
  /** True when the binary itself could not be launched (git missing from PATH, EACCES, …). */
  spawnFailed: boolean;
  /** True when output exceeded `maxBytes` and was truncated. */
  truncated: boolean;
}

export interface GitRunOptions {
  /** Working directory. Omit only for repo-less commands (`clone`, `--version`). */
  cwd?: string;
  /** Wall clock before the process tree is killed. Default 5 minutes. */
  timeoutMs?: number;
  /** Cooperative cancellation — routed through the same tree-kill as the timeout. */
  signal?: AbortSignal;
  /**
   * Cap on captured stdout, in decoded characters. Default ~64M; a runaway diff must not OOM
   * the server. Exceeding it sets `truncated` rather than failing — a truncated diff is still
   * useful for triage, it just must never be treated as an applicable patch.
   */
  maxBytes?: number;
  /** Extra environment on top of the scrubbed non-interactive base. */
  env?: Record<string, string>;
}

/** Thrown by `gitOrThrow`; carries the full result so callers can inspect stderr/code. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly args: readonly string[],
    readonly result: GitResult,
  ) {
    super(message);
    this.name = "GitError";
  }
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Build the child environment: inherit the operator's PATH/HOME (git needs them) but force
 * every interactive escape hatch shut. `GIT_ASKPASS`/`SSH_ASKPASS` are pointed at a program
 * that exits immediately so a credential helper cannot pop a GUI dialog either — on Windows
 * that dialog is invisible to a background server and would hang the job indefinitely.
 */
function gitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "echo",
    SSH_ASKPASS: "echo",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_CONFIG_NOSYSTEM: "1",
    GCM_INTERACTIVE: "Never",
    GIT_PAGER: "cat",
    // Stable, parseable messages regardless of the operator's locale.
    LC_ALL: "C",
    ...extra,
  };
}

/**
 * Run `git <args>` with no shell, capturing stdout, stderr and the exit code.
 *
 * Never rejects for a git-level failure: a missing ref, a dirty tree and a non-existent remote
 * are all normal control flow here. It only rejects if the promise machinery itself breaks.
 */
export function git(args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;

  return new Promise<GitResult>((settle) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let truncated = false;
    let done = false;

    const child = spawn("git", ["--no-pager", ...args], {
      cwd: opts.cwd,
      env: gitEnv(opts.env),
      // stdin is /dev/null, not a pipe: if anything ever *does* try to read from the terminal
      // it gets EOF immediately instead of blocking on a pipe nobody will write to.
      stdio: ["ignore", "pipe", "pipe"],
      // git is a process *family* (credential helpers, remote transports, `git-upload-pack`).
      // killableSpawnOptions() sets `detached` on posix so killTree can signal the whole group,
      // and `windowsHide` everywhere; win32 reaps the family with `taskkill /T` instead, where
      // `detached` would only spawn a stray console window.
      ...killableSpawnOptions(),
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const finish = (result: GitResult): void => {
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
      if (stdout.length >= maxBytes) {
        truncated = true;
        return;
      }
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      if (stderr.length < 1024 * 1024) stderr += d;
    });

    child.on("error", (err) => {
      finish({
        code: -1,
        stdout,
        stderr: (err as Error).message,
        timedOut,
        spawnFailed: true,
        truncated,
      });
    });

    child.on("close", (code) => {
      finish({
        code: code ?? -1,
        stdout,
        stderr: stderr.trim(),
        timedOut,
        spawnFailed: false,
        truncated,
      });
    });
  });
}

/**
 * Run git and return trimmed stdout, throwing a `GitError` with an actionable message on any
 * failure. Use this wherever a non-zero exit genuinely is a bug rather than an answer.
 */
export async function gitOrThrow(args: string[], opts: GitRunOptions = {}): Promise<string> {
  const result = await git(args, opts);
  if (result.code === 0) return result.stdout.trim();
  throw new GitError(describeFailure(args, result), args, result);
}

/** Same as `gitOrThrow` but preserves stdout verbatim — required for diffs and patches. */
export async function gitOrThrowRaw(args: string[], opts: GitRunOptions = {}): Promise<string> {
  const result = await git(args, opts);
  if (result.code === 0) return result.stdout;
  throw new GitError(describeFailure(args, result), args, result);
}

function describeFailure(args: readonly string[], r: GitResult): string {
  const cmd = `git ${args.join(" ")}`;
  if (r.spawnFailed) {
    return `could not run git (${r.stderr}). Is git installed and on PATH? Command: ${cmd}`;
  }
  if (r.timedOut) {
    return `${cmd} timed out and its process tree was killed. ` +
      `If the remote is private this is usually a credential prompt that was correctly refused.`;
  }
  return `${cmd} exited ${r.code}: ${r.stderr || "(no stderr)"}`;
}
