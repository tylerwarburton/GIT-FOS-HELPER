# git-fos-helper

Claude-driven tool that finds healthy, popular open-source projects on GitHub and prepares
**high-quality, human-approved** contributions — bug fixes, review comments, tests, docs,
and (eventually) refactors.

> Quality over volume. Nothing reaches GitHub without operator approval. See
> [DESIGN.md](./DESIGN.md) for the full architecture and the reasoning behind the
> human-gated, anti-spam posture.

## Status

v1 bones: **state store + research stage (discover + qualify) + CLI**. The depth stages
(analyze → generate → validate → submit → track) have their seams defined in
`src/orchestrator` and land next.

## Setup

```bash
npm install
cp config/brief.example.json config/brief.json   # edit to taste
npm run gfh -- init
```

## Commands

```bash
npm run gfh -- init               # verify brief + store
npm run gfh -- research --stub    # discover + qualify, offline fixture (no spend)
npm run gfh -- research           # discover + qualify via the Claude research agent
npm run gfh -- repos [status]     # list persisted repos (default: qualified)
npm run gfh -- status             # pipeline counts + total spend
```

## Layout

See [DESIGN.md](./DESIGN.md#layout). In short: `src/research` (breadth, agent-driven),
`src/store` (SQLite backbone), `src/orchestrator` (state machine), `src/claude` (CLI
wrapper), with `analyze`/`generate`/`validate`/`submit` as the next depth stages.

## Requirements

Node ≥ 22, the `claude` CLI, and `gh` (for the submit stage).
