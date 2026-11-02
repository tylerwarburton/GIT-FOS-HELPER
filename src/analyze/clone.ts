/**
 * Clone workspace for the analyze stage — now a thin adapter over the real git service.
 *
 * This file used to own its own `spawn("git", …)` helper. That helper resolved `{ code, stderr }`
 * and threw stdout away, cloned `--depth 1` (single-branch, no history, unable to host a PR
 * branch), had no timeout, and set nothing to stop a credential prompt from hanging the job
 * forever. All of that now lives in `src/git/` and is shared with generate, review and submit.
 *
 * What remains here is the analyze stage's *vocabulary*: `cloneRepo(repo) → path`. The signature
 * is unchanged for its caller (src/analyze/index.ts) — only the machinery underneath is.
 */

import type { Repo } from "../types.js";
import { CLONE_ROOT, clonePath, ensureBaseClone } from "../git/index.js";

export { CLONE_ROOT, clonePath };

/**
 * Ensure a clone of `repo` exists locally and return its path.
 *
 * Reuses an existing clone as-is, including the legacy shallow clones already on disk: analyze
 * only reads the tree, so paying to unshallow it here would be a surprise cost on a stage that
 * does not need it. The generate stage calls `refreshBase()` instead, which upgrades history,
 * fetches, and pins the base sha it will branch from.
 *
 * @param o.signal Cancellation. NOT decorative: a first clone of a large repo takes minutes, and
 *   without the signal a `gfh cancel` returned true, marked the row cancelled and told the
 *   operator the job was stopping while `git clone` ran on to completion with no way to stop it
 *   short of killing the process. The git runner already implements signal-driven `killTree`;
 *   this hands it the signal it was always able to use.
 */
export async function cloneRepo(
  repo: Repo,
  o: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  return ensureBaseClone(repo, o);
}
