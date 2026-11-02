/**
 * Research stage — Discover + Qualify. This is the breadth surface (G1).
 *
 * The division of labour is the whole design, and Step 10 sharpened it rather than changing it:
 *
 *   **Tier 0 — deterministic, $0.00.** `gh` finds candidates by striping star bands with a
 *   persisted page cursor, a seen-set skips anything already known *before* a single enrichment
 *   call is spent on it, enrichment runs through a bounded-concurrency pool and is persisted as it
 *   goes, and a regex — not a model — decides whether a project forbids AI-assisted
 *   contributions. See `src/github/discover.ts` and `src/github/policy.ts`.
 *
 *   **Tier 1 — one Claude call per run.** The model gets a compact table of facts we already hold
 *   and returns a ranked shortlist with rationales. It cannot introduce a repository: every name
 *   it returns is looked up in the discovered pool and discarded if absent, and GitHub's facts are
 *   re-merged authoritatively over anything it echoes.
 *
 * What Step 10 changed here specifically:
 *
 *  - `discoverAndQualify` now returns the whole sweep (band report, rejections, rate-limit stats),
 *    so the console and the CLI can show breadth *moving* instead of a bare count.
 *  - Pool width and shortlist width are separate. They were the same knob (`maxReposPerRun`,
 *    doubled, capped at 24) and the pool saturated at 12.
 *  - `previewResearch` runs the entire free half and prices the paid half **without spending
 *    anything**, which is what `gfh research --dry-run` and `POST /api/discover/preview` are for.
 *  - The qualify call runs with `cwd` set to a neutral temp directory. It used to run inside this
 *    repository, inheriting our own project context into a call about somebody else's code.
 *  - Candidates are marked qualified in the cache only once they have actually been sent, so a
 *    crash before the call leaves them available to the next run rather than cooling them down.
 *
 * Two implementations behind one interface, per CLAUDE.md §5: `ClaudeResearchAgent` spends,
 * `StubResearchAgent` is a deterministic offline fixture that exercises the same sanitizer and the
 * same persistence path for $0.00.
 */

import { tmpdir } from "node:os";
import { claudeSpecDefaults, type Brief } from "../config/brief.js";
import type { RepoCandidate, RepoHealth, ShortlistEntry } from "../types.js";
import { ClaudeRunError, extractJson, type ClaudeUsage } from "../claude/index.js";
import { estimateCostUsd } from "../claude/stream.js";
import { PROFILES } from "../claude/profiles.js";
import { runStageClaude } from "../jobs/claude.js";
import { detachedContext, type StageContext } from "../jobs/types.js";
import { buildQualifyPrompt, estimateQualifyPrompt, QUALIFY_JSON_SCHEMA } from "./prompt.js";
import {
  resolveDiscoveryConfig,
  sweepCandidates,
  type DiscoveredCandidate,
  type DiscoveryConfig,
  type SweepResult,
} from "../github/discover.js";
import { sharedDiscoveryStore, type DiscoveryStore } from "../store/discovery.js";

/**
 * Resolve the discovery store once per run.
 *
 * `undefined` means "use the default"; an explicit `null` means "run stateless". Resolving it here
 * rather than letting `sweepCandidates` open it lazily is what lets the qualify cooldown be
 * recorded synchronously after the call — a fire-and-forget write would race process exit, and
 * losing it would cool down candidates that were never actually sent.
 */
function resolveStore(store: DiscoveryStore | null | undefined): DiscoveryStore | null {
  if (store === null) return null;
  if (store) return store;
  try {
    return sharedDiscoveryStore();
  } catch {
    return null;
  }
}

/**
 * Discover + qualify, WITH the money it cost and the breadth it bought.
 *
 * The stage used to return a bare `ShortlistEntry[]` and print its usage to stderr, so the
 * orchestrator hardcoded `costUsd: null` and every live qualify row landed with a NULL cost. That
 * is fixed (Step 4) and verified: `usage` flows to `logClaudeRun` on the success *and* the failure
 * path. `sweep` is the Step 10 addition — breadth is only believable if it is visible.
 */
export interface ResearchResult {
  entries: ShortlistEntry[];
  usage: Partial<ClaudeUsage>;
  /** The Tier-0 sweep behind this shortlist. Null only when the stage never reached discovery. */
  sweep: SweepResult | null;
  /** Size of the prompt actually sent, so prompt growth is measurable rather than anecdotal. */
  promptChars: number;
}

/** Per-call knobs supplied by the orchestrator (cancellation, progress, the budget ceiling). */
export interface ResearchOptions {
  ctx?: StageContext;
  /** Lowered `--max-budget-usd` when the cumulative cap leaves less headroom than the tier. */
  maxBudgetUsd?: number;
  /**
   * Seen-set, candidate cache and band cursors. Omit to use the shared default store; pass `null`
   * for a stateless run (no cooldown, no cursor advance) — useful in tests, wasteful in anger.
   */
  store?: DiscoveryStore | null;
  /** Pool width, bands, concurrency… See `DiscoveryConfig` for the defaults and why. */
  discovery?: Partial<DiscoveryConfig>;
  /**
   * Send `--json-schema`. **Off by default.** The flag exists on CLI 2.1.218 and would retire the
   * tolerant `extractJson` parser, but it changes what a *paid* call returns and no live qualify
   * call has ever been made from the finished code — enabling it unverified would be exactly the
   * kind of change whose failure mode is an empty shortlist that looks like a real answer.
   */
  useJsonSchema?: boolean;
}

export interface ResearchAgent {
  /** Discover + qualify; return at most the shortlist width in ranked entries, plus usage. */
  discoverAndQualify(brief: Brief, opts?: ResearchOptions): Promise<ResearchResult>;
}

/**
 * What one research run would cost, computed without spending anything.
 *
 * The Tier-0 half genuinely runs — searching and enriching are free, and their results are cached,
 * so a preview is never wasted work. Only the Claude call is withheld. Cursors are deliberately
 * NOT advanced, so previewing does not silently skip a page for the real run that follows.
 */
export interface ResearchPreview {
  sweep: SweepResult;
  /** The exact prompt that would be sent. */
  prompt: string;
  promptChars: number;
  approxInputTokens: number;
  /** Deliberately biased high — it is the same estimator the in-process budget abort uses. */
  estimatedCostUsd: number;
  model: string;
  shortlistSize: number;
}

/**
 * Run discovery and build the prompt, but make no Claude call.
 *
 * @throws GhFetchError when GitHub search fails and no candidates could be found at all — a
 *         throttled preview must not read as "there is nothing out there".
 */
export async function previewResearch(
  brief: Brief,
  opts: ResearchOptions = {},
): Promise<ResearchPreview> {
  const ctx = opts.ctx ?? detachedContext({ mode: "stub" });
  const cfg = resolveDiscoveryConfig(brief, opts.discovery);
  const sweep = await sweepCandidates(brief, {
    store: resolveStore(opts.store),
    signal: ctx.signal,
    log: (m) => ctx.log(m),
    progress: (d, t) => ctx.progress(d, t),
    config: opts.discovery,
    advanceCursors: false,
  });
  const prompt = buildQualifyPrompt(brief, sweep.candidates, cfg.shortlistSize);
  const size = estimateQualifyPrompt(prompt);
  const model = PROFILES.qualify.model;
  return {
    sweep,
    prompt,
    promptChars: size.chars,
    approxInputTokens: size.approxInputTokens,
    estimatedCostUsd: estimateCostUsd(
      {
        inputTokens: size.approxInputTokens,
        // ~120 output tokens per shortlist row: a score, a two-sentence rationale, entry points.
        outputTokens: cfg.shortlistSize * 120,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      model,
    ),
    model,
    shortlistSize: cfg.shortlistSize,
  };
}

/**
 * Live agent: deterministic GitHub discovery, then Claude qualifies the concrete list.
 *
 * Claude may only rank repos we actually found; the discovery facts (stars, language, health, AI
 * policy) are authoritative and re-merged over whatever it echoes back.
 */
export class ClaudeResearchAgent implements ResearchAgent {
  async discoverAndQualify(brief: Brief, opts: ResearchOptions = {}): Promise<ResearchResult> {
    const ctx = opts.ctx ?? detachedContext({ mode: "live" });
    const cfg = resolveDiscoveryConfig(brief, opts.discovery);
    const store = resolveStore(opts.store);

    ctx.phase("discover", "sweeping GitHub star bands for candidate repos…");
    const sweep = await sweepCandidates(brief, {
      store,
      signal: ctx.signal,
      log: (m) => ctx.log(m),
      progress: (d, t) => ctx.progress(d, t),
      config: opts.discovery,
    });
    const discovered = sweep.candidates;
    ctx.log(
      `discovered ${discovered.length} candidate(s) across ${sweep.stats.bands.length} band ` +
        `slice(s); ${sweep.rejected.length} rejected at tier 0, ` +
        `${sweep.stats.skippedSeen} skipped by the seen-set`,
    );
    for (const w of sweep.warnings) ctx.log(`discovery warning: ${w}`);

    if (discovered.length === 0) {
      // Not an error: a sweep that legitimately found nothing new is the expected steady state
      // once the seen-set is warm. A sweep that found nothing because GitHub refused to answer
      // has already thrown by this point — `sweepCandidates` will not conflate them.
      ctx.log("no new candidates this run — every band returned repos already in the store");
      return { entries: [], usage: {}, sweep, promptChars: 0 };
    }
    ctx.throwIfCancelled();

    const byName = new Map(discovered.map((d) => [d.candidate.fullName, d]));
    const prompt = buildQualifyPrompt(brief, discovered, cfg.shortlistSize);
    const size = estimateQualifyPrompt(prompt);
    ctx.phase(
      "qualify",
      `ranking ${discovered.length} candidates (${size.chars} prompt chars, ` +
        `~${size.approxInputTokens} tokens)…`,
    );

    // Tier "qualify": no tools, ~180-token replacement system prompt, hard budget ceiling.
    // Ranking a table of facts we already fetched needs judgment, not tool use — and the
    // ~26k-token default system prompt is what used to dominate this call's cost.
    //
    // cwd is a NEUTRAL temp directory. It used to be this repository's root, so a call about
    // third-party repos inherited git-fos-helper's own project context.
    //
    // runStageClaude (not runClaude) so the session id and child pid are persisted BEFORE the
    // await: a cancel, or the next boot sweep, has something to tree-kill.
    const { text, usage } = await runStageClaude(
      prompt,
      {
        tier: "qualify",
        // The brief's Claude keys, APPLIED. `claudeSpecDefaults` was validated, printed by
        // `gfh init` and then reached no spawn at all — so `models`/`claudeBinPath` changed the
        // init output and nothing else, and the init banner claimed the G7 audit was disabled
        // when it was not. That is the exact failure class CLAUDE.md §7 exists to prevent: dead
        // config the operator is nagged to set. Spread FIRST so the explicit fields below win.
        ...claudeSpecDefaults(brief, "qualify"),
        cwd: tmpdir(),
        maxBudgetUsd: opts.maxBudgetUsd,
        ...(opts.useJsonSchema ? { jsonSchema: QUALIFY_JSON_SCHEMA } : {}),
      },
      ctx,
    );

    // Marked only now: a crash before the call leaves these candidates available to the next run
    // instead of cooling them down for work that never happened.
    markQualified(store, discovered, (m) => ctx.log(m));

    // Wrapped so the spend survives a bad answer: `extractJson` throws a bare Error, which carries
    // no usage, so a paid call whose only fault was wrapping its JSON badly used to be recorded as
    // $0.00 and left the budget gate under-counting.
    let value: { shortlist?: RawShortlistRow[] };
    try {
      value = extractJson<{ shortlist?: RawShortlistRow[] }>(text);
    } catch (err) {
      throw new ClaudeRunError(
        `qualify returned unparseable JSON: ${(err as Error).message}`,
        usage,
        text,
        "parse",
      );
    }

    const merged: ShortlistEntry[] = [];
    for (const row of value.shortlist ?? []) {
      const fullName = rowName(row);
      const truth = fullName ? byName.get(fullName) : undefined;
      if (!truth) continue; // discard any repo the model invented
      // GitHub's facts win, and `forbidsAiContributions` now comes from the Tier-0 regex rather
      // than from the model's reading of an excerpt we no longer send it.
      const health: RepoHealth = {
        ...truth.candidate.health,
        forbidsAiContributions: truth.aiPolicy.verdict === "forbidden",
      };
      const candidate: RepoCandidate = { ...truth.candidate, health };
      merged.push({
        candidate,
        score: clampScore(row.score),
        rationale: typeof row.rationale === "string" ? row.rationale : "",
        suggestedEntryPoints: entryPoints(row),
      });
    }
    return {
      entries: sanitize(merged, brief, cfg.shortlistSize),
      usage,
      sweep,
      promptChars: size.chars,
    };
  }
}

/**
 * The shortlist row shape, tolerantly.
 *
 * The prompt asks for a flat `{fullName, score, rationale, entryPoints}` — the old contract made
 * the model echo back a whole nested `candidate.health` object whose only surviving field was one
 * boolean, billed as output tokens and then thrown away. The nested form is still accepted because
 * a model that has seen the old shape will occasionally produce it, and silently dropping every
 * row would look exactly like "found nothing".
 */
interface RawShortlistRow {
  fullName?: unknown;
  candidate?: { fullName?: unknown } | null;
  score?: unknown;
  rationale?: unknown;
  entryPoints?: unknown;
  suggestedEntryPoints?: unknown;
}

function rowName(row: RawShortlistRow): string | null {
  const direct = typeof row.fullName === "string" ? row.fullName : null;
  const nested = typeof row.candidate?.fullName === "string" ? row.candidate.fullName : null;
  return direct ?? nested;
}

function entryPoints(row: RawShortlistRow): string[] {
  const raw = row.entryPoints ?? row.suggestedEntryPoints;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string").slice(0, 8);
}

function clampScore(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v)));
}

/** Record that these candidates were sent to a model, starting their cooldown. */
function markQualified(
  store: DiscoveryStore | null,
  candidates: DiscoveredCandidate[],
  log: (msg: string) => void,
): void {
  if (!store) return;
  try {
    for (const c of candidates) store.markQualified(c.candidate.fullName);
  } catch (err) {
    // A bookkeeping failure must never fail a run that already spent money.
    log(`could not record qualification cooldown: ${(err as Error).message}`);
  }
}

/** Offline fixture — lets `gfh research` exercise the full store path without spend. */
export class StubResearchAgent implements ResearchAgent {
  async discoverAndQualify(brief: Brief, opts: ResearchOptions = {}): Promise<ResearchResult> {
    const ctx = opts.ctx ?? detachedContext({ mode: "stub" });
    const cfg = resolveDiscoveryConfig(brief, opts.discovery);
    ctx.phase("qualify", "running the offline research fixture…");
    const sample: ShortlistEntry[] = [
      {
        candidate: {
          fullName: "example-org/sample-cli",
          url: "https://github.com/example-org/sample-cli",
          stars: 4200,
          primaryLanguage: "TypeScript",
          health: {
            contributorCount: 87,
            mergedPrsLast90d: 40,
            rejectedPrsLast90d: 6,
            hasContributingGuide: true,
            hasPrTemplate: true,
            hasCi: true,
            forbidsAiContributions: false,
          },
        },
        score: 82,
        rationale:
          "[STUB] Active maintainers, healthy merge cadence, clear CONTRIBUTING guide, no anti-AI policy.",
        suggestedEntryPoints: ["issues labeled good-first-issue", "flaky tests in test/parser"],
      },
    ];
    // costUsd 0, not null: a stub run genuinely cost nothing, which is a different fact from
    // "we never found out what it cost".
    return {
      entries: sanitize(sample, brief, cfg.shortlistSize),
      usage: { costUsd: 0, model: "(stub)" },
      sweep: null,
      promptChars: 0,
    };
  }
}

/**
 * Enforce brief invariants regardless of which agent produced the list.
 *
 * `limit` is the SHORTLIST width, which is no longer the same number as the pool width. Passing it
 * explicitly is what stops a wider pool from silently widening what we pay output tokens for.
 */
function sanitize(entries: ShortlistEntry[], brief: Brief, limit: number): ShortlistEntry[] {
  const blacklist = new Set(brief.blacklist.map((s) => s.toLowerCase()));
  return entries
    .filter((e) => !blacklist.has(e.candidate.fullName.toLowerCase()))
    .filter((e) => !(brief.excludeIfForbidsAi && e.candidate.health?.forbidsAiContributions))
    .filter((e) => e.candidate.stars >= brief.minStars && e.candidate.stars <= brief.maxStars)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit));
}

export { buildQualifyPrompt, estimateQualifyPrompt, QUALIFY_JSON_SCHEMA } from "./prompt.js";
