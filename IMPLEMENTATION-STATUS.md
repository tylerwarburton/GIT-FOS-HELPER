# git-fos-helper v2 — audit and implementation status

**Date:** 2026-09-10

**Version:** 0.2.0

**Scope:** full repository review, Codex support, validation gate, reliability fixes, and release verification.

## Outcome

V2 runs the complete local workflow:

```text
research → analyze/scan → elect → approve repo → generate → validate → approve diff → submit dry-run
```

Claude remains the default model engine. Setting `modelEngine` to `codex` routes the same research,
scan, analyze, generate, and self-review stages through the local Codex CLI. Both engines share the
job registry, cancellation, state transitions, budgets, SQLite audit records, and offline stubs.

## Implemented in this pass

- Added `AGENTS.md` so Codex receives repository-specific instructions while `CLAUDE.md` remains
  authoritative for the original integration's cost and safety invariants.
- Added a native `codex exec --json` adapter with portable Windows `.cmd` support, JSONL streaming,
  cancellation, timeout, token normalization, conservative cost estimates, explicit read-only or
  workspace-write sandboxing, ignored user config, and rejected sandbox/config override flags.
- Added Codex environment isolation. `OPENAI_API_KEY`, `CODEX_API_KEY`, endpoint overrides, and
  case variants are stripped; values are never read or logged.
- Added `modelEngine`, `codexModels`, and `codexBinPath` config without changing `models` or
  `claudeBinPath`, so switching engines cannot corrupt Claude settings.
- Implemented `validate` as a durable job and CLI/HTTP/UI action. Live validation runs the same
  detected commands at the pinned base and generated head inside Docker, caches the base by source,
  image, commands, and limits, compares named test outcomes, then starts a fresh read-only model
  review over the exact patch and measured evidence.
- Made passing validation for the exact head commit a requirement for approval. The
  `--allow-unvalidated` escape hatch is terminal-only and recorded in the decision note.
- Clear validation whenever generation changes the artifact and before a re-validation starts, so
  stale evidence cannot approve a new or failed head.
- Isolated clones, worktrees, and diff artifacts for non-default `GFH_DB` paths. A throwaway
  database can no longer reclaim the operator database's `opp-1` checkout.
- Added brief-level `scanPoolSize`, `perLanguageDepth`, and `reanalyzeCooldownDays` wiring.
- Fixed budget ceilings so per-stage remaining allowance constrains the in-flight call and the
  previous artificial one-cent floor cannot overshoot a nearly exhausted cap.
- Replaced the restricted-Windows-incompatible test launcher with compile-then-`node:test`.
- Expanded the suite from 22 to 36 passing assertions covering Codex, config, budgets, and validation.
- Fixed repeated brief-drift warnings in one process and made research output print the repository
  id rather than presenting the qualify score as if it were an id.
- Made builds clean `dist` first and restricted the npm package to runtime/docs, eliminating stale
  compiled modules and accidental source/test/planning publication.
- Updated the operator console with a working Validate action and concise structured evidence.
- Added `submit --to-fork`, which opens the PR against the operator's fork for a safe integration
  smoke instead of contacting the upstream maintainer.

## Verification evidence

| Check | Result |
|---|---|
| `npm.cmd run typecheck` | pass |
| `npm.cmd test` | 36 pass, 0 fail |
| `npm.cmd run build` | pass |
| `npm.cmd audit --omit=dev` | 0 vulnerabilities |
| Full isolated stub pipeline | pass through validation and submit dry-run |
| HTTP smoke | status, repos, opportunity, diff, and static modules return 200 |
| HTTP lifecycle gate | validation of an already approved item returns 409 |
| Cross-origin mutation check | valid token plus foreign Origin returns 403 |
| Claude 2.1.265 flag audit | required budget/schema/sandbox flags present |
| Live Claude scan attempt | subscription auth verified; upstream connection refused before usage |
| Docker doctor | client installed; daemon unavailable in the managed environment |

The live scan produced a durable failed job and run row with `apiKeySource=none`, proving the
pre-spend subscription gate still executes in v2. It reported zero tokens and zero cost because
the environment refused the upstream connection before model usage began.

## Remaining environment work

- The Codex CLI is not installed on this machine's PATH. The adapter is covered with a fake CLI,
  but a paid end-to-end Codex call requires installing and signing in to the real CLI.
- Docker Desktop was launched, but its daemon did not become reachable from this managed process.
  Live validation will fail loudly with a remedy and never run third-party commands on the host.
- The local `gh` CLI and direct git network access cannot read their user configuration or reach
  GitHub from this sandbox. The connected GitHub app is installed for a different account and has
  no access to `tylerwarburton/GIT-FOS-HELPER`; a browser session is authenticated as
  `tylerwarburton` and can be used to grant the connector access.
- `.git` is read-only in the managed workspace, so a local branch/commit cannot be created here.
  The working tree is ready, but publishing requires GitHub connector access or a writable git
  metadata mount.

## Safety posture retained

- Stub is the default; live model use requires `--live`.
- Submit is dry-run by default and remains terminal-only.
- Claude still fails closed unless `apiKeySource === "none"` and the final provider is first party.
- Codex API-key variables and dangerous sandbox/config overrides are rejected.
- Every third-party test command is Docker-only; there is no host fallback.
- Generate still requires election plus repo approval; submit still requires a commit-pinned human
  approval and one-open-PR headroom.
- Operator `config/brief.json`, databases, clones, worktrees, and patches remain gitignored.
