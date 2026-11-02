/**
 * Process-tree termination.
 *
 * `child.kill()` signals exactly one process. That is not good enough here: every long
 * stage in this pipeline spawns a child that itself spawns grandchildren — `claude` runs
 * Bash tools which run the target project's test runner inside `data/repos/<repo>`. Killing
 * only `claude.exe` on a timeout leaves those grandchildren alive, holding file locks on the
 * clone and, worse, still burning tokens/CPU with nobody watching. Every abort path in the
 * tool therefore goes through `killTree`.
 *
 * Platform split:
 *   - win32: `taskkill /PID <pid> /T /F` — /T walks the child tree recorded by the OS.
 *     There is no process-group concept we can use from Node on Windows.
 *   - posix: the child is spawned `detached: true`, which makes it a process-group leader,
 *     so `process.kill(-pid)` signals the whole group in one call.
 *
 * Deliberately synchronous (`spawnSync`): callers invoke this from timeout handlers and
 * abort listeners where the very next thing that happens may be process exit. An async
 * taskkill can lose the race and orphan the tree it was supposed to reap.
 */

import { spawnSync } from "node:child_process";

const IS_WINDOWS = process.platform === "win32";

/** What `killTree` actually did — surfaced so job logs can record the abort mechanism. */
export interface KillTreeResult {
  /** False when there was no pid to kill (child never spawned, or already reaped). */
  attempted: boolean;
  method: "taskkill" | "process-group" | "pid" | "none";
  /** Non-fatal failure detail; a dead process is a normal, expected "failure" here. */
  error?: string;
}

/**
 * Terminate `pid` and every process it spawned. Never throws — a process that already
 * exited is the common case and must not turn an abort path into an unhandled rejection.
 *
 * @param pid    Child pid, or undefined when the spawn never produced one.
 * @param signal POSIX signal for the group kill; ignored on win32 (taskkill /F is SIGKILL-ish).
 */
export function killTree(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): KillTreeResult {
  if (pid == null || !Number.isInteger(pid) || pid <= 0) {
    return { attempted: false, method: "none" };
  }

  if (IS_WINDOWS) {
    const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    // taskkill exits 128 when the pid is already gone — not an error worth surfacing loudly.
    const error =
      res.error?.message ?? (res.status && res.status !== 0 ? `taskkill exit ${res.status}` : undefined);
    return { attempted: true, method: "taskkill", error };
  }

  try {
    // Negative pid = "the process group led by pid" (requires detached:true at spawn).
    process.kill(-pid, signal);
    return { attempted: true, method: "process-group" };
  } catch {
    try {
      process.kill(pid, signal);
      return { attempted: true, method: "pid" };
    } catch (err) {
      return { attempted: true, method: "pid", error: (err as Error).message };
    }
  }
}

/**
 * Spawn options that make `killTree` work on the current platform. Every spawn whose child
 * may itself spawn (claude, git, gh) should merge this in.
 */
export function killableSpawnOptions(): { detached: boolean; windowsHide: boolean } {
  return { detached: !IS_WINDOWS, windowsHide: true };
}
