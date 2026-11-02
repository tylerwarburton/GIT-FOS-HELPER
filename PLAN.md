# git-fos-helper — State of the Build & Plan

*Written 2026-07-24 against the working tree (not `git HEAD` — see §1.6).*

---

## 1. What exists today

The front half of the pipeline is real and has run in production against live GitHub and a live `claude` CLI. The back half — the half that actually makes a pull request — is four comment lines. That is the honest summary.

### 1.1 Subsystem status

| Subsystem | Status | Reality |
|---|---|---|
| `src/claude/` — CLI wrapper | **Real, but primitive** | One `spawn("claude", …)`. No model pin, no tool limits, no budget flag, no streaming, no env scrub. Prompt passed via argv. |
| `src/github/` — discovery | **Real** | `gh api` subprocesses, zero Claude tokens. No pagination, no backoff, swallows all errors as `null`. |
| `src/research/` — qualify | **Real** | Exactly one `claude -p` call per run. Hallucination guard works. Usage discarded. |
| `src/analyze/` — depth | **Real, expensive** | Shallow clone + agentic `claude -p` with `bypassPermissions`. One measured run: **$4.31 / 9m28s / 4 micro-nits.** |
| `src/store/` — SQLite | **Real, half-wired** | 4 tables. `repos`/`opportunities`/`runs` are written. `submissions` has **zero writers**. No migration mechanism. |
| `src/orchestrator/` — pipeline | **Two methods** | `runResearch()`, `analyzeRepo()`. `generate`/`validate`/`submit`/`track` are literally comments at `orchestrator/index.ts:163-167`. |
| `src/server/` + `public/` — console | **Real, single screen** | Zero-dependency `node:http` + a 350-line self-contained SPA. Competent CSS. One job at a time, in memory. |
| `src/cli.ts` | **Real, blocking** | `serve`/`init`/`research`/`analyze`/`opportunities`/`repos`/`status`. Only flag anywhere is `--stub`. |
| **generate / validate / review / submit** | **Absent** | `src/generate/`, `src/validate/`, `src/review/`, `src/submit/` do not exist on disk. |
| Tests / lint / CI | **Absent** | Zero test files, no `test` script, no `.github/`, no linter. |

### 1.2 What genuinely works well

- **G7 is satisfied by construction.** There are exactly three `spawn` sites in the entire tree: `claude` (`claude/index.ts:42`), `gh` (`github/index.ts:27`), `git` (`analyze/clone.ts:32`). No Anthropic SDK, no HTTP client, no API-key handling anywhere. Verified live: `modelUsage[…].provider === "firstParty"`.
- **The anti-slop gate is real code, not prose.** `coerceDraft` (`analyze/index.ts:101-115`) rejects any draft missing a type, title, description, or `successCriterion`; `sanitize` drops disabled types and truncates at the cap. It runs on the stub path too.
- **Hallucination defence is real.** Every repo Claude returns is looked up in a `byName` map of actually-discovered repos and discarded if absent (`research/index.ts:45`); GitHub facts are re-merged authoritatively over the model's echo.
- **Discovery costs zero Claude tokens.** This is the single best structural decision in the codebase and the plan preserves it exactly.
- **The UI is genuinely decent for hand-rolled CSS**, and the expand/collapse drill-down survives the poll — deliberately, via a hand-maintained `expanded` Set.

### 1.3 What is stubbed or dead

- `submissions` table + its five store methods: **zero callers.** `pr_url`, `outcome`, `maintainer_feedback` are written by nobody.
- `setOpportunityStatus`, `setOpportunityBranch`, `listOpportunitiesByStatus`, `countOpenSubmissionsForRepo`: **zero callers.** 13 of the 14 `OpportunityStatus` values are unreachable; `branch_name` is always `NULL`.
- `brief.maxOpenPrsPerRepo`, `brief.requireContributingGuide`, `brief.githubToken`: parsed, never read.
- `ShortlistEntry.suggestedEntryPoints`: generated and paid for by the qualify call, then dropped at the persistence boundary — there is no column for it.
- Research cost: hardcoded `costUsd: null` on both the success and failure path. All three live `qualify` rows have `cost_usd = NULL`.
- Background job state: one in-memory module singleton (`server/index.ts:39-49`). Lost on restart, invisible to the CLI, hard-capped at one job process-wide.

### 1.4 Build & typecheck status

- `npm run typecheck` — **passes clean, exit 0, zero diagnostics** (verified this session, including the untracked `src/analyze/`).
- `npm run build` — **exits 0 and produces a binary that cannot start.** The script is bare `tsc` (`package.json:10`), which never copies `.sql`; `SCHEMA_PATH = resolve(__dirname, "schema.sql")` (`store/index.ts:29`) therefore resolves to a nonexistent `dist/store/schema.sql`, and `node dist/cli.js` dies `ENOENT`. `package.json` declares `bin: { gfh: "dist/cli.js" }`. **A green build is actively misleading**, and with no tests and no CI nothing catches it.
- Only the dev path (`npm run gfh -- <cmd>` → `tsx src/cli.ts`) works.

### 1.5 Live state (`data/gfh.db`, gitignored)

11 repos (10 `qualified`, 1 `active`), 4 opportunities (all `identified`, all `lint_test_docs`), 0 submissions, 4 runs. Total recorded spend **$4.3115 — 100% of it from a single analyze run.** All 11 repos sit in a 52k–60k star band inside a configured `500..60000` range. `data/repos/rclone__rclone` is a real 61 MB shallow clone.

**The live `config/brief.json` is a stale verbatim copy of an older example** — it still contains the `"$comment": "Copy to config/brief.json and edit"` line and omits both `maxSpendTotalUsd` and `maxOpportunitiesPerRepo`. `loadBrief` maps the absent cap to `null`, and `assertWithinBudget` returns on its first line when the cap is null. **Right now nothing in the running system is capped at all.**

### 1.6 Uncommitted work

Branch `main`, one commit in history (`42ca4b6`). 8 tracked files modified (+470/−45): `README.md`, `config/brief.example.json`, `src/cli.ts`, `src/config/brief.ts`, `src/orchestrator/index.ts`, `src/server/index.ts`, `src/server/public/index.html`, `src/store/index.ts`. 4 untracked: `.gitattributes` and the **entire `src/analyze/` stage** (3 files). `src/github/index.ts` is committed and unmodified. `schema.sql` and `types.ts` are unmodified vs HEAD.

`.gitattributes` being uncommitted means its `* text=auto eol=lf` normalisation is not in effect for anyone. **Commit it before more files land.**

### 1.7 Verified `claude` CLI capabilities (v2.1.218, this machine)

This matters because three of the four candidate plans budgeted around a flag that does not exist.

| Flag | Present? | Note |
|---|---|---|
| `--max-turns` | **NO** | Does not exist. Any plan bounding cost with it is unimplementable. |
| `--max-budget-usd <amount>` | **YES** | The only real per-call ceiling. Aborts with `is_error:true` and *still reports* `total_cost_usd`. |
| `--tools <tools…>` | YES | `--tools ""` strips all tool schemas. |
| `--system-prompt <prompt>` | YES | Replaces the ~26k-token default Claude Code prompt. |
| `--safe-mode` | YES | Strips CLAUDE.md/skills/plugins/hooks/MCP — **keeps OAuth**. |
| `--setting-sources <sources>` | YES | `--setting-sources ""` stops an untrusted clone's `.claude/` from loading. |
| `--json-schema <schema>` | YES | Structured output; retires the brace-counting extractor. |
| `--session-id <uuid>` / `--resume` | YES | We can mint the id before spawn, making resume trivial. |
| `--output-format stream-json` | YES | Incremental usage ⇒ cost survives a timeout. |
| `--bare` | YES — **BANNED** | Help text: *"Anthropic auth is strictly ANTHROPIC_API_KEY or apiKeyHelper via --settings (OAuth and keychain are never read)."* One flag silently violates G7. |

Also measured: a toolless call with a short custom system prompt ran **161 input tokens / $0.0004** versus **26,264 tokens / $0.0132** with defaults — a 35× reduction, still `provider: firstParty`.

---

## 2. What is missing, by goal

Severity/effort notation: `[blocker|major|minor / S|M|L]`.

### G1 — Scan many candidate repos cheaply (breadth)

**Current state.** Discovery is deterministic `gh api` at zero Claude tokens; qualify is exactly one batched Claude call. Both are the right shape. But breadth is capped at ~20 repos of near-zero novelty per run, and the qualify prompt is already at the edge of a hard OS limit.

- [ ] `[blocker/S]` **The qualify prompt sits at 32,676 of Windows' 32,767-char `CreateProcess` limit** — 99.7%, at *default* config. The prompt is one argv entry (`claude/index.ts:37,42`). One extra `CONTRIBUTING.md` in tomorrow's search results and `gfh research` dies with a synchronous `spawn ENAMETOOLONG`. Breadth cannot grow at all until the prompt moves to stdin.
- [ ] `[major/M]` **Pool is capped at `Math.min(24, maxReposPerRun*2)` with no `page` param.** `sort=stars` with no pagination returns the same head of the distribution every run. Live proof: all 11 persisted repos are 52k–60k stars; a fresh run returned 11 already-known candidates. The 500–52,000 band — where the opportunities actually are — has never been scanned.
- [ ] `[major/M]` **Discovery never consults the store.** No seen-set, no cooldown. Every run re-enriches and re-sends repos it already qualified.
- [ ] `[major/M]` **CONTRIBUTING excerpts are 69.2% of the paid prompt** (21,789 of 31,502 measured chars) and exist to answer one boolean.
- [ ] `[major/S]` **Research spend is never recorded.** `research/index.ts:38` destructures only `{ value }`, discarding usage; the orchestrator hardcodes `null`. The cap is blind to an entire stage.
- [ ] `[major/S]` **`runResearch` never calls `assertWithinBudget`.** Breadth is ungated by design gap, and the live brief has no cap anyway.
- [ ] `[major/S]` **A rate-limited or unauthenticated run reports success with zero repos.** `ghApi` collapses spawn failure, non-zero exit, and JSON-parse failure into one `null`; the orchestrator logs `ok:true, "qualified 0 repos"`. No backoff anywhere, despite `DESIGN.md:124` promising it.
- [ ] `[major/S]` **Enrichment is ~50 serial `gh` spawns** — measured 26.0s for 20 candidates, using ~1% of the rate limit. Pure spawn latency.
- [ ] `[major/M]` **A run is all-or-nothing.** Nothing is persisted until the single qualify call returns; a timeout discards all enrichment work.
- [ ] `[major/S]` **No model tiering.** Qualification — ranking pre-fetched structured facts — runs on the operator's opus default with the full default system prompt.
- [ ] `[minor/S]` Pool width and shortlist width are the same knob (`maxReposPerRun`), and it saturates at 12.
- [ ] `[minor/S]` No CLI overrides or dry-run; tuning breadth means hand-editing a gitignored JSON between runs.
- [ ] `[minor/S]` Every call wastes a fixed 3s because `child.stdin` is never ended.

### G2 — Cheap top-level analysis surfacing "the biggest things to improve"

**Current state.** There is exactly one analyze depth and it is a full agentic dive. Measured: **$4.31, 9m28s, 4 micro-nits** (a flag help string, two missing unit tests, an off-by-10× comment). Both halves of the goal are unmet.

- [ ] `[blocker/M]` **No cost or depth controls reach the CLI.** `ANALYZE_ARGS` is only `["--permission-mode","bypassPermissions"]`. No `--model`, no tool allowlist, no `--max-budget-usd`. The only bound is a 15-minute wall clock.
- [ ] `[blocker/M]` **No per-run ceiling.** `assertWithinBudget` is a single pre-flight *cumulative* check, so a run starting at $24.99/$25 finishes at ~$29.
- [ ] `[blocker/M]` **Zero repo bytes in the prompt.** `buildAnalyzePrompt` injects only the repo name, type guidance, and a count. All context acquisition is delegated to unbounded agent tool use inside a 61 MB clone. This is the direct cause of the measured cost.
- [ ] `[major/M]` **The prompt structurally cannot surface "the biggest things."** It requires every finding to already fail a command today and to be reviewable "in minutes." That is *correct* for PR generation and *wrong* for assessment. There is also nowhere to record magnitude — no impact/effort/confidence field anywhere.
- [ ] `[major/M]` **`suggestedEntryPoints` is discarded.** The cheapest available cost lever — telling the analyzer where to look — is thrown away at the persistence boundary.
- [ ] `[major/S]` **Failed and timed-out runs log `$0.00`.** The most expensive failures are exactly the ones the cap never counts.
- [ ] `[major/M]` **Cost is only ever one global number.** `runs.target` is free text with no `repo_id`, so there is no per-repo rollup. The operator cannot learn rclone cost $4.31 before spending it again.
- [ ] `[major/L]` **No batch entry point.** The 10 remaining qualified repos are 10 sequential clicks, each locking the entire console.
- [ ] `[major/M]` **Re-analysis re-pays in full.** No `last_analyzed_at`, no cooldown, title-only dedup, and the clone is never refreshed so the second run reasons about a stale tree.
- [ ] `[minor/S]` `tokens_in = 9` on a $4.31 run — only `usage.input_tokens` is read; cache tokens are ignored.
- [ ] `[minor/S]` `maxOpportunitiesPerRepo` is per-invocation, not cumulative; absent from the live brief.
- [ ] `[minor/M]` A 15-minute run is a black box and its raw output is never persisted.

### G3 — Actually generate the change and make the PR

**Current state. 0% implemented.** The pipeline terminates at `identified`.

- [ ] `[blocker/L]` **No generate stage.** `src/generate/` does not exist. `orchestrator/index.ts:164` is a comment.
- [ ] `[blocker/M]` **The clone cannot host a PR branch.** `git clone --depth 1` (single-branch, no history for rebase), reused forever with no fetch or reset, and written into by a `bypassPermissions` analyze run.
- [ ] `[blocker/S]` **The git helper discards stdout.** `git()` resolves `{code, stderr}` only — `git diff`, `rev-parse`, `status --porcelain` are all unusable as written.
- [ ] `[blocker/M]` **The gh wrapper cannot express non-`api` subcommands or stdin**, and swallows non-zero exits as `null`, so a failed PR creation would be indistinguishable from success.
- [ ] `[blocker/M]` **No push target.** No fork, no writable remote, and the ambient git identity does not match the authenticated `gh` account.
- [ ] `[blocker/M]` **No schema for the artifact** (base/head sha, diff, files changed) **and no migration mechanism** — `Store` re-execs `CREATE TABLE IF NOT EXISTS`, so any new column silently no-ops against the live DB.
- [ ] `[blocker/M]` **The opportunity state machine never moves.** Every row is `identified` forever.
- [ ] `[blocker/L]` **No validate stage.** The whole anti-slop premise is that `successCriterion` is machine-checkable; nothing checks it.
- [ ] `[blocker/L]` **No submit stage.** No `gh pr create`, no fork, no submission recording.
- [ ] `[blocker/M]` **No human approval gate.** `DESIGN.md:14` promises nothing reaches GitHub without explicit approval — currently true only because nothing reaches GitHub at all.
- [ ] `[blocker/S]` **One-open-PR-per-repo is unenforced.** `countOpenSubmissionsForRepo` + `brief.maxOpenPrsPerRepo` both have zero readers, despite `DESIGN.md:19` claiming the state store enforces it.
- [ ] `[major/M]` The job runner cannot express new stages (`kind` is a closed `"research"|"analyze"` union).
- [ ] `[major/S]` No tool-permission policy for a stage that must write code.
- [ ] `[major/M]` No PR title/body generation, and the repo's own PR template URL is fetched then discarded.
- [ ] `[major/S]` No failure cleanup — a crashed generate would poison the shared clone permanently.
- [ ] `[major/M]` Envelope-level errors are treated as success (`is_error` is never read).
- [ ] `[minor/M]` No track stage; submission outcomes are never recorded.

### G4 — Links into local git for manual review and approval

**Current state. ~0% implemented.** The analyze stage computes a clone path, uses it as a `cwd`, and throws it away. That is the entire foundation.

- [ ] `[blocker/L]` **No branch, commit, or diff is ever created.** The only git subcommand executed anywhere is `clone`.
- [ ] `[blocker/M]` **No columns for clone path, base/head sha, or patch artifact**, and no migration path to add them.
- [ ] `[blocker/M]` **No endpoint exposes anything local.** The server never even imports the clone module.
- [ ] `[blocker/L]` **No diff UI.** A grep of the whole SPA for `href` returns exactly one match — the external GitHub link.
- [ ] `[blocker/M]` **No approve/reject action** and no approval audit trail (`approved_by`/`approved_at`/`approved_sha`).
- [ ] `[major/M]` **The handoff mechanism is undesigned.** Browsers block `file://` navigation from an `http://` origin — a naive anchor silently does nothing. Copy-path plus a server-spawned editor is the mechanism that works.
- [ ] `[major/S]` The reused clone is writable during analyze with no cleanliness check.
- [ ] `[major/M]` The CLI has no local-review path at all.
- [ ] `[major/S]` A filesystem-reading endpoint would be unauthenticated and bound to `0.0.0.0`.

### G5 — A genuinely nice operator UI

**Current state.** One screen, three controls, competent CSS, an architecture that caps how far it can go.

- [ ] `[blocker/L]` **Full-`innerHTML` re-render destroys interaction state.** `renderReposList` rebuilds the entire list as one string on every tick. A diff viewer, a log pane, or an editable PR body cannot be built on this.
- [ ] `[blocker/S]` **An unhandled rejection strands the Analyze button.** It disables and sets "Starting…" *before* an unguarded `await`; `api()` throws on 400/404/500, so the button stays disabled with no recovery path except a neighbouring click.
- [ ] `[major/S]` Polling errors are swallowed; the page shows stale data with no signal.
- [ ] `[major/S]` "Run research" swallows its 409 entirely and then paints the *other* job's state as if the click succeeded.
- [ ] `[major/M]` **No cancel.** The only abort is killing the server.
- [ ] `[blocker/L]` **Job observability is one static string** set twice per job, for a 9.5-minute run.
- [ ] `[major/L]` **One global job slot locks the whole console**; the UI literally renders "other actions are locked until this finishes."
- [ ] `[major/M]` No run history. Every stage writes a rich `runs` row and nothing ever reads it back.
- [ ] `[major/S]` Stat tiles are inert; three of five statuses have no reachable list.
- [ ] `[minor/S]` The merged qualified+active list is never re-sorted, so an analyzed score-95 repo renders below an unanalyzed score-51.
- [ ] `[major/S]` **Live is the default mode** — the stub checkbox ships unchecked — with no confirmation and no cost estimate.
- [ ] `[major/S]` Zero accessibility affordances (no `aria-live`, no `:focus-visible`, no reduced-motion guard).
- [ ] `[major/S]` Unauthenticated and bound to all interfaces; both POSTs are bodyless and therefore CSRF-able from any page the operator visits.
- [ ] `[minor/S]` No responsive breakpoint, no light theme, no favicon, dead undeclared globals at `index.html:298-299`.

### G6 — Non-blocking, resumable, observable jobs

**Current state.** Roughly one-third exists, and only in the HTTP server. Non-blocking: yes. Resumable: no. Observable: barely.

- [ ] `[blocker/L]` **No persisted job record.** State dies with the process; a restart reports "idle" while an orphaned `claude.exe` keeps spending.
- [ ] `[blocker/L]` **The CLI has no background mode** and cannot see or join a server-started job — a genuine split-brain.
- [ ] `[blocker/M]` **Exactly one job process-wide.** No queue, no concurrency limit.
- [ ] `[major/M]` **No cancel.** The `ChildProcess` handle never escapes `runClaude`'s executor.
- [ ] `[blocker/L]` **Zero progress output.** stdout is buffered and only parsed on close.
- [ ] `[blocker/M]` **`session_id` is discarded**, so no run can ever be resumed.
- [ ] `[major/M]` **Child processes are orphaned on timeout** — `child.kill()` reaps only `claude.exe`, leaving test-runner subprocesses holding locks under `data/repos/`.
- [ ] `[major/S]` No "started" row; a crashed run leaves no trace and no cost record.
- [ ] `[major/M]` No job history — each start overwrites the previous job's error.
- [ ] `[major/S]` No watchdog; a hang in `cloneRepo` (which has no timeout and no `GIT_TERMINAL_PROMPT=0`) pins the UI in "running" forever.
- [ ] `[major/M]` Poll-only transport, 3+ requests per 2s tick, each opening a fresh `Store`.
- [ ] `[minor/S]` No `server.on('error')` — `EADDRINUSE` crashes the process with an unhandled event.

### G7 — Never fall back to a metered API key

**Current state. Satisfied by *absence*, not by *enforcement*.** There is no metered code path to take, but nothing prevents, detects, or records a switch.

- [ ] `[blocker/S]` **The child inherits `process.env` unfiltered.** Confirmed from the CLI itself: an inherited `ANTHROPIC_API_KEY` *takes precedence over the claude.ai login*. A stray var in the operator's shell silently moves every run to metered billing with no trace.
- [ ] `[major/S]` **`modelUsage[*].provider` is discarded** — the one field that could prove G7 held. No run can be audited.
- [ ] `[major/M]` **`spawn("claude")` cannot launch `claude.cmd`.** libuv resolves only bare names and `.exe`; anyone who installed via `npm i -g @anthropic-ai/claude-code` gets a `.cmd` shim and **every call fails**. (This machine happens to have a native `claude.exe`.)
- [ ] `[major/S]` No preflight that the CLI exists and is subscription-authed.
- [ ] `[major/M]` `runs` has no `provider`/`model`/`session_id` column — no durable audit trail.
- [ ] `[minor/S]` `is_error` / `api_error_status` are never inspected; an auth failure that exits 0 is recorded as success.
- [ ] `[minor/S]` The constraint is nowhere documented — no CLAUDE.md, and nothing tells a future contributor not to reach for the SDK.

---

## 3. The plan

**Basis.** Four proposals were judged on pragmatism, cost discipline, and architectural soundness. No judge picked the same winner, but *Infrastructure-First* scored highest in aggregate (246 vs 224/216/215) and placed second for two of three judges. It is the merged base. The pragmatism critique — "four steps of plumbing before the operator can do anything new" — is answered by **compressing the infrastructure phase to three steps and pulling the closed loop to Phase 2**, and by folding the cost-discipline judge's measured invocation profile into Phase 0 rather than deferring it.

**All judge-mandated grafts are folded in and marked `[graft]`.**

> **⚠️ Correction applied throughout:** `--max-turns` does not exist on CLI 2.1.218 (verified). Every per-call bound in this plan is `--max-budget-usd` + a wall-clock timeout + an independent in-process abort on accumulated stream cost. Do not reintroduce a turn cap.

---

### Phase 0 — Foundations (nothing else can land first)

#### Step 1 — Rewrite the Claude process layer `[L]` → closes G7, unblocks G1/G2/G6

**Why.** This one file is the chokepoint for every cost, correctness, portability and G7 property in the system. It currently: passes the prompt as argv (99.7% of the Windows limit, already failing on a coin flip), never ends stdin (fixed 3s tax per call), buffers stdout so a 15-minute run is opaque and a timeout discards its cost, ignores `is_error`, discards `session_id`/`provider`/cache tokens, and inherits `process.env` unfiltered.

**Files.** `src/claude/index.ts`, `src/claude/profiles.ts` *(new)*, `src/claude/env.ts` *(new)*, `src/claude/bin.ts` *(new)*, `src/proc/kill.ts` *(new)*, `src/config/brief.ts`, `config/brief.example.json`, `CLAUDE.md` *(new)*

```ts
// src/claude/profiles.ts  — a tier IS a complete invocation profile [graft: Plan 3]
export type Tier = "qualify" | "scan" | "deep" | "generate" | "validate" | "review";

export interface ClaudeProfile {
  model: string;
  tools: string[] | "default";      // [] emits --tools ""  ← the 35x lever
  disallowedTools?: string[];
  systemPrompt?: string;            // ~200 tokens; TOOLLESS TIERS ONLY
  permissionMode?: "plan" | "acceptEdits" | "bypassPermissions";
  maxBudgetUsd: number;             // --max-budget-usd — the ONLY real ceiling
  timeoutMs: number;
  jsonSchema?: object;              // --json-schema, retires firstJsonSpan
}
```

```ts
// src/claude/index.ts
export interface ClaudeUsage {
  inputTokens: number; outputTokens: number;
  cacheReadTokens: number; cacheCreationTokens: number;
  costUsd: number; model: string; provider: string; sessionId: string; numTurns: number;
}
export type ClaudeEvent =
  | { t: "turn"; n: number } | { t: "tool"; name: string; preview: string }
  | { t: "text"; delta: string } | { t: "usage"; usage: Partial<ClaudeUsage> };

export class ClaudeRunError extends Error {
  constructor(msg: string, readonly usage: Partial<ClaudeUsage>, readonly partialText: string,
              readonly kind: "budget"|"timeout"|"exit"|"envelope"|"spawn"|"g7") { super(msg); }
}

export async function runClaude(prompt: string, o: ClaudeRunSpec): Promise<{ text: string; usage: ClaudeUsage }>;
export async function runClaudeSchema<T>(prompt: string, o: ClaudeRunSpec & { jsonSchema: object }): Promise<{ value: T; usage: ClaudeUsage }>;
```

**argv (prompt is NOT in argv):**
```
claude -p --output-format stream-json --include-partial-messages --verbose
        --model <m> --max-budget-usd <ceiling>
        --session-id <uuid-we-minted>            [graft: Plan 2 — resume needs no parsing]
        --setting-sources ""                     [graft: Plan 3 — untrusted clone .claude/]
        [--tools ""] [--system-prompt <short>]   # toolless tiers
        [--tools Read,Grep,Glob] [--disallowedTools Write,Edit]
        [--exclude-dynamic-system-prompt-sections]  # tool-bearing tiers: stable cache prefix
        [--permission-mode <m>] [--add-dir <path>] [--json-schema <json>] [--resume <sid>]
```
then `child.stdin.end(prompt)`. **HARD BAN `--bare`** with an assertion in `buildArgs` and a test — its help text makes auth strictly `ANTHROPIC_API_KEY` with OAuth never read. `[graft: Plan 3]`

**G7 enforcement, two layers:**
1. **Pre-spend gate `[graft: Plan 2 — highest-value graft]`** — the first NDJSON line is `{"type":"system","subtype":"init",…}` carrying `apiKeySource`. If it is not `"none"`, **tree-kill immediately and reject before a single token is spent.**
2. **Post-hoc audit** — assert `modelUsage[*].provider === "firstParty"` off the terminal `result` event and persist it to `runs.provider`.

**Env scrub** (`src/claude/env.ts`): delete `ANTHROPIC_*`, `AWS_BEARER_TOKEN_BEDROCK`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, every `CLAUDE_CODE_*`, `CLAUDE_PID`, and **`CLAUDECODE` explicitly** (it does *not* match a `CLAUDE_CODE_*` prefix). Return the stripped names for a loud warning.

**Envelope, fail-closed:** read `is_error`, `subtype`, `api_error_status`, `session_id`, `total_cost_usd`, all four `usage.*` token fields, `modelUsage[*].{provider,canonicalModel}`. Reject when `is_error === true || subtype !== "success" || api_error_status != null`. **Delete the `text: env.result ?? stdout` fallback** — it is what lets an error envelope self-parse into `{opportunities: undefined}` and persist as a clean empty success.

**Failure-path cost recovery, decomposed `[graft: Plan 1]`:** (a) parse failure — usage was already parsed, attach it to the error; (b) non-zero exit — stdout is fully buffered and may hold a valid envelope, parse it; (c) timeout — **not recoverable under `--output-format json`**, which is precisely why this step moves to `stream-json` and accumulates usage per event.

**Cancellation in step 1, not step 9 `[graft: Plan 2]`:** accept an `AbortSignal`, expose the child, and route both abort and timeout through `killTree` — win32 `taskkill /PID <pid> /T /F`, posix `process.kill(-pid)` with `detached:true`. This also fixes the *existing* timeout path, which orphans the test-runner subprocesses claude spawned inside a clone.

**`src/claude/bin.ts`:** `resolveClaudeBin()` honouring `CLAUDE_BIN` → `brief.claudeBinPath` → PATH probe for `claude.exe` / `claude` / `claude.cmd`. A `.cmd` resolution returns `{ cmd: "cmd.exe", prefixArgs: ["/c", path] }` — **not** `shell: true` `[graft: Plan 4]`, which would reintroduce the quoting hazard we just eliminated.

Also: `child.stdout.setEncoding("utf8")` on both streams (fixes UTF-8 chunk-boundary corruption).

**Brief additions:** `models`, `budgets: { perCallUsd: Record<Tier, number>, perStageUsd, dailyUsd, totalUsd }`, `claudeBinPath`, `requireSubscriptionProvider` (default `true`). `loadBrief` **warns on any key present in `brief.example.json` but missing from `brief.json`** — exactly the drift that leaves the live config uncapped today.

**CLAUDE.md:** *all model calls MUST go through `src/claude/index.ts` via the local CLI; never add an SDK or API-key path; never pass `--bare`.*

---

#### Step 2 — Migration runner + the entire forward schema, in one migration `[M]` → unblocks G2/G3/G4/G6

**Why.** `Store` only re-execs `CREATE TABLE IF NOT EXISTS`, so every column steps 5–11 need would silently no-op against the live populated DB and throw `no such column` at runtime. Packaging all forward DDL into a single migration `[graft: Plan 4]` makes every later step pure code. Inlining the schema as a TS string kills the confirmed dist blocker in the same stroke.

**Files.** `src/store/migrations.ts` *(new)*, `src/store/index.ts`, delete `src/store/schema.sql`, `src/types.ts`

```ts
export interface Migration { version: number; up: string[] }
export const MIGRATIONS: Migration[];   // v1 = current schema verbatim (no-op against live DB)

private migrate(): void {
  const cur = this.db.pragma("user_version", { simple: true }) as number;
  for (const m of MIGRATIONS) {
    if (m.version <= cur) continue;
    this.db.transaction(() => {
      for (const s of m.up) this.db.exec(s);
      this.db.pragma(`user_version = ${m.version}`);
    })();
  }
}
```

**Migration v2 — everything forward:**
```sql
-- repos: research context that is currently generated and discarded
ALTER TABLE repos ADD COLUMN default_branch TEXT;
ALTER TABLE repos ADD COLUMN entry_points_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE repos ADD COLUMN digest_json TEXT;
ALTER TABLE repos ADD COLUMN digest_hash TEXT;
ALTER TABLE repos ADD COLUMN last_scanned_at TEXT;
ALTER TABLE repos ADD COLUMN last_deep_analyzed_at TEXT;

-- opportunities: the G3/G4 artifact + the approval audit trail
ALTER TABLE opportunities ADD COLUMN finding_id INTEGER;
ALTER TABLE opportunities ADD COLUMN worktree_path TEXT;
ALTER TABLE opportunities ADD COLUMN base_sha TEXT;
ALTER TABLE opportunities ADD COLUMN head_sha TEXT;
ALTER TABLE opportunities ADD COLUMN diff_path TEXT;
ALTER TABLE opportunities ADD COLUMN files_changed INTEGER;
ALTER TABLE opportunities ADD COLUMN insertions INTEGER;
ALTER TABLE opportunities ADD COLUMN deletions INTEGER;
ALTER TABLE opportunities ADD COLUMN validation_json TEXT;
ALTER TABLE opportunities ADD COLUMN pr_title TEXT;
ALTER TABLE opportunities ADD COLUMN pr_body TEXT;
ALTER TABLE opportunities ADD COLUMN approved_at TEXT;
ALTER TABLE opportunities ADD COLUMN approved_by TEXT;
ALTER TABLE opportunities ADD COLUMN approved_sha TEXT;
ALTER TABLE opportunities ADD COLUMN decision_note TEXT;

-- runs: cost attribution + the G7 audit trail
ALTER TABLE runs ADD COLUMN repo_id INTEGER REFERENCES repos(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN opportunity_id INTEGER REFERENCES opportunities(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN finding_id INTEGER;
ALTER TABLE runs ADD COLUMN job_id INTEGER;
ALTER TABLE runs ADD COLUMN tier TEXT;
ALTER TABLE runs ADD COLUMN model TEXT;
ALTER TABLE runs ADD COLUMN provider TEXT;
ALTER TABLE runs ADD COLUMN session_id TEXT;
ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'live';
ALTER TABLE runs ADD COLUMN budget_usd REAL;
ALTER TABLE runs ADD COLUMN cache_read_tokens INTEGER;
ALTER TABLE runs ADD COLUMN cache_creation_tokens INTEGER;
CREATE INDEX IF NOT EXISTS idx_runs_repo    ON runs(repo_id);
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at);
CREATE INDEX IF NOT EXISTS idx_runs_tier    ON runs(tier);

-- submissions: PR metadata
ALTER TABLE submissions ADD COLUMN pr_number   INTEGER;
ALTER TABLE submissions ADD COLUMN head_branch TEXT;
ALTER TABLE submissions ADD COLUMN base_branch TEXT;
ALTER TABLE submissions ADD COLUMN fork_full_name TEXT;

-- Tier-0 caches: the zero-call short circuits
CREATE TABLE IF NOT EXISTS candidate_cache (
  full_name TEXT PRIMARY KEY, url TEXT NOT NULL, stars INTEGER NOT NULL DEFAULT 0,
  primary_language TEXT, health_json TEXT NOT NULL DEFAULT '{}',
  ai_policy TEXT, ai_policy_quote TEXT, shape TEXT, reject_reason TEXT,
  enriched_at TEXT NOT NULL, last_qualified_at TEXT);

CREATE TABLE IF NOT EXISTS scan_cursors (          -- [graft: Plan 4] breadth actually advances
  language TEXT NOT NULL, band_lo INTEGER NOT NULL, band_hi INTEGER NOT NULL,
  next_page INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL,
  PRIMARY KEY (language, band_lo, band_hi));

-- Tier-2 assessment layer, DISTINCT IN KIND from criterion-gated work items [graft: Plan 3]
CREATE TABLE IF NOT EXISTS scan_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  headline TEXT NOT NULL, area TEXT, rationale TEXT NOT NULL,
  impact INTEGER NOT NULL, effort INTEGER NOT NULL, confidence INTEGER NOT NULL,
  suggested_type TEXT, entry_paths_json TEXT NOT NULL DEFAULT '[]', verify_hint TEXT,
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed','elected','dismissed','promoted')),
  digest_hash TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (repo_id, headline));
CREATE INDEX IF NOT EXISTS idx_find_repo ON scan_findings(repo_id, status);

-- Job spine (Phase 1 uses it; DDL lands here so no later migration churn)
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
  mode TEXT NOT NULL DEFAULT 'live',
  repo_id INTEGER, opportunity_id INTEGER, finding_id INTEGER,
  label TEXT NOT NULL, params_json TEXT NOT NULL DEFAULT '{}',
  resource_key TEXT,                    -- [graft: Plan 4] 'repo:12' | 'opp:7'
  owner_pid INTEGER, child_pid INTEGER, -- [graft: Plan 2] CHILD pid is what you tree-kill
  session_id TEXT,                      -- minted pre-spawn ⇒ --resume works
  phase TEXT, progress_done INTEGER NOT NULL DEFAULT 0, progress_total INTEGER,
  message TEXT NOT NULL DEFAULT '', error TEXT, result_json TEXT,
  cost_usd REAL NOT NULL DEFAULT 0, log_path TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 1,
  queued_at TEXT NOT NULL, started_at TEXT, heartbeat_at TEXT, finished_at TEXT);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);
CREATE INDEX IF NOT EXISTS idx_jobs_resource ON jobs(resource_key, state);
```

> **`[graft: Plan 4]` — do NOT add `UNIQUE(repo_id, title)` on `opportunities` without de-duplicating first, in the same transaction.** The live DB is populated; a naive unique index can fail and brick the store on the very first migrated run. Either de-dupe (keep lowest id) inside the migration, or skip the index and keep the JS dedup.

Also here: **delete `schema.sql` and inline v1 as a TS template literal**, removing `readFileSync`/`SCHEMA_PATH` entirely. `node dist/cli.js` starts working.

**Store additions:** `listRuns({limit,tier,repoId,opportunityId})`, `costByRepo()`, `costByTier(since?)`, `spentSince(iso, tier?)`, `listKnownFullNames(days)`, `upsertCandidateCache`, `setRepoDigest`, `setRepoEntryPoints`, `createFinding`/`listFindings`/`setFindingStatus`, `recordArtifact`, `recordValidation`, `recordDecision`, plus the full `jobs` accessor set.

---

#### Step 3 — Git service + per-opportunity worktrees `[M]` → unblocks G3/G4

**Why.** The private `git()` helper resolves `{code, stderr}` and never reads stdout, so no git command can return data. Clones are `--depth 1`, single-branch, and never refreshed. And analyze runs `bypassPermissions` in that same shared directory, so a generate stage writing there would inherit stray edits into every diff.

**Files.** `src/git/index.ts` *(new)*, `src/git/workspace.ts` *(new)*, `src/analyze/clone.ts` (reduced to re-exports)

```ts
export interface GitResult { code: number; stdout: string; stderr: string }
export function git(args: string[], o?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<GitResult>;
// setEncoding('utf8') both streams; killTree on timeout (default 5min);
// env: GIT_TERMINAL_PROMPT=0, GIT_ASKPASS=echo, GIT_CONFIG_NOSYSTEM=1, stdin ignored
//   [graft: Plan 2] — a credential prompt on a piped, never-written stdin hangs FOREVER,
//   which no wall-clock currently covers.

export const CLONE_ROOT: string;     // data/repos/<owner>__<name>
export const WORKTREE_ROOT: string;  // data/worktrees/<owner>__<name>/opp-<id>
export const DIFF_ROOT: string;      // data/diffs/opp-<id>.patch

export async function ensureBaseClone(repo: Repo): Promise<string>;
//   git clone --filter=blob:none <url> <dest>   (partial, FULL history + all refs —
//   NOT --depth 1: rebase and merge-base need history; blob filtering keeps it small)
export async function refreshBase(repo: Repo): Promise<{ defaultBranch: string; baseSha: string }>;
//   existing shallow clones: git fetch --unshallow --filter=blob:none origin (fallback: reclone)
//   default branch: git symbolic-ref --short refs/remotes/origin/HEAD
//   git fetch --prune origin; reset --hard origin/<default>; clean -fdx  (only if no worktrees attached)
export async function createWorktree(repo: Repo, oppId: number, slug: string): Promise<Worktree>;
//   git worktree add -b gfh/opp-<id>-<slug> <WORKTREE_ROOT>/... <baseSha>
export async function removeWorktree(path: string, branch: string, cloneDir: string): Promise<void>;
export async function isClean(dir: string): Promise<boolean>;
export async function commitAll(dir, msg, id: {name;email;signoff}): Promise<string | null>;
export async function diffText(dir, base, head): Promise<string>;
export async function diffStat(dir, base, head): Promise<DiffStat>;
export async function pruneOrphans(store: Store): Promise<number>;  // boot sweep + worktree prune
```

**Why worktrees, not branches in the shared clone:** the analyze clone stays pristine and cheap; each generate gets a disposable isolated checkout; concurrent generates on one repo are safe; and a SIGKILLed generate is reclaimed by the boot sweep — which a `finally` block can never guarantee.

**Hardening that lands here:** analyze drops `bypassPermissions` for a read-only allowlist on the cheap tier; the deep tier keeps Bash but gains a post-run `isClean()` assertion that fails the run and auto-restores. Commit identity comes from `brief.gitAuthor` (the ambient global identity does **not** match the authenticated `gh` account). `brief.dcoSignoff` defaults true.

---

### Phase 1 — Job spine + retrofit

#### Step 4 — Persisted jobs, registry with `resource_key`, SSE, honest cost, mode safety `[L]` → closes G6, unblocks G1/G5

**Why.** One in-memory job object means a restart reports "idle" while an orphaned `claude.exe` keeps spending, the CLI and server are split-brain, and 10 qualified repos are 10 sequential locked clicks. This step also retrofits research and analyze onto the new substrate — proving it against code that already works before anything new is built on it.

**Files.** `src/jobs/registry.ts`, `src/jobs/types.ts`, `src/server/events.ts`, `src/server/index.ts`, `src/orchestrator/index.ts`, `src/research/index.ts`, `src/analyze/index.ts`, `src/cli.ts`, `src/budget/index.ts`

```ts
export interface JobContext {
  jobId: number; store: Store; brief: Brief; signal: AbortSignal; mode: "live"|"stub";
  sessionId: string;                                   // minted here, persisted pre-spawn
  phase(p: string): void;
  progress(done: number, total: number | null): void;
  log(line: string): void;                             // → data/jobs/<id>.ndjson + SSE
  addCost(usd: number): void;                          // live, from stream events
}
export class JobRegistry {
  enqueue(spec: JobSpec): number;
  cancel(id: number): boolean;                         // abort → killTree(child_pid)
  reapOnBoot(): void;
  private pump(): void;
  // [graft: Plan 4] dequeue ONLY when no running job shares resource_key.
  //   Jobs run in-process, so every 'running' row is stale on restart by definition —
  //   no owner-pid liveness probe needed [graft: Plan 2 correction]. But the CHILD pid
  //   must be persisted, because that is what you tree-kill to stop orphaned spend.
}
```

**`resource_key` is what makes parallel breadth safe:** two jobs on one repo share a `.git`, and `git worktree add`/`fetch` are not concurrency-safe. Different repos run in parallel (`brief.maxConcurrentJobs`, default 3); same repo serializes.

**Endpoints.** `GET /api/events` (SSE, monotonic `id:`, `: ping` every 20s, replay on `Last-Event-ID`), `GET /api/jobs?state=&kind=`, `GET /api/jobs/:id`, `GET /api/jobs/:id/log?from=<byte>`, `POST /api/jobs/:id/cancel`, `POST /api/jobs/:id/retry` (resume via persisted `session_id`), `GET /api/runs?…`, `GET /api/cost?groupBy=tier|repo|day`. Existing POSTs become thin aliases returning `{ jobId }`. **The 409 mutex disappears — a second start queues.** One module-level `Store` replaces the per-request construction.

**CLI.** `--background` on every stage, plus `gfh jobs [--watch]`, `gfh job <id>`, `gfh logs <id> [-f]`, `gfh cancel <id>`, `gfh runs`, `gfh cost`. Because job state is in SQLite, **CLI and browser see one shared reality.**

**Budget engine (`src/budget/index.ts`).**
```ts
assert(tier: Tier, opts?: { runSpentUsd?: number }): void;   // total, daily [graft: Plan 3], per-stage
ceilingFor(tier: Tier, runSpent = 0): number;                // clamped → --max-budget-usd
```
`runResearch` finally calls `assert("qualify")`. `ResearchAgent` widens to `Promise<{ entries, usage }>` so usage stops being discarded. One `logClaudeRun()` helper used by **every** stage on **both** paths, pulling `err.usage` off `ClaudeRunError`.

**Mode safety, pulled forward from the UI phase `[graft: Plan 4]`** — this must exist *before* Phase 2 introduces push/PR, not after: the stub/live checkbox becomes a segmented control **defaulting to STUB**, a persistent amber "LIVE — spends tokens" badge, and a first-live-action-per-session confirm. Live is the default today.

---

### Phase 2 — The closed loop ← **MINIMUM VIABLE END-TO-END PR = Steps 1–7**

#### Step 5 — Generate `[L]` → closes G3

**Files.** `src/generate/index.ts`, `src/generate/prompt.ts`, `src/orchestrator/index.ts`, `src/server/index.ts`, `src/cli.ts`

```ts
export interface GenerateArtifact {
  branch: string; worktreePath: string; baseSha: string; headSha: string;
  diffPath: string; filesChanged: number; insertions: number; deletions: number;
  commitMessage: string; summary: string;
}
export interface Generator {
  generate(opp, repo, brief, ctx: JobContext):
    Promise<{ artifact: GenerateArtifact | null; usage: ClaudeUsage; reason?: string }>;
}
export class ClaudeGenerator implements Generator {}
export class StubGenerator implements Generator {}   // deterministic one-line edit + commit, zero spend
```

**Flow** (each transition committed *before* the long call, so a crash is observable):
1. Load opp+repo; require status in `{identified, generated, rejected}`; refuse blacklisted.
2. `budget.assert("generate")`.
3. **One-open-PR gate here as well as at submit** — `countOpenSubmissionsForRepo(repo.id) < brief.maxOpenPrsPerRepo`. Finally wires the invariant `DESIGN.md:19` claims. Checking at generate means no tokens are spent on unshippable work.
4. `refreshBase` → `createWorktree`; persist branch/worktree/base_sha; status `generating`; take a lease (`lease_until = now+25min`).
5. `runClaude` tier `generate`, cwd = worktree, `--add-dir <worktree>`, `--permission-mode acceptEdits`.
6. `isClean()` → clean means an honest no-op (status back to `identified`, reason logged), not a fake success.
7. `commitAll` → `diffText`/`diffStat` → write `data/diffs/opp-<id>.patch` → persist artifact → status `generated` → publish SSE.
8. `finally`: release lease; on throw `removeWorktree` and log with `err.usage`.

**Prompt contract — the diff comes from git, never from the model:**
- Definition of done = the opportunity's `successCriterion`, verbatim.
- Context = the digest (Step 9), the CONTRIBUTING excerpt, the detected test command, the entry paths.
- Hard scope rules: minimum files; no reformatting untouched code; no new/bumped dependencies; no lockfile/version/changelog churn; match surrounding style.
- **Escape hatch as a first-class cheap outcome `[graft: Plan 4]`:** `{"changed": false, "reason": "..."}` when the criterion cannot be met in scope.
- Output `{ changed, commitMessage, summary, filesTouched[], reason? }`, and **cross-check `filesTouched` against `git status --porcelain`**, surfacing a mismatch as an amber *"model touched files it did not declare"* warning on the review screen rather than accepting it silently `[graft: Plan 4]`.

> **Run this as a spike before committing to Phase 4 `[graft: Plan 1]`.** Whether `claude -p` reliably produces a minimal, maintainer-acceptable diff from a description plus a criterion is the **one genuinely unproven bet in the entire program.** Test it on 2–3 opportunities on a repo the operator knows well. `changed:false` and adversarial rejection are *expected* outcomes, not failures.

#### Step 6 — Local review surface `[M]` → closes G4

**Files.** `src/server/index.ts`, `src/server/public/diff.js` *(new)*, `src/server/public/app.js`, `src/cli.ts`

```
GET  /api/opportunities/:id            → { opportunity, repo, artifact, validation, runs[] }
GET  /api/opportunities/:id/diff       → text/plain unified patch
GET  /api/opportunities/:id/local      → { clonePath, worktreePath, branch, baseSha, headSha, dirty,
                                           gitDiffCommand: 'git -C "<wt>" diff <base>..<head>',
                                           editorConfigured: boolean }
POST /api/open-local  { opportunityId } → spawns brief.editorCommand (e.g. `code -g`), opt-in
```

**Path safety:** every path is derived **server-side** from the DB row (`clonePath(repo.fullName)` / stored `worktree_path`) — no client-supplied path ever reaches the fs — and each is asserted with `resolve(p).startsWith(WORKTREE_ROOT)` before any read.

**Mechanism note:** browsers block `file://` navigation from an `http://` origin, so a raw anchor silently does nothing. The in-browser diff is the **primary** surface; copy-path + a server-spawned editor is the supported OS handoff.

`diff.js`: `parseUnified(patch)` → per-file collapsible sections with a stat bar, `+`/`−` tints, `>6`-line context collapsing, per-file `overflow-x: auto`, all text via `textContent`. Mounted **outside** `#repos` so the 2s repaint cannot wipe it — which sidesteps the reconciliation refactor entirely until Phase 5.

CLI twins: `gfh diff <id> [--path]`, `gfh show <id>`, `gfh open <id>`.

#### Step 7 — Approve gate + Submit `[L]` → closes G3/G4 — **the loop closes here**

**Files.** `src/submit/index.ts`, `src/submit/prbody.ts`, `src/github/gh.ts`, `src/orchestrator/index.ts`, `src/server/index.ts`, `src/cli.ts`

**Approve is deliberately two-step `[graft: Plan 4 — best UX idea in any proposal]`.** The confirm sheet names the **fork target, head branch, base repo and base branch**, and contains an **EDITABLE PR title and body preview** — the operator edits the exact text that will be posted before anything leaves the machine. `recordDecision` writes `approved_at`, `approved_by`, `approved_sha = head_sha`, `decision_note`.

**"Request changes" keeps the worktree** (so a re-generate builds on the feedback); **"Discard" removes it** `[graft: Plan 4]`.

```ts
export async function gh(args: string[], o?: { stdin?: string; cwd?: string }): Promise<GitResult>;
//   non-`api` subcommands + stdin; NON-ZERO IS A FAILURE, never a silent null
export async function ensureFork(repo): Promise<{ forkFullName: string; pushUrl: string }>;
export async function openPr(a: { baseRepo; baseBranch; headRef; title; body; draft }): Promise<{ url; number }>;
//   gh pr create --repo <r> --base <b> --head <me>:<branch> --title <t> --body-file -
```

**Submit gates, in order, all failing before any network write:**
1. `opp.status === "approved"`.
2. `opp.approvedSha === current head sha` — else `ApprovalStaleError`. **An approval is invalidated the moment the branch moves.**
3. `isClean(worktree)`.
4. `countOpenSubmissionsForRepo < brief.maxOpenPrsPerRepo`.
5. `budget.assert("submit")`.
6. **`brief.dryRunSubmit` defaults TRUE `[graft: Plan 4]`** — prints the exact `gh` argv and the full rendered body into the job log and stops. Turning it off is a deliberate, documented act, not a flag the operator must remember.

Then: `ensureFork` → `git remote add fork` → `push -u fork <branch>` → `openPr` → `createSubmission(...)` (the first ever writer of that table) → status `submitted`. PR body is built from the repo's **actual `.github/PULL_REQUEST_TEMPLATE.md`** (its URL is already fetched and currently discarded) plus CONTRIBUTING and the validation summary.

`track()`: poll pending submissions via `gh pr view --json state,mergedAt,reviewDecision` → `recordOutcome`. Cheap, zero Claude tokens.

> **✅ Steps 1–7 are the minimum subset that yields a first working end-to-end PR.** Everything after this is quality, cost, and comfort applied to a loop that already closes.

---

### Phase 3 — Quality gate

#### Step 8 — Validate `[M]` → closes G3

**Files.** `src/validate/index.ts`, `src/validate/commands.ts`, `src/validate/prompt.ts`

**Baseline-aware, per both the architecture and UX judges `[graft: Plans 2+4]`.** Run the detected `test`/`lint`/`build` at `base_sha` in a scratch worktree **first**, **cache the result per `(repo, base_sha)`** so it is not re-paid per opportunity, then run on the branch and emit `regressions: string[]` — labels that passed at base and fail now. Without this, a repo whose tests were already red upstream reads as "we broke it", and every false rejection costs a full re-generate.

```ts
export interface ValidationResult {
  baseline: CommandRun[]; after: CommandRun[]; regressions: string[];
  criterionMet: boolean | null;
  scopeCheck: { filesChanged: number; undeclaredFiles: string[]; touchedLockfiles: boolean };
  selfReview: { verdict: "ship"|"revise"|"reject"; concerns: string[]; summary: string };
}
```

**The adversarial review runs in a FRESH session — explicitly NOT `--resume` `[graft: Plan 4]`** — so the reviewer has no memory of having authored the patch. Tier `review`: `--tools Read,Grep`, `--json-schema`, small budget.

**Approve is disabled until `validated`**, with an explicit "approve without validation" override whose use is recorded verbatim in `decision_note`. The gate is enforced but never a dead end.

`brief.sandbox: "none" | "docker"` (default `none`, with a loud warning) — executing a third party's test suite is arbitrary code execution by design, and no flag allowlist changes that.

---

### Phase 4 — Cheap breadth and depth

#### Step 9 — Deterministic digest + two-tier analyze + the elect gate `[L]` → closes G2

**Files.** `src/digest/index.ts`, `src/scan/index.ts`, `src/scan/prompt.ts`, `src/analyze/prompt.ts`, `src/analyze/index.ts`, `src/orchestrator/index.ts`

**Tier 0 — digest, zero Claude tokens, ~200ms:** `git ls-files` extension/directory histogram; `git log --since=90.days --name-only` churn ranking; manifest sniff (package.json scripts, pyproject, go.mod, Cargo.toml, Makefile, CI workflow `run:` lines) → detected `test`/`lint`/`build` commands; README head; largest files; plus the persisted `entry_points_json`. Hashed to `digest_hash`.

**`digest_hash` short-circuit `[graft: Plan 3]`: an unchanged digest with existing findings means ZERO calls on re-scan, not a cheap call.**

**Tier 2 — `scan`, toolless, one call per repo:** `--model haiku --tools "" --system-prompt <~250 tok> --safe-mode --json-schema <findings> --max-budget-usd 0.05`. Input is the *digest*, not a clone. Output is a ranked assessment with `impact`/`effort`/`confidence`/`entryPaths`/`verifyHint` — **"the biggest things to improve", explicitly NOT criterion-gated.**

**Findings live in `scan_findings`, not `opportunities` `[graft: Plan 3]`.** This is the decisive modelling choice: an *assessment* is different in kind from a *criterion-gated work item*. It keeps `DESIGN.md`'s anti-slop rule intact, and it makes **"money follows attention" a schema property**: expensive deep spend only ever follows an operator clicking **Elect → deep verify**.

**Tier 3 — `deep`, unchanged semantics, explicitly opted into:** the existing criterion-gated prompt, now seeded with the digest + the elected finding + entry paths + already-persisted titles, `--model sonnet --tools Read,Grep,Glob,Bash --permission-mode plan --max-budget-usd 0.75 --add-dir <clone>`. Read-only is now **enforced by flags**, not by the prose "Do not modify any files."

Also: cumulative `maxOpportunitiesPerRepo` (skip the clone entirely when `remaining <= 0`); `reanalyzeCooldownDays`; a per-type target assertion rejecting a `review_comment` draft with no PR ref.

**Batch:** `POST /api/scan { repoIds, tier }` → N queued jobs; `gfh scan [--status qualified] [--limit N]`.

#### Step 10 — Breadth `[M]` → closes G1

**Files.** `src/github/index.ts`, `src/github/gh.ts`, `src/github/policy.ts`, `src/research/index.ts`, `src/research/prompt.ts`

- **Pagination + star-band striping + `scan_cursors` `[graft: Plan 4]`** — bands `[min..2k], [2k..10k], [10k..max]`, one search per (language × band), `-f page=<n>` from the persisted cursor, advanced after each run so consecutive scans walk *deeper* instead of re-fetching the head.
- **`brief.scanPoolSize` / `perLanguageDepth`** replace `Math.min(24, maxReposPerRun*2)`, decoupling scan width from shortlist output.
- **Seen-set + cooldown** from `candidate_cache`, applied **before** enrichment.
- **Persist the enriched pool BEFORE the qualify call `[graft: Plans 1+2]`** — so an 8-minute qualify timeout does not discard ~30s of enrichment, and the cooldown covers all ~24 repos enrichment touched rather than only the ~10 shortlisted.
- **Bounded-concurrency enrichment** (limit 6) + `Promise.all` inside `enrich()`. **Keep the language/band search loop serial** — search is 30 req/min, unlike the 5,000/hr core limit.
- **`gh` failure discrimination `[graft: Plan 2]`** — `{ok:true,data} | {ok:false,code,stderr,rateLimited}`. **The search path hard-fails**; enrichment keeps 404-tolerance but records health signals as `unknown`, never `false`, so a throttled run cannot fabricate unhealthy repos. 403/429 backoff honouring `Retry-After`.
- **AI-policy regex prescan** replaces the 2,000-char excerpt: ship a verdict plus ≤400 chars of the matching sentence only. Fetch via `profile.files.contributing.url` (already in hand) so `.github/` and `docs/` variants stop yielding a flag with no evidence. ~3× prompt reduction and it removes an unguarded prompt-injection surface.
- **Qualify moves to tier `qualify`** — `--model haiku --tools "" --system-prompt <~180 tok> --safe-mode --json-schema`, cwd = a neutral temp dir (today it runs inside the gfh repo, inheriting our own project context).
- **Persist `suggestedEntryPoints`** into `repos.entry_points_json`.
- **`POST /api/discover/preview` `[graft: Plan 4]`** — runs discovery only (zero Claude tokens) and returns the candidate pool, prompt chars, estimated tokens and estimated USD **before commitment**. Plus `gfh research --dry-run`. This is what makes the word "easily" in G1 true.

---

### Phase 5 — Console

#### Step 11 — UI rebuild `[L]` → closes G5

**Files.** `src/server/public/{index.html, app.js, app.css, diff.js}`, `src/server/index.ts`

- **Keyed reconciliation** (`Map<id, HTMLElement>`, patch only changed text nodes and classes) replaces full-`innerHTML`. Acceptance test: open a drill-down, select text, start three jobs, confirm the selection survives.
- **SSE replaces `setInterval` entirely.** Idle page = zero network.
- **Routed views:** `#/discover` (cost-transparent staging + dry run), `#/repos` (sortable/filterable table, clickable stat tiles, per-repo cost chip, multi-select + "Scan selected (7) — est $0.21"), `#/repo/:id`, `#/opportunity/:id`, `#/jobs`, `#/spend`.
- **Job dock** — fixed bottom strip, outside any reconciled container: kind, target, progress bar, rAF elapsed timer, live spend, **Cancel**, and a tail-following log pane fed by stream-json tool events.
- **Robustness:** try/catch/finally on every handler; `window.onunhandledrejection` → banner; connection-lost banner; the swallowed research 409 surfaced.
- **Sorting fix:** re-sort the merged qualified+active list by score.
- **A11y/polish:** `role="status"`/`aria-live` on the job dock (not on the 2s-repainted spend figure), `aria-hidden` on the status dot, `aria-expanded` on toggles, `:focus-visible`, `prefers-reduced-motion`, `prefers-color-scheme: light` after hoisting the 7 hardcoded colour literals into tokens, a `max-width:760px` breakpoint plus `flex-wrap` on `.repo-actions`/`.opp .top`/`header`, inline data-URI SVG favicon, and delete the dead `wasRunning`/`lastJobTarget` implicit globals.

---

### Phase 6 — Hardening

#### Step 12 — Auth, doctor, tests, prune, docs `[M]` → closes G7/G5/G6/G3

- **Bind `127.0.0.1`** by default with an explicit `--host` opt-out, plus a startup-printed token required on all mutating routes as an `x-gfh-token` header. **Loopback alone is insufficient** — the POSTs are bodyless, so any page the operator visits can drive-by-POST them. A custom header cannot be set by a cross-origin form. Also reject `Sec-Fetch-Site: cross-site` and add `server.on('error')`.
- **`gfh doctor` `[graft: Plan 3]`** — resolve the binary + version; report which `ANTHROPIC_*`/`CLAUDE_CODE*` vars are present and would be stripped; one cheap probe asserting `apiKeySource === "none"`, `is_error === false`, `provider === "firstParty"`; `gh auth status`; `git --version`; DB `user_version`; brief-vs-example key drift; disk usage of `data/repos` + `data/worktrees`. Cached per process; not paid per launch.
- **Tests** (`node:test` via tsx, zero new deps): migration idempotency against a **copy of the live DB**; stream-json line-buffer splitting across chunk boundaries; `is_error`/provider rejection; usage survival on a killed child; **an assertion that `--bare` never appears in any argv**; unified-diff parser round-trip; worktree path containment (`..` rejection); budget clamps; one-open-PR guard; approval-sha staleness; `gfh submit --dry-run` argv snapshot; a full stub loop research→scan→generate→validate→approve→submit --dry-run against a fixture repo. CI runs `typecheck` + `test`.
- **`gfh prune` `[graft: Plan 1]`** — there are **no `DELETE` statements anywhere in `src/` today**, and this plan moves to full-history partial clones *plus* a worktree per opportunity. Retention policy over `data/repos`, `data/worktrees`, `data/diffs`, `data/jobs/*.ndjson`.
- **Docs:** commit `.gitattributes`; README gains the G7 constraint and the sandbox warning; `DESIGN.md` amended for the two-tier scan/deep split and the worktree model; soften `DESIGN.md:19` until Step 7 lands the one-open-PR enforcement.

---

### Sequencing summary

| Phase | Steps | Closes | Cumulative outcome |
|---|---|---|---|
| 0 — Foundations | 1–3 | G7 | Breadth stops being one repo from crashing; schema is extensible; git is usable |
| 1 — Job spine | 4 | G6 | Durable, cancellable, observable, concurrent jobs; cost stops lying |
| **2 — Closed loop** | **5–7** | **G3, G4** | **⭐ First real PR, reviewed and approved locally** |
| 3 — Quality | 8 | G3 | The criterion is actually machine-checked |
| 4 — Cheap funnel | 9–10 | G1, G2 | ~$0.36 for a 24-repo sweep vs $4.31 for one repo |
| 5 — Console | 11 | G5 | The cockpit |
| 6 — Hardening | 12 | all | Safe to leave running, safe to change |

---

## 4. Token & cost architecture

### The four-tier funnel

| Tier | Claude? | Profile | Cost | Purpose |
|---|---|---|---|---|
| **0 — Deterministic** | **None** | `gh api`, `git`, regex, digest | **$0.00** | Discovery, enrichment, AI-policy prescan, repo digest, test-command detection, diff/stat |
| **1 — Qualify** | 1 call/run | `--model haiku --tools "" --system-prompt <180t> --safe-mode --json-schema --max-budget-usd 0.05` | ~$0.005 | Rank the candidate pool from a compact fact table |
| **2 — Scan** | 1 call/repo | `--model haiku --tools "" --system-prompt <250t> --safe-mode --json-schema --max-budget-usd 0.05` | ~$0.01–0.02 | **"The biggest things to improve"**, from the digest — no clone exploration |
| **3 — Deep / Generate / Validate** | 1 call/**elected** item | `--model sonnet --tools Read,Grep,Glob,Bash [--add-dir] --permission-mode plan\|acceptEdits --max-budget-usd 0.75–1.50` | $0.20–1.50 | Verify against source; write the diff; run the tests |

**Net:** a 24-repo breadth sweep plus 4 elected deep dives ≈ **$3.60** total, against today's **$4.31 for one repo with zero breadth.**

### Where the money actually goes today

The dominant cost is not the model — it is the **~26k-token default Claude Code system prompt plus tool schemas, paid on every call, including the ones that need neither.** Measured on this machine: a trivial call at defaults was **26,264 input tokens / $0.0132**; the same call with `--tools "" --system-prompt <short> --safe-mode` was **161 tokens / $0.0004** — 35×, still `provider: firstParty`. Tiers 1 and 2 are toolless judgment over pre-computed facts, so they pay the short prompt. **Tiers 3 keep the default prompt** — tool-use competence depends on it — and use `--exclude-dynamic-system-prompt-sections` for a stable cache prefix instead.

### Zero-call short circuits

- `digest_hash` unchanged + findings exist ⇒ **no scan call at all.**
- `candidate_cache` within `requalifyAfterDays` ⇒ **no re-enrichment, no prompt tokens.**
- `reject_reason` set ⇒ the candidate is never sent to a model again.

### How G7 is guaranteed

1. **Structural** — one `spawn("claude", …)`. No SDK, no HTTP client, no API-key handling. Enforced by a CLAUDE.md rule and a test.
2. **`--bare` is banned in code.** Its help text makes auth strictly `ANTHROPIC_API_KEY`/`apiKeyHelper` with OAuth and keychain never read. One flag would silently move billing off the subscription.
3. **Env scrub** — the child env is *built*, not inherited: `ANTHROPIC_*`, `AWS_BEARER_TOKEN_BEDROCK`, `CLAUDE_CODE_USE_{BEDROCK,VERTEX}`, `CLAUDE_CODE_*`, `CLAUDECODE`, `CLAUDE_PID` all removed. Stripped names are logged loudly.
4. **Pre-spend gate** — the `system/init` NDJSON event carries `apiKeySource`; anything but `"none"` tree-kills the child **before a token is spent.**
5. **Post-hoc audit** — `modelUsage[*].provider` must equal `firstParty`, and is persisted to `runs.provider`. `gfh cost` renders a loud red row for anything else.
6. **`gfh doctor`** makes all of the above operator-visible before the first live stage.

### Enforcement layers and what the operator sees

| Layer | Mechanism |
|---|---|
| Per call | `--max-budget-usd <ceiling>` — CLI-enforced, still reports cost on abort |
| Per call, independent | In-process abort when accumulated stream-event cost exceeds the ceiling (do **not** rely on the flag alone) |
| Per run | Wall-clock timeout + tree-kill |
| Per stage | `budgets.perStageUsd[tier]` vs `totalCostUsd(stage)` |
| Per day | `budgets.dailyUsd` |
| Global | `budgets.totalUsd` |

The header carries a **stacked budget meter** split by tier plus a today-vs-daily bar. Every repo row shows its own money (`scan $0.014 · deep $0.62 · 3 findings`). Every spend button shows its ceiling in the label (**"Deep verify — up to $0.75"**) and pre-disables with a tooltip naming the cap it hit. `POST /api/discover/preview` and `GET /api/estimate` price a batch **for zero tokens** before commitment. And `loadBrief` warns on missing keys, so the live config can never silently run uncapped again.

---

## 5. Operator UI

**Six routed views over a persistent job dock**, still zero-dependency vanilla ES modules with no build step.

**`#/discover`** — languages, star bands, pool size, and the visible scan-cursor position ("page 3 of the 2k–10k band"). A **Dry run** button spends zero tokens and returns the candidate pool, prompt size, and estimated cost. Candidates stream in as cards while enrichment runs.

**`#/repos`** — a real table: sortable by score/stars/opportunities/cost/last-scanned, text-filterable, status-filtered by clicking the stat tiles (currently inert divs). Status badge, health chips, a `$0.42 · 9m28s` cost chip. Checkboxes plus a sticky **"Scan selected (7) — est $0.21"** bar turn breadth from ten locked clicks into one action.

**`#/repo/:id`** — qualify rationale, persisted entry points, the digest, and the ranked **scan assessment** with impact/effort/confidence badges. Each finding carries **"Elect → deep verify ($0.75 max)"** and **"Dismiss"**. This is the human funnel gate: expensive spend only ever follows a click.

**`#/opportunity/:id` — the payoff screen and the whole point of G4:**
1. Status stepper: identified → generating → generated → validating → validated → approved → submitted.
2. Success-criterion callout + impact/effort/confidence.
3. **LOCAL GIT panel** — worktree path, branch, `base..head` shas, each with a copy button; a one-click copy of `git -C "<wt>" diff <base>..<head>`; and an **Open in editor** button (server-spawned, because the browser cannot navigate `file://` from `http://`).
4. **Unified diff viewer** — per-file collapsible hunks, `+`/`−` tints, context collapsing, per-file horizontal scroll, an amber chip if the tree is dirty or the model touched undeclared files.
5. **Validation panel** — green/amber/red per command with duration, expandable log tails, a **REGRESSIONS** callout for anything that passed at base and fails now, and the adversarial reviewer's concerns as a checklist.
6. Sticky action bar: Generate / Re-generate · Validate · **Approve** · Request changes · Discard.

**The approve flow.** Approve opens a confirm sheet naming the **fork, head branch, base repo and base branch**, with an **editable PR title and body preview**. The primary button reads *"Approve — this authorizes a push to `<fork>`."* On confirm we record `approved_at`, `approved_by`, `approved_sha`, and the note. **Submit refuses if the branch moved after approval.** With `dryRunSubmit` on (the default), Submit prints the exact `gh` argv and rendered body into the job log and stops.

**Long jobs.** A fixed bottom **job dock**, outside any reconciled container: one card per active job with kind, target, a progress bar, a live elapsed timer, live spend, a **Cancel** button, and an expandable tail-following log fed by stream-json turn/tool events (`turn 7 · Edit src/parser.go`). `#/jobs` shows full history including past failures; `#/spend` shows the runs table (time, tier, target, model, provider, ok, duration, cost) with a per-repo rollup.

**Mode safety.** The stub/live control is a segmented toggle **defaulting to STUB**, with a persistent amber **"LIVE — spends tokens"** badge and a first-live-action confirm.

**Every UI action has a CLI twin** — `gfh jobs/logs/cancel/diff/show/approve/generate/validate/submit/scan/cost/doctor` — over the same SQLite job rows, so terminal and browser see one shared reality.

---

## 6. Open questions for the operator

1. **Sandbox posture for validate.** Generate and validate run the target project's own test suite. `--allowedTools` bounds the *model*, not the lifecycle scripts it invokes. Ship with `sandbox: "none"` and a loud warning (fast, what the plan assumes), or move Docker isolation ahead of Step 5 (slower, materially safer)? **This is the only decision that changes the phase order.**

2. **Is generate quality proven before Phase 4 is funded?** Step 5 is the one unproven bet. If the spike shows `claude -p` cannot reliably produce minimal, mergeable diffs, the cheap-funnel work in Phase 4 becomes better instrumentation for a dead end. Do you want a hard go/no-go gate after the spike?

3. **DESIGN.md amendment.** `DESIGN.md:14-21` forbids speculative "this could be cleaner" from reaching generate. The Tier-2 scan tier deliberately surfaces exactly that class as an *assessment*, gated behind an explicit human Elect before any deep spend. Sign off on the amendment, or keep the criterion gate as the only entry point and accept that G2's "biggest things to improve" stays unanswered?

4. **Clone depth vs disk.** `--filter=blob:none` full-history clones plus a worktree per opportunity replace `--depth 1` (rclone alone is already 61 MB shallow). Confirm the disk budget and retention policy for `data/`, or should Step 12's prune land earlier?

5. **`--max-budget-usd` under subscription.** Under first-party auth `total_cost_usd` is an *estimated equivalent*, so the flag may behave advisorily rather than as a hard stop. Step 1 includes an empirical check (tiny budget against a long task). The independent in-process abort ships regardless — but if the flag turns out advisory, are you comfortable with a soft ceiling on the deep tiers?

6. **First live submit.** Fork/push/PR is the only irreversible action in the system, and `--dry-run` covers argv correctness but not GitHub-side behaviour (fork naming collisions, protected branches, cross-repo `head` syntax). Should the first live submission target a repo you own, before any third-party PR?

7. **Model tier defaults.** The plan pins haiku for qualify and scan on measured cost, but haiku's judgment quality on a digest is unvalidated. Do you want an A/B against sonnet on the same `digest_hash` before the default locks in, or ship haiku and tune from the findings you see?

8. **Commit identity and DCO.** The ambient git identity (`Tyler Warburton <tyler@cipherplay.net>`) does not match the authenticated `gh` account (`Tyler-RNG`). Which identity should author PR commits, and should `-s` (DCO sign-off) be on by default?
