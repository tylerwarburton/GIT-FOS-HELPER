/**
 * Local web server — the operator UI's backend.
 *
 * A tiny zero-dependency HTTP router over node:http. Serves a single-page dashboard and a
 * small JSON API over the store + orchestrator. Research runs as a background job so the
 * UI can poll progress rather than blocking on a multi-minute Claude call.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadBrief } from "../config/brief.js";
import { Store } from "../store/index.js";
import { makeOrchestrator } from "../orchestrator/index.js";
import type { RepoStatus } from "../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Read the SPA from source so it works under both `tsx` (dev) and compiled `dist` runs,
// without a separate asset-copy build step. __dirname is src/server or dist/server; both
// are two levels below the repo root.
const REPO_ROOT = resolve(__dirname, "..", "..");
const INDEX_HTML = resolve(REPO_ROOT, "src", "server", "public", "index.html");

/** In-memory state of the current/last research run, surfaced to the UI. */
interface JobState {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  mode: "live" | "stub" | null;
  message: string;
  error: string | null;
  lastCount: number;
}

const job: JobState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  mode: null,
  message: "idle",
  error: null,
  lastCount: 0,
};

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function startResearch(stub: boolean): void {
  if (job.running) return;
  job.running = true;
  job.startedAt = new Date().toISOString();
  job.finishedAt = null;
  job.mode = stub ? "stub" : "live";
  job.error = null;
  job.message = stub ? "running research (stub)…" : "discovering + qualifying repos…";

  // Fire and forget; the UI polls /api/job.
  void (async () => {
    try {
      const brief = loadBrief();
      const orch = makeOrchestrator(brief, { stub });
      const repos = await orch.runResearch();
      orch.store.close();
      job.lastCount = repos.length;
      job.message = `qualified ${repos.length} repos`;
    } catch (err) {
      job.error = (err as Error).message;
      job.message = "failed";
    } finally {
      job.running = false;
      job.finishedAt = new Date().toISOString();
    }
  })();
}

function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const { pathname } = url;

  if (pathname === "/api/status" && req.method === "GET") {
    const store = new Store();
    const statuses: RepoStatus[] = [
      "discovered",
      "qualified",
      "active",
      "paused",
      "blacklisted",
    ];
    const counts: Record<string, number> = {};
    for (const s of statuses) counts[s] = store.listReposByStatus(s).length;
    const spend = store.totalCostUsd();
    store.close();
    json(res, 200, { counts, spendUsd: spend, job });
    return true;
  }

  if (pathname === "/api/repos" && req.method === "GET") {
    const status = (url.searchParams.get("status") as RepoStatus) ?? "qualified";
    const store = new Store();
    const repos = store.listReposByStatus(status);
    store.close();
    json(res, 200, { repos });
    return true;
  }

  if (pathname === "/api/job" && req.method === "GET") {
    json(res, 200, job);
    return true;
  }

  if (pathname === "/api/research" && req.method === "POST") {
    const stub = url.searchParams.get("stub") === "1";
    if (job.running) {
      json(res, 409, { error: "a research run is already in progress" });
      return true;
    }
    startResearch(stub);
    json(res, 202, { started: true, mode: job.mode });
    return true;
  }

  return false;
}

export function startServer(port = 4319): void {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);

    if (url.pathname.startsWith("/api/")) {
      try {
        if (!handleApi(req, res, url)) json(res, 404, { error: "not found" });
      } catch (err) {
        json(res, 500, { error: (err as Error).message });
      }
      return;
    }

    // Everything else serves the SPA.
    try {
      const html = readFileSync(INDEX_HTML);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    } catch {
      res.writeHead(500);
      res.end("UI not built");
    }
  });

  server.listen(port, () => {
    console.log(`gfh UI → http://localhost:${port}`);
  });
}
