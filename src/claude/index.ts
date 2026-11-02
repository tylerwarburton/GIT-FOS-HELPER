/**
 * The one and only way this project talks to Claude: spawning the local `claude` CLI.
 *
 * This is a hard architectural constraint (goal G7), not a preference. There is no Anthropic
 * SDK here, no HTTP client, no API-key handling — because the operator's tokens come from a
 * claude.ai subscription, and any code path that could reach `api.anthropic.com` with a key is
 * a path that silently starts charging money. One spawn site means one place to audit.
 *
 * Everything else in this module exists because the previous four-flag wrapper had five defects
 * that each cost real money or real correctness:
 *
 *  1. THE PROMPT WAS AN ARGV ENTRY. The qualify prompt already measured 32,676 of Windows'
 *     32,767-character CreateProcess limit — 99.7%, at default config. One more CONTRIBUTING.md
 *     in tomorrow's search results and every research run dies with a synchronous ENAMETOOLONG.
 *     The prompt now goes to `child.stdin`, which has no such limit. Ending stdin also removes
 *     the fixed ~3s stall the old code paid on every call by never closing it.
 *  2. STDOUT WAS BUFFERED AND PARSED ONLY ON CLOSE, so a 15-minute run was opaque and a timeout
 *     threw away its cost. We now parse NDJSON incrementally: progress is observable and usage
 *     survives an abort.
 *  3. NOTHING BOUNDED SPEND. Every call now carries `--max-budget-usd` AND an independent
 *     in-process abort, because under subscription auth `total_cost_usd` is an estimate and the
 *     flag may be advisory. Two independent brakes.
 *  4. THE CHILD INHERITED `process.env`. An inherited ANTHROPIC_API_KEY outranks the claude.ai
 *     login, so a stray shell variable moved billing off the subscription with no trace. The env
 *     is now built, not inherited (src/claude/env.ts), and the `system/init` event's
 *     `apiKeySource` is checked BEFORE a token is spent.
 *  5. `child.kill()` REAPED ONLY claude.exe, orphaning the test-runner processes it had spawned
 *     inside a clone. Aborts now kill the whole process tree, and the child handle escapes the
 *     promise so jobs can actually be cancelled.
 *
 * `--bare` is banned in code. Its own help text says auth becomes strictly ANTHROPIC_API_KEY or
 * apiKeyHelper, "OAuth and keychain are never read" — one flag would silently violate G7.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { killTree, killableSpawnOptions } from "../proc/kill.js";
import { resolveClaudeBin, spawnTargetFor } from "./bin.js";
import { buildChildEnv, describeEnvScrub } from "./env.js";
import { profileFor, type ClaudeProfile, type Tier } from "./profiles.js";
import {
  NdjsonSplitter,
  addTokens,
  estimateCostUsd,
  parseNdjsonLine,
  readAssistantBlocks,
  readAssistantUsage,
  readInitEvent,
  readResultEnvelope,
  zeroTokens,
  type ResultEnvelope,
  type TokenCounts,
} from "./stream.js";

export type { Tier, ClaudeProfile } from "./profiles.js";
export { PROFILES, profileFor, TIERS } from "./profiles.js";

/** Everything a run reports back, for cost accounting and the G7 audit trail. */
export interface ClaudeUsage extends TokenCounts {
  /** `total_cost_usd` from the CLI when available; otherwise the in-process estimate. */
  costUsd: number;
  /** True when costUsd came from the local price heuristic (an aborted run), not the CLI. */
  costIsEstimate: boolean;
  model: string;
  /** Must be "firstParty" under subscription auth. Persisted so a run can be audited. */
  provider: string;
  /** Minted before spawn, so `--resume <sessionId>` always works. */
  sessionId: string;
  numTurns: number;
  durationMs: number;
  /**
   * From the `system/init` event; "none" under subscription auth. NULL means the CLI never
   * reported it — persisted as-is so a run whose pre-spend gate had nothing to check is
   * distinguishable in the ledger from one that was actually verified.
   */
  apiKeySource: string | null;
  /** CLI engine that produced this run. Optional for older persisted/test fixtures. */
  engine?: "claude" | "codex";
}

/**
 * Incremental progress, for the job log and the operator console.
 *
 * `env` carries the G7 scrub report. It is an EVENT rather than a console.warn because the two
 * modes that matter most — a detached `--background` worker (spawned `stdio: "ignore"`) and the
 * long-lived HTTP server — both write stdout to nowhere anyone is looking, which made the one
 * signal for "a metered key was present in your shell" invisible in exactly the runs where it
 * costs the most.
 */
export type ClaudeEvent =
  | {
      t: "init";
      sessionId: string;
      apiKeySource: string | null;
      model: string;
      /** Defaults to Claude for backwards-compatible event consumers. */
      engine?: "claude" | "codex";
    }
  | { t: "env"; stripped: string[]; forwardedNotable: string[]; message: string }
  | { t: "turn"; n: number }
  | { t: "tool"; name: string; preview: string }
  | { t: "text"; delta: string }
  | { t: "usage"; usage: Partial<ClaudeUsage> };

/**
 * Why a run failed. Callers branch on this: "budget"/"timeout" are operational, "g7" is a
 * billing-safety stop that must never be retried blindly, "envelope" means the CLI itself
 * reported failure.
 */
export type ClaudeErrorKind =
  | "spawn"
  | "g7"
  | "budget"
  | "timeout"
  | "cancel"
  | "exit"
  | "envelope"
  | "parse";

/**
 * A failed run that still knows what it spent. Attaching usage to the ERROR is the whole point:
 * the most expensive runs in this system are the ones that fail, and previously they logged
 * $0.00 and the cap never counted them.
 */
export class ClaudeRunError extends Error {
  constructor(
    message: string,
    readonly usage: Partial<ClaudeUsage>,
    readonly partialText: string,
    readonly kind: ClaudeErrorKind,
  ) {
    super(message);
    this.name = "ClaudeRunError";
  }
}

export interface ClaudeRunSpec {
  /** Selects the invocation profile — model, tools, system prompt, ceiling, timeout. */
  tier: Tier;
  /** Per-call profile overrides (e.g. a brief-configured model or budget). */
  profile?: Partial<ClaudeProfile>;
  /** Working directory. For analyze/generate this is the clone or worktree. */
  cwd?: string;
  /** Extra directories the model may touch (`--add-dir`). */
  addDirs?: string[];
  /** Hard ceiling; clamped down to the profile's, never up. */
  maxBudgetUsd?: number;
  timeoutMs?: number;
  /** `--json-schema`; also set implicitly by runClaudeSchema. */
  jsonSchema?: object;
  /** Reuse an existing id (for `--resume`) or let the layer mint one. */
  sessionId?: string;
  /** Resume the conversation identified by sessionId instead of starting it. */
  resume?: boolean;
  /**
   * Set when cwd is an untrusted clone: forces `--setting-sources ""` so the target repo's
   * `.claude/` cannot inject settings, hooks or MCP servers into our run.
   */
  untrustedCwd?: boolean;
  /** Token-level text deltas (`--include-partial-messages`). Off by default: very chatty. */
  includePartialMessages?: boolean;
  /** Progress callback. Exceptions thrown here are swallowed — a UI bug must not kill a run. */
  onEvent?: (event: ClaudeEvent) => void;
  /** Cancellation from the job registry. Routed through killTree, like the timeout. */
  signal?: AbortSignal;
  /** Explicit binary path (brief.claudeBinPath); falls back to $CLAUDE_BIN then PATH. */
  binPath?: string;
  /** Escape hatch for flags this layer does not model. `--bare` is rejected. */
  extraArgs?: string[];
  /** Model CLI to use. Kept here so existing stage interfaces remain source-compatible. */
  engine?: "claude" | "codex";
  /** Explicit Codex CLI path when engine is `codex`. */
  codexBinPath?: string;
}

/** A successful run. */
export interface ClaudeRun {
  text: string;
  usage: ClaudeUsage;
}

/**
 * A running call. The child handle escaping the promise is what makes cancellation possible at
 * all — previously the ChildProcess never left `runClaude`'s executor, which is why G6 had no
 * cancel and why an orphaned claude.exe could keep spending after the UI said "idle".
 */
export interface ClaudeHandle {
  /** Minted before spawn: persist it and `--resume` works even if we crash. */
  readonly sessionId: string;
  /** OS pid of the child; persist it so a restarted process can still tree-kill it. */
  readonly pid: number | undefined;
  readonly result: Promise<ClaudeRun>;
  /** Tree-kill the child and reject `result` with kind "cancel". Idempotent. */
  cancel(reason?: string): void;
}

/** Flags that must never appear in an argv built here. See the module comment. */
export const BANNED_FLAGS: readonly string[] = ["--bare"];

/** A fully-resolved invocation, ready to be turned into argv. */
export interface ResolvedInvocation {
  profile: ClaudeProfile;
  sessionId: string;
  resume: boolean;
  maxBudgetUsd: number;
  addDirs: string[];
  jsonSchema?: object;
  settingSources?: string;
  includePartialMessages: boolean;
  extraArgs: string[];
}

/**
 * Build the argv for one call. The prompt is deliberately NOT here — it goes to stdin.
 *
 * Exported so a test can assert the invariants that cost money if they regress: `--bare` never
 * appears, `--max-budget-usd` always does, and toolless tiers really do emit `--tools ""`.
 */
export function buildArgs(inv: ResolvedInvocation): string[] {
  const p = inv.profile;
  const args: string[] = [
    "-p",
    "--output-format",
    "stream-json",
    // stream-json output is gated behind verbose mode in the CLI; without it we get one blob.
    "--verbose",
    "--model",
    p.model,
    "--max-budget-usd",
    String(inv.maxBudgetUsd),
  ];

  // Resuming supplies the id via --resume; passing both would be contradictory.
  if (inv.resume) args.push("--resume", inv.sessionId);
  else args.push("--session-id", inv.sessionId);

  if (inv.settingSources !== undefined) args.push("--setting-sources", inv.settingSources);
  if (p.safeMode) args.push("--safe-mode");

  if (p.tools !== "default") {
    // "" disables every tool — the single largest cost lever available to us.
    args.push("--tools", p.tools.join(","));
  }
  if (p.disallowedTools && p.disallowedTools.length > 0) {
    args.push("--disallowed-tools", p.disallowedTools.join(","));
  }
  if (p.systemPrompt) args.push("--system-prompt", p.systemPrompt);
  if (p.permissionMode) args.push("--permission-mode", p.permissionMode);
  // Ignored by the CLI when --system-prompt replaces the default prompt, so only useful here.
  if (p.excludeDynamicSystemPromptSections && !p.systemPrompt) {
    args.push("--exclude-dynamic-system-prompt-sections");
  }
  for (const dir of inv.addDirs) args.push("--add-dir", dir);
  if (inv.jsonSchema) args.push("--json-schema", JSON.stringify(inv.jsonSchema));
  if (inv.includePartialMessages) args.push("--include-partial-messages");
  args.push(...inv.extraArgs);

  assertNoBannedFlags(args);
  return args;
}

/** Hard stop on any flag that would move billing off the subscription. */
function assertNoBannedFlags(args: string[]): void {
  for (const arg of args) {
    const flag = arg.split("=")[0];
    if (BANNED_FLAGS.includes(flag)) {
      throw new Error(
        `refusing to invoke claude with ${flag}: it makes auth strictly ANTHROPIC_API_KEY ` +
          `(OAuth and keychain are never read), which violates G7.`,
      );
    }
  }
}

/**
 * Start a call and return immediately with a handle.
 *
 * Synchronous throws (a missing binary, a banned flag) surface here; everything else arrives as
 * a rejection on `result`.
 */
export function startClaude(prompt: string, spec: ClaudeRunSpec): ClaudeHandle {
  const profile = profileFor(spec.tier, spec.profile);
  const sessionId = spec.sessionId ?? randomUUID();
  const timeoutMs = Math.min(spec.timeoutMs ?? profile.timeoutMs, profile.timeoutMs);
  // Clamp: a caller may lower the ceiling, never raise it above its tier's.
  const ceiling = Math.min(spec.maxBudgetUsd ?? profile.maxBudgetUsd, profile.maxBudgetUsd);
  const jsonSchema = spec.jsonSchema ?? profile.jsonSchema;
  const settingSources = spec.untrustedCwd ? "" : profile.settingSources;

  const args = buildArgs({
    profile,
    sessionId,
    resume: spec.resume === true,
    maxBudgetUsd: ceiling,
    addDirs: spec.addDirs ?? [],
    jsonSchema,
    settingSources,
    includePartialMessages: spec.includePartialMessages === true,
    extraArgs: spec.extraArgs ?? [],
  });

  const bin = resolveClaudeBin(spec.binPath);
  const target = spawnTargetFor(bin, args);
  const childEnv = buildChildEnv();
  const env = childEnv.env;

  // --- mutable run state -----------------------------------------------------
  const startedAt = Date.now();
  const splitter = new NdjsonSplitter();
  const textParts: string[] = [];
  let tokens: TokenCounts = zeroTokens();
  let reportedCostUsd = 0;
  let modelName = profile.model;
  let apiKeySource: string | null = null;
  let numTurns = 0;
  let envelope: ResultEnvelope | null = null;
  // Head: kept only so a non-NDJSON single-envelope failure can still be parsed. Bounded,
  // because an agentic run streams megabytes of tool output through here and this buffer is
  // otherwise pure heap growth for a fallback that only ever fires on tiny outputs.
  let stdoutHead = "";
  // Tail: the last few KB, for the diagnostic message on an exit with no envelope.
  let stdoutTail = "";
  let stderrRaw = "";
  let abortKind: ClaudeErrorKind | null = null;
  let abortMessage = "";
  let settled = false;

  const emit = (event: ClaudeEvent): void => {
    if (!spec.onEvent) return;
    try {
      spec.onEvent(event);
    } catch {
      // A throwing progress listener must never take down a paid run.
    }
  };

  // Report the G7 scrub on EVERY run, through the event channel as well as stdout. There is no
  // once-per-process dedupe: it hid the warning from every run after the first in a long-lived
  // server, and the whole point is that each individual run can be audited.
  const envReport = describeEnvScrub(childEnv);
  if (envReport) {
    emit({
      t: "env",
      stripped: childEnv.stripped,
      forwardedNotable: childEnv.forwardedNotable,
      message: envReport,
    });
    console.warn(envReport);
  }

  let child: ChildProcessWithoutNullStreams;
  let resolveResult!: (run: ClaudeRun) => void;
  let rejectResult!: (err: Error) => void;
  const result = new Promise<ClaudeRun>((res, rej) => {
    resolveResult = res;
    rejectResult = rej;
  });

  try {
    child = spawn(target.command, target.argv, {
      cwd: spec.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      ...killableSpawnOptions(),
    }) as ChildProcessWithoutNullStreams;
  } catch (err) {
    const failure = new ClaudeRunError(
      `failed to spawn ${bin.path}: ${(err as Error).message}`,
      { sessionId },
      "",
      "spawn",
    );
    return { sessionId, pid: undefined, result: Promise.reject(failure), cancel: () => {} };
  }

  /**
   * The provider to report. `.find()` across every entry rather than `[0]`, because modelUsage
   * is an object keyed by model id and `[0]` is merely whichever key serialized first — an
   * agentic run reports several. Any non-firstParty entry is the answer worth surfacing.
   */
  const observedProvider = (): string => {
    const usages = envelope?.modelUsage ?? [];
    if (usages.length === 0) return "unknown";
    return (usages.find((m) => m.provider !== "firstParty") ?? usages[0]).provider;
  };

  const snapshotUsage = (): ClaudeUsage => {
    const estimate = estimateCostUsd(tokens, modelName);
    const useReported = reportedCostUsd > 0;
    return {
      ...tokens,
      costUsd: useReported ? reportedCostUsd : estimate,
      costIsEstimate: !useReported,
      model: modelName,
      provider: observedProvider(),
      sessionId,
      numTurns,
      durationMs: Date.now() - startedAt,
      apiKeySource,
      engine: "claude",
    };
  };

  /**
   * How long we wait, after a kill, for `close` to arrive before settling anyway.
   *
   * `close` fires only once the process has exited AND every inherited stdio pipe is closed. A
   * descendant that survived the kill and inherited our stdout holds that pipe open forever, so
   * without this deadline an aborted run never settles: the job row stays `running`, keeps its
   * resource key and a concurrency slot, and heartbeats while looking healthy. That is strictly
   * worse than a failed job, because nothing in the product can clear it.
   */
  const ABORT_GRACE_MS = 5_000;
  let graceTimer: NodeJS.Timeout | null = null;

  const abort = (kind: ClaudeErrorKind, message: string): void => {
    if (abortKind || settled) return;
    abortKind = kind;
    abortMessage = message;
    // Tree-kill, not child.kill(): claude's Bash tool may be running the target project's
    // test suite inside data/repos, and those grandchildren hold locks on the clone.
    const kill = killTree(child.pid);
    if (kill.error) {
      // killTree never throws by design and reports failure only in this field. Nobody reading
      // it meant a refused taskkill left claude.exe billing to its tier ceiling on a run the
      // tool had already declared stopped. Fall back to the direct signal and say so.
      const detail = `[claude] abort(${kind}): ${kill.method} failed (${kill.error}); falling back to child.kill`;
      console.warn(detail);
      emit({ t: "tool", name: "abort", preview: detail });
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone, or not ours to signal. The grace deadline below is the real backstop.
      }
    }
    // Stop consuming a stream we can no longer stop, so a surviving orphan cannot hold `close`.
    child.stdout.destroy();
    child.stderr.destroy();
    child.stdin.destroy();

    graceTimer = setTimeout(() => {
      if (settled) return;
      finish();
      rejectResult(
        new ClaudeRunError(
          `${message} (the child did not exit within ${ABORT_GRACE_MS}ms; a descendant process ` +
            `may have survived the kill and could still be spending — check for stray claude ` +
            `processes)`,
          snapshotUsage(),
          textParts.join(""),
          kind,
        ),
      );
      // One more sweep: a grandchild spawned after our first taskkill is the usual explanation.
      killTree(child.pid);
    }, ABORT_GRACE_MS);
    graceTimer.unref();
  };

  const timer = setTimeout(() => {
    abort("timeout", `claude timed out after ${timeoutMs}ms (tier ${spec.tier})`);
  }, timeoutMs);

  const onAbortSignal = (): void => abort("cancel", "run cancelled");
  if (spec.signal) {
    if (spec.signal.aborted) queueMicrotask(onAbortSignal);
    else spec.signal.addEventListener("abort", onAbortSignal, { once: true });
  }

  const handleEvent = (ev: Record<string, unknown>): void => {
    const init = readInitEvent(ev);
    if (init) {
      apiKeySource = init.apiKeySource;
      if (init.model) modelName = init.model;
      emit({ t: "init", sessionId: init.sessionId || sessionId, apiKeySource, model: modelName });
      // THE PRE-SPEND GATE. This event arrives before any tokens are billed, so a wrong auth
      // source costs nothing if we stop here.
      //
      // It is UNCONDITIONAL and fails CLOSED, including when the field is absent. This tool only
      // ever runs on the claude.ai subscription (apiKeySource === "none") — there is deliberately
      // no code path, flag, or config that lets a run bill to a metered API key. A renamed or
      // dropped field in a future CLI version therefore halts the run rather than silently
      // removing the only pre-spend brake in the system.
      if (apiKeySource !== "none") {
        abort(
          "g7",
          apiKeySource == null
            ? `refusing to spend: claude's init event did not report apiKeySource at all, so ` +
              `there is no pre-spend proof that billing is on the claude.ai subscription. This ` +
              `tool runs on the subscription only. This usually means the CLI changed the field ` +
              `name — run \`gfh doctor\` and update the tool; it will not run until it can prove ` +
              `subscription billing.`
            : `refusing to spend: claude reports apiKeySource="${apiKeySource}", expected "none". ` +
              `This tool bills to the claude.ai subscription only and will not use a metered API ` +
              `key. Check for ANTHROPIC_* variables in the environment or a settings file.`,
        );
      }
      return;
    }

    const env2 = readResultEnvelope(ev);
    if (env2) {
      envelope = env2;
      numTurns = env2.numTurns || numTurns;
      reportedCostUsd = Math.max(reportedCostUsd, env2.totalCostUsd);
      // The envelope's usage is authoritative and complete; per-message sums were an estimate.
      if (env2.tokens.inputTokens || env2.tokens.outputTokens || env2.tokens.cacheReadTokens) {
        tokens = env2.tokens;
      }
      // Deliberately NOT `modelName = env2.modelUsage[0].model`. modelUsage is an object keyed
      // by model id, so [0] is an arbitrary key — on a real generate run that pinned sonnet it
      // recorded "claude-haiku-4-5" into runs.model. The system/init event already told us which
      // model the session actually runs on; that answer is authoritative and stays.
      emit({ t: "usage", usage: snapshotUsage() });
      return;
    }

    if (ev.type === "assistant") {
      numTurns += 1;
      emit({ t: "turn", n: numTurns });
      for (const block of readAssistantBlocks(ev)) {
        if (block.kind === "text" && block.text) {
          textParts.push(block.text);
          emit({ t: "text", delta: block.text });
        } else if (block.kind === "tool_use") {
          emit({ t: "tool", name: block.toolName, preview: block.preview });
        }
      }
      const usage = readAssistantUsage(ev);
      if (usage) {
        tokens = addTokens(tokens, usage);
        emit({ t: "usage", usage: snapshotUsage() });
        // THE SECOND BRAKE. --max-budget-usd is the CLI's own control, but under first-party
        // auth total_cost_usd is an estimated equivalent and the flag may be advisory, so we
        // do not trust it alone. estimateCostUsd is biased high on purpose.
        const accumulated = Math.max(reportedCostUsd, estimateCostUsd(tokens, modelName));
        if (accumulated > ceiling) {
          abort(
            "budget",
            `in-process budget abort: ~$${accumulated.toFixed(4)} exceeds the $${ceiling.toFixed(
              4,
            )} ceiling for tier ${spec.tier}`,
          );
        }
      }
    }
  };

  const consume = (lines: string[]): void => {
    for (const line of lines) {
      const ev = parseNdjsonLine(line);
      if (ev) handleEvent(ev);
    }
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (stdoutHead.length < 1_000_000) stdoutHead += chunk;
    stdoutTail = (stdoutTail + chunk).slice(-4000);
    consume(splitter.push(chunk));
  });
  child.stderr.on("data", (chunk: string) => {
    // Bounded: a chatty child must not grow the parent's heap without limit.
    if (stderrRaw.length < 64_000) stderrRaw += chunk;
  });

  // If the child dies before reading the prompt, writing to its stdin raises EPIPE as an
  // 'error' event — unhandled, that crashes the process. Swallow it; the close handler reports.
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);

  function finish(): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    spec.signal?.removeEventListener("abort", onAbortSignal);
  }

  child.on("error", (err) => {
    if (settled) return;
    finish();
    rejectResult(
      new ClaudeRunError(
        `claude process error (${bin.path}): ${err.message}`,
        snapshotUsage(),
        textParts.join(""),
        "spawn",
      ),
    );
  });

  child.on("close", (code) => {
    if (settled) return;
    consume(splitter.flush());
    finish();

    const partialText = textParts.join("");
    const fail = (kind: ClaudeErrorKind, message: string): void => {
      rejectResult(new ClaudeRunError(message, snapshotUsage(), partialText, kind));
    };

    if (abortKind) {
      fail(abortKind, abortMessage);
      return;
    }

    // Recovery path (b): a non-zero exit may still have printed a valid envelope, and older
    // failure modes print a single JSON object rather than NDJSON. Either way the usage in it
    // is real money we must record.
    if (!envelope) {
      const parsed = parseNdjsonLine(stdoutHead.trim());
      if (parsed) {
        const recovered = readResultEnvelope(parsed);
        if (recovered) envelope = recovered;
      }
    }

    if (!envelope) {
      const detail = stderrRaw.trim().slice(-2000) || stdoutTail.trim().slice(-2000) || "(no output)";
      fail("exit", `claude exited ${code} without a result envelope: ${detail}`);
      return;
    }

    const env3: ResultEnvelope = envelope;

    // Fail closed on the envelope. The old code did `text: env.result ?? stdout`, which let an
    // error envelope self-parse into `{opportunities: undefined}` and persist as a clean,
    // empty success. There is no stdout fallback here by design.
    if (env3.isError || env3.subtype !== "success" || env3.apiErrorStatus != null) {
      fail(
        "envelope",
        `claude reported failure (subtype=${env3.subtype || "?"}, is_error=${env3.isError}` +
          `${env3.apiErrorStatus != null ? `, api_error_status=${env3.apiErrorStatus}` : ""}): ` +
          `${(env3.result ?? stderrRaw).trim().slice(0, 500) || "(no detail)"}`,
      );
      return;
    }

    // Post-hoc G7 audit — the one field that can prove the subscription was actually used.
    // Unconditional: there is no opt-out. A non-firstParty provider means billing left the
    // subscription, which this tool never permits.
    const offending = env3.modelUsage.find((m) => m.provider !== "firstParty");
    if (offending) {
      fail(
        "g7",
        `billing left the subscription: model ${offending.model} reported ` +
          `provider="${offending.provider}", expected "firstParty".`,
      );
      return;
    }

    if (env3.result == null) {
      fail("envelope", "claude returned a success envelope with no result text");
      return;
    }

    const usage: ClaudeUsage = {
      ...env3.tokens,
      costUsd: env3.totalCostUsd,
      costIsEstimate: false,
      // From the init event, not modelUsage[*] — see the note on the envelope branch above.
      model: modelName,
      provider: observedProvider(),
      sessionId: env3.sessionId || sessionId,
      numTurns: env3.numTurns,
      durationMs: env3.durationMs || Date.now() - startedAt,
      apiKeySource,
      engine: "claude",
    };
    resolveResult({ text: env3.result, usage });
  });

  return {
    sessionId,
    pid: child.pid,
    result,
    cancel: (reason?: string) => abort("cancel", reason ?? "run cancelled"),
  };
}

/**
 * Run one call to completion.
 *
 * Rejects with a ClaudeRunError carrying whatever usage was observed, so failed and aborted
 * runs are still charged against the budget instead of silently logging $0.00.
 */
export async function runClaude(prompt: string, spec: ClaudeRunSpec): Promise<ClaudeRun> {
  return startClaude(prompt, spec).result;
}

/**
 * Run one call constrained by a JSON Schema and return the parsed value.
 *
 * `--json-schema` makes the CLI enforce the shape, so the strict parse normally succeeds and the
 * tolerant extractor never runs. NOTE: no profile sets `jsonSchema` yet, so this entry point has
 * no callers in-tree — it is the target shape for Step 10, kept because the parse-failure
 * handling below (attach usage to the error, never lose the spend) is the pattern every stage
 * should adopt.
 */
export async function runClaudeSchema<T>(
  prompt: string,
  spec: ClaudeRunSpec & { jsonSchema: object },
): Promise<{ value: T; usage: ClaudeUsage }> {
  const run = await runClaude(prompt, spec);
  try {
    return { value: parseStructured<T>(run.text), usage: run.usage };
  } catch (err) {
    throw new ClaudeRunError(
      `claude returned unparseable JSON despite --json-schema: ${(err as Error).message}`,
      run.usage,
      run.text,
      "parse",
    );
  }
}

/** Strict parse first (the schema path), then the tolerant extractor. */
function parseStructured<T>(text: string): T {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return extractJson<T>(trimmed);
  }
}

/**
 * Tolerant JSON extraction: handles prose around the value and ```json fences.
 *
 * THIS IS THE MECHANISM, not a fallback. `--json-schema` is plumbed all the way through
 * (ClaudeRunSpec → buildArgs) but no profile in src/claude/profiles.ts sets it and nothing calls
 * `runClaudeSchema`, so every paying stage today parses free text with this function. Said
 * plainly here because the previous wording promised a server-side guarantee that does not
 * exist, and the next reader would have trusted it. Wiring a schema onto the qualify and scan
 * tiers is Step 10's job; until then, treat a malformed response as an expected outcome — which
 * is why every caller must attach usage to the resulting error rather than losing the spend.
 */
export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;

  for (const s of [candidate, firstJsonSpan(candidate)]) {
    if (!s) continue;
    try {
      return JSON.parse(s) as T;
    } catch {
      /* keep trying */
    }
  }
  throw new Error(`no parseable JSON in Claude response: ${text.slice(0, 200)}…`);
}

function firstJsonSpan(s: string): string | null {
  const start = s.search(/[[{]/);
  if (start === -1) return null;
  const open = s[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === open) depth++;
    else if (s[i] === close && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}
