#!/usr/bin/env node
/**
 * gfh — GIT-FOS-HELPER command line.
 *
 * Every command here reads and writes the same SQLite rows the web console does. That is the
 * whole point of the job spine: before it, the CLI could not see or join a server-started job,
 * which was a genuine split-brain — the terminal said "idle" while the browser watched a
 * nine-minute run, and neither could stop the other's work.
 *
 * Two deliberate behaviour changes land with this build:
 *
 *  - **STUB IS THE DEFAULT.** `gfh research` and `gfh analyze` no longer spend money unless you
 *    pass `--live`. Live used to be the default with no confirmation and no cost estimate, which
 *    is a footgun that only points one way. `--stub` still works and still means the same thing.
 *  - **`--background` exists.** A stage no longer has to hold your terminal for nine and a half
 *    minutes; it enqueues a durable job, spawns a detached worker, prints the id and returns.
 *    `gfh jobs`, `gfh logs <id> -f` and `gfh cancel <id>` are how you follow it afterwards.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { loadBrief, claudeSpecDefaults } from "./config/brief.js";
import { resolveClaudeBin } from "./claude/bin.js";
import { resolveCodexBin } from "./codex/bin.js";
import { DEFAULT_DB_PATH, Store } from "./store/index.js";
import {
  applyPrune,
  formatBytes,
  planPrune,
  DEFAULT_LOG_RETENTION_DAYS,
  PRUNE_KINDS,
  type PruneCandidate,
  type PruneKind,
} from "./store/maintenance.js";
import { pruneOrphans } from "./git/index.js";
import { startServer } from "./server/index.js";
import {
  enqueueAnalyze,
  enqueueDeepVerify,
  enqueueGenerate,
  enqueueValidate,
  enqueueResearch,
  enqueueScan,
  getRegistry,
  readJobLog,
  type JobRegistry,
} from "./jobs/index.js";
import { findingsFor, scannableRepos } from "./store/scan.js";
import { formatDoctorReport, reapOrphans, sandboxDoctor } from "./sandbox/index.js";
import { makeOrchestrator } from "./orchestrator/index.js";
import { assertElectionGate } from "./generate/index.js";
import { formatSubmitSheet, previewSubmit } from "./submit/index.js";
import { enqueueSubmit, registerSubmitHandler } from "./submit/job.js";
import { localPayloadFor, openInEditor, readDiffArtifact } from "./server/local.js";
import { detachedContext, type StageContext } from "./jobs/types.js";
import type {
  FindingStatus,
  Job,
  JobKind,
  JobState,
  Repo,
  RepoStatus,
  RunMode,
} from "./types.js";

function usage(): void {
  console.log(`gfh — GIT-FOS-HELPER

Pipeline:
  gfh serve [port]              Launch the operator web UI (default port 4319)
  gfh init                      Verify brief + store
  gfh research [flags]          Discover + qualify repos
  gfh scan [<id|owner/name>] [--limit n] [--force] [flags]
                                TIER 2 — assess repos from their free Tier-0 digest. Toolless
                                haiku, ~$0.007 each with a $0.05 ceiling, and $0.00 outright
                                when the digest has not changed. With no id, queues every
                                scannable repo. --force (single repo only) re-pays deliberately.
  gfh findings <id|owner/name> [--status s]
                                The ranked Tier-2 assessment for one repo
  gfh elect-finding <findingId> Fund ONE deep verification of it. Free, instant, reversible.
  gfh dismiss-finding <findingId>
  gfh deep-verify <findingId> [--reverify] [flags]
                                TIER 3 — verify one ELECTED finding against real source.
                                REFUSES anything not elected, before any clone or spawn.
  gfh analyze <id|owner/name> [flags]
                                Clone a qualified repo + surface opportunities (Tier 3,
                                repo-wide — usually you want scan → elect-finding → deep-verify)
  gfh generate <opportunityId> [flags]
                                Write the change in an isolated worktree + commit it
  gfh validate <opportunityId> [flags]
                                Compare base/head in Docker, then adversarially review the patch
  gfh submit <opportunityId> [--live]
                                Fork, push and open the PR. DRY RUN unless --live.
                                Runs as a job (durable row, log, cancel) but is executable ONLY
                                from this command — the server never binds a submit handler.
  gfh track                     Poll open PRs and record their outcomes (zero tokens)

Human gates (free, instant, reversible — nothing here calls a model):
  gfh approve-repo <repoId> [--by name] [--note "..."]
                                Sign a repo off as somewhere we may open a PR
  gfh unapprove-repo <repoId> [--reason "..."]
  gfh elect <opportunityId> [--by name]
                                Choose an opportunity to actually work on
  gfh dismiss <opportunityId> [--reason "..."]
                                Take it out of the funnel; it is never re-costed
  gfh approve <opportunityId> [--yes] [--title "..."] [--body-file f] [--note "..."]
                                Review sheet for a generated diff; --yes records the approval
  gfh request-changes <opportunityId> --reason "..."
                                Send it back for another pass; KEEPS the worktree
  gfh discard <opportunityId> [--reason "..."]
                                Throw the change away; REMOVES the worktree

  Generate REFUSES unless the opportunity is elected AND its repo is approved.
  That is deliberate: tokens are never spent producing a PR you did not intend to submit.

  Submit REFUSES unless the opportunity is approved AND the branch has not moved since —
  an approval describes specific code, not a branch name.

Jobs (the same rows the web console shows):
  gfh jobs [--watch] [--state s] [--kind k]
  gfh job <id>                  One job in detail, with its audit rows
  gfh logs <id> [-f]            Job log; -f follows until the job ends
  gfh cancel <id>               Request cancellation (tree-kills the claude child)
  gfh work [--once]             Run queued jobs in this process until the queue drains

Local review (the CLI twins of the browser's review screen):
  gfh diff <opportunityId> [--path]
                                Print the generated patch, or just its path with --path
  gfh show <opportunityId>      Worktree, branch, base..head, dirty/stale state, the
                                ready-made 'git -C … diff' command, runs and submissions
  gfh open <opportunityId>      Open the worktree in brief.editorCommand (GFH_EDITOR/VISUAL win)

Housekeeping:
  gfh doctor                    Check the docker sandbox that runs third-party test suites:
                                daemon, images, and an inverted probe proving a test phase has
                                no network. Also reaps containers a killed run left behind.
                                Calls no model and spends nothing.
  gfh prune [--yes] [--only kinds] [--log-days n]
                                Reap orphaned worktrees, unreferenced clones, dead patch
                                artifacts, old job logs and leftover .bak databases. Prints
                                exactly what it would remove and stops unless --yes is given.
                                Kinds: worktree, clone, diff, job-log, backup.
                                The live database and its WAL files are never candidates.

Reads:
  gfh repos [status]            List repos by status (default: qualified)
  gfh opportunities <id>        List opportunities for a repo
  gfh status                    Pipeline counts + spend
  gfh runs [--limit n] [--repo id] [--tier t]
  gfh cost [--by tier|repo|day]

Flags for research/analyze/generate:
  --stub          Offline fixture, zero spend. THIS IS THE DEFAULT.
  --live          Actually spend tokens. Required to make a paid call.
  --background    Enqueue + detach; prints a job id instead of blocking.

Flags for generate only:
  --force         Bypass the human election gate. CLI-only, logged loudly, recorded on the
                  run row. There is no equivalent over HTTP, and a job retry drops it.
  --regenerate    Spend again on an opportunity that has already been generated. An election
                  authorises ONE generate; re-running costs the tier ceiling again.

Flags for deep-verify only:
  --reverify      Spend again on a finding that has already been verified. Same rule as
                  --regenerate: one election, one verification. CLI-only; a retry drops it.
                  There is deliberately NO --force — electing is free, so a bypass would only
                  ever buy the ability to spend $0.75 by accident.

Flags for serve only:
  --host <addr>   Interface to bind. Defaults to 127.0.0.1; anything else is announced with a
                  warning, because the console drives the gates that authorise spending.

Flags for submit only:
  --live          Actually fork, push and open the PR. Without it, submit rehearses:
                  it prints the exact gh argv and the rendered body and sends nothing.
  --draft         Open the pull request as a draft.
  --force-push    --force-with-lease, for re-submitting after a re-generate.
  --to-fork       Open the PR against your fork instead of upstream (safe integration smoke).
  --allow-synthetic-author
                  Push even though the commit author is not an attributable identity.
`);
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the run mode. **Stub unless `--live` is passed.**
 *
 * Returns the resolution as well as whether it was explicit, so the caller can print a one-line
 * notice when the default silently applied — a silent default is how you end up surprised by a
 * bill, and a silent stub is how you end up wondering why nothing happened.
 */
export function resolveMode(argv: string[]): { mode: RunMode; explicit: boolean } {
  if (argv.includes("--live")) return { mode: "live", explicit: true };
  if (argv.includes("--stub")) return { mode: "stub", explicit: true };
  return { mode: "stub", explicit: false };
}

/** Value of `--flag value`, or null. */
function flagValue(argv: string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  if (i === -1 || i + 1 >= argv.length) return null;
  return argv[i + 1];
}

function numberFlag(argv: string[], flag: string): number | null {
  const raw = flagValue(argv, flag);
  if (raw == null || !/^\d+$/.test(raw)) return null;
  return Number(raw);
}

/** First non-flag positional argument. */
function positional(argv: string[]): string | null {
  return argv.find((a) => !a.startsWith("-")) ?? null;
}

/**
 * The leading numeric id of a command like `gfh elect 12 --by tyler`.
 *
 * Reads argv[0] rather than "the first non-flag argument" on purpose: `--reason "..."` supplies a
 * value that is also non-flag, and silently accepting it as an id would act on the wrong row.
 */
function leadingId(argv: string[]): number | null {
  const first = argv[0];
  return first && /^\d+$/.test(first) ? Number(first) : null;
}

/** Who is performing a gate action, for the audit trail. `--by` wins over the OS user. */
function actor(argv: string[]): string {
  const explicit = flagValue(argv, "--by");
  if (explicit) return explicit;
  try {
    return userInfo().username || "operator";
  } catch {
    return "operator";
  }
}

// ---------------------------------------------------------------------------
// Job plumbing shared by the stage commands
// ---------------------------------------------------------------------------

/**
 * Re-invoke this same CLI as a detached worker for one job.
 *
 * `process.execArgv` is what makes this work under `tsx`: it carries the loader flags that let
 * node execute the TypeScript entrypoint, so the worker is launched exactly the way we were.
 * Under a compiled `dist` run it is empty and the same code spawns plain node.
 */
function spawnDetachedWorker(jobId: number): number | undefined {
  const loaderArgs = process.execArgv.filter(
    (a) => !a.startsWith("--eval") && a !== "-e" && a !== "-p" && !a.startsWith("--print"),
  );
  const entry = process.argv[1];
  if (!entry) return undefined;
  const child = spawn(
    process.execPath,
    [...loaderArgs, entry, "work", "--job", String(jobId)],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
  return child.pid;
}

/**
 * Run one job to completion in this process, streaming its log to stdout.
 *
 * Ctrl-C requests a cancel rather than abandoning the child: killing the CLI without cancelling
 * would leave `claude.exe` spending with nothing watching, which is the exact failure the job
 * spine exists to remove.
 */
async function runJobForeground(registry: JobRegistry, job: Job): Promise<Job> {
  const unsubscribe = registry.bus.subscribe((event) => {
    if (event.type !== "log") return;
    const d = event.data as { jobId: number; msg: string; level: string };
    if (d.jobId !== job.id) return;
    const mark = d.level === "error" ? "✗" : d.level === "warn" ? "⚠" : "·";
    console.log(`  ${mark} ${d.msg}`);
  });

  const onSigint = (): void => {
    console.log("\n⚠ cancelling job — waiting for the child process to be reaped…");
    registry.cancel(job.id);
  };
  process.on("SIGINT", onSigint);

  registry.safePump();
  try {
    return await registry.waitFor(job.id);
  } finally {
    unsubscribe();
    process.off("SIGINT", onSigint);
  }
}

/**
 * Enqueue a stage job and either detach or run it here, then report the outcome.
 *
 * CALLERS MUST `registry.pause()` BEFORE ENQUEUEING. This function owns the other half: in the
 * foreground it pins the registry to THIS job before resuming, so the command runs the one thing
 * the operator asked for and nothing else.
 *
 * Why that matters more than it looks. `pump()` claims the OLDEST queued rows of any registered
 * kind, up to `maxConcurrent` (default 3) — not the row this command just created. So
 * `gfh generate 3 --stub` would claim and execute a pre-existing queued LIVE `analyze` or
 * `generate` row and spend real money, in a command invoked with `--stub`: the job row's own mode
 * wins (`registry.ts`: `mode: job.mode` → `stub: ctx.mode === "stub"`), so the flag on the command
 * line does not protect the row it did not create. `gfh submit` has always got this right and says
 * why; the three stage commands were the outlier. `gfh work` stays unrestricted — draining the
 * queue is its stated purpose and the operator typed it for exactly that.
 */
async function startStage(
  registry: JobRegistry,
  job: Job,
  background: boolean,
  onSuccess: (job: Job) => void,
): Promise<void> {
  if (background) {
    const pid = spawnDetachedWorker(job.id);
    console.log(`✓ queued job #${job.id} — ${job.label}`);
    console.log(
      pid != null
        ? `  worker pid ${pid}. Follow with: gfh logs ${job.id} -f   ·   stop with: gfh cancel ${job.id}`
        : `  no worker could be spawned; run 'gfh work' or start 'gfh serve' to execute it.`,
    );
    return;
  }

  registry.restrictTo(job.id);
  registry.resume();
  console.log(`▶ job #${job.id} — ${job.label}`);
  const finished = await runJobForeground(registry, job);
  if (finished.state === "succeeded") {
    console.log(`\n✓ ${finished.message}  ($${finished.costUsd.toFixed(4)})\n`);
    onSuccess(finished);
  } else {
    console.error(`\n✗ job #${finished.id} ${finished.state}: ${finished.error ?? "(no detail)"}`);
    console.error(`  spent $${finished.costUsd.toFixed(4)} before stopping.`);
    process.exitCode = 1;
  }
}

/**
 * A StageContext that prints to the terminal.
 *
 * The stages log through `ctx.log` so their output reaches the job log and the browser's SSE
 * stream. Run from the CLI without a job row, `detachedContext()` swallows all of it — which is
 * fine for a nine-minute analyze whose result is printed at the end, and wrong for submit, whose
 * dry run IS the output.
 */
function consoleContext(mode: RunMode): StageContext {
  const base = detachedContext({ mode });
  // Running cost across the whole stage, so a foreground live run is not silent about money.
  let spentUsd = 0;
  let lastCallCost = 0;
  return {
    ...base,
    log: (msg: string) => console.log(`  ${msg.replace(/\n/g, "\n  ")}`),
    phase: (phase: string, message?: string) =>
      console.log(`  · ${phase}${message ? `: ${message}` : ""}`),
    addCost: (usd: number) => {
      if (Number.isFinite(usd) && usd > 0) spentUsd += usd;
    },
    // Without this a foreground `gfh generate <id> --live` observed NOTHING: no session id, no
    // model, no apiKeySource, no tool progress, no cost — because `detachedContext` stubs the
    // callback to a no-op and this function only replaced `log` and `phase`. The pre-spend gate
    // still fires (it lives inside startClaude), so this is observability rather than safety —
    // but a live run that leaves no visible record of which auth source billed it is exactly what
    // G7's audit trail exists to prevent.
    onClaudeEvent: (event) => {
      switch (event.t) {
        case "init":
          const engine = event.engine ?? "claude";
          console.log(
            `  ⟐ ${engine} ${event.model} · session ${event.sessionId}` +
              (engine === "claude" ? ` · apiKeySource=${event.apiKeySource ?? "(not reported)"}` : " · saved CLI auth"),
          );
          lastCallCost = 0;
          break;
        case "env":
          console.warn(`  ⚠ ${event.message}`);
          break;
        case "tool":
          console.log(`  · ${event.name} ${event.preview}`.trimEnd());
          break;
        case "usage": {
          const total = event.usage.costUsd;
          if (typeof total === "number" && Number.isFinite(total)) {
            const delta = total - lastCallCost;
            lastCallCost = total;
            if (delta > 0) {
              spentUsd += delta;
              // Only on a material change, so an agentic run does not scroll a cost per turn.
              if (delta >= 0.01) console.log(`  $ ~${spentUsd.toFixed(4)} so far`);
            }
          }
          break;
        }
        default:
          break;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const STATE_MARK: Record<JobState, string> = {
  queued: "…",
  running: "▶",
  succeeded: "✓",
  failed: "✗",
  cancelled: "⊘",
};

function printJobLine(job: Job): void {
  const when = job.finishedAt ?? job.startedAt ?? job.queuedAt;
  console.log(
    `${STATE_MARK[job.state]} #${String(job.id).padStart(4)} ${job.state.padEnd(9)} ` +
      `${job.kind.padEnd(9)} ${job.mode.padEnd(5)} $${job.costUsd.toFixed(4).padStart(8)}  ` +
      `${when.slice(0, 19).replace("T", " ")}  ${job.label}`,
  );
  if (job.state === "running" && job.phase) {
    console.log(`         ${job.phase}: ${job.message}`);
  }
  if (job.error) console.log(`         ↳ ${job.error}`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);

  switch (cmd) {
    case "serve": {
      const port = rest[0] && /^\d+$/.test(rest[0]) ? Number(rest[0]) : 4319;
      loadBrief(); // fail fast if the brief is missing/invalid
      // Loopback unless the operator explicitly widens it. `startServer` warns when they do.
      const hostIdx = rest.indexOf("--host");
      const host = hostIdx >= 0 ? rest[hostIdx + 1] : undefined;
      startServer(port, host ? { host } : {});
      // startServer keeps the process alive; do not close.
      return;
    }

    case "init": {
      const brief = loadBrief();
      const store = new Store();
      console.log("✓ brief loaded");
      console.log(`  languages: ${brief.targetLanguages.join(", ") || "(any)"}`);
      console.log(`  contribution types: ${brief.contributionTypesEnabled.join(", ")}`);
      console.log(`  max repos/run: ${brief.maxReposPerRun}`);
      // Every layer, not just the total: three of the four used to be unreachable from the brief,
      // which meant an unattended loop's only brake was a lifetime cap it took a dozen generate
      // runs to reach. Printing them all makes an absent one visible before it matters.
      const cap = (v: number | null): string => (v == null ? "none" : `$${v.toFixed(2)}`);
      const total = brief.budgets.totalUsd ?? brief.maxSpendTotalUsd;
      console.log(
        `  spend caps: total ${total == null ? "NONE — nothing is capped" : cap(total)} · ` +
          `daily ${cap(brief.budgets.dailyUsd)}`,
      );
      const perStage = Object.entries(brief.budgets.perStageUsd);
      const perCall = Object.entries(brief.budgets.perCallUsd);
      if (perStage.length) {
        console.log(`    per stage: ${perStage.map(([k, v]) => `${k} $${v}`).join(" · ")}`);
      }
      if (perCall.length) {
        console.log(`    per call:  ${perCall.map(([k, v]) => `${k} $${v}`).join(" · ")}`);
      }
      console.log(
        `  open PRs/repo: ${brief.maxOpenPrsPerRepo == null ? "unlimited" : brief.maxOpenPrsPerRepo}` +
          `${brief.maxOpenPrsPerRepo === 0 ? "  (submissions are DISABLED)" : ""}`,
      );
      console.log(
        `  commit author: ${
          brief.gitAuthor ? `${brief.gitAuthor.name} <${brief.gitAuthor.email}>` : "(gh account)"
        }`,
      );
      // The Claude process layer's configuration surface. It accepted these three per-call fields
      // from the day it was written and nothing populated them, so printing what is actually in
      // force is the cheapest way to keep "configured" and "applied" from drifting apart again.
      const models = Object.entries(brief.modelEngine === "codex" ? brief.codexModels : brief.models);
      const binary = brief.modelEngine === "codex"
        ? brief.codexBinPath ?? "(CODEX_BIN or PATH)"
        : brief.claudeBinPath ?? "(CLAUDE_BIN or PATH)";
      console.log(
        `  model engine: ${brief.modelEngine} · ` +
          `${models.length ? models.map(([t, m]) => `${t}=${m}`).join(" · ") : "tier defaults"}` +
          ` · binary ${binary}`,
      );
      console.log(
        brief.modelEngine === "claude"
          ? "  auth: claude.ai subscription only (apiKeySource=none enforced pre-spend)"
          : "  auth: saved Codex CLI / ChatGPT auth (API-key variables are stripped)",
      );
      // Shows the exact fields every stage now spreads into its spec. These used to be display
      // only — `claudeSpecDefaults` had this as its single call site in the whole tree — so the
      // banner above described a G7 switch that could not actually be flipped and `models` /
      // `claudeBinPath` were config the operator was nagged to set and that changed nothing. All
      // four spawn sites spread them now, which is what makes the warning above true.
      const generateDefaults = claudeSpecDefaults(brief, "generate");
      if (generateDefaults.profile?.model) {
        console.log(`    generate tier would run --model ${generateDefaults.profile.model}`);
      }
      const selectedBin = brief.modelEngine === "codex"
        ? resolveCodexBin(brief.codexBinPath ?? undefined)
        : resolveClaudeBin(brief.claudeBinPath ?? undefined);
      console.log(`  selected CLI: ${selectedBin.path}`);
      console.log(`✓ store initialized (schema v${store.schemaVersion()})`);
      console.log(`  database: ${store.path}`);
      store.close();
      break;
    }

    case "research": {
      const { mode, explicit } = resolveMode(rest);
      if (!explicit) console.log("(no --live/--stub given — defaulting to STUB, which spends nothing)");
      loadBrief(); // fail fast before a job row exists
      const registry = getRegistry();
      registry.reapOnBoot();
      const background = rest.includes("--background");
      // Pause BEFORE enqueueing, in BOTH modes, and see `startStage` for the foreground half.
      // Backgrounded: otherwise this process claims the job it is about to hand to a detached
      // worker, starts spending, and then exits — orphaning the child. Foreground: the deferred
      // pump must not claim an unrelated queued row before `restrictTo` is in place.
      registry.pause();
      const job = enqueueResearch(registry, mode);
      await startStage(registry, job, background, (finished) => {
        const repos = (finished.result?.repos ?? []) as { id: number; fullName: string; score: number | null }[];
        for (const r of repos) console.log(`  #${r.id} [${r.score ?? "?"}] ${r.fullName}`);
      });
      break;
    }

    case "analyze": {
      const ref = positional(rest);
      if (!ref) {
        console.error("usage: gfh analyze <id|owner/name> [--live] [--background]");
        process.exitCode = 1;
        break;
      }
      const { mode, explicit } = resolveMode(rest);
      if (!explicit) console.log("(no --live/--stub given — defaulting to STUB, which spends nothing)");
      loadBrief();
      const registry = getRegistry();
      registry.reapOnBoot();
      const repo = /^\d+$/.test(ref)
        ? registry.store.getRepo(Number(ref))
        : registry.store.getRepoByFullName(ref);
      if (!repo) {
        console.error(
          `no repo matching "${ref}" (accepts a repo id or owner/name). Run 'gfh repos' to list ids.`,
        );
        process.exitCode = 1;
        break;
      }
      const background = rest.includes("--background");
      registry.pause(); // see the note in `research`.
      const job = enqueueAnalyze(registry, repo, mode);
      await startStage(registry, job, background, (finished) => {
        const opps = (finished.result?.opportunities ?? []) as { type: string; title: string }[];
        for (const o of opps) console.log(`  [${o.type}] ${o.title}`);
        if (opps.length === 0) {
          console.log("  (nothing met the objective-success-criterion gate — no slop persisted)");
        }
      });
      break;
    }

    // --- the human gates. Free, instant, reversible; none of them call a model. -----------
    case "approve-repo":
    case "unapprove-repo": {
      const id = leadingId(rest);
      if (id == null) {
        console.error(`usage: gfh ${cmd} <repoId> [--by name] [--note "..."] [--reason "..."]`);
        process.exitCode = 1;
        break;
      }
      const orch = makeOrchestrator(loadBrief());
      try {
        if (cmd === "approve-repo") {
          const repo = orch.approveRepoForWork(id, actor(rest), flagValue(rest, "--note"));
          console.log(`✓ ${repo.fullName} approved for work by ${repo.workApprovedBy ?? "?"}`);
          console.log(`  Generate is now unblocked for any ELECTED opportunity in this repo.`);
        } else {
          const repo = orch.unapproveRepoForWork(id, flagValue(rest, "--reason"));
          console.log(`✓ ${repo.fullName} is no longer approved for work.`);
        }
      } finally {
        orch.close();
      }
      break;
    }

    case "elect": {
      const id = leadingId(rest);
      if (id == null) {
        console.error("usage: gfh elect <opportunityId> [--by name]");
        process.exitCode = 1;
        break;
      }
      const orch = makeOrchestrator(loadBrief());
      try {
        const opp = orch.electOpportunity(id, actor(rest));
        const repo = orch.store.getRepo(opp.repoId);
        console.log(`✓ elected #${opp.id} [${opp.type}] ${opp.title}`);
        console.log(`  ✓ ${opp.successCriterion}`);
        if (repo && !repo.workApprovedAt) {
          console.log(
            `\n⚠ ${repo.fullName} is NOT approved for work yet — generate will still refuse.`,
          );
          console.log(`  Run: gfh approve-repo ${repo.id}`);
        } else {
          console.log(`\n  Ready: gfh generate ${opp.id} --live`);
        }
      } finally {
        orch.close();
      }
      break;
    }

    case "dismiss": {
      const id = leadingId(rest);
      if (id == null) {
        console.error('usage: gfh dismiss <opportunityId> [--reason "..."]');
        process.exitCode = 1;
        break;
      }
      const orch = makeOrchestrator(loadBrief());
      try {
        const opp = orch.dismissOpportunity(
          id,
          flagValue(rest, "--reason") ?? "no reason given",
          actor(rest),
        );
        console.log(`✓ dismissed #${opp.id} — ${opp.title}`);
        console.log(`  ${opp.decisionNote ?? ""}`);
        console.log("  It will not be re-surfaced by a later analyze run, and costs nothing more.");
      } finally {
        orch.close();
      }
      break;
    }

    case "generate": {
      const id = leadingId(rest);
      if (id == null) {
        console.error(
          "usage: gfh generate <opportunityId> [--live] [--background] [--force] [--regenerate]",
        );
        process.exitCode = 1;
        break;
      }
      const { mode, explicit } = resolveMode(rest);
      if (!explicit) console.log("(no --live/--stub given — defaulting to STUB, which spends nothing)");
      loadBrief();
      const registry = getRegistry();
      registry.reapOnBoot();
      const opp = registry.store.getOpportunity(id);
      if (!opp) {
        console.error(`no opportunity with id ${id}. Run 'gfh opportunities <repoId>' to list them.`);
        process.exitCode = 1;
        break;
      }
      const repo = registry.store.getRepo(opp.repoId)!;
      const force = rest.includes("--force");

      // Fail fast, before a job row exists: the stage re-checks the same gate, but making the
      // operator read the remedy here beats making them read a failed job's error field.
      try {
        assertElectionGate(opp, repo, { force, log: (msg) => console.warn(msg) });
      } catch (err) {
        console.error(`✗ ${(err as Error).message}`);
        process.exitCode = 1;
        break;
      }

      const background = rest.includes("--background");
      registry.pause(); // see the note in `research`.
      const job = enqueueGenerate(
        registry,
        { id: opp.id, title: opp.title, repoId: opp.repoId },
        mode,
        { force, allowRegenerate: rest.includes("--regenerate") },
      );
      await startStage(registry, job, background, (finished) => {
        const r = (finished.result ?? {}) as {
          changed?: boolean;
          reason?: string;
          branch?: string;
          worktreePath?: string;
          baseSha?: string;
          headSha?: string;
          diffPath?: string;
          undeclaredFiles?: string[];
        };
        if (!r.changed) {
          console.log(`  no change: ${r.reason ?? "declined in scope"}`);
          console.log("  (an honest refusal is a correct outcome — nothing was fabricated)");
          return;
        }
        console.log(`  branch    ${r.branch}`);
        console.log(`  worktree  ${r.worktreePath}`);
        console.log(`  diff      ${r.diffPath}`);
        console.log(`  review    git -C "${r.worktreePath}" diff ${r.baseSha}..${r.headSha}`);
        if (r.undeclaredFiles?.length) {
          console.log(
            `  ⚠ the model changed ${r.undeclaredFiles.length} file(s) it did not declare: ` +
              r.undeclaredFiles.slice(0, 5).join(", "),
          );
        }
      });
      break;
    }

    case "validate": {
      const id = leadingId(rest);
      if (id == null) {
        console.error("usage: gfh validate <opportunityId> [--live] [--background]");
        process.exitCode = 1;
        break;
      }
      const { mode, explicit } = resolveMode(rest);
      if (!explicit) console.log("(no --live/--stub given — defaulting to STUB, which spends nothing)");
      loadBrief();
      const registry = getRegistry();
      registry.reapOnBoot();
      const opp = registry.store.getOpportunity(id);
      if (!opp) {
        console.error(`no opportunity with id ${id}. Run 'gfh opportunities <repoId>' to list them.`);
        process.exitCode = 1;
        break;
      }
      if (!opp.headSha || !opp.worktreePath) {
        console.error(`opportunity #${id} has no generated artifact. Run: gfh generate ${id}`);
        process.exitCode = 1;
        break;
      }
      registry.pause();
      const job = enqueueValidate(
        registry,
        { id: opp.id, title: opp.title, repoId: opp.repoId },
        mode,
      );
      await startStage(registry, job, rest.includes("--background"), (finished) => {
        const result = finished.result ?? {};
        console.log(`  verdict   ${result.passed ? "PASS" : "BLOCKED"}`);
        console.log(`  baseline  ${result.baselineCached ? "cache hit" : "fresh"}`);
        console.log(`  regressions ${Array.isArray(result.regressions) ? result.regressions.length : 0}`);
        console.log(`  review    ${result.reviewVerdict ?? "unknown"}`);
      });
      break;
    }

    // --- THE CHEAP FUNNEL: the CLI twins of the console's scan/elect/verify buttons ---------
    //
    // These existed only as HTTP routes, which made the browser strictly more capable than the
    // terminal — the opposite of the stated posture, since the terminal is the surface with no
    // CSRF and no browser between the operator and a spend. It also meant the measured answer to
    // "assess 24 repos for ~$0.17" could not be invoked from a shell at all, leaving `gfh analyze`
    // (the $0.75 sonnet tier) as the only depth command an operator could actually type.
    //
    // They call the SAME `enqueueScan`/`enqueueDeepVerify` helpers the server calls, so labels,
    // resource keys and mode cannot drift between the two surfaces.

    case "scan": {
      const { mode, explicit } = resolveMode(rest);
      if (!explicit) console.log("(no --live/--stub given — defaulting to STUB, which spends nothing)");
      const scanBrief = loadBrief();
      const registry = getRegistry();
      registry.reapOnBoot();

      const ref = positional(rest);
      const limitRaw = flagValue(rest, "--limit");
      const limit = limitRaw != null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;

      let targets: Repo[];
      if (ref) {
        const repo = /^\d+$/.test(ref)
          ? registry.store.getRepo(Number(ref))
          : registry.store.getRepoByFullName(ref);
        if (!repo) {
          console.error(
            `no repo matching "${ref}" (accepts a repo id or owner/name). Run 'gfh repos' to list ids.`,
          );
          process.exitCode = 1;
          break;
        }
        targets = [repo];
      } else {
        targets = scannableRepos(registry.store, limit != null ? { limit } : {});
        if (targets.length === 0) {
          console.log("nothing to scan: no qualified/active repos are off cooldown.");
          break;
        }
      }

      // `--force` re-asks the model about bytes it has already seen, defeating the zero-call
      // short circuit. Single-repo only, exactly like the HTTP route: across a selection it is an
      // undisclosed spend multiplier on the one command designed for breadth.
      const forceScan = rest.includes("--force");
      if (forceScan && targets.length > 1) {
        console.error(
          "--force applies to a single repo only. Across a batch it defeats the digest short " +
            "circuit N times over; re-scan the repos you mean, one at a time.",
        );
        process.exitCode = 1;
        break;
      }

      const only = targets[0];
      if (targets.length === 1 && only) {
        registry.pause(); // see the note in `research`.
        const job = enqueueScan(registry, only, mode, { force: forceScan });
        await startStage(registry, job, rest.includes("--background"), (finished) => {
          const r = (finished.result ?? {}) as {
            explanation?: string;
            findings?: { headline: string; impact: number; effort: number; confidence: number }[];
          };
          if (r.explanation) console.log(`  ${r.explanation}`);
          for (const f of r.findings ?? []) {
            console.log(`  [i${f.impact}/e${f.effort}/c${f.confidence}] ${f.headline}`);
          }
        });
        break;
      }

      // A batch is QUEUED, never run inline: each row is durable, cancellable and independently
      // logged, and `maxConcurrentJobs` decides how many clones are in flight at once.
      const ceiling = (scanBrief.budgets?.perCallUsd?.scan ?? 0.05) * targets.length;
      console.log(
        `queueing ${targets.length} scan job(s) in ${mode} mode — worst case $${ceiling.toFixed(2)} ` +
          `at the per-call ceiling; an unchanged digest costs $0.00.`,
      );
      for (const repo of targets) {
        const job = enqueueScan(registry, repo, mode);
        console.log(`  #${job.id}  ${repo.fullName}`);
      }
      console.log("\nRun them with: gfh work        Follow one with: gfh logs <id> -f");
      break;
    }

    case "findings": {
      const ref = positional(rest);
      if (!ref) {
        console.error(
          "usage: gfh findings <repoId|owner/name> [--status proposed|elected|promoted|dismissed]",
        );
        process.exitCode = 1;
        break;
      }
      const store = new Store();
      const repo = /^\d+$/.test(ref) ? store.getRepo(Number(ref)) : store.getRepoByFullName(ref);
      if (!repo) {
        console.error(
          `no repo matching "${ref}" (accepts a repo id or owner/name). Run 'gfh repos' to list ids.`,
        );
        process.exitCode = 1;
        break;
      }
      const statusFlag = flagValue(rest, "--status");
      const findings = findingsFor(
        store,
        repo.id,
        statusFlag ? (statusFlag as FindingStatus) : undefined,
      );
      if (findings.length === 0) {
        console.log(`no findings for ${repo.fullName}. Assess it with: gfh scan ${repo.id}`);
        break;
      }
      console.log(`${repo.fullName} — ${findings.length} finding(s)\n`);
      for (const f of findings) {
        console.log(`#${f.id}  [i${f.impact}/e${f.effort}/c${f.confidence}]  ${f.status}`);
        console.log(`     ${f.headline}`);
      }
      console.log(
        "\nElect one (free) with: gfh elect-finding <id>   then verify it: gfh deep-verify <id>",
      );
      break;
    }

    case "elect-finding":
    case "dismiss-finding": {
      const id = leadingId(rest);
      if (id == null) {
        console.error(`usage: gfh ${cmd} <findingId>`);
        process.exitCode = 1;
        break;
      }
      // Free, instant and reversible — no model, no mode, no job row. `stub: true` only chooses
      // which scanner/analyzer WOULD be built; neither is constructed on this path.
      const orch = makeOrchestrator(loadBrief(), { stub: true });
      const finding = cmd === "elect-finding" ? orch.electFinding(id) : orch.dismissFinding(id);
      console.log(`✓ finding #${finding.id} is now "${finding.status}" — ${finding.headline}`);
      if (finding.status === "elected") {
        console.log(`  Verify it against real source with: gfh deep-verify ${finding.id} --live`);
        console.log("  That is Tier 3: agentic sonnet, up to $0.75. Nothing is spent until you run it.");
      }
      break;
    }

    case "deep-verify": {
      const id = leadingId(rest);
      if (id == null) {
        console.error("usage: gfh deep-verify <findingId> [--live] [--reverify] [--background]");
        process.exitCode = 1;
        break;
      }
      const { mode, explicit } = resolveMode(rest);
      if (!explicit) console.log("(no --live/--stub given — defaulting to STUB, which spends nothing)");
      loadBrief();
      const registry = getRegistry();
      registry.reapOnBoot();
      const finding = registry.store.getFinding(id);
      if (!finding) {
        console.error(`no finding with id ${id}. Run 'gfh findings <repoId>' to list them.`);
        process.exitCode = 1;
        break;
      }
      // THERE IS NO --force HERE AND THERE MUST NEVER BE ONE. Electing is free, instant and one
      // command away, so a bypass would buy nothing except the ability to spend $0.75 without
      // meaning to. The stage refuses again before it spends; this is the early, readable half.
      if (finding.status !== "elected") {
        console.error(
          `✗ refusing to deep-verify finding #${finding.id}: it is "${finding.status}", not ` +
            `"elected". Electing is free and reversible: gfh elect-finding ${finding.id}`,
        );
        process.exitCode = 1;
        break;
      }
      const repo = registry.store.getRepo(finding.repoId);
      if (!repo) {
        console.error(`finding #${finding.id} references missing repo ${finding.repoId}`);
        process.exitCode = 1;
        break;
      }
      registry.pause(); // see the note in `research`.
      const job = enqueueDeepVerify(registry, finding, repo, mode, {
        // The SECOND-spend authorisation, CLI-only exactly like --regenerate and --force. An
        // election authorises one verification; re-running costs the full ceiling again.
        allowReverify: rest.includes("--reverify"),
      });
      await startStage(registry, job, rest.includes("--background"), (finished) => {
        const r = (finished.result ?? {}) as {
          confirmed?: boolean;
          opportunities?: { title: string }[];
        };
        for (const o of r.opportunities ?? []) console.log(`  → ${o.title}`);
        if (!r.confirmed) {
          console.log(
            "  (not confirmed against source — no opportunity created. That is a cheap, correct outcome.)",
          );
        }
      });
      break;
    }

    // --- the containment self-check ---------------------------------------------------------
    //
    // `src/sandbox/` is how a third party's test suite gets run without touching the operator's
    // machine, and until Step 8 wires it into validate there is no other way to exercise it at
    // all. `doctor` is that way: it proves docker is usable, proves egress really is off inside a
    // test phase, and reaps any container a killed run left behind — which nothing else in the
    // tree does, despite `reapOrphans` being documented as "call at boot / from gfh doctor".
    case "doctor": {
      console.log("checking the sandbox (docker) — no model is called and nothing is spent…\n");
      const report = await sandboxDoctor();
      console.log(formatDoctorReport(report));
      const reaped = await reapOrphans(0);
      if (reaped.containers.length || reaped.volumes.length) {
        console.log(
          `\nreaped ${reaped.containers.length} orphaned container(s) and ` +
            `${reaped.volumes.length} volume(s) left behind by a killed run.`,
        );
      }
      for (const e of reaped.errors) console.warn(`  ⚠ ${e}`);
      if (!report.ok) process.exitCode = 1;
      break;
    }

    // --- the approve gate. A different gate from elect: this one names a commit. ------------
    case "approve": {
      const id = leadingId(rest);
      if (id == null) {
        console.error(
          'usage: gfh approve <opportunityId> [--yes] [--title "..."] [--body-file f] [--note "..."] [--by name] [--allow-unvalidated]',
        );
        process.exitCode = 1;
        break;
      }
      const brief = loadBrief();
      const orch = makeOrchestrator(brief);
      try {
        const opp = orch.store.getOpportunity(id);
        if (!opp) {
          console.error(`no opportunity with id ${id}.`);
          process.exitCode = 1;
          break;
        }
        const repo = orch.store.getRepo(opp.repoId)!;
        const title = flagValue(rest, "--title");
        const bodyPath = flagValue(rest, "--body-file");
        const body = bodyPath ? readFileSync(bodyPath, "utf8") : null;

        // Preview the edited text, not the stored text: what is shown must be what is recorded.
        const plan = await previewSubmit(
          { ...opp, prTitle: title ?? opp.prTitle, prBody: body ?? opp.prBody },
          repo,
          brief,
          { draft: rest.includes("--draft") },
        );
        console.log(formatSubmitSheet(plan));

        if (!rest.includes("--yes")) {
          console.log("\n  NOTHING HAS BEEN APPROVED.");
          console.log(`  Edit the text with --title / --body-file, then record it:`);
          console.log(`    gfh approve ${id} --yes\n`);
          break;
        }

        const result = await orch.approveOpportunity(id, {
          by: actor(rest),
          note: flagValue(rest, "--note"),
          prTitle: title ?? undefined,
          prBody: body ?? undefined,
          allowUnvalidated: rest.includes("--allow-unvalidated"),
        });
        console.log(`\n✓ approved #${id} at ${result.approvedSha.slice(0, 12)} by ${actor(rest)}`);
        for (const w of result.warnings) console.log(`  ⚠ ${w}`);
        console.log(`\n  The approval is pinned to that commit — it is void the moment the branch moves.`);
        console.log(`  Rehearse the submission (sends nothing):  gfh submit ${id}`);
        console.log(`  Then, deliberately:                       gfh submit ${id} --live\n`);
      } catch (err) {
        console.error(`\n✗ ${(err as Error).message}\n`);
        process.exitCode = 1;
      } finally {
        orch.close();
      }
      break;
    }

    case "request-changes":
    case "discard": {
      const id = leadingId(rest);
      const reason = flagValue(rest, "--reason") ?? flagValue(rest, "--note");
      if (id == null || (cmd === "request-changes" && !reason)) {
        console.error(`usage: gfh ${cmd} <opportunityId> --reason "..."`);
        process.exitCode = 1;
        break;
      }
      const orch = makeOrchestrator(loadBrief());
      try {
        if (cmd === "request-changes") {
          const opp = orch.requestChanges(id, reason!, actor(rest));
          console.log(`✓ #${opp.id} → changes_requested. The worktree was KEPT.`);
          console.log(`  Re-run generate on it when you are ready: gfh generate ${opp.id} --live`);
        } else {
          const opp = await orch.discardOpportunity(id, reason ?? "discarded", actor(rest));
          console.log(`✓ #${opp.id} → discarded. The worktree and branch were removed.`);
        }
      } finally {
        orch.close();
      }
      break;
    }

    // --- submit. The only irreversible action in the system. --------------------------------
    case "submit": {
      const id = leadingId(rest);
      if (id == null) {
        console.error(
          "usage: gfh submit <opportunityId> [--live] [--draft] [--force-push] [--to-fork] [--allow-synthetic-author]",
        );
        process.exitCode = 1;
        break;
      }
      const live = rest.includes("--live");
      const stub = rest.includes("--stub");
      // Contradictory: --stub swaps in a submitter that never reaches the network, while --live
      // builds a live plan. Together they advanced the opportunity to "submitting" and then left
      // it there, because the stub's dry-run outcome skipped both the advance to "submitted" and
      // the rollback. Refusing up front beats stranding a row mid-flight.
      if (live && stub) {
        console.error("✗ --stub and --live are contradictory: --stub never reaches the network.");
        process.exitCode = 1;
        break;
      }
      if (!live) {
        console.log("(no --live given — DRY RUN. Nothing will be sent to GitHub.)");
      }
      loadBrief(); // fail fast before a job row exists
      const registry = getRegistry();
      registry.reapOnBoot();
      const opp = registry.store.getOpportunity(id);
      if (!opp) {
        console.error(`no opportunity with id ${id}. Run 'gfh opportunities <repoId>' to list them.`);
        process.exitCode = 1;
        break;
      }
      const repo = registry.store.getRepo(opp.repoId)!;

      // Submit runs on the job spine for the durable row, the log file and the cancel — but its
      // handler is registered HERE and nowhere else. `registerCoreHandlers` (which the server and
      // `gfh work` use) does not bind it, and `pump()` releases a job whose kind it cannot run, so
      // a submit row is executable only from this command. GATE B stays a terminal-only gate.
      registerSubmitHandler(registry);
      // Paused across the enqueue so the deferred pump cannot claim anything before `restrictTo`
      // is in place: this process must not pick up an unrelated queued job and start spending in a
      // command the operator invoked to send one pull request.
      registry.pause();
      // Checked BEFORE the enqueue: `resume()` pumps synchronously, so afterwards the row that is
      // "running on this repo" would be our own.
      if (registry.store.listJobs({ state: "running", limit: 50 }).some((j) => j.repoId === repo.id)) {
        console.log(
          `  (another job is running on ${repo.fullName}; this submit waits for it — ` +
            `work on one repo is serialized so the one-open-PR rule cannot be raced.)`,
        );
      }
      const job = enqueueSubmit(registry, opp, repo, stub ? "stub" : "live", {
        dryRun: !live,
        draft: rest.includes("--draft"),
        forcePush: rest.includes("--force-push"),
        allowSyntheticAuthor: rest.includes("--allow-synthetic-author"),
        target: rest.includes("--to-fork") ? "fork" : "upstream",
      });
      registry.restrictTo(job.id);
      registry.resume();

      await startStage(registry, job, false, (finished) => {
        const r = (finished.result ?? {}) as {
          dryRun?: boolean;
          prUrl?: string | null;
          submissionId?: number;
        };
        if (r.dryRun) {
          console.log(`  Recorded as submission #${r.submissionId} (dry_run), which does NOT`);
          console.log(`  consume the repo's one-open-PR budget.`);
          console.log(`\n  Submit for real with:  gfh submit ${id} --live\n`);
        } else {
          console.log(`  ${r.prUrl}`);
          console.log(`  submission #${r.submissionId} · opportunity #${id} is now "submitted"`);
          console.log(`  Track the outcome with: gfh track\n`);
        }
      });
      registry.store.close();
      break;
    }

    // --- housekeeping. The only command in the tree that deletes anything. -------------------
    case "prune": {
      const only = (flagValue(rest, "--only") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const bad = only.filter((k) => !PRUNE_KINDS.includes(k as PruneKind));
      if (bad.length) {
        console.error(`unknown prune kind(s): ${bad.join(", ")}. Valid: ${PRUNE_KINDS.join(", ")}`);
        process.exitCode = 1;
        break;
      }
      const logDays = numberFlag(rest, "--log-days") ?? DEFAULT_LOG_RETENTION_DAYS;
      const plan = planPrune({ only: only as PruneKind[], logDays });

      console.log(`\ngfh prune — database ${plan.dbPath}\n`);
      // data/ is shared by every database, but "is this litter?" is answered by the ACTIVE one.
      // Point GFH_DB at a throwaway file and the operator's real 61 MB clones look unreferenced.
      // Printing the mismatch is the guard; --yes is the second one.
      if (resolve(plan.dbPath) !== DEFAULT_DB_PATH) {
        console.log(
          `  ⚠ GFH_DB points somewhere other than the default database, but data/ is shared.\n` +
            `    Anything the DEFAULT database owns will look orphaned here. Read the list twice.\n`,
        );
      }
      if (plan.candidates.length === 0) {
        console.log("  nothing to remove. data/ holds no litter this command recognises.\n");
        break;
      }
      const byKind = new Map<PruneKind, PruneCandidate[]>();
      for (const c of plan.candidates) {
        const list = byKind.get(c.kind) ?? [];
        list.push(c);
        byKind.set(c.kind, list);
      }
      for (const [kind, list] of byKind) {
        const bytes = list.reduce((n, c) => n + c.bytes, 0);
        console.log(`  ${kind}  (${list.length}, ${formatBytes(bytes)})`);
        for (const c of list) {
          console.log(`    ${formatBytes(c.bytes).padStart(9)}  ${c.path}`);
          console.log(`               ↳ ${c.reason}`);
          if (c.note) console.log(`               ⚠ ${c.note}`);
        }
        console.log("");
      }
      console.log(
        `  TOTAL: ${plan.candidates.length} item(s), ${formatBytes(plan.totalBytes)} would be freed.`,
      );
      console.log(`  The live database (${plan.dbPath}) and its WAL files are never candidates.\n`);

      if (!rest.includes("--yes")) {
        console.log("  NOTHING HAS BEEN REMOVED. Re-run with --yes to delete the list above.");
        console.log(`  Narrow it with:  gfh prune --only worktree,job-log\n`);
        break;
      }

      // Worktrees first and through git, so the clone's administrative records are reconciled
      // rather than left pointing at directories that no longer exist. Anything git could not
      // reclaim falls through to the plain removal below.
      const worktrees = byKind.get("worktree") ?? [];
      if (worktrees.length > 0) {
        const store = new Store();
        try {
          // The SAME set `planPrune` treats as live, so git can only reclaim what was printed.
          const reclaimed = await pruneOrphans({ keepPaths: store.listLiveWorktreePaths() });
          if (reclaimed > 0) console.log(`  git reclaimed ${reclaimed} worktree(s)`);
        } finally {
          store.close();
        }
      }

      const result = applyPrune(plan.candidates.filter((c) => existsSync(c.path)));
      console.log(`\n✓ removed ${result.removed.length} item(s), freed ${formatBytes(result.bytesFreed)}`);
      for (const f of result.failed) {
        console.error(`  ✗ ${f.candidate.path}: ${f.error}`);
      }
      if (result.failed.length) process.exitCode = 1;
      console.log("");
      break;
    }

    case "track": {
      const orch = makeOrchestrator(loadBrief());
      try {
        const changed = await orch.trackSubmissions(consoleContext("live"));
        if (changed.length === 0) console.log("(no submission outcomes changed)");
        for (const c of changed) {
          console.log(`  ${c.outcome.padEnd(18)} ${c.submission.prUrl}`);
        }
      } finally {
        orch.close();
      }
      break;
    }

    // --- local review, the CLI twins of the browser's review screen -------------------------
    //
    // These exist because the browser was the ONLY way to see a generated patch: the payoff
    // screen for "links into local git so the operator can review and approve by hand" had no
    // terminal equivalent at all, leaving a hand-typed git command as the alternative.

    case "diff": {
      const id = leadingId(rest);
      if (id == null) {
        console.error("usage: gfh diff <opportunityId> [--path]");
        process.exitCode = 1;
        break;
      }
      const store = new Store();
      try {
        const opp = store.getOpportunity(id);
        if (!opp) {
          console.error(`no opportunity with id ${id}`);
          process.exitCode = 1;
          break;
        }
        if (rest.includes("--path")) {
          if (!opp.diffPath) {
            console.error(`opportunity #${id} has no diff artifact — has it been generated?`);
            process.exitCode = 1;
            break;
          }
          console.log(opp.diffPath);
          break;
        }
        const artifact = readDiffArtifact(opp);
        if (!artifact) {
          console.error(
            `no patch artifact for opportunity #${id}. ` +
              `Generate it first: gfh generate ${id} --live`,
          );
          process.exitCode = 1;
          break;
        }
        process.stdout.write(artifact.text);
        if (artifact.truncated) {
          console.error(`\n(truncated — the full patch is at ${opp.diffPath})`);
        }
      } finally {
        store.close();
      }
      break;
    }

    case "show": {
      const id = leadingId(rest);
      if (id == null) {
        console.error("usage: gfh show <opportunityId>");
        process.exitCode = 1;
        break;
      }
      const store = new Store();
      try {
        const opp = store.getOpportunity(id);
        if (!opp) {
          console.error(`no opportunity with id ${id}`);
          process.exitCode = 1;
          break;
        }
        const repo = store.getRepo(opp.repoId)!;
        const local = await localPayloadFor(opp, repo);
        console.log(`\n#${opp.id} ${opp.title}`);
        console.log(`  repo       ${repo.fullName}  ·  status ${opp.status}`);
        console.log(`  criterion  ${opp.successCriterion}`);
        console.log(`  gates      elected=${opp.electedAt ? "yes" : "NO"} · repo approved=${repo.workApprovedAt ? "yes" : "NO"}`);
        console.log(`  approval   ${opp.approvedSha ? `${opp.approvedSha.slice(0, 12)} by ${opp.approvedBy ?? "?"}` : "none"}`);
        if (!local.available) {
          console.log("\n  (nothing generated yet — no worktree, no patch)\n");
          break;
        }
        console.log(`\n  worktree   ${local.worktreePath}${local.exists ? "" : "  (MISSING ON DISK)"}`);
        console.log(`  branch     ${local.branch}`);
        console.log(`  range      ${local.range}`);
        if (local.dirty) console.log("  ⚠ the worktree has uncommitted changes; submit will refuse.");
        if (local.stale) {
          console.log(
            `  ⚠ the branch has moved past the recorded patch ` +
              `(${(local.recordedHeadSha ?? "").slice(0, 12)} → ${local.headSha.slice(0, 12)}). ` +
              `data/diffs is stale; re-generate or read the branch directly.`,
          );
        }
        console.log(`  review     ${local.gitDiffCommand}`);
        console.log(`  patch      ${local.diffPath ?? "—"}${local.diffAvailable ? "" : "  (missing)"}`);
        const runs = store.listRuns({ opportunityId: opp.id, limit: 10 });
        if (runs.length) {
          console.log("\n  runs:");
          for (const r of runs) {
            console.log(
              `    ${(r.createdAt ?? "").slice(0, 19).replace("T", " ")}  ${(r.tier ?? r.stage).padEnd(9)} ` +
                `${r.ok ? "ok  " : "FAIL"}  ${r.costUsd == null ? "     —" : `$${r.costUsd.toFixed(4)}`}  ` +
                `apiKeySource=${r.apiKeySource ?? "—"}  ${r.detail ?? ""}`,
            );
          }
        }
        console.log("");
      } finally {
        store.close();
      }
      break;
    }

    case "open": {
      const id = leadingId(rest);
      if (id == null) {
        console.error("usage: gfh open <opportunityId>");
        process.exitCode = 1;
        break;
      }
      const store = new Store();
      try {
        const opp = store.getOpportunity(id);
        if (!opp) {
          console.error(`no opportunity with id ${id}`);
          process.exitCode = 1;
          break;
        }
        const repo = store.getRepo(opp.repoId)!;
        const local = await localPayloadFor(opp, repo);
        if (!local.available || !local.exists) {
          console.error(`opportunity #${id} has no worktree on disk to open.`);
          process.exitCode = 1;
          break;
        }
        const result = openInEditor(local.worktreePath);
        if (result.ok) {
          console.log(`✓ opened ${local.worktreePath} with: ${result.command}`);
        } else {
          console.error(`✗ ${result.error}`);
          console.error(`  Open it yourself: ${local.openCommand}`);
          process.exitCode = 1;
        }
      } finally {
        store.close();
      }
      break;
    }

    case "work": {
      // The execution half of --background, and a standalone worker in its own right.
      const registry = getRegistry();
      const reaped = registry.reapOnBoot();
      if (reaped.length) console.log(`reconciled ${reaped.length} interrupted job(s)`);
      const only = numberFlag(rest, "--job");
      // A worker spawned for one job must claim ONLY that job, never an unrelated live one.
      if (only != null) registry.restrictTo(only);
      // Ref'd: a worker's whole purpose is to stay alive until there is work to do, and the sweep
      // is what notices a job unblocked by another process rather than by a local event.
      registry.startSweeper(true);
      registry.safePump();
      if (only != null) {
        const job = await registry.waitFor(only);
        console.log(`job #${job.id} ${job.state}: ${job.error ?? job.message}`);
        if (job.state !== "succeeded") process.exitCode = 1;
      } else {
        const abandoned = await registry.drain();
        console.log("queue drained");
        // Named, not silent. A kind this process cannot run is not an error — `submit` is
        // deliberately terminal-only — but leaving rows behind without saying so is how an
        // operator concludes the queue is stuck.
        for (const j of abandoned) {
          console.warn(
            `⚠ left job #${j.id} (${j.kind}) queued: this process has no handler for that kind.` +
              (j.kind === "submit" ? ` Run it with: gfh submit ${j.opportunityId ?? "<id>"}` : ""),
          );
        }
      }
      registry.shutdown("worker finished");
      registry.store.close();
      break;
    }

    case "jobs": {
      const registry = getRegistry();
      const state = flagValue(rest, "--state") as JobState | null;
      const kind = flagValue(rest, "--kind") as JobKind | null;
      const limit = numberFlag(rest, "--limit") ?? 25;
      const render = (): void => {
        const jobs = registry.store.listJobs({
          state: state ?? undefined,
          kind: kind ?? undefined,
          limit,
        });
        if (jobs.length === 0) console.log("(no jobs)");
        else for (const j of jobs.reverse()) printJobLine(j);
      };
      if (rest.includes("--watch")) {
        // Cheap and obvious: redraw on a 1s tick. SSE is the browser's transport; a terminal
        // that redraws a small table does not need one.
        for (;;) {
          process.stdout.write("[2J[H");
          console.log(`gfh jobs — ${new Date().toLocaleTimeString()} (Ctrl-C to stop)\n`);
          render();
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      render();
      registry.store.close();
      break;
    }

    case "job": {
      const id = positional(rest);
      if (!id || !/^\d+$/.test(id)) {
        console.error("usage: gfh job <id>");
        process.exitCode = 1;
        break;
      }
      const store = new Store();
      const job = store.getJob(Number(id));
      if (!job) {
        console.error(`no job with id ${id}`);
        process.exitCode = 1;
        store.close();
        break;
      }
      printJobLine(job);
      console.log(`  mode ${job.mode} · attempt ${job.attempt} · resource ${job.resourceKey ?? "-"}`);
      console.log(`  session ${job.sessionId ?? "-"} · owner pid ${job.ownerPid ?? "-"} · child pid ${job.childPid ?? "-"}`);
      console.log(`  log ${job.logPath ?? "(none)"}`);
      const runs = store.listRuns({ jobId: job.id, limit: 50 });
      if (runs.length) {
        console.log("\n  runs:");
        for (const r of runs) {
          console.log(
            `    ${r.ok ? "ok " : "ERR"} ${r.stage.padEnd(9)} ${(r.tier ?? "-").padEnd(8)} ` +
              `$${(r.costUsd ?? 0).toFixed(4)} ${r.model ?? "-"} ${r.provider ?? "-"} — ${r.detail ?? ""}`,
          );
        }
      }
      store.close();
      break;
    }

    case "logs": {
      const id = positional(rest);
      if (!id || !/^\d+$/.test(id)) {
        console.error("usage: gfh logs <id> [-f]");
        process.exitCode = 1;
        break;
      }
      const jobId = Number(id);
      const store = new Store();
      const follow = rest.includes("-f") || rest.includes("--follow");
      let from = 0;
      for (;;) {
        const slice = readJobLog(jobId, from);
        for (const e of slice.entries) {
          const mark = e.level === "error" ? "✗" : e.level === "warn" ? "⚠" : e.level === "event" ? "·" : " ";
          console.log(`${e.at.slice(11, 19)} ${mark} ${e.msg}`);
        }
        from = slice.next;
        if (!follow) break;
        const job = store.getJob(jobId);
        if (!job || ["succeeded", "failed", "cancelled"].includes(job.state)) {
          if (slice.entries.length === 0) break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      store.close();
      break;
    }

    case "cancel": {
      const id = positional(rest);
      if (!id || !/^\d+$/.test(id)) {
        console.error("usage: gfh cancel <id>");
        process.exitCode = 1;
        break;
      }
      const registry = getRegistry();
      const ok = registry.cancel(Number(id));
      const job = registry.store.getJob(Number(id));
      if (!ok) {
        console.error(
          job ? `job #${id} is already ${job.state}` : `no job with id ${id}`,
        );
        process.exitCode = 1;
      } else if (job && job.state === "running") {
        console.log(
          `✓ cancel requested for job #${id}. Its owning process will stop it within a few seconds.`,
        );
      } else {
        console.log(`✓ job #${id} cancelled.`);
      }
      registry.store.close();
      break;
    }

    case "runs": {
      const store = new Store();
      const runs = store.listRuns({
        limit: numberFlag(rest, "--limit") ?? 25,
        repoId: numberFlag(rest, "--repo") ?? undefined,
        tier: flagValue(rest, "--tier") ?? undefined,
      });
      if (runs.length === 0) console.log("(no runs)");
      for (const r of runs.reverse()) {
        console.log(
          `${r.ok ? "ok " : "ERR"} ${r.createdAt.slice(0, 19).replace("T", " ")} ` +
            `${r.stage.padEnd(9)} ${(r.tier ?? "-").padEnd(8)} ` +
            `$${(r.costUsd ?? 0).toFixed(4).padStart(8)} ` +
            `${String(r.tokensIn ?? 0).padStart(8)} in / ${String(r.tokensOut ?? 0).padStart(6)} out  ` +
            `${(r.provider ?? "-").padEnd(11)} ${r.target}`,
        );
        if (r.detail) console.log(`      ${r.detail}`);
      }
      store.close();
      break;
    }

    case "cost": {
      const store = new Store();
      const by = flagValue(rest, "--by") ?? "tier";
      console.log(`Total spend: $${store.totalCostUsd().toFixed(4)}\n`);
      if (by === "repo") {
        for (const row of store.costByRepo()) {
          console.log(`  $${row.costUsd.toFixed(4).padStart(9)}  ${String(row.runs).padStart(3)} runs  ${row.fullName ?? "(no repo)"}`);
        }
      } else if (by === "day") {
        for (const row of store.costByDay(30)) {
          console.log(`  ${row.day}  $${row.costUsd.toFixed(4).padStart(9)}  ${row.runs} runs`);
        }
      } else {
        for (const row of store.costByTier()) {
          console.log(`  $${row.costUsd.toFixed(4).padStart(9)}  ${String(row.runs).padStart(3)} runs  ${row.tier ?? "(untiered)"}`);
        }
      }
      store.close();
      break;
    }

    case "opportunities": {
      const ref = positional(rest);
      if (!ref || !/^\d+$/.test(ref)) {
        console.error("usage: gfh opportunities <repo-id>");
        process.exitCode = 1;
        break;
      }
      const store = new Store();
      const repo = store.getRepo(Number(ref));
      const opps = store.listOpportunitiesByRepo(Number(ref));
      if (repo) {
        console.log(
          `${repo.fullName} — ${repo.workApprovedAt ? `approved for work by ${repo.workApprovedBy ?? "?"}` : "NOT approved for work (gfh approve-repo " + repo.id + ")"}\n`,
        );
      }
      if (opps.length === 0) {
        console.log(`(no opportunities for repo ${ref})`);
      } else {
        for (const o of opps) {
          // The elect marker is the gate: generate refuses on anything without it.
          const gate = o.electedAt ? "★ elected" : "not elected";
          console.log(`#${o.id} [${o.type}] ${o.title} — ${o.status} · ${gate}`);
          console.log(`      ✓ ${o.successCriterion}`);
          if (o.diffPath) {
            console.log(
              `      diff ${o.filesChanged ?? 0} file(s) +${o.insertions ?? 0}/-${o.deletions ?? 0} → ${o.diffPath}`,
            );
          }
        }
      }
      store.close();
      break;
    }

    case "repos": {
      const status = (positional(rest) as RepoStatus) ?? "qualified";
      const store = new Store();
      const repos = store.listReposByStatus(status);
      if (repos.length === 0) {
        console.log(`(no repos with status "${status}")`);
      } else {
        for (const r of repos) {
          const cost = store.costForRepo(r.id);
          // The id LEADS. Every id-taking command's error message says "run gfh repos", and this
          // line rendered only the bracketed QUALIFY SCORE — so an operator reading
          // `[82] example-org/sample-cli` typed `gfh analyze 82` and was told no such repo exists,
          // by the very command that was supposed to supply the value.
          console.log(
            `#${r.id}  [${r.qualifyScore ?? "?"}] ${r.fullName} — ${r.status} (${r.stars}★)` +
              (cost > 0 ? ` · $${cost.toFixed(4)}` : ""),
          );
        }
      }
      store.close();
      break;
    }

    case "status": {
      const store = new Store();
      const statuses: RepoStatus[] = ["discovered", "qualified", "active", "paused", "blacklisted"];
      console.log("Repos:");
      for (const s of statuses) {
        const n = store.listReposByStatus(s).length;
        if (n) console.log(`  ${s}: ${n}`);
      }
      const running = store.listJobs({ state: "running", limit: 100 });
      const queued = store.listJobs({ state: "queued", limit: 100 });
      if (running.length || queued.length) {
        console.log(`\nJobs: ${running.length} running, ${queued.length} queued`);
        for (const j of running) printJobLine(j);
      }
      console.log(`\nTotal spend: $${store.totalCostUsd().toFixed(4)}`);
      store.close();
      break;
    }

    case undefined:
    case "-h":
    case "--help":
      usage();
      break;

    default:
      console.error(`Unknown command: ${cmd}\n`);
      usage();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exitCode = 1;
});
