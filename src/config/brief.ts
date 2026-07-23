/** Loading + validation of the operator's "brief" — the search & policy config. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { ContributionType } from "../types.js";
import { CONTRIBUTION_TYPES } from "../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");

export interface Brief {
  targetLanguages: string[];
  targetDomains: string[];
  minStars: number;
  maxStars: number;
  requireActiveWithinDays: number;
  requireContributingGuide: boolean;
  excludeIfForbidsAi: boolean;
  contributionTypesEnabled: ContributionType[];
  maxOpenPrsPerRepo: number;
  maxReposPerRun: number;
  blacklist: string[];
  /** Resolved GitHub token (indirection like "env:GITHUB_TOKEN" is expanded on load). */
  githubToken: string | null;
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

  const types = (b.contributionTypesEnabled ?? []) as ContributionType[];
  for (const t of types) {
    if (!CONTRIBUTION_TYPES.includes(t)) fail(`unknown contribution type "${t}".`);
  }
  if (types.length === 0) fail("contributionTypesEnabled must list at least one type.");

  const minStars = Number(b.minStars ?? 0);
  const maxStars = Number(b.maxStars ?? Number.MAX_SAFE_INTEGER);
  if (minStars > maxStars) fail("minStars cannot exceed maxStars.");

  return {
    targetLanguages: (b.targetLanguages as string[]) ?? [],
    targetDomains: (b.targetDomains as string[]) ?? [],
    minStars,
    maxStars,
    requireActiveWithinDays: Number(b.requireActiveWithinDays ?? 30),
    requireContributingGuide: Boolean(b.requireContributingGuide ?? true),
    excludeIfForbidsAi: Boolean(b.excludeIfForbidsAi ?? true),
    contributionTypesEnabled: types,
    maxOpenPrsPerRepo: Number(b.maxOpenPrsPerRepo ?? 1),
    maxReposPerRun: Number(b.maxReposPerRun ?? 10),
    blacklist: (b.blacklist as string[]) ?? [],
    githubToken: resolveSecret(b.githubToken),
  };
}
