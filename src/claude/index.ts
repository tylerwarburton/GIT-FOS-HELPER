/**
 * Thin wrapper around the `claude` CLI for headless (depth) calls.
 *
 * All Claude invocations funnel through here so cost/token accounting and error handling
 * live in one place. `runJson` asks Claude for a JSON result and extracts the first JSON
 * value it can find in the response.
 */

import { spawn } from "node:child_process";

export interface ClaudeResult {
  /** Raw assistant text. */
  text: string;
  /** Parsed usage if the CLI reported it (best-effort). */
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
}

export interface ClaudeRunOptions {
  /** Working directory — set this to a cloned repo for analyze/generate. */
  cwd?: string;
  /** Extra CLI flags (e.g. ["--model", "claude-opus-4-8"]). */
  extraArgs?: string[];
  /** Hard timeout in ms. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Invoke `claude -p <prompt> --output-format json`. Returns the assistant text plus any
 * usage the CLI surfaced. Rejects on non-zero exit or timeout.
 */
export async function runClaude(
  prompt: string,
  opts: ClaudeRunOptions = {},
): Promise<ClaudeResult> {
  const args = ["-p", prompt, "--output-format", "json", ...(opts.extraArgs ?? [])];

  return new Promise<ClaudeResult>((resolvePromise, reject) => {
    // No shell: the prompt is passed as a single argv entry, so shell metacharacters in it
    // are never interpreted. claude resolves as claude.exe on PATH.
    const child = spawn("claude", args, { cwd: opts.cwd });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`claude timed out after ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`));
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`claude exited ${code}: ${stderr.trim() || stdout.trim()}`));
        return;
      }
      resolvePromise(parseCliEnvelope(stdout));
    });
  });
}

/** The CLI's --output-format json envelope wraps the assistant text + usage metadata. */
function parseCliEnvelope(stdout: string): ClaudeResult {
  try {
    const env = JSON.parse(stdout) as {
      result?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      total_cost_usd?: number;
    };
    return {
      text: env.result ?? stdout,
      usage: {
        inputTokens: env.usage?.input_tokens,
        outputTokens: env.usage?.output_tokens,
        costUsd: env.total_cost_usd,
      },
    };
  } catch {
    // Fallback: CLI printed plain text (older versions / streaming).
    return { text: stdout };
  }
}

/**
 * Run Claude and parse a JSON value out of its answer. Tolerates prose around the JSON and
 * ```json fences.
 */
export async function runClaudeJson<T>(
  prompt: string,
  opts: ClaudeRunOptions = {},
): Promise<{ value: T; result: ClaudeResult }> {
  const result = await runClaude(prompt, opts);
  const value = extractJson<T>(result.text);
  return { value, result };
}

export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;

  // Try whole candidate first, then the first {...} / [...] span.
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
