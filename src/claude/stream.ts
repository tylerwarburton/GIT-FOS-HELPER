/**
 * Incremental parsing and accounting for `--output-format stream-json`.
 *
 * Why streaming at all: under `--output-format json` the CLI prints one envelope at the very
 * end, so a 15-minute run is completely opaque while it runs AND its cost is lost entirely if
 * it times out — which is exactly when cost matters most. With NDJSON we see the `system/init`
 * event before a single token is spent (that is where the G7 pre-spend gate fires), we see each
 * turn and tool call as it happens (job progress), and we accumulate token usage per assistant
 * message so an aborted run still reports what it spent.
 *
 * Everything here is pure: a line splitter, typed shapes for the events we care about, and
 * arithmetic. No I/O, so it is directly testable — notably the chunk-boundary case, where a
 * JSON object is split across two `data` events and a naive `chunk.split("\n")` corrupts it.
 */

/**
 * Buffers partial lines across stream chunks.
 *
 * A stdout `data` event is a byte window, not a line: one event can carry half an object, and
 * a 200 KB tool result arrives in a dozen pieces. Anything that parses chunks directly will
 * intermittently drop the largest events in a run.
 */
export class NdjsonSplitter {
  private buffer = "";

  /** Feed one decoded chunk; returns the complete lines it terminated (may be empty). */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const parts = this.buffer.split("\n");
    // The final element is whatever came after the last newline: an incomplete line, or "".
    this.buffer = parts.pop() ?? "";
    return parts.map((l) => l.trimEnd()).filter((l) => l.length > 0);
  }

  /** Return any trailing line left unterminated at EOF. */
  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest.length > 0 ? [rest] : [];
  }
}

/** Parse one NDJSON line; returns null for anything that is not a JSON object. */
export function parseNdjsonLine(line: string): Record<string, unknown> | null {
  if (!line.startsWith("{")) return null; // CLI banners, warnings, ANSI noise
  try {
    const v = JSON.parse(line) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The four token counters the API reports. Only the first was read before this rewrite. */
export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/** An empty accumulator; the starting point for per-message usage summation. */
export function zeroTokens(): TokenCounts {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Read a `usage` object (assistant message or terminal envelope) into TokenCounts. */
export function readTokenCounts(raw: unknown): TokenCounts {
  if (!raw || typeof raw !== "object") return zeroTokens();
  const u = raw as Record<string, unknown>;
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    // Cache tokens dominate agentic runs. Ignoring them is why a $4.31 run logged tokens_in=9.
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheCreationTokens: num(u.cache_creation_input_tokens),
  };
}

/** Field-wise sum; how a streaming run accrues usage before the terminal envelope arrives. */
export function addTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
  };
}

/** All four counters added together — what `runs.tokens_in` records for a run. */
export function totalTokens(t: TokenCounts): number {
  return t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheCreationTokens;
}

/** Per-model usage the terminal `result` event reports — the only proof G7 held. */
export interface ModelUsage {
  model: string;
  /** "firstParty" for subscription auth; anything else means billing moved. */
  provider: string;
  costUsd: number;
}

/** The terminal `result` envelope, narrowed to the fields we act on. */
export interface ResultEnvelope {
  subtype: string;
  isError: boolean;
  apiErrorStatus: number | null;
  sessionId: string;
  numTurns: number;
  totalCostUsd: number;
  durationMs: number;
  tokens: TokenCounts;
  modelUsage: ModelUsage[];
  /** The assistant's final text. Absent on error envelopes — never fall back to raw stdout. */
  result: string | null;
}

/** Narrow a parsed `{"type":"result",...}` line. Returns null if it is not one. */
export function readResultEnvelope(ev: Record<string, unknown>): ResultEnvelope | null {
  if (ev.type !== "result") return null;
  const usage = readTokenCounts(ev.usage);
  const modelUsage: ModelUsage[] = [];
  const mu = ev.modelUsage;
  if (mu && typeof mu === "object") {
    for (const [key, value] of Object.entries(mu as Record<string, unknown>)) {
      const v = (value ?? {}) as Record<string, unknown>;
      modelUsage.push({
        model: typeof v.canonicalModel === "string" ? v.canonicalModel : key,
        provider: typeof v.provider === "string" ? v.provider : "unknown",
        costUsd: num(v.costUSD),
      });
    }
  }
  return {
    subtype: typeof ev.subtype === "string" ? ev.subtype : "",
    isError: ev.is_error === true,
    apiErrorStatus: typeof ev.api_error_status === "number" ? ev.api_error_status : null,
    sessionId: typeof ev.session_id === "string" ? ev.session_id : "",
    numTurns: num(ev.num_turns),
    totalCostUsd: num(ev.total_cost_usd),
    durationMs: num(ev.duration_ms),
    tokens: usage,
    modelUsage,
    result: typeof ev.result === "string" ? ev.result : null,
  };
}

/** The `system`/`init` event — carries `apiKeySource`, which the G7 pre-spend gate reads. */
export interface InitEvent {
  sessionId: string;
  /**
   * "none" under subscription auth.
   *
   * NULL means the CLI did not report the field at all, and that distinction is load-bearing:
   * this is the only PRE-spend control in the system, so "absent" must be detectable rather
   * than collapsing into the same empty string a present-but-blank value would produce. The
   * gate treats null as a refusal, not as a pass — see src/claude/index.ts.
   */
  apiKeySource: string | null;
  model: string;
  cwd: string;
}

/**
 * Narrow a parsed `{"type":"system","subtype":"init",...}` line. Returns null otherwise.
 *
 * `apiKeySource` is read under both spellings on purpose. The CLI already mixes conventions in
 * this one event — `session_id` is snake_case while `apiKeySource` is camelCase — so a rename to
 * `api_key_source` in a future version is a realistic single point of silent failure for the
 * pre-spend gate. Accepting both costs one line and removes that failure mode.
 */
export function readInitEvent(ev: Record<string, unknown>): InitEvent | null {
  if (ev.type !== "system" || ev.subtype !== "init") return null;
  const apiKeySource =
    typeof ev.apiKeySource === "string"
      ? ev.apiKeySource
      : typeof ev.api_key_source === "string"
        ? ev.api_key_source
        : null;
  return {
    sessionId: typeof ev.session_id === "string" ? ev.session_id : "",
    apiKeySource,
    model: typeof ev.model === "string" ? ev.model : "",
    cwd: typeof ev.cwd === "string" ? ev.cwd : "",
  };
}

/** A block from an assistant message, flattened to what the progress UI needs. */
export interface AssistantBlock {
  kind: "text" | "tool_use" | "other";
  text: string;
  toolName: string;
  /** Compact, truncated rendering of the tool input — never the whole payload. */
  preview: string;
}

/** Flatten an `{"type":"assistant"}` event's content blocks. */
export function readAssistantBlocks(ev: Record<string, unknown>): AssistantBlock[] {
  const message = ev.message;
  if (!message || typeof message !== "object") return [];
  const content = (message as Record<string, unknown>).content;
  if (!Array.isArray(content)) return [];

  const out: AssistantBlock[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    if (b.type === "text") {
      out.push({ kind: "text", text: typeof b.text === "string" ? b.text : "", toolName: "", preview: "" });
    } else if (b.type === "tool_use") {
      out.push({
        kind: "tool_use",
        text: "",
        toolName: typeof b.name === "string" ? b.name : "tool",
        preview: previewToolInput(b.input),
      });
    } else {
      out.push({ kind: "other", text: "", toolName: "", preview: "" });
    }
  }
  return out;
}

/** Usage attached to an assistant message, if the CLI reported any. */
export function readAssistantUsage(ev: Record<string, unknown>): TokenCounts | null {
  const message = ev.message;
  if (!message || typeof message !== "object") return null;
  const usage = (message as Record<string, unknown>).usage;
  if (!usage || typeof usage !== "object") return null;
  return readTokenCounts(usage);
}

const PREVIEW_LIMIT = 120;

/** One short line describing a tool call, safe to write into a log or the job dock. */
export function previewToolInput(input: unknown): string {
  if (input == null) return "";
  let s: string;
  if (typeof input === "string") s = input;
  else {
    const o = input as Record<string, unknown>;
    // Favour the fields that actually identify the action being taken.
    const salient = o.command ?? o.file_path ?? o.path ?? o.pattern ?? o.query;
    s = typeof salient === "string" ? salient : safeStringify(o);
  }
  s = s.replace(/\s+/g, " ").trim();
  return s.length > PREVIEW_LIMIT ? `${s.slice(0, PREVIEW_LIMIT - 1)}…` : s;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

/**
 * USD per million tokens. SAFETY HEURISTIC ONLY.
 *
 * This table exists for one purpose: to abort a runaway call in-process when the accumulated
 * usage crosses the ceiling, WITHOUT waiting for a terminal envelope that may never arrive.
 * `--max-budget-usd` is the primary control, but under first-party subscription auth
 * `total_cost_usd` is an estimated equivalent and the flag may behave advisorily — so the tool
 * must be able to stop itself.
 *
 * The number persisted as a run's cost is always `total_cost_usd` from the CLI, never this.
 * An unknown model is priced ABOVE the most expensive tier so the guard fires EARLIER, not later.
 */
const PRICE_PER_MTOK: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  haiku: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  opus: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

/**
 * Price for a model this table does not name. Deliberately NOT an alias of `opus`: opus is not
 * the most expensive published tier (the $10/$50-per-MTok families are twice its rate), so
 * aliasing it made the "biased high" guarantee false for exactly the models we cannot identify.
 * cacheWrite assumes the 1-hour TTL multiplier (2x) rather than the 5-minute one (1.25x), for
 * the same reason: the fallback must never under-estimate.
 */
const FALLBACK_PRICE = { input: 10, output: 50, cacheRead: 1, cacheWrite: 20 };

/** Map a model alias or full id onto a price row; unknown ⇒ the most expensive row. */
function priceFor(model: string): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  const m = model.toLowerCase();
  if (m.includes("haiku")) return PRICE_PER_MTOK.haiku;
  if (m.includes("sonnet")) return PRICE_PER_MTOK.sonnet;
  if (m.includes("opus")) return PRICE_PER_MTOK.opus;
  return FALLBACK_PRICE;
}

/**
 * Estimate spend from accumulated token counts. Used exclusively for the in-process budget
 * abort; see the note on PRICE_PER_MTOK. Deliberately biased high.
 */
export function estimateCostUsd(tokens: TokenCounts, model: string): number {
  const p = priceFor(model);
  return (
    (tokens.inputTokens * p.input +
      tokens.outputTokens * p.output +
      tokens.cacheReadTokens * p.cacheRead +
      tokens.cacheCreationTokens * p.cacheWrite) /
    1_000_000
  );
}
