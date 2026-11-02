/** Loading + validation of the operator's "brief" — the search & policy config. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { ContributionType, PipelineStage } from "../types.js";
import { CONTRIBUTION_TYPES } from "../types.js";
import { TIERS, type ClaudeProfile, type Tier } from "../claude/profiles.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const warnedBriefDrift = new Set<string>();

/** Supported local model CLIs. Claude remains the compatibility default. */
export type ModelEngine = "claude" | "codex";
const PIPELINE_STAGES: readonly PipelineStage[] = [
  "discover",
  "qualify",
  "scan",
  "analyze",
  "generate",
  "validate",
  "review",
  "submit",
  "track",
];

export interface Brief {
  targetLanguages: string[];
  targetDomains: string[];
  minStars: number;
  maxStars: number;
  requireActiveWithinDays: number;
  requireContributingGuide: boolean;
  excludeIfForbidsAi: boolean;
  contributionTypesEnabled: ContributionType[];
  /**
   * Open (live, non-merged) pull requests this tool may have on one repo at a time.
   *
   * `0` means ZERO — submissions are disabled. `null` means unlimited. That reading used to be
   * inverted: `0` was treated as "unlimited", so an operator setting it to stop the tool opening
   * PRs got unbounded PRs instead. This is the single guard between the tool and spamming a
   * maintainer at volume, so its off switch must not be its unlock.
   */
  maxOpenPrsPerRepo: number | null;
  maxReposPerRun: number;
  /** Free GitHub candidates enriched before the shortlist model call. */
  scanPoolSize: number;
  /** Search results requested per language/star-band page. */
  perLanguageDepth: number;
  /** Advisory gap before another repo-wide deep analysis. */
  reanalyzeCooldownDays: number;
  /** Most opportunities the analyze stage may persist per repo (bounds slop + cost). */
  maxOpportunitiesPerRepo: number;
  /**
   * Largest repo (in MB, from GitHub's declared size) the Tier-0 clone will pull. null = no cap.
   *
   * Tier 0 is $0.00 in tokens but a full `git clone --filter=blob:none` per repo in DISK and wall
   * clock, with no size limit before this. A 24-repo sweep front-loads gigabytes and up to hours
   * of cloning before a token is spent. A repo over the cap is refused with a digest note and NOT
   * persisted, so it cannot poison the short circuit — it simply is not assessed until raised.
   */
  maxCloneMb: number | null;
  /**
   * Hard cap on cumulative spend (USD) across all runs. Depth stages refuse to start once
   * total logged cost reaches this. null = no cap.
   */
  maxSpendTotalUsd: number | null;
  blacklist: string[];
  /** Resolved GitHub token (indirection like "env:GITHUB_TOKEN" is expanded on load). */
  githubToken: string | null;

  // --- keys consumed by the generate/submit/review stages -------------------
  //
  // These were previously read straight off `config/brief.json` by three different modules
  // (a structural cast in src/generate, another in src/submit, a raw readFileSync in
  // src/server/local.ts) because `loadBrief` built its result key-by-key and silently DROPPED
  // anything it did not name. The effect was a config file whose documented keys did nothing.
  // Declaring them here makes `loadBrief` the single authority; the consumers read the same
  // property names off the same object, so nothing downstream changes.

  /**
   * Identity for commits the tool authors. Absent => a visibly synthetic
   * `git-fos-helper <git-fos-helper@localhost>`, which `gfh submit --live` REFUSES.
   * The operator's ambient global git identity is deliberately never borrowed.
   */
  gitAuthor: { name: string; email: string } | null;
  /** Append a DCO `Signed-off-by:` trailer to generated commits. Defaults true. */
  dcoSignoff: boolean;
  /**
   * Default for `gfh submit`. Only ever *keeps* the rehearsal default: an explicit per-call
   * value always wins, so `submit` with no flags can never go live whatever this says.
   */
  dryRunSubmit: boolean;
  /**
   * PR-body AI disclosure. `false` removes it, a string replaces the default sentence,
   * absent keeps the default. Never overwrites operator-written body text.
   */
  aiDisclosure: string | false | null;
  /** Editor to open a worktree in, e.g. "code -n". `GFH_EDITOR` and `VISUAL` override it. */
  editorCommand: string | null;

  /**
   * The four spend layers. `BudgetEngine` has always modelled all of them; only this config
   * plumbing was missing, which left `maxSpendTotalUsd` as the sole brake on a runaway loop —
   * a $25 lifetime cap with generate priced at $1.50 a call and no daily or per-stage ceiling.
   *
   * `totalUsd` here wins over the legacy top-level `maxSpendTotalUsd` when both are present.
   */
  budgets: {
    totalUsd: number | null;
    dailyUsd: number | null;
    perStageUsd: Record<string, number>;
    perCallUsd: Record<string, number>;
  };
  /** Jobs the registry will run at once across all repos. Same-repo work still serializes. */
  maxConcurrentJobs: number;

  /** Local model CLI used by every live stage. Stub mode never launches either engine. */
  modelEngine: ModelEngine;

  // --- the Claude process layer's configuration surface ----------------------
  //
  // `ClaudeRunSpec` has accepted `profile` and `binPath` since the process layer was written, but
  // nothing populated them: the brief loader was outside that step's file ownership, so they
  // existed only as parameters nobody passed. Declaring them here is what turns them into
  // configuration.
  //
  // There is deliberately NO switch for subscription-vs-API-key auth. This tool bills to the
  // claude.ai subscription only; the guarantee is enforced unconditionally in src/claude/index.ts
  // and is not a configurable policy.

  /**
   * Per-tier model override, e.g. `{ "qualify": "haiku", "deep": "sonnet" }`.
   *
   * The defaults in `src/claude/profiles.ts` are pinned on measured cost, and PLAN §6.7 records
   * that haiku's judgment quality on a digest is still unvalidated — this key is how an operator
   * A/Bs that without editing source. Keys are validated against {@link TIERS}, so a typo like
   * `"generateer"` fails loudly at load instead of silently doing nothing.
   */
  models: Partial<Record<Tier, string>>;
  /** Optional Codex model overrides. An absent tier uses the Codex CLI's current default. */
  codexModels: Partial<Record<Tier, string>>;
  /**
   * Explicit path to the `claude` executable. Falls back to `$CLAUDE_BIN`, then a PATH probe.
   *
   * Needed on machines where `npm i -g @anthropic-ai/claude-code` installed a `.cmd` shim under a
   * directory that is not on the PATH the tool inherits.
   */
  claudeBinPath: string | null;
  /** Explicit Codex executable; falls back to `$CODEX_BIN`, then PATH. */
  codexBinPath: string | null;
}

export const DEFAULT_BRIEF_PATH = resolve(REPO_ROOT, "config", "brief.json");

/** Expand an "env:NAME" indirection to its environment value; pass literals through. */
function resolveSecret(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.startsWith("env:")) return process.env[value.slice(4)] ?? null;
  return value;
}

function fail(msg: string): never {
  throw new Error(`Invalid brief: ${msg}`);
}

/**
 * Validate the optional `gitAuthor` object.
 *
 * Both halves are required together: a name without an email (or vice versa) cannot produce a
 * usable commit author, and half-configuring it would silently fall back to the synthetic
 * identity — the exact "looked configured, wasn't" failure this whole block exists to remove.
 */
function readGitAuthor(raw: unknown): { name: string; email: string } | null {
  if (raw == null) return null;
  if (typeof raw !== "object") fail('gitAuthor must be an object like { "name": …, "email": … }.');
  const a = raw as Record<string, unknown>;
  const name = typeof a.name === "string" ? a.name.trim() : "";
  const email = typeof a.email === "string" ? a.email.trim() : "";
  if (!name || !email) fail("gitAuthor needs both a non-empty name and a non-empty email.");
  if (!email.includes("@")) fail(`gitAuthor.email "${email}" is not an email address.`);
  return { name, email };
}

/** Coerce a key that is meaningful as a boolean OR a string (`aiDisclosure`). */
function readDisclosure(raw: unknown): string | false | null {
  if (raw == null) return null;
  if (raw === false) return false;
  if (raw === true) return null; // symmetric with `false`: "keep the default sentence"
  if (typeof raw === "string") return raw;
  fail("aiDisclosure must be a string (replacement text), true (default), or false (omit it).");
}

/** Coerce an optional boolean, keeping `fallback` when the key is absent. */
function readBool(raw: unknown, fallback: boolean, key: string): boolean {
  if (raw == null) return fallback;
  if (typeof raw !== "boolean") fail(`${key} must be true or false.`);
  return raw;
}

/** A non-negative money amount, or null for "no cap at this layer". */
function readMoney(raw: unknown, key: string): number | null {
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) fail(`${key} must be a non-negative number or null.`);
  return n;
}

/** A `{ name: usd }` map for the per-stage / per-call budget layers. */
function readMoneyMap(raw: unknown, key: string, allowed?: readonly string[]): Record<string, number> {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) fail(`${key} must be an object of name → USD.`);
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (name.startsWith("$")) continue; // $comment keys
    if (allowed && !allowed.includes(name)) {
      fail(`${key}.${name} is unknown. Valid keys: ${allowed.join(", ")}.`);
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) fail(`${key}.${name} must be a non-negative number.`);
    out[name] = n;
  }
  return out;
}

/**
 * A `{ tier: modelAlias }` map, with every key checked against the real tier list.
 *
 * An unknown key is an error rather than a warning on purpose. The failure mode it prevents is the
 * one this whole file exists to prevent: config that *looks* applied, is silently ignored, and is
 * only discovered by wondering why a run cost what it cost.
 */
function readModelMap(raw: unknown, key = "models"): Partial<Record<Tier, string>> {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) fail(`${key} must be an object of tier to model.`);
  const out: Partial<Record<Tier, string>> = {};
  for (const [tier, value] of Object.entries(raw as Record<string, unknown>)) {
    if (tier.startsWith("$")) continue; // $comment keys
    if (!TIERS.includes(tier as Tier)) {
      fail(`${key}."${tier}" is not a tier. Valid tiers: ${TIERS.join(", ")}.`);
    }
    if (typeof value !== "string" || !value.trim()) {
      fail(`${key}.${tier} must be a non-empty model alias or id.`);
    }
    out[tier as Tier] = value.trim();
  }
  return out;
}

/**
 * The open-PR cap. `null` = unlimited, `0` = submissions disabled, otherwise a positive integer.
 * Negative numbers are rejected rather than quietly reinterpreted, and the error names the
 * `null` form so "I wanted no limit" has an unambiguous spelling.
 */
function readOpenPrCap(raw: unknown): number | null {
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    fail("maxOpenPrsPerRepo must be a non-negative integer (0 disables submissions) or null (unlimited).");
  }
  return n;
}

/** `null`/absent ⇒ no cap; otherwise a positive number of megabytes. */
function readCloneCap(raw: unknown): number | null {
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    fail("maxCloneMb must be a positive number of megabytes, or null for no cap.");
  }
  return n;
}

function readStringArray(raw: unknown, key: string): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.some((value) => typeof value !== "string" || !value.trim())) {
    fail(`${key} must be an array of non-empty strings.`);
  }
  return raw.map((value) => (value as string).trim());
}

function readPositiveInteger(raw: unknown, fallback: number, key: string): number {
  const value = Number(raw ?? fallback);
  if (!Number.isInteger(value) || value < 1) fail(`${key} must be a positive integer.`);
  return value;
}

function readNonNegativeNumber(raw: unknown, fallback: number, key: string): number {
  const value = Number(raw ?? fallback);
  if (!Number.isFinite(value) || value < 0) fail(`${key} must be a non-negative number.`);
  return value;
}

/**
 * Warn about keys the example documents but the operator's brief omits.
 *
 * This is the drift that left the live config uncapped and unable to complete a submit: a key
 * gains meaning in the example, nothing tells the operator, and the first symptom is a stage
 * failing at its last gate. Best-effort by design — a missing or unreadable example is not a
 * reason to refuse to start.
 */
function warnMissingKeys(
  brief: Record<string, unknown>,
  examplePath: string,
  log: (msg: string) => void,
): void {
  let example: Record<string, unknown>;
  try {
    example = JSON.parse(readFileSync(examplePath, "utf8")) as Record<string, unknown>;
  } catch {
    return;
  }
  const missing = Object.keys(example).filter(
    (k) => !k.startsWith("$") && !Object.prototype.hasOwnProperty.call(brief, k),
  );
  if (missing.length === 0) return;
  const warningKey = `${examplePath}:${missing.join(",")}`;
  if (warnedBriefDrift.has(warningKey)) return;
  warnedBriefDrift.add(warningKey);
  log(
    `[brief] ${missing.length} documented key(s) are missing from your brief and are running on ` +
      `defaults: ${missing.join(", ")}. See config/brief.example.json.`,
  );
}

/** Path to the shipped example, used for the drift warning above. */
export const EXAMPLE_BRIEF_PATH = resolve(REPO_ROOT, "config", "brief.example.json");

/**
 * Read, validate and normalise the operator's brief.
 *
 * Every key the tool consumes is named here — `loadBrief` builds its result explicitly, so a key
 * this function does not read is a key that does nothing, whatever the example file says. That is
 * why the drift warning exists.
 */
export function loadBrief(path: string = DEFAULT_BRIEF_PATH): Brief {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      fail(`no brief found at ${path}. Copy config/brief.example.json to config/brief.json.`);
    }
    fail(`could not read ${path}: ${(err as Error).message}`);
  }

  const b = raw as Record<string, unknown>;

  const modelEngine = b.modelEngine ?? "claude";
  if (modelEngine !== "claude" && modelEngine !== "codex") {
    fail('modelEngine must be either "claude" or "codex".');
  }

  if (!Array.isArray(b.contributionTypesEnabled)) {
    fail("contributionTypesEnabled must be an array of contribution type names.");
  }
  const types = b.contributionTypesEnabled as ContributionType[];
  for (const t of types) {
    if (!CONTRIBUTION_TYPES.includes(t)) fail(`unknown contribution type "${t}".`);
  }
  if (types.length === 0) fail("contributionTypesEnabled must list at least one type.");

  const minStars = Number(b.minStars ?? 0);
  const maxStars = Number(b.maxStars ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isFinite(minStars) || minStars < 0) fail("minStars must be a non-negative number.");
  if (!Number.isFinite(maxStars) || maxStars < 0) fail("maxStars must be a non-negative number.");
  if (minStars > maxStars) fail("minStars cannot exceed maxStars.");

  const maxSpendRaw = b.maxSpendTotalUsd;
  const maxSpendTotalUsd =
    maxSpendRaw == null ? null : Number(maxSpendRaw);
  if (maxSpendTotalUsd != null && (!Number.isFinite(maxSpendTotalUsd) || maxSpendTotalUsd < 0)) {
    fail("maxSpendTotalUsd must be a non-negative number or null.");
  }

  warnMissingKeys(b, EXAMPLE_BRIEF_PATH, console.warn);

  const budgetsRaw = (b.budgets ?? {}) as Record<string, unknown>;
  const maxConcurrentJobs = Number(b.maxConcurrentJobs ?? 3);
  if (!Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs < 1) {
    fail("maxConcurrentJobs must be a positive integer.");
  }

  return {
    targetLanguages: readStringArray(b.targetLanguages, "targetLanguages"),
    targetDomains: readStringArray(b.targetDomains, "targetDomains"),
    minStars,
    maxStars,
    requireActiveWithinDays: readNonNegativeNumber(
      b.requireActiveWithinDays,
      30,
      "requireActiveWithinDays",
    ),
    requireContributingGuide: readBool(b.requireContributingGuide, true, "requireContributingGuide"),
    excludeIfForbidsAi: readBool(b.excludeIfForbidsAi, true, "excludeIfForbidsAi"),
    contributionTypesEnabled: types,
    maxOpenPrsPerRepo: readOpenPrCap(b.maxOpenPrsPerRepo ?? 1),
    maxReposPerRun: readPositiveInteger(b.maxReposPerRun, 10, "maxReposPerRun"),
    scanPoolSize: readPositiveInteger(b.scanPoolSize, 24, "scanPoolSize"),
    perLanguageDepth: readPositiveInteger(b.perLanguageDepth, 25, "perLanguageDepth"),
    reanalyzeCooldownDays: readNonNegativeNumber(
      b.reanalyzeCooldownDays,
      14,
      "reanalyzeCooldownDays",
    ),
    maxOpportunitiesPerRepo: readPositiveInteger(
      b.maxOpportunitiesPerRepo,
      5,
      "maxOpportunitiesPerRepo",
    ),
    maxCloneMb: readCloneCap(b.maxCloneMb),
    maxSpendTotalUsd,
    blacklist: readStringArray(b.blacklist, "blacklist"),
    githubToken: resolveSecret(b.githubToken),
    gitAuthor: readGitAuthor(b.gitAuthor),
    dcoSignoff: readBool(b.dcoSignoff, true, "dcoSignoff"),
    dryRunSubmit: readBool(b.dryRunSubmit, true, "dryRunSubmit"),
    aiDisclosure: readDisclosure(b.aiDisclosure),
    editorCommand: typeof b.editorCommand === "string" && b.editorCommand.trim()
      ? b.editorCommand.trim()
      : null,
    budgets: {
      totalUsd: readMoney(budgetsRaw.totalUsd, "budgets.totalUsd") ?? maxSpendTotalUsd,
      dailyUsd: readMoney(budgetsRaw.dailyUsd, "budgets.dailyUsd"),
      perStageUsd: readMoneyMap(budgetsRaw.perStageUsd, "budgets.perStageUsd", PIPELINE_STAGES),
      perCallUsd: readMoneyMap(budgetsRaw.perCallUsd, "budgets.perCallUsd", TIERS),
    },
    maxConcurrentJobs,
    modelEngine,
    models: readModelMap(b.models, "models"),
    codexModels: readModelMap(b.codexModels, "codexModels"),
    claudeBinPath:
      typeof b.claudeBinPath === "string" && b.claudeBinPath.trim() ? b.claudeBinPath.trim() : null,
    codexBinPath:
      typeof b.codexBinPath === "string" && b.codexBinPath.trim() ? b.codexBinPath.trim() : null,
  };
}

// ---------------------------------------------------------------------------
// Brief → Claude process layer
// ---------------------------------------------------------------------------

/**
 * The subset of a `ClaudeRunSpec` that comes from configuration rather than from the stage.
 *
 * Structurally assignable into `ClaudeRunSpec`, so a stage spreads it and then adds its own
 * `cwd`/`addDirs`/`onEvent`:
 *
 * ```ts
 * const run = await runStageClaude(prompt, {
 *   tier: "deep", ...claudeSpecDefaults(brief, "deep"), cwd, addDirs: [cwd],
 * }, ctx);
 * ```
 *
 * Budgets deliberately do NOT appear here: `BudgetEngine.ceilingFor(tier)` already folds
 * `budgets.perCallUsd` together with the remaining total, daily and per-stage headroom, and having
 * two paths compute a ceiling is how they end up disagreeing.
 */
export interface ClaudeSpecDefaults {
  /** Profile overrides — currently only the model, which is all `brief.models` expresses. */
  profile?: Partial<ClaudeProfile>;
  /** `brief.claudeBinPath`; absent means `$CLAUDE_BIN` then a PATH probe. */
  binPath?: string;
  /** Engine dispatcher consumed by `runStageClaude` (legacy name retained for compatibility). */
  engine: ModelEngine;
  /** Codex executable path, kept separate so Claude configuration remains untouched. */
  codexBinPath?: string;
}

/**
 * Translate the brief's Claude keys into per-call spec fields for one tier.
 *
 * @param brief the loaded brief
 * @param tier the invocation tier the caller is about to run
 */
export function claudeSpecDefaults(brief: Brief, tier: Tier): ClaudeSpecDefaults {
  const model = brief.modelEngine === "codex" ? brief.codexModels[tier] : brief.models[tier];
  return {
    engine: brief.modelEngine,
    // Empty means "use the authenticated Codex CLI's current default".
    ...(model ? { profile: { model } } : brief.modelEngine === "codex" ? { profile: { model: "" } } : {}),
    ...(brief.modelEngine === "claude" && brief.claudeBinPath ? { binPath: brief.claudeBinPath } : {}),
    ...(brief.modelEngine === "codex" && brief.codexBinPath ? { codexBinPath: brief.codexBinPath } : {}),
  };
}
