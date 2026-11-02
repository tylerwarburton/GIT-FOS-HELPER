/**
 * Generate stage — the first half of G3: turn an elected opportunity into a real, reviewable diff.
 *
 * Until this module existed the pipeline terminated at `identified`. `src/generate/` was absent
 * and `orchestrator/index.ts:164` was a comment; every opportunity row sat in its initial state
 * forever and 13 of the 14 statuses were unreachable. This is where the state machine starts
 * moving and where the tool first writes code.
 *
 * FOUR THINGS ARE LOAD-BEARING, and each replaces something that was broken or absent:
 *
 * **1. The diff comes from git, never from the model.** We do not ask for a patch and we never
 * apply one. The model edits files inside an isolated worktree; `git diff` is then the sole record
 * of what changed. The model's `filesTouched` list is a *claim*, cross-checked against
 * `git status --porcelain` before the commit, and a mismatch is surfaced as an amber "touched
 * files it did not declare" warning rather than accepted silently.
 *
 * **2. A worktree, never the shared clone.** The analyze stage runs an agentic session inside
 * `data/repos/<repo>`; anything it leaves behind would contaminate every subsequent diff. Each
 * opportunity gets a disposable checkout branched from a pinned base sha, so two opportunities on
 * one repo cannot collide, a crash is reclaimable by the boot sweep, and the base clone stays
 * pristine. A crashed generate must not poison the clone — previously there was no cleanup at all.
 *
 * **3. `{"changed": false}` is a first-class outcome.** A stage that can only succeed will invent
 * work, and inventing work is exactly what this project exists not to do. An honest refusal is
 * cheap, correct, and moves the opportunity back to `identified` with the reason recorded.
 *
 * **4. Two implementations behind one interface,** mirroring ClaudeAnalyzer/StubAnalyzer.
 * `StubGenerator` produces a REAL worktree, a REAL commit and a REAL patch artifact without
 * calling Claude, so the whole review → approve → submit loop — and every test of it — runs for
 * free. That is not a toy: Steps 6 and 7 depend on it being genuinely representative.
 *
 * The stage deliberately does NOT run the target project's test suite. Executing a third party's
 * lifecycle scripts is arbitrary code execution and the sandbox posture is an open question for
 * the operator (PLAN §6.1). Verification belongs to the validate stage, which will run in whatever
 * containment is decided. The prompt tells the model the same thing in as many words.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { claudeSpecDefaults, type Brief } from "../config/brief.js";
import type { Opportunity, Repo } from "../types.js";
import { ClaudeRunError, extractJson, type ClaudeUsage } from "../claude/index.js";
import { runStageClaude } from "../jobs/claude.js";
import { detachedContext, type StageContext } from "../jobs/types.js";
import {
  commitAll,
  createWorktree,
  diffStat,
  diffText,
  isClean,
  refreshBase,
  stubBase,
  removeWorktree,
  undeclaredChanges,
  worktreePathFor,
  writeDiffArtifact,
  type CommitIdentity,
  type Worktree,
} from "../git/index.js";
import { resolveSubmitIdentity, toCommitIdentity } from "../submit/identity.js";
import { buildGeneratePrompt, coerceDecision, readRepoContext, type GenerateDecision } from "./prompt.js";

export * from "./gate.js";
export {
  buildGeneratePrompt,
  coerceDecision,
  readRepoContext,
  type GenerateDecision,
  type RepoContext,
} from "./prompt.js";

/**
 * The produced change, exactly as git recorded it.
 *
 * `baseSha`/`headSha` bound the diff and are what the approve gate pins against: an approval
 * describes specific code, so the moment the branch moves past `headSha` the human's "go" no
 * longer applies to what would be pushed.
 */
export interface GenerateArtifact {
  branch: string;
  worktreePath: string;
  baseSha: string;
  headSha: string;
  /** Absolute path of the unified patch under data/diffs/. */
  diffPath: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  /** `git diff --stat`, verbatim — the compact human summary. */
  statText: string;
  commitMessage: string;
  summary: string;
  /** What the model said it touched. */
  filesTouched: string[];
  /** What git saw change that the model did not declare. Non-empty ⇒ amber warning in the UI. */
  undeclaredFiles: string[];
  prTitle: string;
  prBody: string;
}

/** Outcome of one generate attempt. A null artifact with a reason is an honest no-op, not a failure. */
export interface GenerateOutcome {
  artifact: GenerateArtifact | null;
  usage: Partial<ClaudeUsage>;
  /** Why nothing was produced, when `artifact` is null. */
  reason?: string;
}

/** Where a run is about to work, reported the instant it is known and before the model call. */
export interface WorkspaceInfo {
  branchName: string;
  worktreePath: string;
  baseSha: string;
  cloneDir: string;
  defaultBranch: string;
}

export interface GenerateOptions {
  ctx?: StageContext;
  /** Lowered `--max-budget-usd` when the cumulative cap leaves less headroom than the tier. */
  maxBudgetUsd?: number;
  /**
   * Called as soon as the worktree exists, BEFORE the long model call.
   *
   * The orchestrator persists the location here. Committing it first is what makes a crashed
   * generate observable: without it a SIGKILLed run leaves an orphaned checkout with nothing in
   * the database pointing at it, and the boot sweep cannot tell debris from live work.
   */
  onWorkspace?: (w: WorkspaceInfo) => void;
  /** Keep the worktree after a failure, for debugging. Off by default — debris poisons reviews. */
  keepWorktreeOnFailure?: boolean;
}

export interface Generator {
  /**
   * Produce a committed change for one elected opportunity.
   *
   * The caller is responsible for the gates (election, budget, one-open-PR), the status
   * transitions and the cost row; this owns the physical work and its cleanup.
   */
  generate(
    opp: Opportunity,
    repo: Repo,
    brief: Brief,
    opts?: GenerateOptions,
  ): Promise<GenerateOutcome>;
}

/** Lease window persisted alongside the worktree, so a SIGKILL cannot strand `generating`. */
export const GENERATE_LEASE_MS = 30 * 60_000;

// ---------------------------------------------------------------------------
// Commit identity
// ---------------------------------------------------------------------------

/**
 * Resolve the identity generated commits are authored with.
 *
 * Delegates to `resolveSubmitIdentity` — the SAME resolver the submit gate checks against — so
 * the two can never disagree. They used to: this stage fell from `brief.gitAuthor` straight to a
 * synthetic `git-fos-helper@localhost`, while submit falls back to the gh-authenticated account
 * and REFUSES a synthetic author on the live path. With no `gitAuthor` configured (the shipped
 * state) every paid generate run therefore produced a commit that submit was guaranteed to
 * reject, and since the author is baked into the commit object the only fix was to re-generate
 * and pay again.
 *
 * Costs one read-only `gh api user` call and two `git config` reads. Warnings are surfaced to the
 * job log rather than swallowed: whose name ends up on a stranger's pull request is not a detail
 * to resolve silently.
 */
export async function commitIdentityFor(
  brief: Brief,
  o: { signal?: AbortSignal; log?: (msg: string) => void } = {},
): Promise<CommitIdentity> {
  const resolved = await resolveSubmitIdentity(brief, { signal: o.signal });
  for (const w of resolved.warnings) o.log?.(`commit identity: ${w}`);
  return toCommitIdentity(resolved);
}

// ---------------------------------------------------------------------------
// Shared physical flow
// ---------------------------------------------------------------------------

/** What a concrete generator does inside the prepared worktree. Returns the model's report. */
type EditStep = (worktree: Worktree, ctx: StageContext) => Promise<{
  decision: GenerateDecision;
  usage: Partial<ClaudeUsage>;
}>;

/**
 * Prepare a worktree, run `edit`, then let git decide what actually happened.
 *
 * Both generators share this so the stub cannot drift from the real path: the same refresh, the
 * same pinned base sha, the same undeclared-file cross-check, the same commit, the same patch
 * artifact, the same cleanup. Only the middle step differs.
 */
async function runInWorktree(
  opp: Opportunity,
  repo: Repo,
  brief: Brief,
  opts: GenerateOptions,
  edit: EditStep,
): Promise<GenerateOutcome> {
  const ctx = opts.ctx ?? detachedContext({ mode: "stub" });

  ctx.phase("refresh", `refreshing ${repo.fullName}…`);
  // Pins the base commit every artifact is anchored to, and upgrades the legacy --depth 1 clones
  // that cannot host a rebaseable branch. Stub mode takes the offline fixture instead: the stub
  // research shortlist names repos that do not exist on GitHub, and a stage that reaches for the
  // network is not stubbed.
  const base =
    ctx.mode === "stub"
      ? await stubBase(repo)
      : await refreshBase(repo, { signal: ctx.signal });
  ctx.throwIfCancelled();

  ctx.phase("worktree", `creating an isolated checkout for opportunity #${opp.id}…`);
  // force: a previous run that was SIGKILLed leaves a checkout behind; reclaiming it is correct
  // here because the caller has already proved (via the lease) that nobody else holds it.
  const worktree = await createWorktree(repo, opp.id, opp.title, {
    baseSha: base.baseSha,
    cloneDir: base.path,
    force: existsSync(worktreePathFor(repo.fullName, opp.id)),
    signal: ctx.signal,
  });

  opts.onWorkspace?.({
    branchName: worktree.branch,
    worktreePath: worktree.path,
    baseSha: worktree.baseSha,
    cloneDir: worktree.cloneDir,
    defaultBranch: base.defaultBranch,
  });
  ctx.log(`worktree ${worktree.path} on ${worktree.branch} @ ${worktree.baseSha.slice(0, 12)}`);

  let usage: Partial<ClaudeUsage> = {};
  try {
    ctx.throwIfCancelled();
    const result = await edit(worktree, ctx);
    usage = result.usage;
    const decision = result.decision;

    // --- the model declined, or produced nothing ---------------------------
    const clean = await isClean(worktree.path);
    if (!decision.changed || clean) {
      const reason = !decision.changed
        ? (decision.reason ?? "the model reported it could not satisfy the criterion in scope")
        : "the model reported a change but the working tree is unmodified";
      if (!decision.changed && !clean) {
        // Declined AND left debris behind. The worktree is discarded either way, so this is a
        // note for the log rather than a failure — but it is worth seeing.
        ctx.log("model answered changed:false but left uncommitted edits; discarding them");
      }
      ctx.log(`no change produced: ${reason}`);
      await safeRemove(worktree);
      return { artifact: null, usage, reason };
    }

    // --- git is the authority ----------------------------------------------
    ctx.phase("commit", "recording the change…");
    // BEFORE the commit: the commit empties the working tree, and this reads the working tree.
    const undeclared = await undeclaredChanges(worktree.path, decision.filesTouched);
    if (undeclared.length) {
      ctx.log(
        `model touched ${undeclared.length} file(s) it did not declare: ${undeclared.slice(0, 10).join(", ")}`,
        { undeclaredFiles: undeclared },
      );
    }

    const message = decision.commitMessage || fallbackCommitMessage(opp);
    const identity = await commitIdentityFor(brief, {
      signal: ctx.signal,
      log: (msg) => ctx.log(msg),
    });
    const headSha = await commitAll(worktree.path, message, identity);
    if (!headSha) {
      // Cannot happen — isClean() was false a moment ago — but a silent success here would be a
      // fabricated artifact, so it fails loudly instead.
      throw new Error(
        `nothing was committed in ${worktree.path} despite a dirty working tree; ` +
          `refusing to record an artifact that does not exist`,
      );
    }

    ctx.phase("diff", "extracting the patch…");
    const stat = await diffStat(worktree.path, worktree.baseSha, headSha);
    const patch = await diffText(worktree.path, worktree.baseSha, headSha);
    const diffPath = writeDiffArtifact(opp.id, patch);

    ctx.log(
      `${stat.filesChanged} file(s), +${stat.insertions}/-${stat.deletions} → ${diffPath}`,
    );

    return {
      artifact: {
        branch: worktree.branch,
        worktreePath: worktree.path,
        baseSha: worktree.baseSha,
        headSha,
        diffPath,
        filesChanged: stat.filesChanged,
        insertions: stat.insertions,
        deletions: stat.deletions,
        statText: stat.statText,
        commitMessage: message,
        summary: decision.summary || `Generated change for opportunity #${opp.id}.`,
        filesTouched: decision.filesTouched,
        undeclaredFiles: undeclared,
        prTitle: decision.prTitle || opp.title,
        prBody: decision.prBody || defaultPrBody(opp, decision),
      },
      usage,
    };
  } catch (err) {
    // A crashed generate must not leave debris that contaminates the next diff or the base clone.
    if (!opts.keepWorktreeOnFailure) await safeRemove(worktree);
    else ctx.log(`keeping ${worktree.path} for inspection (keepWorktreeOnFailure)`);
    // Re-attach the usage observed before the failure so the caller can still charge the run.
    if (usage.costUsd != null && (err as { usage?: unknown }).usage == null) {
      (err as { usage?: Partial<ClaudeUsage> }).usage = usage;
    }
    throw err;
  }
}

/** Removing a worktree must never be the thing that throws while something else is already failing. */
async function safeRemove(worktree: Worktree): Promise<void> {
  try {
    await removeWorktree(worktree.path, worktree.branch, worktree.cloneDir);
  } catch {
    // The boot sweep (`pruneOrphans` with the store's live paths) reclaims whatever is left.
  }
}

function fallbackCommitMessage(opp: Opportunity): string {
  return `${opp.title}\n\n${opp.description}`.trim();
}

function defaultPrBody(opp: Opportunity, decision: GenerateDecision): string {
  return [
    decision.summary || opp.description,
    "",
    "## Why",
    opp.description,
    "",
    "## How to verify",
    opp.successCriterion,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The real generator
// ---------------------------------------------------------------------------

/**
 * The real generator: an agentic `generate`-tier call inside a per-opportunity worktree, with git
 * — never the model's own report — deciding what actually changed. Paired with `StubGenerator`,
 * which drives the identical physical flow (refresh, worktree, commit, diff, artifact) for $0.00.
 */
export class ClaudeGenerator implements Generator {
  async generate(
    opp: Opportunity,
    repo: Repo,
    brief: Brief,
    opts: GenerateOptions = {},
  ): Promise<GenerateOutcome> {
    const ctx = opts.ctx ?? detachedContext({ mode: "live" });
    return runInWorktree(opp, repo, brief, { ...opts, ctx }, async (worktree, stageCtx) => {
      // Tier-0 context: the project's own contribution rules, its PR template and its detected
      // commands, read off the checkout for zero tokens. The PR template in particular used to be
      // fetched during discovery and thrown away.
      const repoContext = readRepoContext(worktree.path, repo);
      const prompt = buildGeneratePrompt(opp, repo, brief, repoContext);

      stageCtx.phase("generate", `writing the change for opportunity #${opp.id}…`);
      // Tier "generate": --model sonnet, Read/Grep/Glob/Bash + Write/Edit, --permission-mode
      // acceptEdits, --max-budget-usd from the budget engine, and --setting-sources "" via
      // untrustedCwd so the TARGET repository's .claude/ cannot inject settings, hooks or MCP
      // servers into a session that holds write access to its own files.
      const { text, usage } = await runStageClaude(
        prompt,
        {
          // See src/research/index.ts for why these are spread here.
          ...claudeSpecDefaults(brief, "generate"),
          tier: "generate",
          cwd: worktree.path,
          addDirs: [worktree.path],
          untrustedCwd: true,
          maxBudgetUsd: opts.maxBudgetUsd,
        },
        stageCtx,
      );

      // Envelope-level failures (is_error, a non-success subtype, api_error_status, or a provider
      // that is not firstParty) never reach here: src/claude/index.ts fails closed on all of them
      // and rejects with the usage it observed. Reaching this line means a real success envelope.
      let decision: GenerateDecision;
      try {
        decision = coerceDecision(extractJson<unknown>(text));
      } catch (err) {
        // The edits may well be fine; we simply cannot trust an unreadable report about them.
        // A typed ClaudeRunError rather than a decorated Error, so the kind ("parse") is
        // available to the retry policy alongside the usage that must not be lost.
        throw new ClaudeRunError(
          `generate produced no parseable JSON report: ${(err as Error).message}. ` +
            `The worktree is discarded rather than committed from an unverified claim.`,
          usage,
          text,
          "parse",
        );
      }
      return { decision, usage };
    });
  }
}

// ---------------------------------------------------------------------------
// The stub generator
// ---------------------------------------------------------------------------

export interface StubGeneratorOptions {
  /** Return the `{changed:false}` escape hatch instead of editing. Default false. */
  declineWithReason?: string;
  /**
   * Also modify a file the "model" does not declare, to exercise the amber
   * "touched files it did not declare" warning on the review screen. Default false.
   */
  simulateUndeclared?: boolean;
}

/**
 * Offline generator: a real worktree, a real commit, a real patch — and zero spend.
 *
 * This is how the entire back half of the pipeline gets exercised for free, so it is deliberately
 * NOT a token gesture. It goes through the same `runInWorktree` path as the real generator: same
 * refresh, same pinned base sha, same undeclared-file cross-check, same commit identity, same
 * `data/diffs/opp-<id>.patch` artifact. The only difference is who writes the files.
 *
 * The edit itself is chosen to be unmistakably synthetic and structurally representative:
 *   - it CREATES a new file (`GFH-STUB-opp-<id>.md`), and
 *   - it MODIFIES an existing one (a trailing comment in the README) when the repo has one,
 * so a diff viewer sees both an addition and a modification, and nobody can mistake the result
 * for a change worth submitting.
 */
export class StubGenerator implements Generator {
  constructor(private readonly options: StubGeneratorOptions = {}) {}

  async generate(
    opp: Opportunity,
    repo: Repo,
    brief: Brief,
    opts: GenerateOptions = {},
  ): Promise<GenerateOutcome> {
    const ctx = opts.ctx ?? detachedContext({ mode: "stub" });
    return runInWorktree(opp, repo, brief, { ...opts, ctx }, async (worktree, stageCtx) => {
      stageCtx.phase("generate", "running the offline generate fixture…");

      if (this.options.declineWithReason) {
        return {
          decision: coerceDecision({ changed: false, reason: this.options.declineWithReason }),
          usage: { costUsd: 0, model: "(stub)" },
        };
      }

      const noteName = `GFH-STUB-opp-${opp.id}.md`;
      writeFileSync(
        resolve(worktree.path, noteName),
        [
          `# [STUB] ${opp.title}`,
          "",
          "This file was written by git-fos-helper's OFFLINE generate fixture.",
          "No model was called and nothing here should ever be submitted.",
          "",
          `- opportunity: #${opp.id} (${opp.type})`,
          `- repo: ${repo.fullName}`,
          `- base: ${worktree.baseSha}`,
          "",
          "## Success criterion under test",
          opp.successCriterion,
          "",
        ].join("\n"),
        "utf8",
      );
      const filesTouched = [noteName];

      // A second, *modified* file makes the fixture's diff structurally like a real one.
      const readme = ["README.md", "README.rst", "readme.md"]
        .map((n) => resolve(worktree.path, n))
        .find((p) => existsSync(p));
      if (readme && !this.options.simulateUndeclared) {
        appendStubLine(readme, opp.id);
        filesTouched.push(readme.slice(worktree.path.length + 1).replace(/\\/g, "/"));
      } else if (readme) {
        // Same edit, deliberately NOT declared — this is the amber-warning fixture.
        appendStubLine(readme, opp.id);
        stageCtx.log("stub: modified README without declaring it (simulateUndeclared)");
      }

      return {
        decision: coerceDecision({
          changed: true,
          commitMessage: `[STUB] ${opp.title}\n\nOffline fixture commit produced without calling any model.`,
          summary: `Offline fixture: added ${noteName} to exercise the generate → review → approve loop.`,
          filesTouched,
          prTitle: `[STUB] ${opp.title}`,
          prBody: [
            "**This is a stub artifact. It must never be submitted.**",
            "",
            opp.description,
            "",
            "## How to verify",
            opp.successCriterion,
          ].join("\n"),
        }),
        usage: { costUsd: 0, model: "(stub)" },
      };
    });
  }
}

/** Append one clearly-marked line, preserving the file's existing trailing newline convention. */
function appendStubLine(path: string, opportunityId: number): void {
  const current = readFileSync(path, "utf8");
  const sep = current.endsWith("\n") ? "" : "\n";
  writeFileSync(
    path,
    `${current}${sep}\n<!-- gfh stub artifact for opportunity #${opportunityId} — not for submission -->\n`,
    "utf8",
  );
}
