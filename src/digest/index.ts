/**
 * Tier 0 — the deterministic repository digest. ZERO Claude tokens, by construction.
 *
 * THE PROBLEM THIS SOLVES. One measured analyze run on rclone/rclone cost **$4.31 and took
 * 9m28s** and returned four micro-nits. The root cause was not the model and not the prompt's
 * wording: `buildAnalyzePrompt` shipped ZERO repo bytes and handed an unpinned model a 61 MB clone
 * with `bypassPermissions` and no ceiling. Every fact the model needed — what language this is,
 * where the tests live, how you run them, what changed recently — had to be re-derived by agentic
 * tool use, and agentic tool use inside a large clone is the most expensive way to learn anything.
 *
 * THE FIX. Learn those facts with `git`, `fs` and regex, which cost nothing, and put the RESULT in
 * the prompt. A digest of a few thousand characters replaces dozens of Read/Glob/Grep turns. The
 * cheap scan tier then reasons over the digest ALONE — it never sees the clone at all — and the
 * expensive deep tier starts already knowing where to look instead of paying to find out.
 *
 * THE HASH IS A COST LEVER, NOT A CHECKSUM. `hash` covers the digest's content, so an unchanged
 * repository produces an unchanged hash, and an unchanged hash with findings already on file means
 * the scan tier is skipped entirely — zero calls, not a cheap call (PLAN §4, "zero-call short
 * circuits"). `DIGEST_VERSION` is folded into the hash so that improving a detector here
 * invalidates every stored digest rather than silently serving stale structure forever.
 *
 * EVERY STEP IS BOUNDED AND FAILS SOFT. This runs against a stranger's repository: a 400 MB
 * monorepo, a file named `nul`, a 90-day window with 40,000 commits. Each collector has a cap and a
 * try/catch that records a line in `notes` instead of throwing. A missing field must read to the
 * model as "unknown", never as "absent" — which is why `notes` is shipped in the prompt.
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { git } from "../git/index.js";
import type { RepoDigest } from "../types.js";
import { detectProject, type DependencyFacts, type DetectedCommands } from "./detect.js";

export {
  detectProject,
  type DependencyFacts,
  type DetectedCommands,
  type ProjectFacts,
} from "./detect.js";

/**
 * Bump when a collector changes shape or a detector materially improves.
 *
 * It is mixed into the hash, so a bump invalidates every persisted digest and the next scan of
 * each repo re-derives one. That is the intended cost: serving a stale digest from a superseded
 * producer is how a cache silently becomes a bug.
 */
export const DIGEST_VERSION = 1;

/** Commit/author activity in the recent window — the "is this alive, and where?" signal. */
export interface DigestActivity {
  windowDays: number;
  commits: number;
  authors: number;
  /** ISO of the newest commit, or null on an empty/unreadable history. */
  lastCommitAt: string | null;
  /** True when the clone is shallow, so `commits` is a floor and churn is unreliable. */
  shallow: boolean;
}

/** TODO/FIXME/XXX/HACK density — a cheap, honest proxy for "where the debt is admitted". */
export interface DigestDebt {
  total: number;
  /** Highest-density files, biggest first. */
  topFiles: Array<{ path: string; count: number }>;
}

/** Dependency shape plus the one freshness signal available offline: the lockfile's git age. */
export interface DigestDeps extends DependencyFacts {
  /** ISO date of the last commit that touched the lockfile. Null when there is no lockfile. */
  lockfileUpdatedAt: string | null;
  /** Whole days since `lockfileUpdatedAt`, computed at digest time. Null when unknown. */
  lockfileAgeDays: number | null;
}

/**
 * The full Tier-0 digest.
 *
 * Structurally extends `RepoDigest` (src/types.ts) so it round-trips through
 * `Store.setRepoDigest` unchanged — the column is JSON, so the extra fields persist and
 * `readDigest` (src/store/scan.ts) narrows them back on the way out. The base type is deliberately
 * left alone: it is owned by the store layer and shared with the UI.
 */
export interface RepoDigestFull extends RepoDigest {
  version: number;
  fullName: string;
  /** Tracked files, per `git ls-files`. The single best one-number measure of repo size. */
  fileCount: number;
  /** Extension histogram, biggest first, capped. */
  extensions: Record<string, number>;
  /** Rough language rollup derived from `extensions` — what a human would call this repo. */
  languages: Record<string, number>;
  /** Top-level directories by tracked-file count. */
  directories: Record<string, number>;
  /** Paths ranked by commits in the activity window. */
  churn: string[];
  /** The same ranking with its counts, for rendering and for the UI. */
  churnCounts: Record<string, number>;
  commands: DetectedCommands;
  /** Where each command came from, e.g. `{ test: "package.json:scripts.test" }`. */
  commandSource: Record<string, string>;
  manifests: string[];
  ci: string[];
  ciRunLines: string[];
  readmeHead: string;
  /** Markdown headings from README and CONTRIBUTING — the project's own table of contents. */
  headings: { readme: string[]; contributing: string[] };
  largestFiles: string[];
  activity: DigestActivity;
  debt: DigestDebt;
  deps: DigestDeps;
  /**
   * Entry points carried in from the qualify call. These were generated, PAID FOR and then
   * discarded at the persistence boundary until schema v2 added the column; threading them here
   * is the cheapest cost lever in the system — telling the analyzer where to look.
   */
  entryPoints: string[];
  /** What could not be collected, and why. Shipped to the model; absence of data is not evidence. */
  notes: string[];
  /** Content hash. Unchanged hash + existing findings ⇒ the scan tier is skipped entirely. */
  hash: string;
}

/** Knobs for `computeDigest`. All have safe defaults; the caps exist to bound a hostile repo. */
export interface DigestOptions {
  signal?: AbortSignal;
  /** Activity/churn lookback. Default 90 days, matching the health signals research collects. */
  windowDays?: number;
  /** Entry points from `repos.entry_points_json`. */
  entryPoints?: readonly string[];
  /** Per-git-command wall clock. Default 60s: `git grep` over a large tree is the slow one. */
  timeoutMs?: number;
}

// --- caps. Every one of these is the difference between a digest and an outage. ---
const MAX_TRACKED_FILES_STATTED = 20_000;
const MAX_EXTENSIONS = 18;
const MAX_DIRECTORIES = 18;
const MAX_CHURN_PATHS = 15;
const MAX_LARGEST_FILES = 8;
const MAX_DEBT_FILES = 8;
const MAX_HEADINGS = 14;
const MAX_README_CHARS = 1200;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_LOG_COMMITS = 1500;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_WINDOW_DAYS = 90;

/**
 * Build the Tier-0 digest for a clone. Spends nothing, calls no model, mutates nothing.
 *
 * The clone is treated as read-only and untrusted: nothing here executes repository code, and the
 * only files read are ones whose paths this module chose (manifests, README, CI), never a path the
 * repository supplied.
 *
 * @param repo     Full name plus the persisted entry points; that is all the DB context needed.
 * @param cloneDir A checkout produced by `ensureBaseClone`. Not refreshed here — digesting must
 *                 never trigger a network fetch, because it runs on the cheap automatic path.
 */
export async function computeDigest(
  repo: { fullName: string; entryPoints?: readonly string[] },
  cloneDir: string,
  opts: DigestOptions = {},
): Promise<RepoDigestFull> {
  const notes: string[] = [];
  const windowDays = opts.windowDays ?? DEFAULT_WINDOW_DAYS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = (args: string[]) => git(args, { cwd: cloneDir, timeoutMs, signal: opts.signal });

  // --- tracked-file inventory ----------------------------------------------
  const paths = await listTrackedFiles(run, notes);
  const extensions = topN(histogram(paths.map(extensionOf)), MAX_EXTENSIONS);
  const directories = topN(histogram(paths.map(topLevelOf)), MAX_DIRECTORIES);
  const languages = topN(languageRollup(paths), MAX_EXTENSIONS);

  // --- manifests, CI, dependency shape -------------------------------------
  const read = boundedReader(cloneDir);
  const project = detectProject({ paths, read });
  notes.push(...project.notes);

  // --- history: activity + churn -------------------------------------------
  const shallow = await isShallowClone(run);
  const { activity, churnCounts } = await collectHistory(run, windowDays, shallow, notes);

  // --- documentation surface ------------------------------------------------
  const readmePath = pickFirst(paths, [
    "README.md",
    "readme.md",
    "README.rst",
    "README",
    "README.txt",
    "docs/README.md",
  ]);
  const contributingPath = pickFirst(paths, [
    "CONTRIBUTING.md",
    ".github/CONTRIBUTING.md",
    "docs/CONTRIBUTING.md",
    "CONTRIBUTING.rst",
    "CONTRIBUTING",
  ]);
  const readmeText = readmePath ? (read(readmePath) ?? "") : "";
  const contributingText = contributingPath ? (read(contributingPath) ?? "") : "";
  if (!readmePath) notes.push("no README found at any conventional path");

  // --- size and admitted debt ----------------------------------------------
  const largestFiles = largestTrackedFiles(cloneDir, paths, notes);
  const debt = await collectDebt(run, notes);

  // --- dependency freshness (offline: the lockfile's own git age) -----------
  const deps = await lockfileAge(run, project.deps, notes);

  const digest: RepoDigestFull = {
    version: DIGEST_VERSION,
    fullName: repo.fullName,
    fileCount: paths.length,
    extensions,
    languages,
    directories,
    churn: Object.keys(churnCounts),
    churnCounts,
    commands: project.commands,
    commandSource: project.commandSource as Record<string, string>,
    manifests: project.manifests,
    ci: project.ci,
    ciRunLines: project.ciRunLines,
    readmeHead: readmeHeadOf(readmeText),
    headings: {
      readme: headingsOf(readmeText),
      contributing: headingsOf(contributingText),
    },
    largestFiles,
    activity,
    debt,
    deps,
    entryPoints: [...(repo.entryPoints ?? [])],
    notes: dedupe(notes),
    hash: "",
  };
  digest.hash = hashDigest(digest);
  return digest;
}

/**
 * A well-formed digest for a repo we cannot look at.
 *
 * Exists so the tiers above never have to branch on `digest === null`. The two cases that reach it
 * are both legitimate: a stub-mode run, which CLAUDE.md §5 forbids from touching the network and
 * therefore from cloning; and a clone that could not be obtained. Both must degrade to "we know
 * nothing about this repository", stated explicitly in `notes` so the model does not read silence
 * as absence — and NEITHER should be persisted, because a stored empty digest would take part in
 * the hash short circuit and could suppress a real scan.
 */
export function emptyDigest(
  fullName: string,
  reason: string,
  entryPoints: readonly string[] = [],
): RepoDigestFull {
  const d: RepoDigestFull = {
    version: DIGEST_VERSION,
    fullName,
    fileCount: 0,
    extensions: {},
    languages: {},
    directories: {},
    churn: [],
    churnCounts: {},
    commands: {},
    commandSource: {},
    manifests: [],
    ci: [],
    ciRunLines: [],
    readmeHead: "",
    headings: { readme: [], contributing: [] },
    largestFiles: [],
    activity: {
      windowDays: DEFAULT_WINDOW_DAYS,
      commits: 0,
      authors: 0,
      lastCommitAt: null,
      shallow: false,
    },
    debt: { total: 0, topFiles: [] },
    deps: {
      manager: null,
      directCount: null,
      lockfile: null,
      lockfileUpdatedAt: null,
      lockfileAgeDays: null,
    },
    entryPoints: [...entryPoints],
    notes: [`NO DIGEST WAS COMPUTED: ${reason}. Every field below is empty because it is UNKNOWN.`],
    hash: "",
  };
  d.hash = hashDigest(d);
  return d;
}

/**
 * Content hash of a digest — a pure function of the CLONE, never of the wall clock.
 *
 * Stable across runs on an unchanged repo, which is the entire point: it is compared against
 * `repos.digest_hash` to decide whether the scan tier runs at all, and a hash that drifts on its
 * own turns the headline "zero-call short circuit" into "a paid call per repo per day, forever".
 *
 * Two fields had to be handled for that to be true. `deps.lockfileAgeDays` is
 * `floor((now - lockfile commit date)/day)` and therefore ticks once every 24 hours: measured on
 * the operator's real rclone clone, advancing it from 1 to 2 moved the hash from 7b145937deadc8c8
 * to 38559f50842de709 on a byte-identical tree. It is excluded here and kept purely for
 * `renderDigest`; `deps.lockfileUpdatedAt` — the commit date itself, which is stable — carries the
 * same signal into the hash. The history window is the other half and is anchored to the clone's
 * newest commit rather than to `Date.now()` in `collectHistory`.
 *
 * The rule for anything added to `RepoDigestFull` later: if a field can change while the clone
 * does not, it does not belong in this hash.
 */
export function hashDigest(d: RepoDigestFull): string {
  const { hash: _ignored, ...content } = d;
  const stable = {
    ...content,
    deps: { ...content.deps, lockfileAgeDays: null },
  };
  return createHash("sha256").update(stableStringify(stable)).digest("hex").slice(0, 16);
}

/**
 * Chars per token, measured on this project's own English+code prompts.
 *
 * ONE constant for the whole tree, deliberately. The two "know before you spend" surfaces used to
 * disagree: the digest and scan figures divided by 3.7 while `estimateQualifyPrompt` divided by 4,
 * so the same prompt priced ~8% differently depending on which screen the operator was reading,
 * and both were labelled simply "tokens". This is the number that whole surface exists to show.
 *
 * It is an ESTIMATE and every rendered figure says so; the authoritative number is always the
 * usage envelope of a real call.
 */
export const CHARS_PER_TOKEN = 3.7;

/** Character count and a token estimate — used to price a prompt without making a call. */
export function digestSize(text: string): { chars: number; estimatedTokens: number } {
  return { chars: text.length, estimatedTokens: estimateTokens(text.length) };
}

/** Token estimate for a known character count. The one divisor, in the one place. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Render a digest as the compact text block that actually goes into a prompt.
 *
 * This is the artefact the whole module exists to produce, so its size is a budget, not an
 * accident: every section is pre-capped by the collectors above, and the result lands in the
 * low-single-digit kilobytes for repositories of any size. A 61 MB clone and a 200 KB clone
 * produce digests within a factor of two of each other.
 */
export function renderDigest(d: RepoDigestFull): string {
  const L: string[] = [];
  const kv = (o: Record<string, number>, sep = ", "): string =>
    Object.entries(o)
      .map(([k, v]) => `${k} ${v}`)
      .join(sep);

  L.push(`## Repository digest (deterministic, no model involvement) — ${d.fullName}`);
  L.push(`tracked files: ${d.fileCount}`);
  if (Object.keys(d.languages).length) L.push(`languages: ${kv(d.languages)}`);
  if (Object.keys(d.extensions).length) L.push(`extensions: ${kv(d.extensions)}`);
  if (Object.keys(d.directories).length) L.push(`top-level dirs: ${kv(d.directories)}`);

  const cmd = (kind: keyof DetectedCommands): string => {
    const c = d.commands[kind];
    if (!c) return `${kind}: NOT DETECTED`;
    const src = d.commandSource[kind];
    return `${kind}: \`${c}\`${src ? ` (from ${src})` : ""}`;
  };
  L.push("");
  L.push("### Detected commands");
  L.push(cmd("test"));
  L.push(cmd("lint"));
  L.push(cmd("build"));
  if (d.manifests.length) L.push(`manifests: ${d.manifests.join(", ")}`);
  if (d.ci.length) L.push(`CI: ${d.ci.join(", ")}`);
  if (d.ciRunLines.length) {
    L.push("CI runs (verbatim, may be matrix-parameterised):");
    for (const line of d.ciRunLines) L.push(`  $ ${line}`);
  }

  L.push("");
  L.push("### Activity");
  L.push(
    `last ${d.activity.windowDays}d: ${d.activity.commits} commits by ${d.activity.authors} authors` +
      (d.activity.lastCommitAt ? ` · newest ${d.activity.lastCommitAt.slice(0, 10)}` : "") +
      (d.activity.shallow ? " · SHALLOW CLONE: counts are a floor" : ""),
  );
  if (d.churn.length) {
    L.push("most-changed paths:");
    for (const p of d.churn) L.push(`  ${p} (${d.churnCounts[p]})`);
  }

  if (d.deps.manager) {
    L.push("");
    L.push("### Dependencies");
    L.push(
      `manager: ${d.deps.manager}` +
        (d.deps.directCount != null ? ` · ${d.deps.directCount} direct` : "") +
        (d.deps.lockfile ? ` · lockfile ${d.deps.lockfile}` : " · no committed lockfile") +
        (d.deps.lockfileAgeDays != null
          ? ` · last updated ${d.deps.lockfileAgeDays}d ago`
          : ""),
    );
  }

  if (d.debt.total > 0) {
    L.push("");
    L.push(`### Admitted debt: ${d.debt.total} TODO/FIXME/XXX/HACK markers`);
    for (const f of d.debt.topFiles) L.push(`  ${f.path} (${f.count})`);
  }

  if (d.largestFiles.length) {
    L.push("");
    L.push(`### Largest tracked files: ${d.largestFiles.join(", ")}`);
  }

  if (d.headings.readme.length) {
    L.push("");
    L.push(`### README sections: ${d.headings.readme.join(" | ")}`);
  }
  if (d.headings.contributing.length) {
    L.push(`### CONTRIBUTING sections: ${d.headings.contributing.join(" | ")}`);
  }
  if (d.readmeHead) {
    L.push("");
    L.push("### README (head)");
    L.push(d.readmeHead);
  }

  if (d.entryPoints.length) {
    L.push("");
    L.push(`### Entry points suggested during qualification: ${d.entryPoints.join(" | ")}`);
  }
  if (d.notes.length) {
    L.push("");
    L.push("### Gaps in this digest (treat as UNKNOWN, not as absent)");
    for (const n of d.notes) L.push(`- ${n}`);
  }
  return L.join("\n");
}

// ---------------------------------------------------------------------------
// Collectors. Each one is bounded, each one records a note rather than throwing.
// ---------------------------------------------------------------------------

type Runner = (args: string[]) => ReturnType<typeof git>;

async function listTrackedFiles(run: Runner, notes: string[]): Promise<string[]> {
  const r = await run(["ls-files", "-z"]);
  if (r.code !== 0) {
    notes.push(`git ls-files failed (${r.stderr.slice(0, 120)}) — file inventory unavailable`);
    return [];
  }
  if (r.truncated) notes.push("file listing was truncated: this repository is unusually large");
  return r.stdout.split("\0").filter(Boolean);
}

async function isShallowClone(run: Runner): Promise<boolean> {
  const r = await run(["rev-parse", "--is-shallow-repository"]);
  return r.code === 0 && r.stdout.trim() === "true";
}

/**
 * Commits, authors and per-path churn over the window, from ONE `git log`.
 *
 * A shallow clone (which is what several of the operator's existing clones are) has one commit,
 * so this reports honestly rather than implying the project is dead: `shallow` is set and the
 * note tells the model to disregard the churn ranking.
 *
 * THE WINDOW IS ANCHORED TO THE CLONE, NOT TO `Date.now()`. `--since=90.days` is relative to the
 * moment of the call, over a clone that `ensureBaseClone` deliberately never re-fetches — so
 * commits silently aged out of the window as the calendar advanced, changing `commits`, `authors`
 * and the churn ranking, and with them the digest hash, on a tree that had not moved a byte. That
 * expired the zero-call short circuit every 24 hours. Resolving the newest commit first and
 * counting back from IT makes the same clone always yield the same commit set. One extra `git log
 * -1`, no network, and the number the operator reads ("last 90d: 412 commits") still means the
 * repo's last 90 days of activity, which is the question they were actually asking.
 */
async function collectHistory(
  run: Runner,
  windowDays: number,
  shallow: boolean,
  notes: string[],
): Promise<{ activity: DigestActivity; churnCounts: Record<string, number> }> {
  const activity: DigestActivity = {
    windowDays,
    commits: 0,
    authors: 0,
    lastCommitAt: null,
    shallow,
  };
  const churn: Record<string, number> = {};

  const head = await run(["log", "-1", "--format=%aI"]);
  const headIso = head.code === 0 ? head.stdout.trim() : "";
  const anchorMs = headIso ? Date.parse(headIso) : NaN;
  // An unparseable or absent head date (an empty repo, a `git log` that failed) falls back to the
  // clock-relative window: a slightly unstable hash is a cost bug, an unusable digest is worse.
  const since = Number.isFinite(anchorMs)
    ? new Date(anchorMs - windowDays * 86_400_000).toISOString()
    : `${windowDays}.days`;

  const r = await run([
    "log",
    `--since=${since}`,
    `--max-count=${MAX_LOG_COMMITS}`,
    "--name-only",
    "--no-merges",
    "--pretty=format:%x01%aI%x02%an",
  ]);
  if (r.code !== 0) {
    notes.push(`git log failed (${r.stderr.slice(0, 120)}) — activity and churn unavailable`);
    return { activity, churnCounts: {} };
  }
  const authors = new Set<string>();
  for (const block of r.stdout.split("\x01")) {
    if (!block.trim()) continue;
    const [header, ...rest] = block.split("\n");
    const [iso, author] = header.split("\x02");
    activity.commits++;
    if (author) authors.add(author);
    if (iso && (!activity.lastCommitAt || iso > activity.lastCommitAt)) activity.lastCommitAt = iso;
    for (const line of rest) {
      const path = line.trim();
      if (path) churn[path] = (churn[path] ?? 0) + 1;
    }
  }
  activity.authors = authors.size;
  if (shallow) {
    notes.push(
      "clone is shallow: commit counts are a floor and the churn ranking covers only fetched history",
    );
  }
  if (activity.commits >= MAX_LOG_COMMITS) {
    notes.push(`history scan capped at ${MAX_LOG_COMMITS} commits; churn is a sample`);
  }
  return { activity, churnCounts: topN(churn, MAX_CHURN_PATHS) };
}

/**
 * TODO/FIXME/XXX/HACK density via `git grep -c`.
 *
 * Deliberately not a quality judgment: it is a map of where the maintainers themselves wrote down
 * that something is unfinished, which is a far better prior for "biggest things to improve" than
 * anything a model can infer from a file listing.
 */
async function collectDebt(run: Runner, notes: string[]): Promise<DigestDebt> {
  const r = await run(["grep", "-I", "-c", "-E", "\\b(TODO|FIXME|XXX|HACK)\\b"]);
  // exit 1 with empty stdout is git grep's "no matches", which is a valid, healthy answer.
  if (r.code !== 0 && r.stdout.trim() === "") {
    if (r.code > 1 || r.timedOut) notes.push("TODO/FIXME scan did not complete");
    return { total: 0, topFiles: [] };
  }
  let total = 0;
  const files: Array<{ path: string; count: number }> = [];
  for (const line of r.stdout.split("\n")) {
    const idx = line.lastIndexOf(":");
    if (idx <= 0) continue;
    const count = Number(line.slice(idx + 1));
    if (!Number.isFinite(count)) continue;
    total += count;
    files.push({ path: line.slice(0, idx), count });
  }
  files.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  return { total, topFiles: files.slice(0, MAX_DEBT_FILES) };
}

/** The only dependency-freshness signal available without a network call. */
async function lockfileAge(
  run: Runner,
  base: DependencyFacts,
  notes: string[],
): Promise<DigestDeps> {
  const deps: DigestDeps = { ...base, lockfileUpdatedAt: null, lockfileAgeDays: null };
  if (!base.lockfile) {
    if (base.manager) notes.push(`${base.manager} project with no committed lockfile`);
    return deps;
  }
  const r = await run(["log", "-1", "--format=%aI", "--", base.lockfile]);
  const iso = r.code === 0 ? r.stdout.trim() : "";
  if (!iso) return deps;
  deps.lockfileUpdatedAt = iso;
  const ms = Date.now() - Date.parse(iso);
  if (Number.isFinite(ms)) deps.lockfileAgeDays = Math.max(0, Math.floor(ms / 86_400_000));
  return deps;
}

/**
 * Largest tracked files by on-disk size.
 *
 * Uses `fs.statSync` on the checkout rather than `git ls-tree --long`, because these clones are
 * `--filter=blob:none` partial clones: asking git for blob sizes would trigger a network fetch of
 * every blob, which is precisely the unbounded cost this module exists to avoid.
 */
function largestTrackedFiles(cloneDir: string, paths: string[], notes: string[]): string[] {
  if (paths.length > MAX_TRACKED_FILES_STATTED) {
    notes.push(`file sizes not measured: ${paths.length} tracked files exceeds the stat cap`);
    return [];
  }
  const sized: Array<{ path: string; size: number }> = [];
  for (const p of paths) {
    try {
      sized.push({ path: p, size: statSync(resolve(cloneDir, p)).size });
    } catch {
      /* deleted, symlink, or a name this OS cannot open — not worth a note each */
    }
  }
  sized.sort((a, b) => b.size - a.size);
  return sized.slice(0, MAX_LARGEST_FILES).map((f) => `${f.path} (${Math.round(f.size / 1024)}KB)`);
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** A reader that never escapes the clone and never loads a file big enough to matter. */
function boundedReader(cloneDir: string): (path: string) => string | null {
  const root = resolve(cloneDir);
  return (path: string): string | null => {
    const full = resolve(root, path);
    // Containment check: these paths come from `git ls-files` and a fixed allowlist, but a repo
    // that ships a symlinked `package.json` must not be able to walk us out of the clone.
    if (full !== root && !full.startsWith(root + "\\") && !full.startsWith(root + "/")) return null;
    try {
      if (statSync(full).size > MAX_MANIFEST_BYTES) return null;
      return readFileSync(full, "utf8");
    } catch {
      return null;
    }
  };
}

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "(no extension)";
  return base.slice(dot).toLowerCase();
}

function topLevelOf(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? "(root)" : path.slice(0, slash) + "/";
}

/** Extension → language, for the handful of ecosystems this tool actually targets. */
const LANGUAGE_BY_EXT: Readonly<Record<string, string>> = {
  ".go": "Go",
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".rs": "Rust",
  ".java": "Java",
  ".kt": "Kotlin",
  ".rb": "Ruby",
  ".c": "C",
  ".h": "C/C++ header",
  ".cc": "C++",
  ".cpp": "C++",
  ".hpp": "C++ header",
  ".cs": "C#",
  ".php": "PHP",
  ".swift": "Swift",
  ".scala": "Scala",
  ".ex": "Elixir",
  ".exs": "Elixir",
  ".sh": "Shell",
  ".md": "Markdown",
  ".yml": "YAML",
  ".yaml": "YAML",
  ".json": "JSON",
  ".sql": "SQL",
  ".html": "HTML",
  ".css": "CSS",
};

function languageRollup(paths: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of paths) {
    const lang = LANGUAGE_BY_EXT[extensionOf(p)];
    if (lang) out[lang] = (out[lang] ?? 0) + 1;
  }
  return out;
}

function histogram(keys: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys) out[k] = (out[k] ?? 0) + 1;
  return out;
}

/** Top N by count, then by key — deterministic ties, so the hash is stable. */
function topN(h: Record<string, number>, n: number): Record<string, number> {
  return Object.fromEntries(
    Object.entries(h)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, n),
  );
}

function pickFirst(paths: readonly string[], candidates: readonly string[]): string | null {
  const present = new Set(paths);
  return candidates.find((c) => present.has(c)) ?? null;
}

/** Markdown/rst headings, stripped of decoration, capped. The project's own table of contents. */
function headingsOf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(#{1,3})\s+(.{2,80}?)\s*#*$/);
    if (!m) continue;
    const title = m[2].replace(/[`*_[\]]/g, "").trim();
    if (title && !out.includes(title)) out.push(title);
    if (out.length >= MAX_HEADINGS) break;
  }
  return out;
}

/**
 * The first useful prose of the README.
 *
 * Chrome is stripped first. Measured on rclone: the raw first 1,200 characters were a logo, a
 * light/dark logo variant and a seven-entry link bar — roughly 500 characters, ~135 tokens, of
 * pure decoration, on every scan of every repo. The four patterns below (shields badges, bare
 * image lines, image-wrapped links, and link-only nav rows) cover essentially all of it.
 */
function readmeHeadOf(text: string): string {
  const isChrome = (l: string): boolean =>
    /^\s*\[!\[/.test(l) || // [![badge]](link)
    /img\.shields\.io|badge\.fury\.io/.test(l) ||
    /^\s*<img\b/.test(l) ||
    /^\s*\[<img\b/.test(l) || // [<img src=…>](link) — a logo
    /^\s*\[[^\]]*\]\([^)]*\)\s*\|?\s*$/.test(l); // a nav row: [Docs](…) |
  const cleaned = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .filter((l) => !isChrome(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.slice(0, MAX_README_CHARS);
}

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}

/** Key-sorted JSON, so two structurally identical digests hash identically. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
