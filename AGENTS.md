# Codex instructions for git-fos-helper

Read `DESIGN.md` for product intent and `CLAUDE.md` for the existing safety and code conventions.
The safety rules in `CLAUDE.md` apply to the application even when Codex is doing the editing;
do not weaken them or remove Claude compatibility.

## Invariants

- Live model work goes through the local CLI adapter selected by `brief.modelEngine`. Never add an
  Anthropic or OpenAI SDK, direct model HTTP call, or API-key fallback.
- Claude stays subscription-only: preserve its environment scrub, `apiKeySource === "none"`
  pre-spend gate, `provider === "firstParty"` terminal audit, and the ban on `--bare`.
- Codex uses `codex exec --json` with an explicit sandbox and ignored user config. Never pass
  `--full-auto`, `danger-full-access`, API-key environment variables, or untrusted CLI config.
- Any stage that can spend has a deterministic offline stub that follows the same persistence and
  gate path. Stub mode must not access a network or launch either model CLI.
- Third-party build and test commands run only through `src/sandbox/`; never add a host fallback.
- Keep both human gates: election/repo approval before generate, then passing validation and
  commit-pinned approval before submit. Browser routes must never expose force or live submit.
- External repositories belong under the gitignored, database-scoped `data/repos` and
  `data/worktrees` roots. Do not vendor generated contributions into this source repository.

## Implementation conventions

- TypeScript is strict ESM; relative imports include `.js` in `.ts` sources.
- Keep runtime dependencies near zero and use `node:*` modules when practical.
- Use the shared git, job, budget, and model-process layers instead of spawning tools in stages.
- Preserve existing operator data. Use a throwaway `GFH_DB` for tests and manual smoke runs.
- On Windows invoke npm as `npm.cmd` when PowerShell execution policy blocks `npm.ps1`.

Before handing off a change, run `npm run typecheck`, `npm test`, `npm run build`, and an isolated
stub pipeline through `validate` and submit dry-run. Live model calls and GitHub submissions must
remain deliberate `--live` actions.
