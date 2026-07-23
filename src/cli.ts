#!/usr/bin/env node
/**
 * gfh — GIT-FOS-HELPER command line.
 *
 * Commands (v1):
 *   gfh init                     Verify the brief loads and the store initializes.
 *   gfh research [--stub]        Discover + qualify repos and persist the shortlist.
 *   gfh repos [status]           List persisted repos (default: qualified).
 *   gfh status                   Show pipeline counts + total spend.
 *
 * Depth stages (analyze/generate/validate/review/submit/track) are stubbed until the next
 * build; the seams live in the orchestrator.
 */

import { loadBrief } from "./config/brief.js";
import { Store } from "./store/index.js";
import { makeOrchestrator } from "./orchestrator/index.js";
import { startServer } from "./server/index.js";
import type { RepoStatus } from "./types.js";

function usage(): void {
  console.log(`gfh — GIT-FOS-HELPER

Usage:
  gfh serve [port]          Launch the operator web UI (default port 4319)
  gfh init                  Verify brief + store
  gfh research [--stub]     Discover + qualify repos (--stub = offline fixture)
  gfh repos [status]        List repos by status (default: qualified)
  gfh status                Pipeline counts + spend
`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);

  switch (cmd) {
    case "serve": {
      const port = rest[0] ? Number(rest[0]) : 4319;
      loadBrief(); // fail fast if the brief is missing/invalid
      startServer(port);
      // startServer keeps the process alive; do not close.
      return;
    }

    case "init": {
      const brief = loadBrief();
      const store = new Store();
      console.log("✓ brief loaded");
      console.log(`  languages: ${brief.targetLanguages.join(", ") || "(any)"}`);
      console.log(`  contribution types: ${brief.contributionTypesEnabled.join(", ")}`);
      console.log(`  max repos/run: ${brief.maxReposPerRun}`);
      console.log("✓ store initialized");
      store.close();
      break;
    }

    case "research": {
      const stub = rest.includes("--stub");
      const brief = loadBrief();
      const orch = makeOrchestrator(brief, { stub });
      console.log(stub ? "Running research (STUB, offline)…" : "Running research…");
      const repos = await orch.runResearch();
      console.log(`\n✓ ${repos.length} repos qualified:\n`);
      for (const r of repos) {
        console.log(`  [${r.qualifyScore ?? "?"}] ${r.fullName} (${r.stars}★, ${r.primaryLanguage ?? "?"})`);
        if (r.qualifyRationale) console.log(`        ${r.qualifyRationale}`);
      }
      orch.store.close();
      break;
    }

    case "repos": {
      const status = (rest[0] as RepoStatus) ?? "qualified";
      const store = new Store();
      const repos = store.listReposByStatus(status);
      if (repos.length === 0) {
        console.log(`(no repos with status "${status}")`);
      } else {
        for (const r of repos) {
          console.log(`[${r.qualifyScore ?? "?"}] ${r.fullName} — ${r.status} (${r.stars}★)`);
        }
      }
      store.close();
      break;
    }

    case "status": {
      const store = new Store();
      const statuses: RepoStatus[] = ["discovered", "qualified", "active", "paused", "blacklisted"];
      console.log("Repos:");
      for (const s of statuses) {
        const n = store.listReposByStatus(s).length;
        if (n) console.log(`  ${s}: ${n}`);
      }
      console.log(`\nTotal spend: $${store.totalCostUsd().toFixed(4)}`);
      store.close();
      break;
    }

    case undefined:
    case "-h":
    case "--help":
      usage();
      break;

    default:
      console.error(`Unknown command: ${cmd}\n`);
      usage();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exitCode = 1;
});
