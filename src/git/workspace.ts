/**
 * The git workspace — clones, per-opportunity worktrees, branches, commits, diffs.
 *
 * This is the physical substrate the back half of the pipeline stands on. Three design
 * decisions are load-bearing and each replaces something that was actively broken:
 *
 * **1. Partial clones, not shallow clones.** `git clone --depth 1` is single-branch and
 * history-free. You cannot `merge-base` against it, cannot rebase onto an updated upstream,
 * and cannot host a branch a maintainer would accept. `--filter=blob:none` keeps full history
 * and every ref while downloading only the blobs actually checked out — the same disk win
 * without amputating the repo. Blobs are fetched lazily on demand, so worktree operations
 * assume network access.
 *
 * **2. A refresh path.** The old clone was created once and reused forever, so the second
 * analyze of a repo reasoned about a tree that could be months stale and generated diffs
 * against a base nobody could merge. `refreshBase` fetches, resolves the real default branch,
 * and pins a base sha — every downstream artifact is anchored to that sha.
 *
 * **3. Per-opportunity worktrees, not branches in the shared clone.** The analyze stage runs
 * an agentic `claude -p` inside the clone; anything it leaves behind would silently contaminate
 * the next diff. A worktree gives each opportunity a disposable, isolated checkout that shares
 * the (large) object store, lets two opportunities on one repo proceed without colliding, and —
 * critically — is reclaimable by a boot sweep after a SIGKILL, which a `finally` block can never
 * guarantee.
 *
 * Everything here returns data. The runner in ./run.ts captures stdout, which is what makes
 * `diff`, `rev-parse`, `status --porcelain` and `worktree list` usable at all.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { git, gitOrThrow, gitOrThrowRaw, GitError, type GitRunOptions } from "./run.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");

// Keep the historic layout for the default database. Throwaway/alternate databases receive an
// isolated namespace so `opp-1` in a test database can never reclaim `opp-1` from real operator
// state. The hash contains no secret and is stable for the resolved database path.
const DEFAULT_DB = resolve(REPO_ROOT, "data", "gfh.db");
const ACTIVE_DB = process.env.GFH_DB ? resolve(process.env.GFH_DB) : DEFAULT_DB;
export const WORKSPACE_SCOPE = ACTIVE_DB === DEFAULT_DB
  ? null
  : createHash("sha256").update(ACTIVE_DB.toLowerCase()).digest("hex").slice(0, 12);
const scoped = (kind: "repos" | "worktrees" | "diffs"): string =>
  WORKSPACE_SCOPE
    ? resolve(REPO_ROOT, "data", kind, ".scopes", WORKSPACE_SCOPE)
    : resolve(REPO_ROOT, "data", kind);

/** Base clones, one per repo: data/repos/<owner>__<name>. */
export const CLONE_ROOT = scoped("repos");
/** Per-opportunity checkouts: data/worktrees/<owner>__<name>/opp-<id>. */
export const WORKTREE_ROOT = scoped("worktrees");
/** Persisted patch artifacts the review UI renders: data/diffs/opp-<id>.patch. */
export const DIFF_ROOT = scoped("diffs");

/** Branch namespace. Everything this tool creates is prefixed so a stray branch is obvious. */
export const BRANCH_PREFIX = "gfh";

const CLONE_TIMEOUT_MS = 20 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The minimum a caller must know about a repo to clone it. Structural on purpose: the store's
 * full `Repo` row satisfies it, but nothing here needs (or should couple to) the DB schema.
 */
export interface RepoRef {
  fullName: string; // "owner/name"
  url: string;
}

/** A refreshed base clone, pinned to a concrete commit. */
export interface BaseState {
  /** Absolute path to the base clone. */
  path: string;
  /** Upstream default branch name, e.g. "master" — resolved, never assumed to be "main". */
  defaultBranch: string;
  /** Commit every artifact for this repo is anchored to. */
  baseSha: string;
  /** True when the clone still lacks full history (unshallow failed and reclone was skipped). */
  shallow: boolean;
}

/** An isolated checkout owned by exactly one opportunity. */
export interface Worktree {
  /** Absolute path to the checkout — the value the review UI copies to the clipboard. */
  path: string;
  /** Branch created at `baseSha`, e.g. "gfh/opp-7-fix-parser-whitespace". */
  branch: string;
  /** Commit the branch was created from. Pinned; the approve gate compares against it. */
  baseSha: string;
  /** Absolute path to the shared base clone backing this worktree. */
  cloneDir: string;
  repoFullName: string;
  opportunityId: number;
}

/** One row of `git worktree list --porcelain`. */
export interface WorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  /** git considers the registration stale (directory gone) and prunable. */
  prunable: boolean;
  locked: boolean;
  /** The clone's own working tree, which must never be removed. */
  isMain: boolean;
}

/** One entry of `git status --porcelain`. */
export interface StatusEntry {
  /** Two-letter XY code, e.g. " M", "??", "R ". */
  code: string;
  /** Repo-relative, forward-slashed path. */
  path: string;
  /** Original path for renames/copies. */
  origPath?: string;
  untracked: boolean;
}

/** One file in a diff, with its line counts (null for binary files). */
export interface ChangedFile {
  path: string;
  origPath?: string;
  insertions: number | null;
  deletions: number | null;
  binary: boolean;
}

/** Aggregate diff shape — what the review screen headlines and the store records. */
export interface DiffStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: ChangedFile[];
  /** `git diff --stat` output, verbatim, for a compact human summary. */
  statText: string;
}

/**
 * Commit authorship. Must come from `brief.gitAuthor`: the operator's ambient global git
 * identity does not necessarily match the account `gh` is authenticated as, and a mismatch
 * produces PRs whose commits are attributed to a stranger.
 */
export interface CommitIdentity {
  name: string;
  email: string;
  /** Append `Signed-off-by:` — required by any DCO-gated project. Default true. */
  signoff?: boolean;
  /** Sign the commit. Default false: a passphrase prompt would hang the job forever. */
  gpgSign?: boolean;
}

/** Everything the operator needs to inspect an opportunity in their own tools. */
export interface LocalReviewHandles {
  clonePath: string;
  worktreePath: string;
  branch: string;
  baseSha: string;
  headSha: string;
  /** "<base>..<head>" — the range the UI labels and the approve gate pins against. */
  range: string;
  /**
   * A ready-to-paste shell command. The UI must render this as copy-to-clipboard text, NOT as
   * an anchor: browsers refuse `file://` navigation from an `http://` origin, so a naive link
   * silently does nothing. Copy-path plus a server-spawned editor is the handoff that works.
   */
  gitDiffCommand: string;
  /** Uncommitted changes present in the worktree right now. */
  dirty: boolean;
  /** False when the worktree directory has been removed (crash, manual cleanup, boot sweep). */
  exists: boolean;
}

// ---------------------------------------------------------------------------
// Paths and names
// ---------------------------------------------------------------------------

/** "owner/name" → "owner__name": a filesystem-safe, collision-free directory key. */
function dirKey(fullName: string): string {
  return fullName.replace(/\//g, "__");
}

/** Absolute path where a repo's base clone lives (whether or not it exists yet). */
export function clonePath(fullName: string): string {
  return resolve(CLONE_ROOT, dirKey(fullName));
}

/** Absolute path of the directory holding every worktree for one repo. */
export function worktreeDirFor(fullName: string): string {
  return resolve(WORKTREE_ROOT, dirKey(fullName));
}

/** Absolute path of one opportunity's isolated checkout. */
export function worktreePathFor(fullName: string, opportunityId: number): string {
  return resolve(worktreeDirFor(fullName), `opp-${opportunityId}`);
}

/** Absolute path of one opportunity's persisted patch artifact. */
export function diffPathFor(opportunityId: number): string {
  return resolve(DIFF_ROOT, `opp-${opportunityId}.patch`);
}

/**
 * Reduce arbitrary text (an opportunity title) to a git-legal branch component.
 * Conservative by design — `git check-ref-format` rejects far more than most sanitizers expect
 * (leading dots, "..", "@{", trailing ".lock", control characters).
 */
export function slugify(text: string, maxLength = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return slug || "change";
}

/** Branch name for an opportunity: "gfh/opp-<id>-<slug>". */
export function branchNameFor(opportunityId: number, slug: string): string {
  return `${BRANCH_PREFIX}/opp-${opportunityId}-${slugify(slug)}`;
}

/** Case-correct path comparison key (win32 filesystems are case-insensitive). */
function pathKey(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

// ---------------------------------------------------------------------------
// Base clone lifecycle
// ---------------------------------------------------------------------------

/**
 * Materialise an OFFLINE base for stub runs, so `--stub` never touches the network.
 *
 * The stub research fixture yields repos that do not exist on GitHub (`example-org/sample-cli`),
 * so a real clone fails on authentication and takes the whole offline chain down with it. Stub
 * mode exists precisely so the pipeline can be exercised end to end without spend or network, and
 * a stage that silently reaches for the network is not stubbed. This builds a tiny real git
 * repository at the same path a clone would occupy — real enough that worktrees, branches, diffs
 * and `merge-base` all behave exactly as they do against a cloned repo.
 */
export async function ensureStubBase(repo: RepoRef): Promise<string> {
  mkdirSync(CLONE_ROOT, { recursive: true });
  const dest = clonePath(repo.fullName);
  if (existsSync(resolve(dest, ".git"))) return dest;

  mkdirSync(dest, { recursive: true });
  // -b main: never inherit the operator's init.defaultBranch, so the fixture is deterministic.
  await gitOrThrow(["init", "-b", "main"], { cwd: dest });
  // Committer identity is set locally rather than relying on ambient config, which may be unset
  // on a fresh machine and would abort the commit.
  await gitOrThrow(["config", "user.name", "git-fos-helper (stub)"], { cwd: dest });
  await gitOrThrow(["config", "user.email", "stub@localhost"], { cwd: dest });
  writeFileSync(
    resolve(dest, "README.md"),
    [
      `# ${repo.fullName} (OFFLINE STUB FIXTURE)`,
      "",
      "Created by git-fos-helper for `--stub` runs. This is NOT the real repository and",
      "nothing generated against it should ever be submitted.",
      "",
    ].join("\n"),
    "utf8",
  );
  await gitOrThrow(["add", "-A"], { cwd: dest });
  await gitOrThrow(["commit", "-m", "stub fixture: initial commit"], { cwd: dest });
  return dest;
}

/**
 * Base state for a stub run — the offline counterpart to `refreshBase`, with no fetch.
 */
export async function stubBase(repo: RepoRef): Promise<BaseState> {
  const path = await ensureStubBase(repo);
  const head = await gitOrThrowRaw(["rev-parse", "HEAD"], { cwd: path });
  return { path, defaultBranch: "main", baseSha: head.trim(), shallow: false };
}

/**
 * Ensure a base clone of `repo` exists locally and return its absolute path.
 *
 * Reuses an existing clone as-is — including the legacy `--depth 1` clones already on disk;
 * `refreshBase` is what upgrades those. New clones are `--filter=blob:none`: full history and
 * all refs, blobs fetched on demand.
 */
export async function ensureBaseClone(
  repo: RepoRef,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  mkdirSync(CLONE_ROOT, { recursive: true });
  const dest = clonePath(repo.fullName);
  if (existsSync(resolve(dest, ".git"))) return dest;

  const result = await git(["clone", "--filter=blob:none", repo.url, dest], {
    timeoutMs: opts.timeoutMs ?? CLONE_TIMEOUT_MS,
    signal: opts.signal,
  });
  if (result.code !== 0) {
    // Never leave a half-written clone behind; the next run would treat it as usable.
    if (existsSync(dest) && !existsSync(resolve(dest, ".git"))) {
      rmSync(dest, { recursive: true, force: true });
    }
    throw new Error(
      `git clone failed for ${repo.fullName}: ${result.stderr || `exit ${result.code}`}`,
    );
  }
  return dest;
}

/** True when the clone has truncated history and cannot support rebase or merge-base. */
export async function isShallow(dir: string): Promise<boolean> {
  const r = await git(["rev-parse", "--is-shallow-repository"], { cwd: dir });
  return r.code === 0 && r.stdout.trim() === "true";
}

/**
 * Resolve the upstream default branch. Never guess "main": rclone is "master", and a wrong
 * guess silently produces a PR against a branch that does not exist.
 */
export async function defaultBranchOf(dir: string, opts: GitRunOptions = {}): Promise<string> {
  const read = async (): Promise<string | null> => {
    const r = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      ...opts,
      cwd: dir,
    });
    if (r.code !== 0) return null;
    return r.stdout.trim().replace(/^origin\//, "") || null;
  };

  const direct = await read();
  if (direct) return direct;

  // No cached origin/HEAD (typical of the old --depth 1 clones). Ask the remote once.
  await git(["remote", "set-head", "origin", "--auto"], {
    ...opts,
    cwd: dir,
    timeoutMs: opts.timeoutMs ?? FETCH_TIMEOUT_MS,
  });
  const afterProbe = await read();
  if (afterProbe) return afterProbe;

  for (const candidate of ["main", "master"]) {
    const r = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${candidate}`], {
      cwd: dir,
    });
    if (r.code === 0) return candidate;
  }
  throw new Error(
    `could not determine the default branch of ${dir}. ` +
      `origin/HEAD is unset and neither origin/main nor origin/master exists.`,
  );
}

/**
 * Bring a repo's base clone up to date and pin a base commit.
 *
 * Upgrades a legacy shallow clone to full history (falling back to a fresh clone if the remote
 * refuses `--unshallow`), fetches with prune, and — only when no worktrees are attached, since
 * a hard reset under a live worktree is how you corrupt someone else's in-flight generate —
 * hard-resets the checkout to the upstream default branch.
 */
export async function refreshBase(
  repo: RepoRef,
  opts: { signal?: AbortSignal; timeoutMs?: number; reset?: boolean } = {},
): Promise<BaseState> {
  let dir = await ensureBaseClone(repo, { signal: opts.signal });
  const netOpts: GitRunOptions = {
    cwd: dir,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? FETCH_TIMEOUT_MS,
  };

  if (await isShallow(dir)) {
    const unshallow = await git(["fetch", "--unshallow", "--filter=blob:none", "origin"], netOpts);
    if (unshallow.code !== 0) {
      const plain = await git(["fetch", "--unshallow", "origin"], netOpts);
      if (plain.code !== 0) {
        // Last resort: the shallow clone can never host a rebaseable branch, so replace it.
        rmSync(dir, { recursive: true, force: true });
        dir = await ensureBaseClone(repo, { signal: opts.signal });
      }
    }
  }

  const fetched = await git(["fetch", "--prune", "origin"], { ...netOpts, cwd: dir });
  if (fetched.code !== 0 && !(await hasAnyRemoteRef(dir))) {
    throw new Error(
      `git fetch failed for ${repo.fullName} and no cached remote refs exist: ` +
        `${fetched.stderr || `exit ${fetched.code}`}`,
    );
  }

  const defaultBranch = await defaultBranchOf(dir, { signal: opts.signal });
  const attached = (await listWorktrees(dir)).filter((w) => !w.isMain);
  const reset = opts.reset ?? true;

  if (reset && attached.length === 0) {
    // Pristine base: the analyze stage runs an agentic session in here and may leave debris,
    // and a contaminated base leaks straight into every subsequent diff.
    await git(["checkout", "-B", defaultBranch, `origin/${defaultBranch}`], { cwd: dir });
    await git(["reset", "--hard", `origin/${defaultBranch}`], { cwd: dir });
    await git(["clean", "-fdx"], { cwd: dir, timeoutMs: FETCH_TIMEOUT_MS });
  }

  const baseSha = await revParse(dir, `refs/remotes/origin/${defaultBranch}`);
  return { path: dir, defaultBranch, baseSha, shallow: await isShallow(dir) };
}

async function hasAnyRemoteRef(dir: string): Promise<boolean> {
  const r = await git(["for-each-ref", "--count=1", "refs/remotes/origin"], { cwd: dir });
  return r.code === 0 && r.stdout.trim().length > 0;
}

/** Resolve any revision to a full 40-char sha. Throws if the revision does not exist. */
export async function revParse(dir: string, rev: string): Promise<string> {
  return gitOrThrow(["rev-parse", "--verify", `${rev}^{commit}`], { cwd: dir });
}

/** Raised when a worktree is not on the branch a caller is about to act on. */
export class DetachedHeadError extends Error {
  constructor(
    readonly dir: string,
    readonly expectedBranch: string,
    readonly actualRef: string | null,
  ) {
    super(
      `${dir} is not on refs/heads/${expectedBranch} (HEAD is ${actualRef ?? "detached"}). ` +
        `Approval and submission both act on the BRANCH, so a detached HEAD means the commit ` +
        `you are looking at and the commit that would be pushed are not guaranteed to be the ` +
        `same. Run: git -C "${dir}" switch ${expectedBranch}`,
    );
    this.name = "DetachedHeadError";
  }
}

/**
 * Resolve the sha of the branch ref a submission would actually push, asserting the worktree is
 * genuinely on it.
 *
 * Both halves of the approval gate used to resolve `HEAD`, but what leaves the machine is
 * `refs/heads/<branch>:refs/heads/<branch>`. Those are the same commit only while the branch is
 * checked out — and the operator is explicitly invited to open this worktree in their own editor,
 * where `git switch --detach`, an interrupted rebase, or a bisect all un-check-out the branch. At
 * that point `git branch -f` or a `git fetch origin x:<branch>` can move the ref while HEAD stays
 * pinned at the approved commit, and a gate reading HEAD would pass on a sha nobody is pushing.
 *
 * @throws DetachedHeadError when HEAD is not symbolically the expected branch.
 */
export async function branchHeadSha(dir: string, branch: string): Promise<string> {
  const symbolic = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: dir });
  const actual = symbolic.code === 0 ? symbolic.stdout.trim() : null;
  if (actual !== `refs/heads/${branch}`) throw new DetachedHeadError(dir, branch, actual);
  return revParse(dir, `refs/heads/${branch}`);
}

// ---------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------

/** Parse `git worktree list --porcelain` into structured entries. */
export async function listWorktrees(cloneDir: string): Promise<WorktreeEntry[]> {
  const r = await git(["worktree", "list", "--porcelain"], { cwd: cloneDir });
  if (r.code !== 0) return [];

  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;

  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = {
        path: resolve(line.slice("worktree ".length).trim()),
        head: null,
        branch: null,
        detached: false,
        prunable: false,
        locked: false,
        isMain: entries.length === 0, // git always lists the main working tree first
      };
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      current.detached = true;
    } else if (line.startsWith("prunable")) {
      current.prunable = true;
    } else if (line.startsWith("locked")) {
      current.locked = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * Create an isolated checkout for one opportunity, on a new branch pinned to `baseSha`.
 *
 * The branch is created *from an explicit sha*, not from whatever the shared clone's HEAD
 * happens to be, so the artifact's `base_sha` is exactly what the operator approves against.
 */
export async function createWorktree(
  repo: RepoRef,
  opportunityId: number,
  slug: string,
  opts: { baseSha?: string; cloneDir?: string; force?: boolean; signal?: AbortSignal } = {},
): Promise<Worktree> {
  const cloneDir = opts.cloneDir ?? clonePath(repo.fullName);
  if (!existsSync(resolve(cloneDir, ".git"))) {
    throw new Error(`no base clone for ${repo.fullName} at ${cloneDir}; call ensureBaseClone first`);
  }

  const baseSha = opts.baseSha
    ? await revParse(cloneDir, opts.baseSha)
    : await revParse(cloneDir, `refs/remotes/origin/${await defaultBranchOf(cloneDir)}`);

  const branch = branchNameFor(opportunityId, slug);
  const path = worktreePathFor(repo.fullName, opportunityId);

  if (opts.force) {
    await removeWorktree(path, branch, cloneDir);
  } else if (existsSync(path)) {
    throw new Error(
      `worktree ${path} already exists. Pass { force: true } to reclaim it, ` +
        `or removeWorktree() it first — reusing a dirty checkout poisons the diff.`,
    );
  }

  mkdirSync(worktreeDirFor(repo.fullName), { recursive: true });

  const added = await git(["worktree", "add", "-b", branch, path, baseSha], {
    cwd: cloneDir,
    signal: opts.signal,
    timeoutMs: FETCH_TIMEOUT_MS, // a blob:none clone fetches blobs during checkout
  });
  if (added.code !== 0) {
    throw new Error(
      `git worktree add failed for ${repo.fullName} opp-${opportunityId}: ` +
        `${added.stderr || `exit ${added.code}`}`,
    );
  }

  return { path, branch, baseSha, cloneDir, repoFullName: repo.fullName, opportunityId };
}

/**
 * Remove a worktree and its branch. Idempotent and forgiving on purpose: this runs from a
 * `finally`, from the boot sweep, and from `--force` reclaim, and must never be the thing that
 * throws while something else is already failing.
 */
export async function removeWorktree(
  path: string,
  branch: string | null,
  cloneDir: string,
): Promise<void> {
  await git(["worktree", "remove", "--force", path], { cwd: cloneDir });

  // git refuses to remove a worktree whose directory it cannot fully delete (Windows file locks
  // from a still-dying test runner are the usual cause). Take the directory out from under it
  // and let `prune` reconcile the administrative record.
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  await git(["worktree", "prune"], { cwd: cloneDir });

  if (branch) await git(["branch", "-D", branch], { cwd: cloneDir });
}

/** Drop administrative records for worktrees whose directories no longer exist. */
export async function pruneWorktrees(cloneDir: string): Promise<void> {
  await git(["worktree", "prune"], { cwd: cloneDir });
}

/**
 * Boot sweep: reclaim worktrees left behind by a crashed or SIGKILLed generate.
 *
 * `keepPaths` is the set of worktrees the store still considers live. Omit it and this only
 * performs the safe administrative prune — never pass an empty set unless you genuinely mean
 * "delete every worktree on disk". Takes paths rather than a `Store` so the git layer stays
 * decoupled from the DB schema.
 */
export async function pruneOrphans(
  opts: { keepPaths?: Iterable<string> } = {},
): Promise<number> {
  if (!existsSync(CLONE_ROOT)) return 0;
  const keep = opts.keepPaths ? new Set([...opts.keepPaths].map(pathKey)) : null;
  let removed = 0;

  for (const entry of readdirSync(CLONE_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const cloneDir = resolve(CLONE_ROOT, entry.name);
    if (!existsSync(resolve(cloneDir, ".git"))) continue;

    await pruneWorktrees(cloneDir);
    if (!keep) continue;

    for (const wt of await listWorktrees(cloneDir)) {
      if (wt.isMain || wt.locked) continue;
      if (keep.has(pathKey(wt.path))) continue;
      await removeWorktree(wt.path, wt.branch, cloneDir);
      removed++;
    }
  }

  // Directories under WORKTREE_ROOT that git no longer knows about are pure litter.
  if (keep && existsSync(WORKTREE_ROOT)) {
    for (const repoDir of readdirSync(WORKTREE_ROOT, { withFileTypes: true })) {
      if (!repoDir.isDirectory()) continue;
      const abs = resolve(WORKTREE_ROOT, repoDir.name);
      for (const oppDir of readdirSync(abs, { withFileTypes: true })) {
        if (!oppDir.isDirectory()) continue;
        const p = resolve(abs, oppDir.name);
        if (keep.has(pathKey(p))) continue;
        if (existsSync(resolve(p, ".git"))) continue; // still a registered worktree
        rmSync(p, { recursive: true, force: true });
        removed++;
      }
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Cleanliness
// ---------------------------------------------------------------------------

/**
 * Parse `git status --porcelain -z`, including untracked files.
 *
 * NUL-separated because a repo we did not write may contain paths with spaces, quotes or
 * non-ASCII bytes, and the default output quotes those in a C-escaped form that is a trap to
 * unquote correctly.
 */
export async function statusPorcelain(dir: string): Promise<StatusEntry[]> {
  const out = await gitOrThrowRaw(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: dir,
  });
  const tokens = out.split("\0");
  const entries: StatusEntry[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const code = token.slice(0, 2);
    const path = token.slice(3);
    const entry: StatusEntry = { code, path, untracked: code === "??" };
    // Rename/copy records carry the source path as the *next* NUL-separated token.
    if (code[0] === "R" || code[0] === "C") {
      entry.origPath = tokens[++i] ?? undefined;
    }
    entries.push(entry);
  }
  return entries;
}

/** True when the working tree has no modified, staged or untracked files. */
export async function isClean(dir: string): Promise<boolean> {
  return (await statusPorcelain(dir)).length === 0;
}

/**
 * Files the working tree changed that the model did not declare in `filesTouched`.
 *
 * The generate prompt asks for an explicit file list; git is the authority. A mismatch is not
 * fatal but must surface on the review screen as an amber "touched files it did not declare"
 * warning rather than being accepted silently.
 *
 * Call this BEFORE `commitAll` — it reads the working tree, which a commit empties. After a
 * commit, use `changedFiles(dir, base, head)` instead.
 */
export async function undeclaredChanges(dir: string, declared: string[]): Promise<string[]> {
  const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
  const declaredSet = new Set(declared.map(norm));
  return (await statusPorcelain(dir))
    .map((e) => norm(e.path))
    .filter((p) => !declaredSet.has(p));
}

// ---------------------------------------------------------------------------
// Commits
// ---------------------------------------------------------------------------

/**
 * Stage everything in `dir` and commit it. Returns the new head sha, or **null when there was
 * nothing to commit** — an honest no-op that the generate stage must report as such rather than
 * dressing up as a successful change.
 *
 * Identity is passed per-invocation with `-c` so we never mutate the clone's config, and gpg
 * signing is off by default: a passphrase prompt in a background job hangs forever, which is
 * the exact failure class this whole module exists to eliminate.
 */
export async function commitAll(
  dir: string,
  message: string,
  identity: CommitIdentity,
): Promise<string | null> {
  if (await isClean(dir)) return null;

  await gitOrThrow(["add", "-A"], { cwd: dir });

  const args = [
    "-c",
    `user.name=${identity.name}`,
    "-c",
    `user.email=${identity.email}`,
    "-c",
    `commit.gpgsign=${identity.gpgSign ? "true" : "false"}`,
    "commit",
    // Hooks come from the *cloned* project's configuration. We are committing inside somebody
    // else's repository from an unattended job; running their hooks is neither safe nor
    // deterministic, and a hook that prompts would hang the pipeline.
    "--no-verify",
    "-m",
    message,
  ];
  if (identity.signoff !== false) args.push("--signoff");

  const committed = await git(args, { cwd: dir });
  if (committed.code !== 0) {
    throw new GitError(
      `git commit failed in ${dir}: ${committed.stderr || `exit ${committed.code}`}`,
      args,
      committed,
    );
  }
  return revParse(dir, "HEAD");
}

// ---------------------------------------------------------------------------
// Diffs
// ---------------------------------------------------------------------------

/** `<base>..<head>`, the canonical range string used in commands, UI labels and artifacts. */
export function rangeOf(base: string, head: string): string {
  return `${base}..${head}`;
}

/**
 * Unified diff text for a range. Returned verbatim (never trimmed) — leading and trailing
 * whitespace is part of a patch, and `git apply` rejects a mangled one.
 */
export async function diffText(dir: string, base: string, head: string): Promise<string> {
  return gitOrThrowRaw(["diff", "--no-color", "--patch", `${base}..${head}`], {
    cwd: dir,
  });
}

/** `git diff --stat` text — the compact human summary shown above the patch. */
export async function diffStatText(dir: string, base: string, head: string): Promise<string> {
  return gitOrThrow(["diff", "--no-color", "--stat", `${base}..${head}`], { cwd: dir });
}

/** Changed-file list with per-file line counts, plus repo-wide totals. */
export async function diffStat(dir: string, base: string, head: string): Promise<DiffStat> {
  const files = await changedFiles(dir, base, head);
  return {
    filesChanged: files.length,
    insertions: files.reduce((n, f) => n + (f.insertions ?? 0), 0),
    deletions: files.reduce((n, f) => n + (f.deletions ?? 0), 0),
    files,
    statText: await diffStatText(dir, base, head),
  };
}

/**
 * Per-file adds/deletes via `--numstat -z`.
 *
 * The `-z` form is worth the parsing cost: paths are emitted raw instead of C-quoted, and
 * renames become an explicit (old, new) pair instead of the ambiguous `a => b` string.
 */
export async function changedFiles(
  dir: string,
  base: string,
  head: string,
): Promise<ChangedFile[]> {
  const out = await gitOrThrowRaw(["diff", "--numstat", "-z", `${base}..${head}`], { cwd: dir });
  const tokens = out.split("\0");
  const files: ChangedFile[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    const [addRaw, delRaw, rest] = parts;
    const binary = addRaw === "-" || delRaw === "-";

    let path = rest;
    let origPath: string | undefined;
    if (rest === "") {
      // Rename/copy: the two paths follow as separate NUL-separated tokens (old, then new).
      origPath = tokens[++i] ?? "";
      path = tokens[++i] ?? "";
    }

    files.push({
      path,
      origPath,
      insertions: binary ? null : Number(addRaw),
      deletions: binary ? null : Number(delRaw),
      binary,
    });
  }
  return files;
}

/** Write an opportunity's patch to data/diffs/opp-<id>.patch and return the absolute path. */
export function writeDiffArtifact(opportunityId: number, patch: string): string {
  mkdirSync(DIFF_ROOT, { recursive: true });
  const path = diffPathFor(opportunityId);
  writeFileSync(path, patch, "utf8");
  return path;
}

// ---------------------------------------------------------------------------
// Local review handoff (G4)
// ---------------------------------------------------------------------------

/**
 * Assemble the handles the review UI and CLI need to hand an opportunity to the operator's own
 * tools. `headSha` is read from the worktree when not supplied, so a stale stored value can
 * never make the UI show a range that does not exist.
 */
export async function localReviewHandles(input: {
  repoFullName: string;
  worktreePath: string;
  branch: string;
  baseSha: string;
  headSha?: string;
}): Promise<LocalReviewHandles> {
  const clone = clonePath(input.repoFullName);
  const exists = existsSync(resolve(input.worktreePath, ".git"));

  let headSha = input.headSha ?? "";
  let dirty = false;
  if (exists) {
    if (!headSha) headSha = await revParse(input.worktreePath, "HEAD");
    dirty = !(await isClean(input.worktreePath));
  }

  const range = rangeOf(input.baseSha, headSha || "HEAD");
  return {
    clonePath: clone,
    worktreePath: input.worktreePath,
    branch: input.branch,
    baseSha: input.baseSha,
    headSha,
    range,
    gitDiffCommand: `git -C "${input.worktreePath}" diff ${range}`,
    dirty,
    exists,
  };
}
