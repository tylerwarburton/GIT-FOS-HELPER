/**
 * The one way a stage should spawn Claude once the job spine exists.
 *
 * `startClaude` returns its handle synchronously — session id and pid available before the first
 * await — and this wrapper is what turns that into durable state. The ordering matters and is
 * the whole reason this file exists:
 *
 *   1. persist the session id   → a crashed job can `--resume` instead of re-paying
 *   2. persist the child pid    → a cancel, or the next boot sweep, can tree-kill the orphan
 *   3. only then await          → by the time money is being spent, the row already knows how
 *                                 to stop spending it
 *
 * Previously the `ChildProcess` never escaped `runClaude`'s executor, so there was no cancel at
 * all and a restart left `claude.exe` running with nothing watching it. Doing this in one helper
 * rather than at each call site means a new stage cannot forget a step and quietly reintroduce
 * orphaned spend.
 */

import {
  startClaude,
  type ClaudeEvent,
  type ClaudeRun,
  type ClaudeRunSpec,
} from "../claude/index.js";
import { startCodex } from "../codex/index.js";
import type { StageContext } from "./types.js";

/**
 * Run one Claude call inside a job, wiring cancellation, progress and pid persistence.
 *
 * The caller's `signal` and `onEvent` are respected: the context's are chained on top rather than
 * replacing them, so a stage can still observe its own stream.
 */
export async function runStageClaude(
  prompt: string,
  spec: ClaudeRunSpec,
  ctx: StageContext,
): Promise<ClaudeRun> {
  const onEvent = (event: ClaudeEvent): void => {
    ctx.onClaudeEvent(event);
    spec.onEvent?.(event);
  };

  const runSpec = { ...spec, signal: spec.signal ?? ctx.signal, onEvent };
  const handle = spec.engine === "codex" ? startCodex(prompt, runSpec) : startClaude(prompt, runSpec);

  // Both writes happen before the first await, so even a hard kill one millisecond later leaves
  // a row that knows the session to resume and the pid to reap.
  ctx.setSessionId(handle.sessionId);
  ctx.setChildPid(handle.pid);

  try {
    return await handle.result;
  } finally {
    ctx.setChildPid(undefined);
  }
}
