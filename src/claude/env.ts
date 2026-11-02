/**
 * Child-environment construction — the first line of defence for G7 ("never fall back to a
 * metered API key").
 *
 * The `claude` CLI resolves auth in precedence order, and an inherited `ANTHROPIC_API_KEY`
 * BEATS the claude.ai subscription login. So a single stray variable in the operator's shell
 * silently moves every run in this tool onto metered billing, with no error and no trace.
 * Passing `process.env` straight through to `spawn` (which is Node's default) is therefore a
 * live billing hazard, not a hypothetical one.
 *
 * The fix is to BUILD the child environment rather than inherit it: copy the parent env
 * entry by entry, dropping anything that could redirect auth or provider, and report the
 * NAMES of everything dropped so the operator can see it in the job log. Values are never
 * read, logged, or returned — only names.
 *
 * We copy-and-filter rather than allowlist deliberately. `claude` needs a large, undocumented
 * slice of the ambient environment to find its own config and keychain (PATH, HOME/USERPROFILE,
 * APPDATA, LOCALAPPDATA, SystemRoot, TEMP, ...). A strict allowlist would break subscription
 * auth — which is exactly the failure mode G7 exists to prevent.
 */

/** Exact variable names that are always stripped (case-insensitive). */
export const BANNED_ENV_EXACT: readonly string[] = [
  // Third-party provider switches — these move billing off the subscription entirely.
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  // Set by an enclosing Claude Code session. CLAUDECODE has no underscore after CLAUDE, so
  // it does NOT match the CLAUDE_CODE_ prefix rule below — it must be listed explicitly.
  "CLAUDECODE",
  "CLAUDE_PID",
];

/** Name prefixes that are always stripped (case-insensitive). */
export const BANNED_ENV_PREFIXES: readonly string[] = [
  // ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, ANTHROPIC_MODEL, federation
  // vars — all of them either authenticate as someone else or point at a different endpoint.
  "ANTHROPIC_",
  // CLAUDE_CODE_USE_*, CLAUDE_CODE_ENTRYPOINT, CLAUDE_CODE_SIMPLE, ...
  "CLAUDE_CODE_",
];

/**
 * Variables that are FORWARDED but change which credentials a run authenticates with.
 *
 * CLAUDE_CONFIG_DIR is the notable one: it matches neither ban rule (no underscore after CLAUDE,
 * so it misses the CLAUDE_CODE_ prefix the same way CLAUDECODE does) and it redirects where the
 * CLI looks for its config and OAuth credentials. Stripping it would be the WRONG default —
 * an operator who has legitimately relocated their config would lose subscription auth, which
 * is precisely the failure G7 exists to prevent. So it is forwarded deliberately, and reported,
 * so "this run authenticated as a different account" is never invisible. The settings-file
 * `apiKeyHelper` path it could otherwise open is separately closed by `--setting-sources ""`,
 * which every profile sets.
 */
export const NOTABLE_ENV_NAMES: readonly string[] = ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"];

export interface ChildEnv {
  /** The environment to hand to `spawn`. */
  env: NodeJS.ProcessEnv;
  /** Names (never values) of variables removed from the parent environment. */
  stripped: string[];
  /**
   * Names (never values) of variables that were FORWARDED but affect which credentials the
   * child authenticates with. Reported, not removed — see NOTABLE_ENV_NAMES.
   */
  forwardedNotable: string[];
}

/** True when `name` must not be forwarded to a `claude` child process. */
export function isBannedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (BANNED_ENV_EXACT.some((b) => b === upper)) return true;
  return BANNED_ENV_PREFIXES.some((p) => upper.startsWith(p));
}

/**
 * Build the environment for a `claude` child process.
 *
 * @param overrides Extra variables to set on the child (an `undefined` value deletes the key).
 *                  Overrides are subject to the same ban list as inherited variables.
 * @param source    Environment to derive from; defaults to `process.env`. Injectable for tests.
 */
export function buildChildEnv(
  overrides: Record<string, string | undefined> = {},
  source: NodeJS.ProcessEnv = process.env,
): ChildEnv {
  const env: NodeJS.ProcessEnv = {};
  const stripped: string[] = [];
  const forwardedNotable: string[] = [];

  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isBannedEnvName(name)) {
      stripped.push(name);
      continue;
    }
    if (NOTABLE_ENV_NAMES.some((n) => n === name.toUpperCase())) forwardedNotable.push(name);
    env[name] = value;
  }

  for (const [name, value] of Object.entries(overrides)) {
    if (isBannedEnvName(name)) {
      // A caller trying to set a banned var is a bug, not a policy exception.
      throw new Error(
        `refusing to set ${name} on a claude child process: it can redirect billing off the ` +
          `subscription (G7). Remove the override.`,
      );
    }
    if (value === undefined) delete env[name];
    else env[name] = value;
  }

  return { env, stripped: stripped.sort(), forwardedNotable: forwardedNotable.sort() };
}

/**
 * Render the one-line G7 environment report, or null when there is nothing to say.
 *
 * Split out from `warnStripped` so the same sentence can go to the job log and the operator
 * console instead of only to a stdout nobody is reading — a `--background` worker is spawned
 * with `stdio: "ignore"`, so a console.warn there is written to nowhere.
 */
export function describeEnvScrub(env: Pick<ChildEnv, "stripped" | "forwardedNotable">): string | null {
  const parts: string[] = [];
  if (env.stripped.length > 0) {
    parts.push(
      `stripped ${env.stripped.length} auth/provider env var(s) from the child environment: ` +
        `${env.stripped.join(", ")}`,
    );
  }
  if (env.forwardedNotable.length > 0) {
    parts.push(
      `forwarded ${env.forwardedNotable.join(", ")} (affects which credentials are used)`,
    );
  }
  if (parts.length === 0) return null;
  return `[claude] G7: ${parts.join("; ")} (names only; values never read).`;
}

/**
 * Emit a loud, one-line warning naming the stripped variables. Values are never printed.
 * Retained for bare-script use; inside a job the same text is routed through the event channel.
 */
export function warnStripped(
  env: Pick<ChildEnv, "stripped" | "forwardedNotable">,
  log: (msg: string) => void = console.warn,
): void {
  const msg = describeEnvScrub(env);
  if (msg) log(msg);
}
