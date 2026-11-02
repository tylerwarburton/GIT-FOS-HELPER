# git-fos-helper v2

A local-first pipeline for finding healthy open-source projects and preparing small, validated,
human-approved contributions with either Claude Code or Codex.

The application favors one defensible pull request over a pile of automated changes. Discovery,
generation, validation, local review, and submission all share one SQLite audit trail. Nothing is
pushed until a person elects the work, approves the repository, validates the exact commit, and
approves that commit for submission.

## What v2 does

```text
discover → scan → elect → deep verify → generate → validate → approve → submit → track
```

- Uses `claude -p` by default and can switch every live model stage to
  [`codex exec --json`](https://learn.chatgpt.com/codex/non-interactive-mode).
- Keeps Claude's subscription-only controls intact: API-key variables are scrubbed and the CLI's
  `apiKeySource` must report `none` before a call may continue.
- Runs Codex with saved CLI/ChatGPT authentication, an explicit sandbox, ignored user config, and
  no inherited OpenAI API keys or endpoint overrides.
- Clones repositories and creates per-opportunity worktrees under `data/`. Alternate databases get
  separate workspace namespaces, so tests cannot reclaim the operator's real worktree.
- Validates base and head with the same Docker-isolated test plan. Install phases may use the
  network; test phases cannot. A fresh read-only model session then reviews the patch and evidence.
- Requires validation for approval. `--allow-unvalidated` is a CLI-only, recorded escape hatch for
  projects the sandbox cannot build.
- Defaults every model stage and every submission to a dry, offline path.

## Requirements

- Node.js 22 or newer
- Git
- GitHub CLI (`gh`) for discovery, forking, pushing, and pull requests
- Docker Desktop for live validation
- At least one authenticated local model CLI:
  - Claude Code (`claude`), or
  - Codex CLI (`codex`)

## Setup

```bash
npm install
cp config/brief.example.json config/brief.json
npm run build
node dist/cli.js init
```

On Windows PowerShell systems that block `npm.ps1`, use `npm.cmd` for the npm commands.

Choose the engine in `config/brief.json`:

```json
{
  "modelEngine": "codex",
  "codexModels": {},
  "codexBinPath": null
}
```

Use `"modelEngine": "claude"` to retain the original integration. `models` and
`claudeBinPath` remain the Claude-specific settings; `codexModels` and `codexBinPath` are separate,
so choosing Codex does not rewrite or weaken Claude configuration.

## Safe first run

The complete offline flow uses real SQLite rows, git worktrees, commits, patches, gates, and review
screens. It launches no model and sends nothing to GitHub.

```bash
node dist/cli.js init
node dist/cli.js research --stub
node dist/cli.js analyze 1 --stub
node dist/cli.js elect 1
node dist/cli.js approve-repo 1
node dist/cli.js generate 1 --stub
node dist/cli.js validate 1 --stub
node dist/cli.js diff 1
node dist/cli.js approve 1 --yes
node dist/cli.js submit 1
```

Use a throwaway database for experiments:

```powershell
$env:GFH_DB = "$env:TEMP\gfh-try.db"
node dist/cli.js init
```

The alternate database receives its own clone, worktree, and diff namespace under `data/`.

## Live workflow

Every paid stage requires `--live`; every push additionally requires `submit --live`.

```bash
gfh research --live
gfh scan <repo-id> --live
gfh elect-finding <finding-id>
gfh deep-verify <finding-id> --live
gfh elect <opportunity-id>
gfh approve-repo <repo-id>
gfh generate <opportunity-id> --live
gfh validate <opportunity-id> --live
gfh show <opportunity-id>
gfh approve <opportunity-id> --yes
gfh submit <opportunity-id>          # rehearsal
gfh submit <opportunity-id> --to-fork # rehearse a PR whose base is your fork
gfh submit <opportunity-id> --live   # fork, push, open one PR
```

Launch the local operator console with `gfh serve`. It can discover, elect, generate, validate, and
approve; live submit deliberately remains terminal-only.

## Verification

```bash
npm run typecheck
npm test
npm run build
node dist/cli.js doctor
```

`npm test` compiles tests to `.test-dist` before running Node's built-in test runner. This avoids a
Windows `tsx` dependency on `os.userInfo()` that can fail in restricted environments.

See [DESIGN.md](./DESIGN.md) for architecture, [AGENTS.md](./AGENTS.md) for Codex instructions, and
[CLAUDE.md](./CLAUDE.md) for the original integration's invariants.
