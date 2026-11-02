/**
 * The git service — the pipeline's only sanctioned way to touch a repository on disk.
 *
 * Before this module the entire codebase executed exactly one git subcommand (`clone --depth 1`)
 * through a helper that discarded stdout. That single fact blocked both back-half goals: G3
 * (generate a change and open a PR) needs a branch, a commit and a diff; G4 (local review) needs
 * a worktree path, a base..head range and a patch to render. Neither is expressible against a
 * runner that cannot return data, and neither is safe against a clone with no history that an
 * agentic analyze session has been writing into.
 *
 * The service splits in two:
 *   - `./run.ts`       — the process layer: stdout + stderr + exit code, a timeout backed by a
 *                        tree-kill, and an environment where git can never block on a prompt.
 *   - `./workspace.ts` — the domain layer: partial clones, refresh, per-opportunity worktrees,
 *                        branches pinned to a base sha, commits, diffs, cleanliness checks and
 *                        the local review handles.
 *
 * Import from here (`../git/index.js`); the split is an implementation detail.
 *
 * Consumer notes:
 *   - Every path this module returns is derived from a repo full name or an opportunity id.
 *     Never let a client-supplied path reach it — the server must resolve paths from the DB row
 *     and assert containment under CLONE_ROOT / WORKTREE_ROOT before reading anything.
 *   - `gitDiffCommand` on `LocalReviewHandles` is copy-to-clipboard text, not an href. Browsers
 *     block `file://` navigation from an `http://` origin, so an anchor silently does nothing.
 */

export {
  git,
  gitOrThrow,
  gitOrThrowRaw,
  killTree,
  GitError,
  type GitResult,
  type GitRunOptions,
  type KillTreeResult,
} from "./run.js";

export {
  // Roots and naming
  CLONE_ROOT,
  WORKTREE_ROOT,
  DIFF_ROOT,
  BRANCH_PREFIX,
  WORKSPACE_SCOPE,
  clonePath,
  worktreeDirFor,
  worktreePathFor,
  diffPathFor,
  branchNameFor,
  slugify,
  // Base clone lifecycle
  ensureBaseClone,
  ensureStubBase,
  refreshBase,
  stubBase,
  defaultBranchOf,
  isShallow,
  revParse,
  branchHeadSha,
  DetachedHeadError,
  // Worktrees
  createWorktree,
  listWorktrees,
  removeWorktree,
  pruneWorktrees,
  pruneOrphans,
  // Cleanliness
  isClean,
  statusPorcelain,
  undeclaredChanges,
  // Commits and diffs
  commitAll,
  diffText,
  diffStat,
  diffStatText,
  changedFiles,
  rangeOf,
  writeDiffArtifact,
  // Local review handoff
  localReviewHandles,
  type BaseState,
  type ChangedFile,
  type CommitIdentity,
  type DiffStat,
  type LocalReviewHandles,
  type RepoRef,
  type StatusEntry,
  type Worktree,
  type WorktreeEntry,
} from "./workspace.js";
