/**
 * Validation stage: run the same detected suite at the generated base and head, compare the
 * results, then ask a fresh read-only model session to review the actual patch. Docker is the
 * only place third-party commands execute. A cached base makes repeated opportunities affordable.
 */

import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { resolve } from "node:path";
import { extractJson, ClaudeRunError, type ClaudeUsage } from "../claude/index.js";
import { claudeSpecDefaults, type Brief } from "../config/brief.js";
import {
  clonePath,
  diffText,
  git,
  isClean,
  removeWorktree,
  worktreeDirFor,
} from "../git/index.js";
import { runStageClaude } from "../jobs/claude.js";
import { detachedContext, type StageContext } from "../jobs/types.js";
import {
  BASELINE_FORMAT_VERSION,
  baselineKey,
  compareRuns,
  defaultPhases,
  imageFor,
  runInSandbox,
  type CachedBaseline,
  type Comparison,
  type SandboxRunResult,
} from "../sandbox/index.js";
import type { Store } from "../store/index.js";
import type { Opportunity, Repo } from "../types.js";

/** Independent model verdict over the patch and the measured test comparison. */
export interface SelfReview {
  verdict: "pass" | "concerns";
  summary: string;
  blockers: string[];
  warnings: string[];
}

/** Full evidence persisted on the opportunity and rendered by both review surfaces. */
export interface ValidationResult {
  version: 1;
  passed: boolean;
  validatedHeadSha: string;
  baselineKey: string;
  baselineCached: boolean;
  base: SandboxRunResult;
  head: SandboxRunResult;
  comparison: Comparison;
  regressions: string[];
  selfReview: SelfReview;
  completedAt: string;
}

export interface ValidateOutcome {
  result: ValidationResult;
  usage: Partial<ClaudeUsage>;
}

export interface ValidateOptions {
  ctx?: StageContext;
  maxBudgetUsd?: number;
}

/** A swappable validation implementation; stub mode never starts Docker or a model CLI. */
export interface Validator {
  validate(
    opportunity: Opportunity,
    repo: Repo,
    brief: Brief,
    store: Store,
    options?: ValidateOptions,
  ): Promise<ValidateOutcome>;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

/** Fail closed on malformed review JSON while preserving the paid call's usage. */
export function coerceSelfReview(value: unknown): SelfReview {
  if (!value || typeof value !== "object") throw new Error("self-review must be a JSON object");
  const row = value as Record<string, unknown>;
  if (row.verdict !== "pass" && row.verdict !== "concerns") {
    throw new Error('self-review.verdict must be "pass" or "concerns"');
  }
  const blockers = strings(row.blockers);
  return {
    verdict: blockers.length ? "concerns" : row.verdict,
    summary: typeof row.summary === "string" && row.summary.trim() ? row.summary.trim() : "No summary supplied.",
    blockers,
    warnings: strings(row.warnings),
  };
}

/** Prompt a fresh session with measured evidence and the exact patch, never a model-authored recap. */
export function buildSelfReviewPrompt(
  opportunity: Opportunity,
  repo: Repo,
  patch: string,
  comparison: Comparison,
): string {
  return [
    `Adversarially review a proposed contribution to ${repo.fullName}.`,
    `Success criterion: ${opportunity.successCriterion}`,
    "Look for incorrect behavior, missing edge cases, security issues, needless scope, and claims not supported by the diff.",
    "The sandbox comparison is evidence; do not claim you ran commands yourself.",
    "Return JSON only: {\"verdict\":\"pass|concerns\",\"summary\":\"...\",\"blockers\":[\"...\"],\"warnings\":[\"...\"]}.",
    "",
    "SANDBOX COMPARISON:",
    JSON.stringify(comparison),
    "",
    "PATCH:",
    patch,
  ].join("\n");
}

function requireArtifact(opportunity: Opportunity): asserts opportunity is Opportunity & {
  worktreePath: string;
  baseSha: string;
  headSha: string;
} {
  if (!opportunity.worktreePath || !opportunity.baseSha || !opportunity.headSha) {
    throw new Error(`opportunity #${opportunity.id} has no complete generated artifact to validate`);
  }
  if (!existsSync(opportunity.worktreePath)) {
    throw new Error(`opportunity #${opportunity.id} worktree is missing: ${opportunity.worktreePath}`);
  }
}

async function runBase(
  opportunity: Opportunity & { baseSha: string },
  repo: Repo,
  phases: ReturnType<typeof defaultPhases>["phases"],
  toolchain: ReturnType<typeof defaultPhases>["detection"]["toolchain"],
  ctx: StageContext,
): Promise<SandboxRunResult> {
  const cloneDir = clonePath(repo.fullName);
  const root = worktreeDirFor(repo.fullName);
  mkdirSync(root, { recursive: true });
  const basePath = mkdtempSync(resolve(root, `.validate-base-${opportunity.id}-`));
  const added = await git(["worktree", "add", "--detach", basePath, opportunity.baseSha], {
    cwd: cloneDir,
    signal: ctx.signal,
  });
  if (added.code !== 0) {
    throw new Error(`could not create validation baseline worktree: ${added.stderr || `exit ${added.code}`}`);
  }
  try {
    return await runInSandbox({
      worktreePath: basePath,
      phases,
      toolchain,
      ref: opportunity.baseSha,
      label: `base@${opportunity.baseSha.slice(0, 12)}`,
      signal: ctx.signal,
      onPhase: (phase) => ctx.log(`base ${phase.id}: ${phase.ok ? "pass" : phase.killedBy || "fail"}`),
    });
  } finally {
    await removeWorktree(basePath, null, cloneDir);
  }
}

/** Docker-backed validator plus fresh-session adversarial review through the selected engine. */
export class ModelValidator implements Validator {
  async validate(
    opportunity: Opportunity,
    repo: Repo,
    brief: Brief,
    store: Store,
    options: ValidateOptions = {},
  ): Promise<ValidateOutcome> {
    requireArtifact(opportunity);
    const ctx = options.ctx ?? detachedContext({ mode: "live" });
    if (!(await isClean(opportunity.worktreePath))) {
      throw new Error(`opportunity #${opportunity.id} worktree is dirty; commit or discard local edits before validation`);
    }

    const { detection, phases } = defaultPhases(opportunity.worktreePath);
    if (phases.length === 0 || !phases.some((phase) => phase.kind === "test")) {
      throw new Error(`no supported test command was detected for ${repo.fullName}; validation cannot make a claim`);
    }
    const image = imageFor(detection.toolchain).ref;
    const key = baselineKey({ repoKey: repo.fullName, baseSha: opportunity.baseSha, image, phases });

    let baselineCached = false;
    let base: SandboxRunResult;
    const cached = store.getValidationBaseline(repo.id, opportunity.baseSha) as CachedBaseline | null;
    if (cached?.key === key && cached.formatVersion === BASELINE_FORMAT_VERSION) {
      base = cached.result;
      baselineCached = true;
      ctx.log(`validation baseline cache hit ${key}`);
    } else {
      ctx.phase("validate-base", `running ${repo.fullName} at the pinned base in Docker…`);
      base = await runBase(opportunity, repo, phases, detection.toolchain, ctx);
      if (base.outcome !== "sandbox-error" && base.outcome !== "run-incomplete") {
        const entry: CachedBaseline = {
          key,
          repoKey: repo.fullName,
          baseSha: opportunity.baseSha,
          storedAt: new Date().toISOString(),
          formatVersion: BASELINE_FORMAT_VERSION,
          result: base,
        };
        store.setValidationBaseline(repo.id, opportunity.baseSha, entry as unknown as Record<string, unknown>);
      }
    }

    ctx.phase("validate-head", `running the generated head in Docker…`);
    const head = await runInSandbox({
      worktreePath: opportunity.worktreePath,
      phases,
      toolchain: detection.toolchain,
      ref: opportunity.headSha,
      label: `head@${opportunity.headSha.slice(0, 12)}`,
      signal: ctx.signal,
      onPhase: (phase) => ctx.log(`head ${phase.id}: ${phase.ok ? "pass" : phase.killedBy || "fail"}`),
    });
    const comparison = compareRuns(base, head);

    ctx.phase("self-review", "running a fresh adversarial review of the patch and test evidence…");
    const patch = await diffText(opportunity.worktreePath, opportunity.baseSha, opportunity.headSha);
    const run = await runStageClaude(
      buildSelfReviewPrompt(opportunity, repo, patch, comparison),
      {
        ...claudeSpecDefaults(brief, "review"),
        tier: "review",
        cwd: opportunity.worktreePath,
        addDirs: [opportunity.worktreePath],
        untrustedCwd: true,
        maxBudgetUsd: options.maxBudgetUsd,
      },
      ctx,
    );

    let selfReview: SelfReview;
    try {
      selfReview = coerceSelfReview(extractJson<unknown>(run.text));
    } catch (error) {
      throw new ClaudeRunError(
        `validation self-review returned malformed JSON: ${(error as Error).message}`,
        run.usage,
        run.text,
        "parse",
      );
    }

    const passed = comparison.usable && comparison.regressed.length === 0 && selfReview.verdict === "pass";
    return {
      result: {
        version: 1,
        passed,
        validatedHeadSha: opportunity.headSha,
        baselineKey: key,
        baselineCached,
        base,
        head,
        comparison,
        regressions: comparison.regressed.map((item) => item.key),
        selfReview,
        completedAt: new Date().toISOString(),
      },
      usage: run.usage,
    };
  }
}

function stubRun(label: string, ref: string): SandboxRunResult {
  const at = "2000-01-01T00:00:00.000Z";
  return {
    outcome: "ok",
    ok: true,
    image: "gfh/stub:offline",
    imageSizeBytes: 0,
    toolchain: "node",
    ref,
    label,
    phases: [{
      id: "test",
      kind: "test",
      command: "stub-test",
      network: false,
      exitCode: 0,
      killedBy: "none",
      ok: true,
      durationMs: 0,
      stdoutTail: "",
      stderrTail: "",
      truncated: false,
      tests: [{ name: "offline fixture", status: "pass" }],
      parse: { reporter: "tap", parsed: true, counts: { pass: 1, fail: 0, skip: 0 } },
      containerName: "gfh-stub",
    }],
    comparability: "per-test",
    startedAt: at,
    finishedAt: at,
    durationMs: 0,
    warnings: ["offline stub: Docker and model CLIs were not invoked"],
    resources: { volume: "", containers: [] },
    copiedOut: [],
  };
}

/** Deterministic validation fixture that exercises persistence and the approval gate for $0.00. */
export class StubValidator implements Validator {
  async validate(
    opportunity: Opportunity,
    _repo: Repo,
    _brief: Brief,
    _store: Store,
  ): Promise<ValidateOutcome> {
    requireArtifact(opportunity);
    const base = stubRun("base", opportunity.baseSha);
    const head = stubRun("head", opportunity.headSha);
    const comparison = compareRuns(base, head);
    return {
      result: {
        version: 1,
        passed: true,
        validatedHeadSha: opportunity.headSha,
        baselineKey: "stub",
        baselineCached: false,
        base,
        head,
        comparison,
        regressions: [],
        selfReview: { verdict: "pass", summary: "Offline validation fixture passed.", blockers: [], warnings: [] },
        completedAt: "2000-01-01T00:00:00.000Z",
      },
      usage: { costUsd: 0, model: "(stub)", engine: "claude" },
    };
  }
}
