/**
 * Whose name goes on the commit, and whose account opens the pull request.
 *
 * This is a real, verified mismatch on the operator's machine and not a hypothetical: the ambient
 * global git identity is `Tyler Warburton <tyler@cipherplay.net>`, while `gh` is authenticated as a
 * different GitHub account. Push a branch authored by one identity from the credentials of another
 * and the pull request shows commits attributed to a stranger — or, worse, to a real person's
 * email address they did not consent to publish under an AI-assisted change.
 *
 * The resolution order is deliberate:
 *
 *   1. `brief.gitAuthor` — the operator says explicitly who authors this work.
 *   2. **The `gh`-authenticated account** — the default, because it is the only identity that is
 *      guaranteed to match the credentials the push will actually use. The email defaults to
 *      GitHub's own `<id>+<login>@users.noreply.github.com`, which links commits to the account
 *      without publishing an inbox.
 *   3. A visibly synthetic fallback, used only when `gh` cannot be reached at all.
 *
 * Nothing here silently picks a winner. Every disagreement — brief vs gh, ambient git vs resolved,
 * the commit already on the branch vs any of them — comes back as a `warnings` entry that the
 * approve sheet and the submit log both print. The operator's instruction was to surface the
 * mismatch, not to resolve it behind their back.
 *
 * THIS IS THE ONLY IDENTITY RESOLVER. The generate stage used to have a second one that fell
 * straight from `brief.gitAuthor` to the synthetic address, skipping step 2 — so with no
 * `gitAuthor` configured every generated commit was authored `git-fos-helper@localhost` and the
 * submit gate below then refused it. Because the author is baked into the commit object, that
 * combination made a paid generate run unshippable and unrecoverable without paying for it again.
 * Both stages now resolve through this function, so what generate commits is what submit accepts.
 */

import type { Brief } from "../config/brief.js";
import type { CommitIdentity } from "../git/index.js";
import { git } from "../git/index.js";
import { ghUser, type GhUser } from "../github/index.js";

/** Where an identity came from — printed on the approve sheet so the choice is never invisible. */
export type IdentitySource = "brief" | "gh" | "fallback";

/** The identity a submitted pull request will be attributed to, plus every disagreement found. */
export interface SubmitIdentity {
  name: string;
  email: string;
  /** Append `Signed-off-by:` — required by any DCO-gated project. Defaults to true. */
  signoff: boolean;
  source: IdentitySource;
  /** The account `gh` is authenticated as, or null when gh could not be reached. */
  ghLogin: string | null;
  /** Human-readable mismatches. Never fatal here; the caller decides what to do with them. */
  warnings: string[];
}

/** The visibly synthetic last resort. Deliberately unusable-looking so it cannot pass unnoticed. */
export const FALLBACK_AUTHOR = { name: "git-fos-helper", email: "git-fos-helper@localhost" };

/** True for an address no upstream project should ever receive a commit from. */
export function isSyntheticEmail(email: string | null | undefined): boolean {
  if (!email) return true;
  const e = email.trim().toLowerCase();
  return e.length === 0 || e.endsWith("@localhost") || e.endsWith(".local") || !e.includes("@");
}

/**
 * The identity the operator asked for, if any.
 *
 * `loadBrief` already validated the shape (both halves present, email looks like one), so this is
 * a plain read — the fields are optional here only because the brief may legitimately omit them,
 * in which case the caller falls back to the gh-authenticated account.
 */
function briefAuthor(brief: Brief): { name?: string; email?: string; signoff: boolean } {
  const signoff = brief.dcoSignoff;
  if (!brief.gitAuthor) return { signoff };
  return { name: brief.gitAuthor.name, email: brief.gitAuthor.email, signoff };
}

/**
 * The operator's ambient global git identity, as `git` itself would use it.
 *
 * Read only so it can be compared and reported. It is explicitly NOT a fallback: borrowing a
 * personal email address for machine-generated commits is exactly the silent choice this module
 * exists to prevent.
 */
export async function ambientGitIdentity(): Promise<{ name: string | null; email: string | null }> {
  const [name, email] = await Promise.all([
    git(["config", "--get", "user.name"], { timeoutMs: 10_000 }),
    git(["config", "--get", "user.email"], { timeoutMs: 10_000 }),
  ]);
  return {
    name: name.code === 0 ? name.stdout.trim() || null : null,
    email: email.code === 0 ? email.stdout.trim() || null : null,
  };
}

/**
 * Resolve the identity a submission will carry, collecting every mismatch as a warning.
 *
 * Costs one read-only `gh api user` call and two `git config` reads. Never throws: an unreachable
 * `gh` degrades to the synthetic fallback with a loud warning, because a dry run must still be
 * able to show the operator what it *would* do.
 *
 * @param brief The operator brief; `gitAuthor`/`dcoSignoff` are honoured when present.
 * @param o.user A pre-fetched `gh` user, to avoid a second lookup in the submit path.
 */
export async function resolveSubmitIdentity(
  brief: Brief,
  o: { user?: GhUser | null; signal?: AbortSignal } = {},
): Promise<SubmitIdentity> {
  const warnings: string[] = [];
  const wanted = briefAuthor(brief);

  let user: GhUser | null = o.user ?? null;
  if (user === null && o.user === undefined) {
    try {
      user = await ghUser({ signal: o.signal });
    } catch (err) {
      warnings.push(
        `could not read the authenticated GitHub account (${(err as Error).message}). ` +
          `Run 'gh auth status' — until then the commit author cannot be verified.`,
      );
    }
  }

  let name: string;
  let email: string;
  let source: IdentitySource;

  if (wanted.name && wanted.email) {
    name = wanted.name;
    email = wanted.email;
    source = "brief";
    if (user && wanted.name !== user.name && wanted.name !== user.login) {
      warnings.push(
        `brief.gitAuthor.name "${wanted.name}" does not match the gh account ` +
          `(${user.login}${user.name ? ` / ${user.name}` : ""}). The PR will be OPENED by ` +
          `${user.login} but the commits will be AUTHORED by "${wanted.name}".`,
      );
    }
  } else if (user) {
    name = user.name?.trim() || user.login;
    email = user.email?.trim() || user.noreplyEmail;
    source = "gh";
  } else {
    name = FALLBACK_AUTHOR.name;
    email = FALLBACK_AUTHOR.email;
    source = "fallback";
    warnings.push(
      `falling back to the synthetic author ${FALLBACK_AUTHOR.name} <${FALLBACK_AUTHOR.email}>. ` +
        `No upstream project should receive a commit from this address.`,
    );
  }

  if (wanted.name && !wanted.email) {
    warnings.push("brief.gitAuthor has a name but no email; ignoring it.");
  }
  if (wanted.email && !wanted.name) {
    warnings.push("brief.gitAuthor has an email but no name; ignoring it.");
  }

  const ambient = await ambientGitIdentity();
  if (ambient.email && ambient.email.toLowerCase() !== email.toLowerCase()) {
    warnings.push(
      `your ambient git identity (${ambient.name ?? "?"} <${ambient.email}>) is NOT what will ` +
        `author these commits (${name} <${email}>). That is intentional — say so explicitly with ` +
        `"gitAuthor" in config/brief.json if you disagree.`,
    );
  }
  if (!wanted.name && !wanted.email) {
    warnings.push(
      `config/brief.json has no "gitAuthor" — defaulting to the gh-authenticated identity. ` +
        `Set it explicitly to pin whose name appears on generated commits: ` +
        `"gitAuthor": { "name": "...", "email": "..." }`,
    );
  }

  return { name, email, signoff: wanted.signoff, source, ghLogin: user?.login ?? null, warnings };
}

/** The git-layer shape, for any caller that needs to author a commit with this identity. */
export function toCommitIdentity(id: SubmitIdentity): CommitIdentity {
  return { name: id.name, email: id.email, signoff: id.signoff, gpgSign: false };
}
