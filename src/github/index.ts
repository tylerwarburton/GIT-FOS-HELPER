/**
 * GitHub data source for the research stage — deterministic discovery via `gh api`.
 *
 * Discovery is code, not a Claude freeform search: it pulls real candidate repos matching
 * the brief and gathers cheap health signals (community profile, CI presence, CONTRIBUTING
 * excerpt). Claude then does the *judgment* (qualify) over these concrete facts, so it can
 * never invent a repo that doesn't exist.
 *
 * All calls funnel through `gh api`, reusing the operator's existing `gh` auth.
 */

import { spawn } from "node:child_process";
import type { Brief } from "../config/brief.js";
import type { RepoCandidate, RepoHealth } from "../types.js";

/** A discovered candidate plus a CONTRIBUTING excerpt for policy/quality judgment. */
export interface DiscoveredCandidate {
  candidate: RepoCandidate;
  contributingExcerpt?: string;
}

/** Run `gh api …` and return parsed JSON, or null on any error (404, rate limit, etc.). */
async function ghApi<T>(args: string[]): Promise<T | null> {
  return new Promise((resolvePromise) => {
    // No shell: query strings contain `>` and `..` that a Windows cmd.exe shell would
    // mangle (e.g. `pushed:>date` becomes a redirect). gh resolves as gh.exe on PATH.
    const child = spawn("gh", ["api", ...args]);
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("error", () => resolvePromise(null));
    child.on("close", (code) => {
      if (code !== 0) {
        resolvePromise(null);
        return;
      }
      try {
        resolvePromise(JSON.parse(out) as T);
      } catch {
        resolvePromise(null);
      }
    });
  });
}

// --- GitHub response shapes (only the fields we read) -----------------------

interface SearchRepoItem {
  full_name: string;
  html_url: string;
  stargazers_count: number;
  language: string | null;
  pushed_at: string;
  open_issues_count: number;
  archived: boolean;
  fork: boolean;
}

interface SearchResponse {
  items: SearchRepoItem[];
}

interface CommunityProfile {
  health_percentage: number;
  files: {
    contributing: { url: string } | null;
    pull_request_template: { url: string } | null;
    code_of_conduct: unknown | null;
    readme: unknown | null;
    license: unknown | null;
  };
}

/** Build a GitHub search qualifier string from the brief. */
export function buildSearchQuery(brief: Brief): string {
  const parts = [`stars:${brief.minStars}..${brief.maxStars}`];

  // pushed within the activity window
  const cutoff = new Date(Date.now() - brief.requireActiveWithinDays * 86_400_000)
    .toISOString()
    .slice(0, 10);
  parts.push(`pushed:>${cutoff}`);

  // languages are OR-ed by issuing one qualifier each isn't supported inline; GitHub
  // treats multiple language: as AND, so we search the first language per call. The caller
  // fans out across languages.
  parts.push("archived:false", "is:public", "template:false");
  return parts.join(" ");
}

/**
 * Discover candidate repos matching the brief. Fans out one search per target language
 * (GitHub AND-s multiple `language:` qualifiers, so they must be separate calls), then
 * enriches each with health signals. Returns up to `poolSize` candidates for Claude to
 * qualify down to the final shortlist.
 */
export async function discoverCandidates(
  brief: Brief,
  poolSize: number = Math.min(24, brief.maxReposPerRun * 2),
): Promise<DiscoveredCandidate[]> {
  const languages = brief.targetLanguages.length ? brief.targetLanguages : [null];
  const perLang = Math.max(2, Math.ceil(poolSize / languages.length));
  const base = buildSearchQuery(brief);

  const seen = new Map<string, SearchRepoItem>();
  for (const lang of languages) {
    const q = lang ? `${base} language:${lang}` : base;
    const res = await ghApi<SearchResponse>([
      "-X",
      "GET",
      "search/repositories",
      "-f",
      `q=${q}`,
      "-f",
      "sort=stars",
      "-f",
      `per_page=${perLang}`,
    ]);
    for (const item of res?.items ?? []) {
      if (item.archived || item.fork) continue;
      if (!seen.has(item.full_name)) seen.set(item.full_name, item);
    }
  }

  const blacklist = new Set(brief.blacklist.map((s) => s.toLowerCase()));
  const items = [...seen.values()]
    .filter((i) => !blacklist.has(i.full_name.toLowerCase()))
    .slice(0, poolSize);

  // Enrich sequentially to stay well under rate limits.
  const out: DiscoveredCandidate[] = [];
  for (const item of items) {
    out.push(await enrich(item));
  }
  return out;
}

async function enrich(item: SearchRepoItem): Promise<DiscoveredCandidate> {
  const [owner, name] = item.full_name.split("/");

  const profile = await ghApi<CommunityProfile>([`repos/${owner}/${name}/community/profile`]);
  const workflows = await ghApi<{ total_count: number }>([
    `repos/${owner}/${name}/contents/.github/workflows`,
  ]).then(
    (r) => r,
    () => null,
  );

  const hasContributing = Boolean(profile?.files.contributing);
  let contributingExcerpt: string | undefined;
  if (hasContributing) {
    const doc = await ghApi<{ content?: string; encoding?: string }>([
      `repos/${owner}/${name}/contents/CONTRIBUTING.md`,
    ]);
    if (doc?.content && doc.encoding === "base64") {
      contributingExcerpt = Buffer.from(doc.content, "base64")
        .toString("utf8")
        .slice(0, 2000);
    }
  }

  const health: RepoHealth = {
    openIssues: item.open_issues_count,
    hasContributingGuide: hasContributing,
    hasPrTemplate: Boolean(profile?.files.pull_request_template),
    // workflows endpoint returns an array when present; null/absent otherwise.
    hasCi: Array.isArray(workflows),
    lastPushedAt: item.pushed_at,
  };

  const candidate: RepoCandidate = {
    fullName: item.full_name,
    url: item.html_url,
    stars: item.stargazers_count,
    primaryLanguage: item.language,
    health,
  };
  return { candidate, contributingExcerpt };
}
