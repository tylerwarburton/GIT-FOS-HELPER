/**
 * Submit — the only irreversible action in the system, and the step where the loop closes.
 *
 * Everything upstream of here is recoverable. A bad qualify costs $0.0004. A bad analyze costs a
 * few dollars. A bad generate produces a worktree nobody has to look at. A pull request opened in
 * a stranger's repository is none of those things: it cannot be un-sent, it is attached to a real
 * GitHub account, and getting it wrong at volume is how an account gets banned. Every design
 * decision in this module follows from that asymmetry.
 *
 * **DRY RUN IS THE DEFAULT.** `submit()` with no explicit `dryRun` rehearses: it runs every gate,
 * resolves the real fork target with read-only calls, renders the exact PR title and body, prints
 * the literal `git push` and `gh pr create` argv, records a `submissions` row flagged `dry_run`,
 * and stops. Turning it off is a deliberate act (`--live`), not a flag the operator must remember
 * to *add* for safety. The one-open-PR budget explicitly does not count dry runs, so rehearsing
 * costs nothing and can be repeated.
 *
 * **AN APPROVAL DESCRIBES CODE, NOT A BRANCH NAME.** The gate the whole system rests on is the
 * `approvedSha` comparison: the human approved a specific diff at a specific commit, so the moment
 * the branch moves past that commit the approval no longer applies to what would be pushed.
 * `ApprovalStaleError` is the most important error in this file. It is checked before the fork
 * lookup, before the push, before anything leaves the machine.
 *
 * **THE GATE ORDER IS THE SAFETY PROPERTY.** Each check is ordered so that the cheapest, most
 * certain refusals happen first, and so that no gate can ever end up downstream of a network write:
 *
 *   1. the artifact exists (worktree, branch, head sha are all on disk)
 *   2. status is `approved`  — the human gate
 *   3. `approvedSha === live head sha` — the human gate still applies to THIS code
 *   4. the worktree is clean — nothing uncommitted is about to be silently excluded
 *   5. the commit author is a real, attributable identity
 *   6. one open PR per repo — enforced here as well as at generate
 *   7. only then: fork, push, open.
 *
 * Zero Claude tokens are spent in this stage. `gh` and `git` do all the work, which is why the
 * whole thing is auditable by reading the argv it prints.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Brief } from "../config/brief.js";
import type { Opportunity, Repo } from "../types.js";
import {
  clonePath,
  git,
  gitOrThrow,
  isClean,
  branchHeadSha,
  statusPorcelain,
  defaultBranchOf,
} from "../git/index.js";
import {
  ensureFork,
  findFork,
  ghUser,
  ghArgvString,
  openPr,
  prCreateArgv,
  predictedForkName,
  quoteForDisplay,
  type ForkTarget,
  type GhUser,
  type OpenPrInput,
} from "../github/index.js";
import { readRepoContext } from "../generate/prompt.js";
import { assertOpenPrSlot, OpenPrSlotError } from "../store/maintenance.js";
import { detachedContext, type StageContext } from "../jobs/types.js";
import { renderPr, summariseValidation } from "./prbody.js";
import { isSyntheticEmail, resolveSubmitIdentity, type SubmitIdentity } from "./identity.js";

export { OpenPrSlotError };
export { renderPr, redactLocalPaths, summariseValidation, DEFAULT_AI_DISCLOSURE } from "./prbody.js";
export {
  ambientGitIdentity,
  isSyntheticEmail,
  resolveSubmitIdentity,
  toCommitIdentity,
  FALLBACK_AUTHOR,
  type IdentitySource,
  type SubmitIdentity,
} from "./identity.js";

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/** Thrown when submit is asked to push something no human approved. */
export class NotApprovedError extends Error {
  constructor(
    readonly opportunityId: number,
    readonly status: string,
  ) {
    super(
      `opportunity #${opportunityId} is "${status}", not "approved". Nothing is pushed without an ` +
        `explicit approval. Review the change and run: gfh approve ${opportunityId} --yes`,
    );
    this.name = "NotApprovedError";
  }
}

/**
 * Thrown when the branch moved after approval.
 *
 * This is the core safety property of the whole system: an approval names specific code. If the
 * head sha no longer matches what was approved, the human said "go" about something else.
 */
export class ApprovalStaleError extends Error {
  constructor(
    readonly opportunityId: number,
    readonly approvedSha: string | null,
    readonly headSha: string,
  ) {
    super(
      `opportunity #${opportunityId}: the branch has moved since it was approved ` +
        `(approved ${short(approvedSha)}, head is now ${short(headSha)}). An approval describes ` +
        `specific code, not a branch name, so it no longer applies. Re-review the diff and run: ` +
        `gfh approve ${opportunityId} --yes`,
    );
    this.name = "ApprovalStaleError";
  }
}

/** Thrown when the worktree has uncommitted changes — they would be silently left behind. */
export class DirtyWorktreeError extends Error {
  constructor(
    readonly opportunityId: number,
    readonly worktreePath: string,
    readonly paths: string[],
  ) {
    super(
      `opportunity #${opportunityId}: the worktree has ${paths.length} uncommitted change(s) ` +
        `(${paths.slice(0, 5).join(", ")}). Pushing now would silently exclude them. ` +
        `Commit or discard them in ${worktreePath}, then re-approve.`,
    );
    this.name = "DirtyWorktreeError";
  }
}

/** Thrown when there is no artifact to submit — nothing was generated, or it was reclaimed. */
export class MissingArtifactError extends Error {
  constructor(
    readonly opportunityId: number,
    readonly reason: string,
  ) {
    super(
      `opportunity #${opportunityId} has nothing to submit: ${reason}. ` +
        `Run: gfh generate ${opportunityId} --live`,
    );
    this.name = "MissingArtifactError";
  }
}

/**
 * Thrown when the commit on the branch is authored by an address no project should receive.
 *
 * The generate stage commits with `brief.gitAuthor`. When that key is absent the commit carries
 * the deliberately synthetic `git-fos-helper@localhost` fallback, and pushing it upstream would
 * produce a pull request from an unattributable author. Refusing here is the last place it can be
 * caught for free — note the check is on the COMMIT already on the branch, so setting `gitAuthor`
 * after the fact is not enough: the opportunity must be re-generated.
 */
export class AuthorIdentityError extends Error {
  constructor(
    readonly opportunityId: number,
    readonly author: string,
    readonly resolved: string,
  ) {
    super(
      `opportunity #${opportunityId}: the commit is authored by ${author}, which is not a real ` +
        `attributable identity. The submission would appear to come from nobody.\n` +
        `  Fix: add "gitAuthor": { "name": "...", "email": "..." } to config/brief.json, then ` +
        `re-run generate (the author is baked into the existing commit).\n` +
        `  Resolved identity for this submission would be: ${resolved}\n` +
        `  Override deliberately with --allow-synthetic-author if you understand the consequence.`,
    );
    this.name = "AuthorIdentityError";
  }
}

function short(sha: string | null): string {
  return sha ? sha.slice(0, 12) : "(none)";
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/** Remote name used inside the shared clone for the push target. Idempotent and namespaced. */
export const FORK_REMOTE = "gfh-fork";

/**
 * Route git's credential lookup through `gh`.
 *
 * The git runner deliberately makes credential prompts impossible (`GIT_TERMINAL_PROMPT=0`,
 * neutered askpass), which means a push has no way to authenticate unless a helper is configured.
 * Rather than depending on the operator having run `gh auth setup-git`, the push asks `gh` for the
 * credential directly. The empty first value RESETS the helper list — `credential.helper` is
 * multi-valued and appending without a reset would leave a broken helper ahead of ours.
 *
 * No token is read, stored or logged by this process: git talks to gh, gh talks to its own
 * keychain entry.
 */
export const CREDENTIAL_ARGS: readonly string[] = [
  "-c",
  "credential.https://github.com.helper=",
  "-c",
  "credential.https://github.com.helper=!gh auth git-credential",
];

/** Everything decided before the network. A plan is renderable, printable and side-effect free. */
export interface SubmitPlan {
  opportunityId: number;
  repoId: number;
  /** Upstream "owner/name" the PR is opened against. */
  baseRepo: string;
  baseBranch: string;
  /** Where the PR itself is opened. `fork` is the safe integration-smoke target. */
  target: "upstream" | "fork";
  /** Resolved PR repository, or the predicted fork name during a disconnected dry run. */
  prRepo: string;
  branch: string;
  baseSha: string;
  headSha: string;
  worktreePath: string;
  /** Push target. Null in a dry run when no fork exists yet. */
  forkFullName: string | null;
  pushUrl: string | null;
  /** `owner:branch` across repos, plain `branch` when pushing to the base repo. */
  headRef: string | null;
  isOwnRepo: boolean;
  /** True when the live path would have to create the fork first. */
  forkWouldBeCreated: boolean;
  title: string;
  body: string;
  draft: boolean;
  identity: SubmitIdentity;
  /** The author recorded on the commit that would be pushed, as git reports it. */
  commitAuthor: string;
  commitSignedOff: boolean;
  filesChanged: number;
  insertions: number;
  deletions: number;
  /**
   * `brief.maxOpenPrsPerRepo`, carried on the plan so the submitter can re-assert it against the
   * database at the last possible moment. Without it on the plan the only enforcement was the
   * orchestrator's pre-flight count, which is several awaits away from the write it protects.
   */
  maxOpenPrsPerRepo: number | null;
  /** Literal argv, for the dry run's "this is exactly what would run". */
  pushArgv: string[];
  prArgv: string[];
  warnings: string[];
  dryRun: boolean;
}

export interface SubmitOptions {
  ctx?: StageContext;
  /** **Defaults to TRUE.** Only an explicit false pushes anything. */
  dryRun?: boolean;
  /** Open the PR as a draft. */
  draft?: boolean;
  /** `--force-with-lease` on the push, for a re-submission after a re-generate. */
  forcePush?: boolean;
  /** Push even though the commit author is unattributable. Deliberate, logged, never default. */
  allowSyntheticAuthor?: boolean;
  /** Open the PR against upstream (default) or against the operator's fork. */
  target?: "upstream" | "fork";
  /** Pre-fetched gh user, to avoid a second lookup. */
  user?: GhUser | null;
  /**
   * Build the plan for the *pre-approval* review sheet: the approval gate has not been passed yet
   * by definition, so it is skipped and reported as a warning instead.
   *
   * A preview plan is FORCED to `dryRun: true`, so even handing one to a live submitter cannot
   * push anything. Use `previewSubmit()` rather than setting this by hand.
   */
  preview?: boolean;
}

/** What one submit attempt did. `dryRun` true means nothing left the machine. */
export interface SubmitOutcome {
  dryRun: boolean;
  pushed: boolean;
  prUrl: string | null;
  prNumber: number | null;
  plan: SubmitPlan;
}

/**
 * Resolve whether this submission is a rehearsal.
 *
 * The default is TRUE and the brief can only *keep* it true: `dryRunSubmit: false` in the brief is
 * honoured, but an explicit per-call value always wins, so `gfh submit <id>` with no flags is a
 * rehearsal no matter what the config says. Safety defaults that a config file can silently switch
 * off are not defaults.
 */
export function resolveDryRun(brief: Brief, explicit?: boolean): boolean {
  if (typeof explicit === "boolean") return explicit;
  // `!== false` and not a bare read: only a literal false may turn the rehearsal off. A Brief that
  // reached here without going through loadBrief (a test fixture, a structural cast, a future
  // caller) used to return `undefined` from a function typed `boolean` — falsy, so the plan went
  // LIVE. A default that only exists in another file is exactly the kind this module refuses.
  return brief.dryRunSubmit !== false;
}

/** Render a git/gh argv the operator can paste into a shell. Display only — nothing is shelled. */
export function argvString(command: string, args: readonly string[]): string {
  return [command, ...args].map(quoteForDisplay).join(" ");
}

/**
 * Build the full submit plan, running every pre-network gate.
 *
 * Pure with respect to GitHub: the only calls it makes are read-only (`gh api user`, a fork
 * lookup) plus local git reads. It never creates, pushes or opens anything, which is what lets the
 * dry run and the live run share one code path and produce identical text.
 *
 * @throws MissingArtifactError, ApprovalStaleError, DirtyWorktreeError, AuthorIdentityError
 */
export async function buildSubmitPlan(
  opp: Opportunity,
  repo: Repo,
  brief: Brief,
  opts: SubmitOptions = {},
): Promise<SubmitPlan> {
  const ctx = opts.ctx ?? detachedContext();
  // A preview can only ever rehearse, whatever the caller or the brief asked for.
  const dryRun = opts.preview ? true : resolveDryRun(brief, opts.dryRun);
  const warnings: string[] = [];

  // --- 1. the artifact exists ---------------------------------------------
  if (!opp.worktreePath || !opp.branchName || !opp.headSha || !opp.baseSha) {
    throw new MissingArtifactError(
      opp.id,
      "no generated branch, worktree or head commit is recorded",
    );
  }
  const worktreePath = resolve(opp.worktreePath);
  if (!existsSync(worktreePath)) {
    throw new MissingArtifactError(
      opp.id,
      `its worktree ${worktreePath} is gone (a boot sweep or a manual clean reclaimed it)`,
    );
  }

  // --- 2/3. the approval still applies to THIS code ------------------------
  ctx.phase("gates", "verifying the approval still describes this commit…");
  // Resolve the BRANCH ref, not HEAD: `pushArgvFor` sends refs/heads/<branch>, and in a detached
  // worktree those two are free to diverge. `branchHeadSha` also refuses a detached HEAD outright.
  const headSha = await branchHeadSha(worktreePath, opp.branchName);
  if (opts.preview) {
    warnings.push(
      opp.approvedSha === headSha
        ? "already approved at this commit."
        : "NOT YET APPROVED — this is what would be submitted once you approve it.",
    );
  } else if (!opp.approvedSha || opp.approvedSha !== headSha) {
    throw new ApprovalStaleError(opp.id, opp.approvedSha, headSha);
  }
  if (opp.headSha !== headSha) {
    // The approval matches the tree, but the recorded artifact does not — the diff on the review
    // screen is not the diff that would be pushed.
    warnings.push(
      `the recorded artifact head (${short(opp.headSha)}) differs from the live branch head ` +
        `(${short(headSha)}); the stored patch may be stale.`,
    );
  }

  // --- 4. nothing uncommitted ---------------------------------------------
  if (!(await isClean(worktreePath))) {
    const entries = await statusPorcelain(worktreePath);
    if (!opts.preview) throw new DirtyWorktreeError(opp.id, worktreePath, entries.map((e) => e.path));
    warnings.push(
      `the worktree has ${entries.length} uncommitted change(s); submit will refuse until they ` +
        `are committed or discarded.`,
    );
  }

  // --- 5. a real, attributable author -------------------------------------
  const identity = await resolveSubmitIdentity(brief, { user: opts.user, signal: ctx.signal });
  warnings.push(...identity.warnings);

  const commitAuthor = await gitOrThrow(["log", "-1", "--format=%an <%ae>", headSha], {
    cwd: worktreePath,
  });
  const commitBody = await gitOrThrow(["log", "-1", "--format=%B", headSha], { cwd: worktreePath });
  const commitSignedOff = /^signed-off-by:/im.test(commitBody);
  const authorEmail = commitAuthor.match(/<([^>]*)>/)?.[1] ?? "";

  if (isSyntheticEmail(authorEmail)) {
    // A rehearsal reports the problem rather than refusing to rehearse — the operator needs to SEE
    // the sheet to understand what to fix. Only the live path is fatal.
    if (!opts.allowSyntheticAuthor && !opts.preview && !dryRun) {
      throw new AuthorIdentityError(opp.id, commitAuthor, `${identity.name} <${identity.email}>`);
    }
    warnings.push(
      `the commit is authored by ${commitAuthor}, which is not an attributable identity. ` +
        (opts.allowSyntheticAuthor
          ? `--allow-synthetic-author was given, so it would be pushed anyway.`
          : `submit --live will REFUSE this. Fix "gitAuthor" in config/brief.json and re-run ` +
            `generate, or override with --allow-synthetic-author.`),
    );
  } else if (authorEmail.toLowerCase() !== identity.email.toLowerCase()) {
    warnings.push(
      `the commit is authored by ${commitAuthor} but this submission resolves to ` +
        `${identity.name} <${identity.email}>. GitHub will attribute the commit to the former ` +
        `and the pull request to ${identity.ghLogin ?? "the authenticated account"}.`,
    );
  }
  if (identity.signoff && !commitSignedOff) {
    warnings.push(
      `DCO sign-off is enabled but the commit has no "Signed-off-by:" trailer. ` +
        `A DCO-gated project will reject this pull request.`,
    );
  }

  // --- the push target -----------------------------------------------------
  ctx.phase("fork", "resolving the push target…");
  let fork: ForkTarget | null = null;
  let forkWouldBeCreated = false;
  let login = identity.ghLogin;
  try {
    fork = await findFork(repo.fullName, { signal: ctx.signal, login: login ?? undefined });
    if (!fork) {
      forkWouldBeCreated = true;
      login = login ?? (await ghUser({ signal: ctx.signal })).login;
      warnings.push(
        `no fork of ${repo.fullName} exists under ${login} yet; the live submit would create ` +
          `${predictedForkName(repo.fullName, login)} first.`,
      );
    }
  } catch (err) {
    if (!dryRun) throw err;
    warnings.push(`could not resolve the fork target: ${(err as Error).message}`);
  }

  const branch = opp.branchName;
  const forkFullName =
    fork?.forkFullName ?? (login ? predictedForkName(repo.fullName, login) : null);
  const isOwnRepo = fork?.isOwnRepo ?? false;
  const headRef = isOwnRepo
    ? branch
    : forkFullName
      ? `${forkFullName.split("/")[0]}:${branch}`
      : null;

  const baseBranch = repo.defaultBranch ?? (await safeDefaultBranch(worktreePath));
  const target = opts.target ?? "upstream";
  if (target === "fork" && !forkFullName) {
    throw new Error(
      `cannot plan a fork-target pull request without resolving the authenticated GitHub login; ` +
        `run gh auth status and try again`,
    );
  }
  const prRepo = target === "fork" ? forkFullName! : repo.fullName;
  const prHeadRef = target === "fork" ? branch : (headRef ?? `${login ?? "<your-login>"}:${branch}`);

  // --- the text ------------------------------------------------------------
  const repoContext = readRepoContext(worktreePath, repo);
  const rendered = renderPr({
    opp,
    repo,
    brief,
    prTemplate: repoContext.prTemplate,
    validationSummary: summariseValidation(opp.validation),
    redactPaths: [worktreePath, clonePath(repo.fullName), process.cwd()],
  });
  warnings.push(...rendered.warnings);

  const prInput: OpenPrInput = {
    baseRepo: prRepo,
    baseBranch,
    headRef: prHeadRef,
    title: rendered.title,
    body: rendered.body,
    draft: opts.draft ?? false,
  };

  return {
    opportunityId: opp.id,
    repoId: repo.id,
    baseRepo: repo.fullName,
    baseBranch,
    target,
    prRepo,
    branch,
    baseSha: opp.baseSha,
    headSha,
    worktreePath,
    forkFullName,
    pushUrl: fork?.pushUrl ?? (forkFullName ? `https://github.com/${forkFullName}.git` : null),
    headRef: prHeadRef,
    isOwnRepo,
    forkWouldBeCreated,
    title: rendered.title,
    body: rendered.body,
    draft: opts.draft ?? false,
    identity,
    commitAuthor,
    commitSignedOff,
    filesChanged: opp.filesChanged ?? 0,
    insertions: opp.insertions ?? 0,
    deletions: opp.deletions ?? 0,
    maxOpenPrsPerRepo: brief.maxOpenPrsPerRepo,
    pushArgv: pushArgvFor(branch, opts.forcePush === true),
    prArgv: prCreateArgv(prInput),
    warnings,
    dryRun,
  };
}

/**
 * Build the plan for the approve sheet, before any approval exists.
 *
 * Identical to `buildSubmitPlan` except that the approval gate is reported rather than enforced —
 * which is the point, since the operator is about to decide. The returned plan is forced to
 * `dryRun: true`, so it cannot push anything even by mistake.
 */
export async function previewSubmit(
  opp: Opportunity,
  repo: Repo,
  brief: Brief,
  opts: SubmitOptions = {},
): Promise<SubmitPlan> {
  return buildSubmitPlan(opp, repo, brief, { ...opts, preview: true, dryRun: true });
}

/** The literal `git` argv used to push the branch to the fork. Exported so the dry run can print it. */
export function pushArgvFor(branch: string, force = false): string[] {
  return [
    ...CREDENTIAL_ARGS,
    "push",
    ...(force ? ["--force-with-lease"] : []),
    "--set-upstream",
    FORK_REMOTE,
    `refs/heads/${branch}:refs/heads/${branch}`,
  ];
}

/** Best-effort default branch when the repo row has none recorded. */
async function safeDefaultBranch(dir: string): Promise<string> {
  try {
    return await defaultBranchOf(dir);
  } catch {
    return "main";
  }
}

// ---------------------------------------------------------------------------
// The stage
// ---------------------------------------------------------------------------

export interface Submitter {
  /**
   * Execute a plan. Implementations MUST honour `plan.dryRun` by doing nothing observable
   * outside this machine.
   */
  submit(plan: SubmitPlan, opts?: SubmitOptions): Promise<SubmitOutcome>;
}

/**
 * The real submitter: fork, push, open.
 *
 * Mirrors the ClaudeAnalyzer/StubAnalyzer shape used everywhere a stage has consequences. Here the
 * consequence is not money but irreversibility, and the dry-run branch inside `submit` is the
 * primary safety mechanism — it is checked before the first mutating call and there is exactly one
 * of them.
 */
export class GhSubmitter implements Submitter {
  async submit(plan: SubmitPlan, opts: SubmitOptions = {}): Promise<SubmitOutcome> {
    const ctx = opts.ctx ?? detachedContext();

    // Everything the operator needs to audit the action goes into the job log on BOTH paths, so a
    // live submission is exactly as inspectable after the fact as a rehearsal was before it.
    logPlan(plan, ctx);

    if (plan.dryRun) {
      ctx.log("DRY RUN — nothing was sent to GitHub. Re-run with --live to submit for real.");
      return { dryRun: true, pushed: false, prUrl: null, prNumber: null, plan };
    }

    // --- the only mutating section in the codebase --------------------------
    ctx.throwIfCancelled();

    // The one-open-PR invariant, re-asserted inside a write transaction as the LAST thing before
    // the first irreversible call. The orchestrator's pre-flight count happens before the plan is
    // built, and building a plan performs several awaits (`gh api user`, the fork lookup, git
    // reads) — a window in which another submit on the same repo can pass the same count and start
    // pushing. That window was survivable only because submit was a foreground CLI command;
    // running it through the job spine makes it real. See `store/maintenance.ts` for why the check
    // has to count in-flight `submitting` opportunities as well as open submissions.
    assertOpenPrSlot({
      repoId: plan.repoId,
      opportunityId: plan.opportunityId,
      cap: plan.maxOpenPrsPerRepo,
    });

    ctx.phase("fork", `ensuring a fork of ${plan.baseRepo}…`);
    const fork = await ensureFork(plan.baseRepo, {
      signal: ctx.signal,
      login: plan.identity.ghLogin ?? undefined,
    });
    if (fork.created) ctx.log(`created fork ${fork.forkFullName}`);

    ctx.throwIfCancelled();
    ctx.phase("push", `pushing ${plan.branch} to ${fork.forkFullName}…`);
    await pushBranch(plan, fork.pushUrl, ctx);
    ctx.log(`pushed ${plan.headSha.slice(0, 12)} to ${fork.forkFullName}:${plan.branch}`);

    ctx.throwIfCancelled();
    const prRepo = plan.target === "fork" ? fork.forkFullName : plan.baseRepo;
    ctx.phase("pr", `opening the pull request against ${prRepo}…`);
    const headRef = plan.target === "fork"
      ? plan.branch
      : fork.isOwnRepo
        ? plan.branch
        : `${fork.forkFullName.split("/")[0]}:${plan.branch}`;
    const result = await openPr(
      {
        baseRepo: prRepo,
        baseBranch: plan.baseBranch,
        headRef,
        title: plan.title,
        body: plan.body,
        draft: plan.draft,
      },
      { signal: ctx.signal },
    );
    ctx.log(`opened ${result.url}`);

    return {
      dryRun: false,
      pushed: true,
      prUrl: result.url,
      prNumber: result.number,
      plan: { ...plan, forkFullName: fork.forkFullName, pushUrl: fork.pushUrl, headRef, prRepo },
    };
  }
}

/**
 * The offline submitter. Never spawns `gh`, never touches the network, and reports a plainly fake
 * URL so a stub run can never be mistaken for a real submission in the database.
 *
 * Its purpose is the same as StubGenerator's: exercise the whole approve → submit → record path
 * for free, including the store writes and the status transitions.
 */
export class StubSubmitter implements Submitter {
  async submit(plan: SubmitPlan, opts: SubmitOptions = {}): Promise<SubmitOutcome> {
    const ctx = opts.ctx ?? detachedContext();
    logPlan(plan, ctx);
    ctx.log("STUB — no fork, no push, no pull request. Nothing left this machine.");
    return {
      dryRun: true,
      pushed: false,
      prUrl: `https://example.invalid/${plan.baseRepo}/pull/0`,
      prNumber: null,
      plan,
    };
  }
}

/**
 * The confirm sheet, as one block of text.
 *
 * It lives here rather than in the CLI because it is the *stage's* statement of what it is about
 * to do, and the approve screen, the dry run and any future HTML view must all say the same thing.
 * It deliberately names the fork target, the head branch, the base repo and the base branch — the
 * four facts that decide where a change ends up — and then shows the exact title and body.
 */
export function formatSubmitSheet(plan: SubmitPlan): string {
  const rule = "─".repeat(72);
  const lines: string[] = [rule];
  const row = (k: string, v: string): void => {
    lines.push(`  ${k.padEnd(12)} ${v}`);
  };
  row("base repo", plan.baseRepo);
  row("PR target", `${plan.prRepo} (${plan.target})`);
  row("base branch", plan.baseBranch);
  row("head", plan.headRef ?? `(no fork yet — would be ${plan.forkFullName ?? "?"})`);
  row(
    "fork",
    `${plan.forkFullName ?? "(none)"}${plan.forkWouldBeCreated ? "   [would be CREATED]" : ""}`,
  );
  row("commit", `${plan.headSha.slice(0, 12)} (base ${plan.baseSha.slice(0, 12)})`);
  row("diff", `${plan.filesChanged} file(s) +${plan.insertions}/-${plan.deletions}`);
  row(
    "author",
    `${plan.commitAuthor}${plan.commitSignedOff ? "   [signed off]" : "   [NO DCO sign-off]"}`,
  );
  row("identity", `${plan.identity.name} <${plan.identity.email}> (from ${plan.identity.source})`);
  row("gh account", plan.identity.ghLogin ?? "(unknown — gh is not reachable)");
  row("worktree", plan.worktreePath);
  row("review", `git -C "${plan.worktreePath}" diff ${plan.baseSha}..${plan.headSha}`);
  lines.push(rule);
  for (const w of plan.warnings) lines.push(`  ⚠ ${w}`);
  if (plan.warnings.length) lines.push(rule);
  lines.push(`  PR TITLE`, `  ${plan.title}`, "");
  lines.push(`  PR BODY`, ...plan.body.split("\n").map((l) => `  │ ${l}`));
  lines.push(rule);
  return lines.join("\n");
}

/** Write the full rehearsal to the job log: the argv, the identity and the rendered body. */
function logPlan(plan: SubmitPlan, ctx: StageContext): void {
  ctx.log(`base      ${plan.baseRepo} @ ${plan.baseBranch}`);
  ctx.log(`PR target ${plan.prRepo} (${plan.target})`);
  ctx.log(`head      ${plan.headRef ?? "(fork not created yet)"} @ ${plan.headSha.slice(0, 12)}`);
  ctx.log(`author    ${plan.commitAuthor}${plan.commitSignedOff ? " (signed off)" : ""}`);
  ctx.log(`identity  ${plan.identity.name} <${plan.identity.email}> (from ${plan.identity.source})`);
  ctx.log(
    `diff      ${plan.filesChanged} file(s) +${plan.insertions}/-${plan.deletions} · ${plan.baseSha.slice(0, 12)}..${plan.headSha.slice(0, 12)}`,
  );
  for (const w of plan.warnings) ctx.log(`⚠ ${w}`, { warning: true });
  ctx.log(`$ ${argvString("git", ["-C", plan.worktreePath, ...plan.pushArgv])}`);
  ctx.log(`$ ${ghArgvString(plan.prArgv)}   # body on stdin`);
  ctx.log(`--- PR title ---\n${plan.title}`);
  ctx.log(`--- PR body ---\n${plan.body}`);
}

/**
 * Push the plan's branch to `pushUrl`, configuring the remote first.
 *
 * Split out of `GhSubmitter` so the mechanically risky half — remote setup, the credential
 * indirection, the exact refspec, the failure message — is testable against a local bare
 * repository without a network or a GitHub account.
 *
 * @throws Error naming the two recoverable causes (a diverged remote branch, missing credentials).
 */
export async function pushBranch(
  plan: SubmitPlan,
  pushUrl: string,
  ctx: StageContext,
): Promise<void> {
  await setPushRemote(plan.worktreePath, pushUrl, ctx);
  const push = await git(plan.pushArgv, {
    cwd: plan.worktreePath,
    signal: ctx.signal,
    timeoutMs: 10 * 60_000,
  });
  if (push.code !== 0) {
    throw new Error(
      `push to ${pushUrl} failed (exit ${push.code}): ${push.stderr || "(no stderr)"}\n` +
        `  If the branch already exists upstream with different commits, re-run with --force-push.\n` +
        `  If this is a credential failure, run: gh auth setup-git`,
    );
  }
}

/**
 * Point the fork remote at the right URL, creating it if absent.
 *
 * Idempotent because worktrees share the clone's config: every opportunity on one repo reuses the
 * same remote, and the URL is re-asserted each time in case the fork was renamed.
 */
async function setPushRemote(worktreePath: string, url: string, ctx: StageContext): Promise<void> {
  const existing = await git(["remote", "get-url", FORK_REMOTE], { cwd: worktreePath });
  if (existing.code === 0) {
    if (existing.stdout.trim() !== url) {
      await gitOrThrow(["remote", "set-url", FORK_REMOTE, url], { cwd: worktreePath });
      ctx.log(`repointed remote ${FORK_REMOTE} → ${url}`);
    }
    return;
  }
  await gitOrThrow(["remote", "add", FORK_REMOTE, url], { cwd: worktreePath });
  ctx.log(`added remote ${FORK_REMOTE} → ${url}`);
}

// ---------------------------------------------------------------------------
// Tracking
// ---------------------------------------------------------------------------

/**
 * Map a GitHub PR state onto our submission outcome vocabulary.
 *
 * `CHANGES_REQUESTED` beats an open state deliberately: the actionable fact for the operator is
 * that a maintainer asked for something, not that the PR is technically still open.
 */
export function outcomeFor(state: string, reviewDecision: string | null): {
  outcome: "pending" | "merged" | "rejected" | "changes_requested";
  feedback: string | null;
} {
  const s = state.toUpperCase();
  if (s === "MERGED") return { outcome: "merged", feedback: null };
  if (s === "CLOSED") return { outcome: "rejected", feedback: "closed without merging" };
  if ((reviewDecision ?? "").toUpperCase() === "CHANGES_REQUESTED") {
    return { outcome: "changes_requested", feedback: "maintainer requested changes" };
  }
  return { outcome: "pending", feedback: null };
}
