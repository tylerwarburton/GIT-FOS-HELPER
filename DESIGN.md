# GIT-FOS-HELPER — Design

A tool that leverages a local Claude Code or Codex CLI to find healthy, popular open-source projects on
GitHub and prepare high-quality contributions — bug fixes, review comments, tests, docs,
and (eventually) refactors — for a human to approve before anything is submitted.

## Guiding principle: quality over volume

Popular open-source maintainers are increasingly hostile to bot-generated "AI slop" PRs.
A tool that fans out low-quality PRs will get the operator's GitHub account flagged as
spam and actively harms the projects. Every design decision here favors **a small number
of defensible contributions** over throughput:

- **Human approval gate (v1).** Nothing reaches GitHub without explicit operator approval.
- **Objective success criterion per opportunity.** No code is generated unless the
  opportunity has a verifiable pass/fail signal: a failing test, a lint error, a
  reproducible bug, a build break. Speculative "this could be cleaner" never reaches the
  generate stage.
- **One open PR per repo at a time.** Enforced by the state store.
- **Earn standing before ambition.** Refactors/perf are only attempted on repos where an
  earlier contribution from us already merged.

## Contribution types (sequenced by defensibility)

1. **Lint / tests / docs** — safe, objective, builds account history.
2. **Bug fix + failing test** — the flagship; a reproducing test is the best proof a PR is real.
3. **Review comments on open PRs** — additive to an existing conversation; needs tact.
4. **Refactors / perf** — last, and only on repos where we already have a merged PR.

## Pipeline

```
        ┌────────────────────── RESEARCH AGENT ──────────────────────┐
        │  DISCOVER + QUALIFY: given a brief (languages, domains,     │
        │  health/activity/policy requirements), use GitHub search +  │
        │  web + repo inspection to return a RANKED SHORTLIST with a   │
        │  written rationale + suggested entry points per repo.       │
        └───────────────────────────┬────────────────────────────────┘
                                     ▼  (structured shortlist)
   ANALYZE ──▶ GENERATE ──▶ VALIDATE ──▶ HUMAN REVIEW ──▶ SUBMIT ──▶ TRACK
```

Two model workloads, routed through the configured local CLI:

- **Research agent (breadth).** Judges which repos welcome help and have a healthy,
  mergeable PR culture — reads CONTRIBUTING.md, scans recent merged-vs-rejected PRs, spots
  anti-AI policies. Returns a ranked shortlist *with rationale*, not a numeric filter.
- **Headless coding agent (`claude -p` or `codex exec`, depth).** Per repo: analyze a clone, generate one
  tightly-scoped change, then adversarially self-review it ("why would a maintainer
  reject this?").

### Stages

| Stage      | Input                    | Output                                   | Engine            |
|------------|--------------------------|------------------------------------------|-------------------|
| Discover   | brief                    | candidate repos                          | research agent    |
| Qualify    | candidates               | ranked shortlist + rationale             | research agent    |
| Analyze    | one qualified repo (clone)| concrete opportunities (w/ success crit.)| configured local model CLI |
| Generate   | one opportunity          | branch + tightly-scoped diff             | configured local model CLI |
| Validate   | diff                     | base/head test evidence + self-review     | Docker + configured model CLI |
| Review     | validated proposal       | approve / reject / edit                  | human             |
| Submit     | approved proposal        | PR or PR-review-comments                 | `gh` CLI          |
| Track      | submission               | outcome (merged/rejected/changes/ignored)| poller            |

## State model

Everything is a work item moving through statuses. The store is the backbone: it gives
resumability, rate-limiting, dedup (no two open PRs to one repo), and a feedback loop that
teaches the research agent which repos and change-types actually merge.

```
repo:        discovered → qualified → (analyzing) → active → paused → blacklisted
opportunity: identified → generating → generated → validating → validated
                        → approved → submitting → submitted → {merged|rejected|
                          changes_requested|ignored|withdrawn}
                        → discarded (failed validation or human reject)
```

Tables (SQLite):

- **repos** — full_name, url, stars, primary_language, health signals, qualify score +
  rationale, status, last_seen.
- **opportunities** — repo_id, type, title, description, success_criterion, target
  (issue/PR ref), status, branch_name.
- **submissions** — opportunity_id, kind (pr|review_comment), pr_url, submitted_at,
  outcome, outcome_at, maintainer_feedback.
- **runs** — audit log of each pipeline stage invocation (stage, target, tokens, cost,
  duration, result) for cost tracking and debugging.

## Stack

- **Orchestrator:** Node.js + TypeScript (same runtime as Claude Code; natural fit for
  `gh` CLI, GitHub API, and a later web review UI).
- **Store:** SQLite via `better-sqlite3` (synchronous, embedded, zero-ops).
- **Model calls:** headless `claude -p ... --output-format stream-json` or `codex exec --json`,
  both as cancellable child processes using saved subscription authentication.
- **Research breadth calls:** configured local agent over deterministic GitHub facts (interface abstracted;
  see `src/research`).
- **GitHub actions:** `gh` CLI (fork/branch/push/PR/review).

## Layout

```
git-fos-helper/
  src/
    orchestrator/   # pipeline driver + state machine
    research/       # spawn research agent; parse ranked shortlist
    analyze/        # claude -p in a clone → opportunities
    generate/       # claude -p → branch + diff
    validate/       # run project tests/lint + adversarial self-review
    review/         # human approval queue (CLI first, web UI later)
    submit/         # gh CLI: fork/branch/push/PR/review comments
    store/          # SQLite schema + typed data access
    claude/         # thin wrapper around the claude CLI + agent calls
    config/         # load + validate the brief
    types.ts        # shared domain types
    cli.ts          # entry point
  prompts/          # per-stage prompt templates
  config/           # brief.example.json + operator's brief.json (gitignored)
  data/             # SQLite db + cloned-repo workspace (gitignored)
```

## Safety / compliance rails

- Respect GitHub API rate limits; back off on 403/429.
- Honor per-repo CONTRIBUTING guidelines and PR templates.
- Skip any repo whose templates/policy forbid AI-generated contributions.
- Never touch a repo we've been asked (via blacklist) to leave alone.
- Full audit trail in `runs` for every Claude/gh invocation (cost + accountability).

## Roadmap

- **v1 (this build):** state store + research stage + human-gated single-repo flow.
- **v2:** validate/self-review hardening, outcome polling + feedback loop into ranking.
- **v3:** trust-scored auto-submit lane for the safest change types on proven repos;
  optional web review UI.
