/** Prompt construction for the qualify step of the research stage. */

import type { Brief } from "../config/brief.js";
import type { DiscoveredCandidate } from "../github/index.js";

/**
 * Build the qualify prompt. Discovery already pulled real repos + health signals from the
 * GitHub API; Claude's job here is judgment — score suitability, write a rationale, flag
 * anti-AI policy from the CONTRIBUTING excerpt, and suggest concrete entry points.
 *
 * Claude must only rank repos from the provided list; it cannot introduce new ones.
 */
export function buildQualifyPrompt(brief: Brief, candidates: DiscoveredCandidate[]): string {
  const facts = candidates.map((c) => ({
    fullName: c.candidate.fullName,
    url: c.candidate.url,
    stars: c.candidate.stars,
    primaryLanguage: c.candidate.primaryLanguage,
    health: c.candidate.health,
    contributingExcerpt: c.contributingExcerpt ?? null,
  }));

  return `You are a research agent qualifying open-source GitHub repositories as targets for
a well-crafted external contribution. The candidates below were pulled from the GitHub API.
Rank them; do NOT invent repositories that are not in this list.

# Brief
- Preferred languages: ${brief.targetLanguages.join(", ") || "any"}
- Preferred domains: ${brief.targetDomains.join(", ") || "any"}
- Contribution types we will attempt: ${brief.contributionTypesEnabled.join(", ")}
- Exclude repos whose policy forbids AI-generated contributions: ${brief.excludeIfForbidsAi}
- Return at most ${brief.maxReposPerRun} repositories, best-first.

# How to judge (do not just count stars)
Prefer repos that clearly welcome outside help and can objectively validate a change:
- clear CONTRIBUTING guidance and a PR template,
- CI present (a contribution can be proven correct),
- active (recent pushes), with a real backlog of addressable issues,
- domain relevance to the brief.
Penalize or drop repos that:
- in their CONTRIBUTING excerpt state or imply they do NOT accept AI-generated / automated
  contributions (set forbidsAiContributions=true and score them low),
- look abandoned or single-maintainer-hostile,
- are documentation-only mirrors, awesome-lists, or course/book repos where code
  contributions do not apply.

# Candidates
${JSON.stringify(facts, null, 2)}

# Output contract
Respond with ONLY a JSON object in exactly this shape (no prose, no markdown fences):
{
  "shortlist": [
    {
      "candidate": {
        "fullName": "owner/name",
        "url": "https://github.com/owner/name",
        "stars": 1234,
        "primaryLanguage": "TypeScript",
        "health": { "forbidsAiContributions": false }
      },
      "score": 0,
      "rationale": "2-3 sentences on why this is a good, welcoming target",
      "suggestedEntryPoints": ["concrete issue areas / subsystems worth investigating"]
    }
  ]
}
Use the exact fullName from the candidate list. "score" is 0-100 overall suitability.
Carry forward each repo's health object, adding your forbidsAiContributions judgment.`;
}
