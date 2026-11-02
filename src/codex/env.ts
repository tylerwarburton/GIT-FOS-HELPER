/**
 * Environment isolation for Codex subscription runs.
 *
 * The app intentionally reuses the CLI's saved ChatGPT authentication. API keys and endpoint
 * overrides are stripped so an unrelated shell variable cannot silently move a run to metered or
 * third-party billing. `CODEX_HOME` is retained because it is where the CLI finds saved auth.
 */

export const BANNED_CODEX_ENV: readonly string[] = [
  "CODEX_API_KEY",
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "AZURE_OPENAI_ENDPOINT",
];

export interface CodexChildEnv {
  env: NodeJS.ProcessEnv;
  stripped: string[];
  forwardedNotable: string[];
}

/** True when a variable can redirect a Codex run away from saved ChatGPT authentication. */
export function isBannedCodexEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return BANNED_CODEX_ENV.includes(upper) || upper.startsWith("OPENAI_API_KEY_");
}

/** Build a copy of the parent environment with metered-auth variables removed. */
export function buildCodexChildEnv(
  overrides: Record<string, string | undefined> = {},
  source: NodeJS.ProcessEnv = process.env,
): CodexChildEnv {
  const env: NodeJS.ProcessEnv = {};
  const stripped: string[] = [];
  const forwardedNotable: string[] = [];
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isBannedCodexEnvName(name)) stripped.push(name);
    else {
      env[name] = value;
      if (["CODEX_HOME", "XDG_CONFIG_HOME"].includes(name.toUpperCase())) forwardedNotable.push(name);
    }
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (isBannedCodexEnvName(name)) {
      throw new Error(`refusing to set ${name} on a Codex child: subscription mode does not accept API-key overrides`);
    }
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return { env, stripped: stripped.sort(), forwardedNotable: forwardedNotable.sort() };
}

/** Render the names-only auth isolation report for the durable job log. */
export function describeCodexEnvScrub(result: CodexChildEnv): string | null {
  const parts: string[] = [];
  if (result.stripped.length) parts.push(`stripped ${result.stripped.join(", ")}`);
  if (result.forwardedNotable.length) parts.push(`forwarded ${result.forwardedNotable.join(", ")}`);
  return parts.length
    ? `[codex] subscription auth isolation: ${parts.join("; ")} (names only; values never read).`
    : null;
}
