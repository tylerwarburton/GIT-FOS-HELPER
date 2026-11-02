/**
 * Codex non-interactive execution adapter.
 *
 * `codex exec --json` emits JSONL progress on stdout and accepts the full prompt through stdin.
 * This module translates that stream into the existing durable run contract, so research,
 * analyze, generate, budgets, cancellation, and the UI can use either CLI without parallel
 * orchestration code. Claude remains untouched and remains the default engine.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { spawnTargetFor } from "../claude/bin.js";
import {
  ClaudeRunError,
  type ClaudeEvent,
  type ClaudeHandle,
  type ClaudeRun,
  type ClaudeRunSpec,
} from "../claude/index.js";
import { profileFor } from "../claude/profiles.js";
import { NdjsonSplitter, parseNdjsonLine, zeroTokens, type TokenCounts } from "../claude/stream.js";
import { killTree, killableSpawnOptions } from "../proc/kill.js";
import { resolveCodexBin } from "./bin.js";
import { buildCodexChildEnv, describeCodexEnvScrub } from "./env.js";

/** Flags that would bypass the safety boundary or re-enable broad implicit automation. */
export const BANNED_CODEX_FLAGS: readonly string[] = [
  "--dangerously-bypass-approvals-and-sandbox",
  "--full-auto",
];
const RESERVED_CODEX_FLAGS: readonly string[] = [
  "--sandbox",
  "-s",
  "--ignore-user-config",
  "--config",
  "-c",
  "--profile",
  "-p",
  "--ask-for-approval",
  "-a",
];

export interface ResolvedCodexInvocation {
  model?: string;
  sandbox: "read-only" | "workspace-write";
  skipGitRepoCheck: boolean;
  ignoreRules: boolean;
  extraArgs: string[];
}

/** Build a deterministic, auditable `codex exec` argv. The prompt is always sent through stdin. */
export function buildCodexArgs(invocation: ResolvedCodexInvocation): string[] {
  for (const arg of invocation.extraArgs) {
    const flag = arg.split("=")[0];
    if (BANNED_CODEX_FLAGS.includes(flag) || RESERVED_CODEX_FLAGS.includes(flag)) {
      throw new Error(`refusing Codex extra flag ${flag}: this adapter owns sandbox, approval, and config policy`);
    }
  }
  const args = ["exec", "--json", "--sandbox", invocation.sandbox, "--ignore-user-config"];
  if (invocation.ignoreRules) args.push("--ignore-rules");
  if (invocation.skipGitRepoCheck) args.push("--skip-git-repo-check");
  if (invocation.model) args.push("--model", invocation.model);
  args.push(...invocation.extraArgs);
  args.push("-");

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]!.split("=")[0];
    if (BANNED_CODEX_FLAGS.includes(flag)) {
      throw new Error(`refusing to invoke codex with ${flag}: it weakens the explicit sandbox policy`);
    }
    if (flag === "--sandbox" && args[i + 1] === "danger-full-access") {
      throw new Error("refusing to invoke codex with --sandbox danger-full-access");
    }
  }
  return args;
}

function readUsage(event: Record<string, unknown>): TokenCounts | null {
  if (event.type !== "turn.completed" || !event.usage || typeof event.usage !== "object") return null;
  const usage = event.usage as Record<string, unknown>;
  const inputTotal = Number(usage.input_tokens ?? 0) || 0;
  const cached = Number(usage.cached_input_tokens ?? 0) || 0;
  return {
    inputTokens: Math.max(0, inputTotal - cached),
    outputTokens: Number(usage.output_tokens ?? 0) || 0,
    cacheReadTokens: cached,
    cacheCreationTokens: 0,
  };
}

/** Conservative API-equivalent estimate for the shared USD budget ledger. */
export function estimateCodexCostUsd(tokens: TokenCounts): number {
  return (tokens.inputTokens * 2 + tokens.cacheReadTokens * 0.25 + tokens.outputTokens * 15) / 1_000_000;
}

/** Start one `codex exec` call and expose the same cancellable handle as the Claude adapter. */
export function startCodex(prompt: string, spec: ClaudeRunSpec): ClaudeHandle {
  if (spec.resume) {
    throw new ClaudeRunError(
      "Codex session resume is not yet supported by this adapter; start a fresh run",
      { engine: "codex" },
      "",
      "spawn",
    );
  }

  const profile = profileFor(spec.tier, spec.profile);
  const localSessionId = spec.sessionId ?? randomUUID();
  const timeoutMs = Math.min(spec.timeoutMs ?? profile.timeoutMs, profile.timeoutMs);
  const args = buildCodexArgs({
    model: profile.model || undefined,
    sandbox: spec.tier === "generate" ? "workspace-write" : "read-only",
    skipGitRepoCheck: !spec.cwd,
    ignoreRules: spec.untrustedCwd === true,
    extraArgs: spec.extraArgs ?? [],
  });
  const bin = resolveCodexBin(spec.codexBinPath ?? spec.binPath);
  const target = spawnTargetFor(bin, args);
  const childEnv = buildCodexChildEnv();
  const startedAt = Date.now();
  const splitter = new NdjsonSplitter();
  const textParts: string[] = [];
  let tokens = zeroTokens();
  let actualSessionId = localSessionId;
  let turns = 0;
  let terminalError: string | null = null;
  let stderrTail = "";
  let abortKind: "timeout" | "cancel" | null = null;
  let settled = false;

  const emit = (event: ClaudeEvent): void => {
    try {
      spec.onEvent?.(event);
    } catch {
      // A progress listener cannot be allowed to kill a paid run.
    }
  };
  const envReport = describeCodexEnvScrub(childEnv);
  if (envReport) {
    emit({
      t: "env",
      stripped: childEnv.stripped,
      forwardedNotable: childEnv.forwardedNotable,
      message: envReport,
    });
  }

  let child: ChildProcessWithoutNullStreams;
  let resolveResult!: (run: ClaudeRun) => void;
  let rejectResult!: (error: Error) => void;
  const result = new Promise<ClaudeRun>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  try {
    child = spawn(target.command, target.argv, {
      cwd: spec.cwd,
      env: childEnv.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      ...killableSpawnOptions(),
    }) as ChildProcessWithoutNullStreams;
  } catch (error) {
    return {
      sessionId: localSessionId,
      pid: undefined,
      result: Promise.reject(
        new ClaudeRunError(`failed to spawn ${bin.path}: ${(error as Error).message}`, { engine: "codex" }, "", "spawn"),
      ),
      cancel: () => {},
    };
  }

  const usage = () => ({
    ...tokens,
    costUsd: estimateCodexCostUsd(tokens),
    costIsEstimate: true,
    model: profile.model || "(codex default)",
    provider: "openai",
    sessionId: actualSessionId,
    numTurns: turns,
    durationMs: Date.now() - startedAt,
    apiKeySource: null,
    engine: "codex" as const,
  });

  const finish = (): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    spec.signal?.removeEventListener("abort", onAbortSignal);
  };

  const abort = (kind: "timeout" | "cancel", message: string): void => {
    if (settled || abortKind) return;
    abortKind = kind;
    terminalError = message;
    killTree(child.pid);
  };

  const handleEvent = (event: Record<string, unknown>): void => {
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      actualSessionId = event.thread_id;
      emit({
        t: "init",
        sessionId: actualSessionId,
        apiKeySource: null,
        model: profile.model || "(codex default)",
        engine: "codex",
      });
      return;
    }
    if (event.type === "turn.started") {
      turns += 1;
      emit({ t: "turn", n: turns });
      return;
    }
    const nextUsage = readUsage(event);
    if (nextUsage) {
      tokens = nextUsage;
      emit({ t: "usage", usage: usage() });
      return;
    }
    if (event.type === "turn.failed" || event.type === "error") {
      terminalError = String(event.message ?? (event.error as { message?: unknown } | undefined)?.message ?? "Codex turn failed");
      return;
    }
    if ((event.type === "item.completed" || event.type === "item.started") && event.item && typeof event.item === "object") {
      const item = event.item as Record<string, unknown>;
      if (event.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string") {
        textParts.push(item.text);
        emit({ t: "text", delta: item.text });
      } else if (["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(String(item.type))) {
        const preview = String(item.command ?? item.path ?? item.server ?? item.query ?? "").slice(0, 120);
        emit({ t: "tool", name: String(item.type), preview });
      }
    }
  };

  const consume = (lines: string[]): void => {
    for (const line of lines) {
      const event = parseNdjsonLine(line);
      if (event) handleEvent(event);
    }
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => consume(splitter.push(chunk)));
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-8_000);
  });
  child.stdin.on("error", () => {});
  const fullPrompt = profile.systemPrompt ? `${profile.systemPrompt}\n\n${prompt}` : prompt;
  child.stdin.end(fullPrompt);

  const timer = setTimeout(
    () => abort("timeout", `codex timed out after ${timeoutMs}ms (tier ${spec.tier})`),
    timeoutMs,
  );
  const onAbortSignal = (): void => abort("cancel", "run cancelled");
  if (spec.signal) {
    if (spec.signal.aborted) queueMicrotask(onAbortSignal);
    else spec.signal.addEventListener("abort", onAbortSignal, { once: true });
  }

  child.on("error", (error) => {
    if (settled) return;
    finish();
    rejectResult(new ClaudeRunError(`codex process error (${bin.path}): ${error.message}`, usage(), textParts.join(""), "spawn"));
  });
  child.on("close", (code) => {
    if (settled) return;
    consume(splitter.flush());
    finish();
    const text = textParts.join("");
    if (abortKind) {
      rejectResult(new ClaudeRunError(terminalError ?? `codex ${abortKind}`, usage(), text, abortKind));
    } else if (code !== 0 || terminalError) {
      const detail = terminalError ?? (stderrTail.trim() || `exit ${code}`);
      rejectResult(new ClaudeRunError(`codex failed: ${detail}`, usage(), text, "exit"));
    } else if (!text.trim()) {
      rejectResult(new ClaudeRunError("codex completed without a final agent message", usage(), text, "envelope"));
    } else {
      resolveResult({ text, usage: usage() });
    }
  });

  return {
    sessionId: localSessionId,
    pid: child.pid,
    result,
    cancel: (reason?: string) => abort("cancel", reason ?? "run cancelled"),
  };
}
