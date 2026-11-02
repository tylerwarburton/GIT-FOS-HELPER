/**
 * Invocation profiles — one per pipeline tier.
 *
 * The dominant cost in this tool is not the model, it is the ~26,000-token default Claude Code
 * system prompt plus tool schemas, paid on every single call including the ones that need
 * neither. Measured on the operator's machine: a trivial call at CLI defaults cost 26,264 input
 * tokens / $0.0132; the same call with `--tools "" --system-prompt <short> --safe-mode` cost
 * 161 tokens / $0.0004 — a 35x reduction, still `provider: firstParty`.
 *
 * A tier is therefore not just a model name: it is a COMPLETE invocation profile — model, tool
 * allowlist, system prompt, permission mode, budget ceiling and wall clock. Bundling them keeps
 * the cheap tiers cheap by construction, instead of by remembering to pass four flags.
 *
 * The funnel (PLAN §4):
 *   Tier 0  deterministic — gh/git/regex/digest. No Claude at all. Not represented here.
 *   qualify toolless judgment over a pre-computed fact table.        ~$0.005
 *   scan    toolless assessment of a repo digest.                    ~$0.01-0.02
 *   deep/generate/validate/review — agentic, in a clone. $0.20-1.50
 *
 * Toolless tiers replace the default system prompt (that IS the saving). Tool-bearing tiers
 * KEEP it — tool-use competence depends on it — and instead pass
 * `--exclude-dynamic-system-prompt-sections` so the cached prefix stays stable between runs.
 */

/** The four-tier funnel, expanded per stage that actually spends money. */
export type Tier = "qualify" | "scan" | "deep" | "generate" | "validate" | "review";

export const TIERS: readonly Tier[] = ["qualify", "scan", "deep", "generate", "validate", "review"];

export interface ClaudeProfile {
  /** Model alias ("haiku" / "sonnet" / "opus") or a full model id. Aliases avoid staleness. */
  model: string;
  /**
   * Tool allowlist. `[]` emits `--tools ""` (strips every tool schema — the 35x lever);
   * "default" omits the flag and keeps the full built-in set.
   */
  tools: string[] | "default";
  /** Emitted as `--disallowed-tools`; a belt-and-braces deny on top of the allowlist. */
  disallowedTools?: string[];
  /**
   * Replaces the ~26k-token default system prompt. TOOLLESS TIERS ONLY: a tool-bearing tier
   * with a 200-token prompt loses the tool-use scaffolding and starts failing at its job.
   */
  systemPrompt?: string;
  permissionMode?: "plan" | "acceptEdits" | "bypassPermissions";
  /** `--max-budget-usd`. Also the ceiling for the independent in-process abort. */
  maxBudgetUsd: number;
  /** Wall clock before the process tree is killed. */
  timeoutMs: number;
  /** `--json-schema` — structured output; retires the brace-counting extractor. */
  jsonSchema?: object;
  /** `--safe-mode`: drops CLAUDE.md/skills/plugins/hooks/MCP. Keeps OAuth. Default true. */
  safeMode: boolean;
  /**
   * `--setting-sources <value>`. `""` stops a target repo's `.claude/` from injecting settings
   * into our run — mandatory for anything executing inside an untrusted clone.
   */
  settingSources?: string;
  /** Stable cache prefix for tool-bearing tiers; ignored by the CLI with --system-prompt. */
  excludeDynamicSystemPromptSections?: boolean;
}

/**
 * ~180 tokens. Ranking pre-fetched GitHub facts needs judgment, not tools or repo context.
 */
export const QUALIFY_SYSTEM_PROMPT = [
  "You rank open-source repositories for a contributor looking for welcoming, healthy projects.",
  "You are given a table of facts already gathered from the GitHub API. Those facts are authoritative:",
  "never invent a repository, a number, or a URL that is not in the input.",
  "Judge only what the facts support: maintainer responsiveness, merge-vs-reject balance,",
  "contribution guidance, CI presence, and any stated policy on AI-assisted contributions.",
  "Prefer projects that merge outside contributions regularly over projects that are merely popular.",
  "Respond with JSON matching the shape described in the user message and nothing else. No prose, no code fences.",
].join(" ");

/**
 * ~250 tokens. Assessment from a deterministic digest — explicitly NOT criterion-gated, which
 * is what makes it able to answer "what are the biggest things to improve?".
 */
export const SCAN_SYSTEM_PROMPT = [
  "You assess an open-source repository from a deterministic digest: file/extension histogram,",
  "recent churn, detected build/test/lint commands, README head, and suggested entry points.",
  "You have no access to the source. Reason only from the digest; say so when it is insufficient.",
  "Identify the highest-value improvements a competent outside contributor could make.",
  "For each, give a headline, the area, why it matters, and score impact, effort and confidence",
  "from 1 to 5. Prefer findings a maintainer would recognise as real over generic advice",
  "('add tests', 'improve docs') that would apply to any repository.",
  "Where possible name the paths a contributor should look at and how they would verify the problem.",
  "Respond with JSON matching the shape described in the user message and nothing else. No prose, no code fences.",
].join(" ");

/**
 * Read-only tool set for tiers that inspect a clone but must never modify it.
 *
 * NO BASH, DELIBERATELY, AND THIS IS THE POINT OF THE CONSTANT. These tiers run with `cwd` set to
 * a clone of a stranger's repository, on the operator's Windows account. `permissionMode: "plan"`
 * is a permission heuristic inside the CLI, not a kernel boundary: it does not stop a `Bash`
 * invocation the model judges read-only, and it says nothing at all about what that command's own
 * child processes do. So "read-only" was flag-enforced for file writes and prose-enforced for
 * execution — on the one input class that is adversarial by construction.
 *
 * `src/sandbox/` exists precisely so that executing a third party's commands happens inside a
 * network-less, capability-dropped, non-root container with the worktree COPIED in. If a tier
 * needs to run the target's test suite, `runInSandbox` is the way; a host shell is not a smaller
 * version of that, it is the absence of it.
 *
 * The cost argument points the same way: Tier 0 already derives the structural facts a model used
 * Bash to rediscover (file counts, churn, detected build/test commands, debt density) for $0.00,
 * and it ships them in the prompt. Agentic shell exploration of a 61 MB clone is what produced the
 * measured $4.31 / 9m28s run this architecture exists to eliminate.
 */
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];
/**
 * Tools denied by NAME as well as omitted, so a tool rename cannot open a hole.
 *
 * `Bash` is on this list for every read-only tier: omitting a tool and denying it are different
 * guarantees, and this is the one that survives a future edit to the allow list.
 */
const WRITE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
/** What a tier that must not EXECUTE anything denies, on top of the write tools. */
const EXEC_TOOLS = ["Bash", "BashOutput", "KillShell"];
const NO_WRITE_NO_EXEC = [...WRITE_TOOLS, ...EXEC_TOOLS];

const MINUTE = 60_000;

/**
 * Default profile per tier. Budgets and timeouts are conservative starting points; a caller
 * (and, later, the brief) may lower them, and `runClaude` clamps rather than trusts them.
 */
export const PROFILES: Readonly<Record<Tier, ClaudeProfile>> = Object.freeze({
  // --- toolless tiers: short prompt, no tools, tiny ceiling -------------------
  // A too-tight ceiling is not free: `--max-budget-usd` aborts mid-generation, so the operator
  // pays the tokens spent up to the ceiling AND gets no result. A live qualify of 13 candidates
  // measured $0.057 and hit the old $0.05 cap, wasting the whole spend. These ceilings carry
  // ~3-4x headroom over that so the call completes; the total/daily/per-stage budget engine is
  // the real cost bound, not this per-call backstop.
  qualify: {
    model: "haiku",
    tools: [],
    systemPrompt: QUALIFY_SYSTEM_PROMPT,
    maxBudgetUsd: 0.2,
    timeoutMs: 5 * MINUTE,
    safeMode: true,
    settingSources: "",
  },
  scan: {
    model: "haiku",
    tools: [],
    systemPrompt: SCAN_SYSTEM_PROMPT,
    maxBudgetUsd: 0.15,
    timeoutMs: 5 * MINUTE,
    safeMode: true,
    settingSources: "",
  },

  // --- agentic tiers: default system prompt, explicit tool policy -------------
  deep: {
    model: "sonnet",
    tools: READ_ONLY_TOOLS,
    disallowedTools: NO_WRITE_NO_EXEC,
    // "plan" makes read-only a FLAG-ENFORCED property rather than a prose request in the
    // prompt ("do not modify any files"), which a model is free to ignore. It is NOT a
    // containment boundary — see READ_ONLY_TOOLS for why Bash is not in the allow list.
    permissionMode: "plan",
    maxBudgetUsd: 0.75,
    timeoutMs: 15 * MINUTE,
    safeMode: true,
    settingSources: "",
    excludeDynamicSystemPromptSections: true,
  },
  generate: {
    model: "sonnet",
    // NO BASH. Generate is the only tier that both WRITES files and reads adversarial input — it
    // runs inside a worktree of a third party's repository and is fed that repository's own
    // CONTRIBUTING.md and PR template. It used to spread READ_ONLY_TOOLS (which includes Bash)
    // alongside acceptEdits, leaving "do not run the project's test suite, build, install, or any
    // other project command" as a sentence in the prompt rather than a constraint. It costs
    // nothing to enforce: git is driven from the parent process (src/git/workspace.ts), so the
    // stage never needed a shell. Every other read-only guarantee here is flag-enforced; this one
    // now is too.
    tools: ["Read", "Grep", "Glob", "Write", "Edit"],
    disallowedTools: EXEC_TOOLS,
    permissionMode: "acceptEdits",
    maxBudgetUsd: 1.5,
    timeoutMs: 25 * MINUTE,
    safeMode: true,
    settingSources: "",
    excludeDynamicSystemPromptSections: true,
  },
  validate: {
    // The tier with the strongest reason to want a shell, and the strongest reason not to have
    // one: its whole job is "does this change break the project's tests?", and answering that by
    // running a stranger's `npm test` on the Windows account is precisely the failure mode
    // src/sandbox/ was built to remove. Validation executes through `runInSandbox`; this tier
    // reads sources and reasons about the sandbox's output.
    model: "sonnet",
    tools: READ_ONLY_TOOLS,
    disallowedTools: NO_WRITE_NO_EXEC,
    permissionMode: "plan",
    maxBudgetUsd: 0.75,
    timeoutMs: 20 * MINUTE,
    safeMode: true,
    settingSources: "",
    excludeDynamicSystemPromptSections: true,
  },
  review: {
    // Adversarial review reads the diff and nothing else; no Bash, so no test execution.
    model: "sonnet",
    tools: ["Read", "Grep"],
    disallowedTools: NO_WRITE_NO_EXEC,
    permissionMode: "plan",
    maxBudgetUsd: 0.25,
    timeoutMs: 10 * MINUTE,
    safeMode: true,
    settingSources: "",
    excludeDynamicSystemPromptSections: true,
  },
});

/**
 * Resolve a tier to a concrete profile, applying caller overrides.
 *
 * Overrides are how the brief (Step 1's `budgets`/`models` keys) and per-call needs reach the
 * process layer without profiles.ts importing config — the process layer stays dependency-free.
 */
export function profileFor(tier: Tier, overrides: Partial<ClaudeProfile> = {}): ClaudeProfile {
  const base = PROFILES[tier];
  if (!base) throw new Error(`unknown claude tier "${tier}"`);
  const merged: ClaudeProfile = { ...base, ...overrides };

  if (merged.maxBudgetUsd <= 0 || !Number.isFinite(merged.maxBudgetUsd)) {
    throw new Error(`tier "${tier}": maxBudgetUsd must be a positive number`);
  }
  if (merged.timeoutMs <= 0 || !Number.isFinite(merged.timeoutMs)) {
    throw new Error(`tier "${tier}": timeoutMs must be a positive number`);
  }
  // A short custom system prompt on a tool-bearing tier silently destroys tool-use quality;
  // catching it here beats debugging a mysteriously incompetent agentic run.
  if (merged.systemPrompt && merged.tools !== "default" && merged.tools.length > 0) {
    throw new Error(
      `tier "${tier}": a replacement --system-prompt is only safe on toolless tiers ` +
        `(tools: []). Tool-bearing tiers need the default prompt.`,
    );
  }
  return merged;
}

/** True when the tier pays the cheap toolless profile (used for logging and estimates). */
export function isToollessTier(profile: ClaudeProfile): boolean {
  return profile.tools !== "default" && profile.tools.length === 0;
}
