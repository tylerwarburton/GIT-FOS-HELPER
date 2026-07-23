/**
 * Pipeline driver. Owns the state transitions between stages. v1 implements the front of
 * the pipeline (research → persisted, qualified repos) and defines the seams for the
 * depth stages, which land next.
 */

import type { Brief } from "../config/brief.js";
import type { Repo, ShortlistEntry } from "../types.js";
import { Store } from "../store/index.js";
import { ClaudeResearchAgent, StubResearchAgent, type ResearchAgent } from "../research/index.js";

export interface OrchestratorDeps {
  store: Store;
  research: ResearchAgent;
}

export function makeOrchestrator(brief: Brief, opts: { stub?: boolean } = {}) {
  const store = new Store();
  const research: ResearchAgent = opts.stub
    ? new StubResearchAgent()
    : new ClaudeResearchAgent();
  return new Orchestrator({ store, research }, brief);
}

export class Orchestrator {
  constructor(
    private deps: OrchestratorDeps,
    private brief: Brief,
  ) {}

  get store(): Store {
    return this.deps.store;
  }

  /**
   * Discover + qualify via the research agent, then persist. Each shortlist entry becomes
   * a repo row advanced to 'qualified' with its score, rationale, and health signals.
   */
  async runResearch(): Promise<Repo[]> {
    const startedAt = Date.now();
    let shortlist: ShortlistEntry[] = [];
    try {
      shortlist = await this.deps.research.discoverAndQualify(this.brief);
    } catch (err) {
      this.store.logRun({
        stage: "qualify",
        target: "(research)",
        ok: false,
        tokensIn: null,
        tokensOut: null,
        costUsd: null,
        durationMs: Date.now() - startedAt,
        detail: (err as Error).message,
      });
      throw err;
    }

    const persisted: Repo[] = [];
    for (const entry of shortlist) {
      const repo = this.store.upsertCandidate(entry.candidate);
      this.store.recordQualification(
        repo.id,
        entry.score,
        entry.rationale,
        entry.candidate.health ?? {},
      );
      persisted.push(this.store.getRepo(repo.id)!);
    }

    this.store.logRun({
      stage: "qualify",
      target: "(research)",
      ok: true,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      durationMs: Date.now() - startedAt,
      detail: `qualified ${persisted.length} repos`,
    });
    return persisted;
  }

  // --- depth stages (seams for the next build) ----------------------------
  // analyze(repo)   → identify opportunities with objective success criteria
  // generate(opp)   → branch + tightly-scoped diff via `claude -p`
  // validate(opp)   → project tests/lint/build + adversarial self-review
  // submit(opp)     → gh fork/branch/push/PR (after human approval)
  // track()         → poll submissions, record outcomes, feed ranking
}
