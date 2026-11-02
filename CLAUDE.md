# CLAUDE.md — conventions for git-fos-helper (`gfh`)

Read this before changing anything. It is short on purpose; every rule here exists because
breaking it costs the operator money, leaks billing off the subscription, ships slop to a
real maintainer, or bricks the build. `DESIGN.md` explains the product; `PLAN.md` is the
authoritative build plan (see §4 for the cost architecture the rules below protect).

---

## 1. The one non-negotiable: G7 — local subscription CLIs only

**Every Claude call in this project spawns the locally installed `claude` binary and nothing
else.** V2 also supports a separately isolated `codex exec` adapter selected by
`brief.modelEngine`; it uses saved CLI/ChatGPT authentication and strips API-key variables.
Neither integration has a direct SDK or HTTP model path.

Concretely, and without exception:

- **Never add `@anthropic-ai/sdk`, `openai`, or direct model HTTP calls.** Model traffic belongs
  in the two local CLI adapters under `src/claude/` and `src/codex/`.
- **Never read, write, forward, or "fall back to" `ANTHROPIC_API_KEY`** (or `AWS_BEARER_TOKEN_BEDROCK`,
  `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`). An inherited `ANTHROPIC_API_KEY`
  *takes precedence* over the claude.ai login, so the child environment is **built, not
  inherited** — those names are scrubbed before spawn and the stripped names are logged.
- **`--bare` is BANNED.** Its own help text: *"Anthropic auth is strictly ANTHROPIC_API_KEY
  or apiKeyHelper via --settings (OAuth and keychain are never read)."* One flag, added in
  good faith to "reduce noise", silently violates G7 with no visible symptom. `buildArgs`
  asserts against it. Do not remove that assertion.
- **All Claude traffic funnels through `src/claude/`.** No stage may `spawn("claude")`
  directly — that is the only place the env scrub, `apiKeySource` pre-spend gate, and
  `provider === "firstParty"` post-hoc audit can be enforced. Stages dispatch both engines
  through `src/jobs/claude.ts` so durable pid/session/cost handling remains shared.

Model CLI spawn sites remain one per adapter and are worth keeping greppable.

### Verified CLI facts (v2.1.218)

- `--max-turns` **does not exist**. Do not reintroduce it as a cost bound.
- The real bounds are `--max-budget-usd <amount>`, a wall-clock timeout with a tree-kill, and
  an independent in-process abort on accumulated stream-event cost.
- Cheap tiers pay `--tools "" --system-prompt <short> --safe-mode`: measured **161 input
  tokens / $0.0004** versus **26,264 / $0.0132** at defaults — 35×, still `firstParty`.
  The default ~26k-token system prompt is where the money actually goes.
- Confirm any flag with `claude --help` before depending on it. `--help` and `--version` are
  free; **never run a live `claude -p` to "test" a change** — use `--stub`, a dry run, or a fake.

---

## 2. Near-zero dependencies is a design property, not an accident

The **only** runtime dependency is `better-sqlite3`. Dev deps are TypeScript, `tsx`,
`rimraf`, and `@types/*`. (`tsx` remains available for development; tests compile first so they
also run in restricted Windows environments.) The HTTP server is `node:http`; the SPA is hand-written vanilla ES
modules with no build step; JSON parsing, diffing, and argument handling are all Node builtins.

Do not add npm packages. If you want one, the answer is a small module under `src/` written
against `node:*`. This keeps supply-chain surface near zero for a tool that runs untrusted
third-party repositories on the operator's machine, and it keeps `npm i` honest.

---

## 3. TypeScript & module conventions

- ESM throughout (`"type": "module"`, `module: NodeNext`). **Relative imports MUST carry the
  `.js` extension even from `.ts` sources**: `import { Store } from "../store/index.js";`
  Omitting it typechecks under some resolvers and then fails at runtime under Node's ESM loader.
- **Strict TypeScript.** No `any` unless genuinely unavoidable, no `@ts-ignore`. Model raw
  SQLite rows as private `*Row` interfaces and map them to the domain types in `src/types.ts`
  at the store boundary — the rest of the codebase never sees a row shape.
- **Throw typed errors with actionable messages.** `BudgetError` (`src/orchestrator/index.ts`)
  is the model: it carries `spentUsd`/`capUsd` as fields *and* its message tells the operator
  the exact knob to turn ("Raise maxSpendTotalUsd in the brief to continue").
- `npm run typecheck` must pass clean before you consider a change done. There is no test
  suite and no CI yet, so typecheck plus a stub run is the entire safety net.

## 4. Comment style

Every module opens with a block comment saying **what role it plays in the pipeline and why
it exists** — design rationale first, not a restatement of the code. See
`src/analyze/index.ts` and `src/claude/index.ts` for the established voice. Comment density
is deliberately high, but every comment must carry information the code cannot: a measured
cost, a platform constraint, a rejected alternative, an invariant. No filler, no
`// increment i`.

Every exported function gets a doc comment.

## 5. Real + Stub for anything that spends money

Any stage that invokes Claude ships as **an interface with two implementations**, mirroring
`Analyzer` / `ClaudeAnalyzer` / `StubAnalyzer` in `src/analyze/index.ts` and the same triple
in `src/research/`:

```ts
export interface Generator { generate(...): Promise<...>; }
export class ClaudeGenerator implements Generator {}  // spends
export class StubGenerator  implements Generator {}   // deterministic fixture, $0.00
```

Rules for stubs:

- The stub must exercise **the same downstream path** — the same sanitizer, the same
  persistence, the same UI. A stub that bypasses the anti-slop gate proves nothing.
- The stub must be deterministic and offline. No network, no clock-dependent output.
- Selection happens once, in `makeOrchestrator(brief, { stub })` — not scattered through
  the stages.

This is what makes it possible to develop the pipeline end-to-end for $0.00, which is the
only reason the cost architecture in `PLAN.md` §4 is testable at all.

## 6. Cost discipline

Assume every line you write will run inside a loop over 24 repos.

- Prefer **Tier 0**: `gh api`, `git`, regex, and pre-computed digests cost nothing. Discovery
  and enrichment spend zero Claude tokens today; keep it that way.
- Feed models **pre-computed facts**, not raw repositories. Unbounded agentic exploration of
  a 61 MB clone is what produced the measured $4.31/9m28s/4-micro-nits analyze run.
- Every Claude call records its usage — cost, tokens, model, provider, session id — on **both
  the success and the failure path**. Failures are the expensive ones; a stage that logs
  `$0.00` on timeout makes the spend cap blind.
- Never widen a budget default silently. Caps live in the brief and the operator sets them.

---

## 7. Operator state: `data/` and `config/brief.json` are gitignored and REAL

- `config/brief.json` is the operator's live config: search brief, blacklist, spend caps.
  `config/brief.example.json` is the tracked template. **They drift, and drift is dangerous** —
  the live brief spent weeks missing `maxSpendTotalUsd`, which `loadBrief` maps to `null`,
  which makes `assertWithinBudget` return on its first line. The system ran completely
  uncapped. `loadBrief` should warn on any key present in the example but absent from the
  live brief; when you add a brief key, add it to **both** files.
- `data/` holds `gfh.db` (real repos, real opportunities, real recorded spend) plus 60+ MB
  clones. Never `rm -rf` it, never migrate it destructively. The store re-execs
  `CREATE TABLE IF NOT EXISTS`, so **new columns silently no-op against the populated live
  DB** — schema changes go through the versioned migration runner, never by editing DDL in place.
- Neither is in git. Do not commit them, and do not print secrets from them (`githubToken`
  is an `env:NAME` indirection that `loadBrief` resolves — log the *name*, never the value).

## 8. Safety posture

`DESIGN.md` §"Guiding principle" is a real constraint, not marketing. Maintainers are hostile
to AI slop and the operator's GitHub account is the thing at risk.

- **Nothing reaches GitHub without explicit operator approval.** No stage may fork, push,
  open a PR, or post a review comment as a side effect of anything else. The submit stage
  **defaults to dry-run** — it prints the exact `gh` argv and the rendered PR body and stops.
- **Objective success criterion or no code.** An opportunity without a machine-checkable
  pass/fail signal never reaches generate. `coerceDraft`/`sanitize` in `src/analyze/index.ts`
  enforce this in code, on the stub path too. Do not loosen them.
- **One open PR per repo**, blacklist honoured, AI-hostile policies respected, GitHub rate
  limits backed off on 403/429.
- Model output is **never trusted as fact**: every repo Claude names is looked up in the map
  of actually-discovered repos and discarded if absent, and GitHub facts are re-merged
  authoritatively over the model's echo. Diffs come from `git`, never from the model's prose.
- Untrusted clones get `--setting-sources ""` so their `.claude/` cannot configure our run,
  and paths reaching the filesystem are derived server-side from DB rows and asserted to
  live under the workspace root — never taken from a client.

## 9. Build & run

```
npm run gfh -- <cmd>     # dev path: tsx src/cli.ts  (init | status | research | analyze | serve)
npm run typecheck        # must pass clean
npm run build            # bare tsc
node dist/cli.js status  # the built binary must actually start
```

`npm run build` is a bare `tsc` because there are no longer any non-TS runtime assets under
`src/store/`. `schema.sql` used to be read at runtime from `dist/store/schema.sql`, so a bare
`tsc` produced a `bin` that died `ENOENT` on first run; the v1 DDL is now an inline template
literal in `src/store/migrations.ts` and the copy step has been deleted.
`src/server/public/` is deliberately served from `src/` at runtime, so it needs no copy.

Verify a build change with `npm run build && node dist/cli.js status`, not with `tsc` alone.
