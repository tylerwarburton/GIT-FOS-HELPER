/**
 * Research stage — Discover + Qualify.
 *
 * This is the breadth surface: given the operator's brief, produce a RANKED SHORTLIST of
 * repos with a written rationale and suggested entry points. Choosing which repos welcome
 * help and have a healthy, mergeable PR culture is a judgment call (read CONTRIBUTING.md,
 * scan merged-vs-rejected PRs, spot anti-AI policies), so it's agent-driven, not a numeric
 * filter.
 *
 * Two implementations behind one interface:
 *   - ClaudeResearchAgent: builds a prompt and calls Claude with GitHub/web tooling.
 *   - StubResearchAgent:   deterministic fixture so the pipeline runs end-to-end offline.
 */

import type { Brief } from "../config/brief.js";
import type { RepoCandidate, RepoHealth, ShortlistEntry } from "../types.js";
import { runClaudeJson } from "../claude/index.js";
import { buildQualifyPrompt } from "./prompt.js";
import { discoverCandidates } from "../github/index.js";

export interface ResearchAgent {
  /** Discover + qualify; return at most `brief.maxReposPerRun` ranked entries. */
  discoverAndQualify(brief: Brief): Promise<ShortlistEntry[]>;
}

/**
 * Live agent: deterministic GitHub discovery, then Claude qualifies the concrete list.
 * Claude may only rank repos we actually found; the discovery facts (stars, language,
 * health) are authoritative and re-merged over whatever Claude echoes back.
 */
export class ClaudeResearchAgent implements ResearchAgent {
  async discoverAndQualify(brief: Brief): Promise<ShortlistEntry[]> {
    const discovered = await discoverCandidates(brief);
    if (discovered.length === 0) return [];

    const byName = new Map(discovered.map((d) => [d.candidate.fullName, d.candidate]));
    const prompt = buildQualifyPrompt(brief, discovered);
    const { value } = await runClaudeJson<{ shortlist: ShortlistEntry[] }>(prompt, {
      timeoutMs: 8 * 60 * 1000,
    });

    // Trust GitHub for the facts; keep only Claude's judgment fields + AI-policy flag.
    const merged: ShortlistEntry[] = [];
    for (const e of value.shortlist ?? []) {
      const truth = byName.get(e.candidate?.fullName);
      if (!truth) continue; // discard any repo Claude invented
      const health: RepoHealth = {
        ...truth.health,
        forbidsAiContributions: e.candidate?.health?.forbidsAiContributions ?? false,
      };
      const candidate: RepoCandidate = { ...truth, health };
      merged.push({
        candidate,
        score: clampScore(e.score),
        rationale: e.rationale ?? "",
        suggestedEntryPoints: Array.isArray(e.suggestedEntryPoints)
          ? e.suggestedEntryPoints
          : [],
      });
    }
    return sanitize(merged, brief);
  }
}

function clampScore(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v)));
}

/** Offline fixture — lets `gfh research` exercise the full store path without spend. */
export class StubResearchAgent implements ResearchAgent {
  async discoverAndQualify(brief: Brief): Promise<ShortlistEntry[]> {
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
        suggestedEntryPoints: [
          "issues labeled good-first-issue",
          "flaky tests in test/parser",
        ],
      },
    ];
    return sanitize(sample, brief);
  }
}

/** Enforce brief invariants regardless of which agent produced the list. */
function sanitize(entries: ShortlistEntry[], brief: Brief): ShortlistEntry[] {
  const blacklist = new Set(brief.blacklist.map((s) => s.toLowerCase()));
  return entries
    .filter((e) => !blacklist.has(e.candidate.fullName.toLowerCase()))
    .filter((e) => !(brief.excludeIfForbidsAi && e.candidate.health?.forbidsAiContributions))
    .filter((e) => e.candidate.stars >= brief.minStars && e.candidate.stars <= brief.maxStars)
    .sort((a, b) => b.score - a.score)
    .slice(0, brief.maxReposPerRun);
}
