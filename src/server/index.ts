/**
 * Local web server — the operator UI's backend.
 *
 * A tiny zero-dependency HTTP router over node:http. Two waves of change have landed here.
 *
 * WHEN THE JOB SPINE LANDED:
 *  - JOB STATE LEFT THIS FILE. It used to be a module-level mutable object, which is why a
 *    restart reported "idle" while an orphaned `claude.exe` kept spending, why the CLI could not
 *    see a server-started job, and why `if (job.running) return` capped the whole console at one
 *    job. It now lives in the `jobs` table behind `JobRegistry`, so the browser and the terminal
 *    read the same rows.
 *  - THE 409 MUTEX IS GONE. A second start queues. Jobs on different repos run concurrently;
 *    jobs sharing a `resource_key` serialize.
 *  - ONE STORE, NOT ONE PER REQUEST. SSE (`GET /api/events`) replaces the poll entirely; the
 *    polling endpoints stay as a fallback because a buffering proxy can break a stream.
 *  - STUB IS THE DEFAULT. `?stub=` absent now means stub.
 *
 * WHEN THE LOCAL REVIEW SURFACE LANDED (this pass) — the goal is "see the AI's proposed change
 * against your LOCAL git and approve it by hand", and none of it was reachable over HTTP:
 *  - `/api/opportunities/:id` returns the whole review payload: the row, its repo, the human
 *    gate state, the local-git handles, the runs that paid for it and any submissions.
 *  - `/api/opportunities/:id/diff` serves the unified patch generate wrote to `data/diffs/`.
 *  - `/api/opportunities/:id/local` returns worktree, branch, `base..head`, a dirty flag and a
 *    ready-made `git -C "<wt>" diff <range>` string.
 *  - `POST /api/open-local` spawns the operator's editor SERVER-SIDE, because a browser will not
 *    navigate `file://` from an `http://` origin — a naive anchor silently does nothing.
 *  - THE ELECTION GATE IS NOW A FIRST-CLASS SURFACE. Elect / dismiss / approve-repo /
 *    unapprove-repo, plus a bulk elect, plus `POST /api/generate` which REFUSES with the
 *    machine-readable list of missing gates instead of enqueueing work that would be refused
 *    downstream after the operator already clicked. The gate exists because the operator does
 *    not want tokens spent producing a PR they never intended to submit, so the console's job is
 *    to make choosing fast and to make a blocked action visibly blocked BEFORE the click.
 *  - `--force` HAS NO HTTP PATH AND MUST NEVER GET ONE. A remotely-triggerable bypass is not a
 *    gate. `enqueueGenerate` is called here without the flag, deliberately.
 *
 * Everything the previous UI called still works, including the legacy `job` object on
 * `/api/status` and `GET /api/job`, which are derived views over the newest job row.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, extname, resolve } from "node:path";
import { loadBrief, type Brief } from "../config/brief.js";
import { Store } from "../store/index.js";
import {
  enqueueAnalyze,
  enqueueDeepVerify,
  enqueueGenerate,
  enqueueValidate,
  enqueueResearch,
  enqueueScan,
  getRegistry,
  legacyTargetFor,
  readJobLog,
  type JobRegistry,
} from "../jobs/index.js";
import {
  formatSubmitSheet,
  hasOpenPrHeadroom,
  makeOrchestrator,
  missingGates,
  previewSubmit,
  type MissingGate,
  type Orchestrator,
} from "../orchestrator/index.js";
import { PROFILES } from "../claude/index.js";
import { previewResearch } from "../research/index.js";
import type { DiscoveredCandidate } from "../github/discover.js";
import { handleSse } from "./events.js";
import {
  isUnder,
  localPayloadFor,
  openInEditor,
  readDiffArtifact,
  resolveEditorCommand,
  type LocalReviewPayload,
} from "./local.js";
import {
  budgetView,
  discoverView,
  repoDetail,
  repoRows,
  spendView,
  type BudgetView,
} from "./views.js";
import type {
  Job,
  JobKind,
  JobState,
  Opportunity,
  Repo,
  RepoStatus,
  RunMode,
} from "../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
/**
 * Where the SPA is read from.
 *
 * `dist/server/public` when it exists (the build copies it there), otherwise the source tree.
 * The fallback used to be the ONLY path, which made a "built" `dist/` silently depend on the
 * source tree still sitting next to it — a packaging bug that a green `npm run build` hid.
 * Preferring the co-located copy makes a dist run self-contained; keeping the fallback keeps
 * `npm run gfh` (tsx, no build) working unchanged.
 */
const PUBLIC_DIR = existsSync(resolve(__dirname, "public"))
  ? resolve(__dirname, "public")
  : resolve(REPO_ROOT, "src", "server", "public");
const INDEX_HTML = resolve(PUBLIC_DIR, "index.html");

/** Content types for the handful of static assets the console ships. */
// `.html` is deliberately ABSENT: index.html is the only HTML asset and it must always travel
// through injectToken(), so it is never eligible for the raw static path.
const STATIC_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

/** Largest JSON request body we will buffer. The bodies here are tiny id lists and notes. */
const MAX_BODY_BYTES = 256 * 1024;

/**
 * A per-boot secret required on every state-changing request.
 *
 * WHY THIS EXISTS, concretely. Every human gate in this system — "a person elected this
 * opportunity", "a person approved this repo for work" — is settable over HTTP, and the console
 * had no authentication, no CSRF defence, and bound every network interface. A page the operator
 * merely visited could POST `/api/repos/1/approve`, `/api/opportunities/42/elect`, then
 * `/api/generate?opportunity=42&mode=live` and spend real money on work no human chose; this was
 * demonstrated end to end with three ordinary cross-site form posts. `POST /api/open-local`
 * additionally spawns a local process. The gate CODE was correct throughout — the property "a
 * HUMAN did this" simply was not enforced, because nothing established that the request came from
 * the operator.
 *
 * Three independent layers, because each covers a case the others do not:
 *
 *  1. BIND LOOPBACK BY DEFAULT (`startServer`). Removes the whole LAN from the attack surface.
 *  2. REJECT CROSS-SITE. `Sec-Fetch-Site` is set by the browser and cannot be forged by page
 *     script; anything but same-origin/none is refused on a mutating method. This alone kills the
 *     drive-by form post, which is the realistic attack against a loopback-bound server.
 *  3. REQUIRE `x-gfh-token`. A custom header forces a CORS preflight that no cross-site form can
 *     satisfy, and covers non-browser callers where `Sec-Fetch-Site` is simply absent.
 *
 * The token is minted per boot and injected into the served HTML, so the console picks it up with
 * no configuration and it never lands on disk. CLI callers do not go through HTTP at all.
 */
const SESSION_TOKEN = randomUUID();

/** Methods that may change state, and therefore require the operator checks above. */
function isMutating(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

/**
 * The host a request claims to originate from, taken from `Origin` and falling back to `Referer`.
 *
 * @returns the `host` (with port) the caller declared, or null when it declared neither or sent
 *          something unparseable — an unparseable value is treated as absent rather than as a
 *          refusal, because the token check below is the binding defence either way.
 */
function originHost(req: IncomingMessage): string | null {
  const raw = req.headers.origin ?? req.headers.referer;
  if (typeof raw !== "string" || raw === "" || raw === "null") return null;
  try {
    return new URL(raw).host;
  } catch {
    return null;
  }
}

/**
 * Refuse a mutating request that did not come from the operator's own console.
 *
 * @returns null when the request is allowed, or the reason it was refused.
 */
export function operatorCheck(req: IncomingMessage): string | null {
  if (!isMutating(req.method ?? "GET")) return null;

  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") {
    return `cross-site request refused (Sec-Fetch-Site: ${site})`;
  }

  // `Sec-Fetch-Site` alone did not make layer 2 independent: any UA that omits it — and every
  // non-browser client — got no cross-site check at all, so a request carrying
  // `Origin: https://evil.example` was accepted outright. Origin/Referer are also browser-set and
  // unforgeable from page script. ABSENT stays allowed, deliberately: the CLI and curl probes
  // send neither, and requiring them would break the terminal to harden the browser.
  const declared = originHost(req);
  if (declared !== null && declared !== req.headers.host) {
    return `cross-site request refused (Origin/Referer ${declared} is not ${req.headers.host})`;
  }

  const token = req.headers["x-gfh-token"];
  if (token !== SESSION_TOKEN) {
    return (
      "missing or stale x-gfh-token. The console injects it at page load, so a reload usually " +
      "fixes it after a server restart."
    );
  }
  return null;
}

/**
 * The shape the existing SPA expects on `/api/status.job` and `/api/job`.
 *
 * Derived from the newest job row rather than stored, so the durable model owes the old console
 * nothing. When the UI is rebuilt this view simply stops being called.
 */
interface LegacyJobView {
  running: boolean;
  kind: JobKind | null;
  target: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  mode: RunMode | null;
  message: string;
  error: string | null;
  lastCount: number;
  // --- additions the old shape had no room for -----------------------------
  id: number | null;
  state: JobState | null;
  phase: string | null;
  progressDone: number;
  progressTotal: number | null;
  costUsd: number;
  queued: number;
  runningCount: number;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function text(res: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/** Parse a required positive-integer `?repo=<id>`; null if absent or not a plain integer. */
function parseRepoId(url: URL): number | null {
  const raw = url.searchParams.get("repo");
  if (raw == null || !/^\d+$/.test(raw)) return null;
  return Number(raw);
}

/**
 * Resolve the run mode for a request. **Stub is the default.**
 *
 * `?mode=live` or the legacy `?stub=0` are the only ways to spend money, and both are explicit.
 * An unparameterised POST can no longer start a live run by accident.
 */
export function parseMode(url: URL): RunMode {
  const mode = url.searchParams.get("mode");
  if (mode === "live") return "live";
  if (mode === "stub") return "stub";
  const stub = url.searchParams.get("stub");
  if (stub === "0" || stub === "false") return "live";
  return "stub";
}

/**
 * Buffer and parse a JSON request body, tolerantly.
 *
 * Returns `{}` for an empty, oversized or malformed body rather than throwing: every route that
 * takes a body also accepts the same values as query parameters, so a body is an enhancement and
 * never the only way to say something.
 */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.byteLength;
      if (size > MAX_BODY_BYTES) return {};
      chunks.push(buf);
    }
  } catch {
    return {};
  }
  if (chunks.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Read one string from the body, then the query string, then fall back. */
function pickString(
  body: Record<string, unknown>,
  url: URL,
  key: string,
  fallback: string | null = null,
): string | null {
  const fromBody = body[key];
  if (typeof fromBody === "string" && fromBody.trim()) return fromBody.trim();
  const fromQuery = url.searchParams.get(key);
  if (fromQuery && fromQuery.trim()) return fromQuery.trim();
  return fallback;
}

/** Read one positive integer from the body, then the query string; null when absent or invalid. */
function pickPositiveInt(
  body: Record<string, unknown>,
  url: URL,
  key: string,
): number | null {
  const raw = body[key] ?? url.searchParams.get(key);
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Flatten one discovered candidate for the dry-run panel.
 *
 * The AI-policy verdict ships as a verdict plus at most one matching sentence — never the whole
 * CONTRIBUTING file. That is a cost decision upstream (excerpts were 69% of the paid prompt) and a
 * safety one here: a third party's prose rendered verbatim in the operator's console is an
 * unguarded injection surface, and `textContent` on the browser side is the other half of the fix.
 */
function describeCandidate(c: DiscoveredCandidate): Record<string, unknown> {
  return {
    fullName: c.candidate.fullName,
    url: c.candidate.url,
    stars: c.candidate.stars,
    primaryLanguage: c.candidate.primaryLanguage,
    health: c.candidate.health ?? {},
    aiPolicy: c.aiPolicy.verdict,
    aiPolicyQuote: c.aiPolicy.quote,
    rejection: c.rejection,
    fromCache: c.fromCache,
    band: c.band,
  };
}

/** Read a list of positive integer ids from `{ ids: [] }` or `?ids=1,2,3`. */
function pickIds(body: Record<string, unknown>, url: URL): number[] {
  const out: number[] = [];
  const push = (v: unknown): void => {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  };
  if (Array.isArray(body.ids)) for (const v of body.ids) push(v);
  const raw = url.searchParams.get("ids");
  if (raw) for (const part of raw.split(",")) push(part.trim());
  return out;
}

/** `{ repoIds: [] }`, the name the batch-scan payload uses in PLAN §9. */
function pickRepoIds(body: Record<string, unknown>): number[] {
  const out: number[] = [];
  if (Array.isArray(body.repoIds)) {
    for (const v of body.repoIds) {
      const n = Number(v);
      if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

/** Collapse the job table into the single-job view the current console renders. */
function legacyJobView(store: Store): LegacyJobView {
  const running = store.listJobs({ state: "running", limit: 1 });
  const queued = store.listJobs({ state: "queued", limit: 100 });
  const newest = running[0] ?? store.listJobs({ limit: 1 })[0] ?? null;
  const base: LegacyJobView = {
    running: running.length > 0,
    kind: null,
    target: null,
    startedAt: null,
    finishedAt: null,
    mode: null,
    message: queued.length > 0 ? `${queued.length} queued` : "idle",
    error: null,
    lastCount: 0,
    id: null,
    state: null,
    phase: null,
    progressDone: 0,
    progressTotal: null,
    costUsd: 0,
    queued: queued.length,
    runningCount: running.length,
  };
  if (!newest) return base;
  return {
    ...base,
    kind: newest.kind,
    target: legacyTargetFor(newest),
    startedAt: newest.startedAt,
    finishedAt: newest.finishedAt,
    mode: newest.mode,
    message: newest.message || base.message,
    error: newest.error,
    lastCount: Number((newest.result?.count as number | undefined) ?? 0),
    id: newest.id,
    state: newest.state,
    phase: newest.phase,
    progressDone: newest.progressDone,
    progressTotal: newest.progressTotal,
    costUsd: newest.costUsd,
  };
}

/** Everything a freshly-connected SSE client needs before the first real event arrives. */
function helloSnapshot(store: Store): { jobs: Job[]; job: LegacyJobView } {
  return { jobs: store.listJobs({ limit: 25 }), job: legacyJobView(store) };
}

/**
 * Per-tier spend ceilings, and the remaining global headroom.
 *
 * The console puts these in button labels — "Elect — up to $1.50" — because the elect click IS
 * the moment the operator decides to spend, and a ceiling discovered after the fact is not a
 * decision aid. Falls back to the raw profile ceilings when the brief will not load, so a broken
 * config degrades the number rather than the page.
 */
function budgets(store: Store): BudgetView {
  return budgetView(store, tryBrief());
}

/**
 * The operator's brief, or null.
 *
 * Read-only routes must degrade rather than 500 when `config/brief.json` is missing or fails
 * validation: a broken cap belongs on screen as an absent cap, not as a blank console.
 */
function tryBrief(): Brief | null {
  try {
    return loadBrief();
  } catch {
    return null;
  }
}

/**
 * An orchestrator for the FREE gate operations only (elect, dismiss, approve, unapprove).
 *
 * Built per request on the registry's existing store connection, and in stub mode because none
 * of these methods calls a model — the mode only selects which agent objects get constructed.
 * Going through the orchestrator rather than poking the store directly is what keeps the gate
 * semantics (legal transitions, "you may not approve a blacklisted repo") in exactly one place.
 */
function gateOrchestrator(store: Store): Orchestrator {
  return makeOrchestrator(loadBrief(), { store, stub: true });
}

/** `/api/<prefix>/:id[/suffix]` → `{ id, suffix }`, or null when the path does not match. */
function matchIdRoute(pathname: string, prefix: string): { id: number; suffix: string } | null {
  const re = new RegExp(`^/api/${prefix}/(\\d+)(?:/([a-z-]+))?$`);
  const m = re.exec(pathname);
  if (!m) return null;
  return { id: Number(m[1]), suffix: m[2] ?? "" };
}

// ---------------------------------------------------------------------------
// The review payload
// ---------------------------------------------------------------------------

/** The human-gate state for one opportunity, as the console needs to render it. */
interface GateView {
  /** Stable slugs, so the UI never parses prose to decide which button to show. */
  missing: MissingGate[];
  passes: boolean;
  /** The `--max-budget-usd` ceiling a generate on this opportunity would be given. */
  generateCeilingUsd: number;
  /** A live lease means another generate holds this opportunity right now. */
  leaseHeld: boolean;
  openSubmissions: number;
  /** `null` = unlimited, `0` = submissions disabled. See Brief.maxOpenPrsPerRepo. */
  maxOpenPrsPerRepo: number | null;
  /** One sentence naming the first blocker, for the disabled button's tooltip. */
  blockedReason: string | null;
  /**
   * True when generate has already produced (or paid for) something on this opportunity.
   *
   * Re-spending is a NEW decision, and `Orchestrator.generate` throws
   * `RegenerateNotAuthorisedError` unless the CLI passed `--regenerate`. The console had no way to
   * express that, so its "Re-generate" button posted a job that was certain to be refused and left
   * a red row in the history for a mistake the UI could have named before the click — exactly what
   * `startGenerate` exists to prevent. Surfaced as its own field rather than folded into
   * `blockedReason` because the FIRST generate is still allowed: `passes` must stay true.
   */
  regenerateBlocked: boolean;
  /** What to put on the Re-generate button's tooltip when `regenerateBlocked`. */
  regenerateReason: string | null;
}

const GATE_TOOLTIP: Record<MissingGate, string> = {
  "repo-blacklisted": "repo is blacklisted — it will never be sent to a model again",
  "repo-not-approved": "repo not approved for work",
  "opportunity-dismissed": "opportunity was dismissed",
  "opportunity-not-elected": "opportunity not elected",
};

/**
 * The full verdict on whether generate may run right now.
 *
 * `passes` is `blockedReason == null`, i.e. it accounts for the lease and the open-PR limit as
 * well as the election gates. It used to report only the election half while computing the other
 * two and discarding them, so the console rendered an enabled "Generate — spends up to $1.50"
 * button for an action `Orchestrator.generate` was certain to refuse, and `startGenerate` — whose
 * stated purpose is to avoid exactly that — enqueued the job anyway. `missing` stays
 * election-only, because it is what drives the per-gate buttons.
 */
function gateViewFor(store: Store, opp: Opportunity, repo: Repo): GateView {
  const missing = missingGates(opp, repo);
  let maxOpenPrsPerRepo: number | null = 1;
  try {
    maxOpenPrsPerRepo = loadBrief().maxOpenPrsPerRepo;
  } catch {
    /* default of 1 is the brief's own default */
  }
  const openSubmissions = store.countOpenSubmissionsForRepo(repo.id);
  const leaseHeld = opp.leaseUntil != null && Date.parse(opp.leaseUntil) > Date.now();
  // Mirrors the check in Orchestrator.generate exactly: "already generated" means it PRODUCED
  // something or COST something. A run that failed for free must not consume the election.
  const paidPriorGenerates = store
    .listRuns({ opportunityId: opp.id, tier: "generate", limit: 50 })
    .filter((r) => (r.costUsd ?? 0) > 0).length;
  const regenerateBlocked = opp.headSha != null || paidPriorGenerates > 0;
  let blockedReason: string | null = missing.length ? GATE_TOOLTIP[missing[0]!] : null;
  if (!blockedReason && leaseHeld) blockedReason = "a generate run already holds this opportunity";
  if (!blockedReason && !hasOpenPrHeadroom(openSubmissions, maxOpenPrsPerRepo)) {
    blockedReason =
      maxOpenPrsPerRepo === 0
        ? "submissions are disabled by the brief (maxOpenPrsPerRepo: 0)"
        : `${repo.fullName} already has ${openSubmissions} open submission(s) (limit ${maxOpenPrsPerRepo})`;
  }
  return {
    missing,
    passes: blockedReason == null,
    generateCeilingUsd: budgets(store).ceilings.generate ?? PROFILES.generate.maxBudgetUsd,
    leaseHeld,
    openSubmissions,
    maxOpenPrsPerRepo,
    blockedReason,
    regenerateBlocked,
    regenerateReason: regenerateBlocked
      ? `already generated${paidPriorGenerates > 0 ? ` (${paidPriorGenerates} paid run(s))` : ""} — ` +
        `re-spending is a new decision: gfh generate ${opp.id} --regenerate`
      : null,
  };
}

/** Everything `#/opportunity/:id` renders, in one round trip. */
interface OpportunityDetail {
  opportunity: Opportunity;
  repo: Repo;
  gate: GateView;
  local: LocalReviewPayload;
  runs: ReturnType<Store["listRuns"]>;
  submissions: ReturnType<Store["listSubmissionsByOpportunity"]>;
  jobs: Job[];
}

async function opportunityDetail(store: Store, opp: Opportunity, repo: Repo): Promise<OpportunityDetail> {
  return {
    opportunity: opp,
    repo,
    gate: gateViewFor(store, opp, repo),
    local: await localPayloadFor(opp, repo),
    runs: store.listRuns({ opportunityId: opp.id, limit: 50 }),
    submissions: store.listSubmissionsByOpportunity(opp.id),
    jobs: store.listJobs({ limit: 200 }).filter((j) => j.opportunityId === opp.id),
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  registry: JobRegistry,
): Promise<boolean> {
  const { pathname } = url;
  const store = registry.store;
  const method = req.method ?? "GET";

  // Before ANY route: every mutating request must prove it came from the operator's console.
  // Placed here rather than per-route so a new endpoint cannot be added without the check.
  const refusal = operatorCheck(req);
  if (refusal) {
    json(res, 403, { error: refusal });
    return true;
  }

  // --- streaming ------------------------------------------------------------

  if (pathname === "/api/events" && method === "GET") {
    handleSse(req, res, registry.bus, helloSnapshot(store));
    return true;
  }

  // --- read models ----------------------------------------------------------

  if (pathname === "/api/status" && method === "GET") {
    const statuses: RepoStatus[] = ["discovered", "qualified", "active", "paused", "blacklisted"];
    const counts: Record<string, number> = {};
    for (const s of statuses) counts[s] = store.listReposByStatus(s).length;
    // The RESOLVED caps, matching what BudgetEngine actually enforces: `budgets.totalUsd` wins over
    // the legacy top-level key. Reading only the legacy key would show a cap the engine is not using.
    const budget = budgets(store);
    const brief = tryBrief();
    json(res, 200, {
      counts,
      spendUsd: budget.spentUsd,
      spendCapUsd: budget.totalCapUsd,
      todayUsd: budget.todayUsd,
      dailyCapUsd: budget.dailyCapUsd,
      ceilings: budget.ceilings,
      remainingUsd: budget.remainingUsd,
      editorConfigured: resolveEditorCommand() != null,
      briefLoaded: brief != null,
      modelEngine: brief?.modelEngine ?? "claude",
      job: legacyJobView(store),
    });
    return true;
  }

  /**
   * The repo table. `?status=all` is what `#/repos` actually asks for — the old default of one
   * status at a time is why an analyzed score-95 repo could render below an unanalyzed score-51:
   * two separate responses were concatenated and never re-sorted.
   */
  if (pathname === "/api/repos" && method === "GET") {
    const wanted = url.searchParams.get("status") ?? "qualified";
    const statuses: RepoStatus[] =
      wanted === "all"
        ? ["discovered", "qualified", "active", "paused", "blacklisted"]
        : [wanted as RepoStatus];
    const seen = new Set<number>();
    const repos: Repo[] = [];
    for (const status of statuses) {
      for (const repo of store.listReposByStatus(status)) {
        if (seen.has(repo.id)) continue;
        seen.add(repo.id);
        repos.push(repo);
      }
    }
    json(res, 200, { repos: repoRows(store, repos) });
    return true;
  }

  // --- discovery (breadth) --------------------------------------------------

  if (pathname === "/api/discover" && method === "GET") {
    const brief = tryBrief();
    if (!brief) {
      json(res, 409, { error: "config/brief.json is missing or invalid — run `gfh init`" });
      return true;
    }
    json(res, 200, discoverView(store, brief));
    return true;
  }

  /**
   * The dry run. **Spends ZERO Claude tokens** — it runs the free Tier-0 half (GitHub search,
   * enrichment, the AI-policy prescan), builds the exact prompt that a real run would send, and
   * returns its size and estimated cost instead of sending it. Band cursors are deliberately NOT
   * advanced, so previewing cannot silently skip a page for the run that follows.
   *
   * It is a POST because it is slow and does real (read-only) network work, and because it writes
   * the enriched candidates into `candidate_cache` — which is a gift, not a side effect: the real
   * run that follows reuses them for zero `gh` calls.
   */
  if (pathname === "/api/discover/preview" && method === "POST") {
    const brief = tryBrief();
    if (!brief) {
      json(res, 409, { error: "config/brief.json is missing or invalid — run `gfh init`" });
      return true;
    }
    const body = await readJsonBody(req);
    const poolSize = pickPositiveInt(body, url, "poolSize");
    try {
      const preview = await previewResearch(brief, {
        discovery: poolSize ? { poolSize } : undefined,
      });
      json(res, 200, {
        promptChars: preview.promptChars,
        approxInputTokens: preview.approxInputTokens,
        estimatedCostUsd: preview.estimatedCostUsd,
        model: preview.model,
        shortlistSize: preview.shortlistSize,
        stats: preview.sweep.stats,
        warnings: preview.sweep.warnings,
        candidates: preview.sweep.candidates.map(describeCandidate),
        rejected: preview.sweep.rejected.map(describeCandidate),
      });
    } catch (err) {
      // A throttled or unauthenticated sweep must never read as "there is nothing out there".
      json(res, 502, { error: `discovery failed: ${(err as Error).message}` });
    }
    return true;
  }

  if (pathname === "/api/spend" && method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? 250);
    json(res, 200, spendView(store, tryBrief(), Number.isFinite(limit) ? Math.min(1000, Math.max(1, limit)) : 250));
    return true;
  }

  if (pathname === "/api/opportunities" && method === "GET") {
    const repoId = parseRepoId(url);
    if (repoId == null) {
      json(res, 400, { error: "missing or invalid ?repo=<id>" });
      return true;
    }
    json(res, 200, { opportunities: store.listOpportunitiesByRepo(repoId) });
    return true;
  }

  // --- the election gate ----------------------------------------------------
  //
  // Free, instant, reversible, and the primary surface of the whole tool: the operator picks
  // what gets worked on, and nothing expensive happens without a click here first.

  if (pathname === "/api/opportunities/elect" && method === "POST") {
    const body = await readJsonBody(req);
    const ids = pickIds(body, url);
    if (ids.length === 0) {
      json(res, 400, { error: "no ids: send { ids: [1,2,3] } or ?ids=1,2,3" });
      return true;
    }
    const by = pickString(body, url, "by");
    const orch = gateOrchestrator(store);
    const elected: Opportunity[] = [];
    const errors: { id: number; error: string }[] = [];
    for (const id of ids) {
      try {
        elected.push(orch.electOpportunity(id, by));
      } catch (err) {
        errors.push({ id, error: (err as Error).message });
      }
    }
    json(res, errors.length && !elected.length ? 409 : 200, { elected, errors });
    return true;
  }

  const oppRoute = matchIdRoute(pathname, "opportunities");
  if (oppRoute) {
    const opp = store.getOpportunity(oppRoute.id);
    if (!opp) {
      json(res, 404, { error: `no opportunity with id ${oppRoute.id}` });
      return true;
    }
    const repo = store.getRepo(opp.repoId);
    if (!repo) {
      json(res, 500, { error: `opportunity #${opp.id} references missing repo ${opp.repoId}` });
      return true;
    }

    if (oppRoute.suffix === "" && method === "GET") {
      json(res, 200, await opportunityDetail(store, opp, repo));
      return true;
    }

    // The unified patch, served as text so `curl`/`git apply` work on it directly.
    if (oppRoute.suffix === "diff" && method === "GET") {
      const artifact = readDiffArtifact(opp);
      if (!artifact) {
        text(res, 404, `no diff artifact for opportunity #${opp.id} — has it been generated yet?`);
        return true;
      }
      res.setHeader("x-gfh-diff-bytes", String(artifact.bytes));
      res.setHeader("x-gfh-diff-truncated", String(artifact.truncated));
      text(res, 200, artifact.text, "text/plain; charset=utf-8");
      return true;
    }

    if (oppRoute.suffix === "local" && method === "GET") {
      json(res, 200, await localPayloadFor(opp, repo));
      return true;
    }

    if (oppRoute.suffix === "elect" && method === "POST") {
      const body = await readJsonBody(req);
      const by = pickString(body, url, "by");
      json(res, 200, { opportunity: gateOrchestrator(store).electOpportunity(opp.id, by) });
      return true;
    }

    if (oppRoute.suffix === "dismiss" && method === "POST") {
      const body = await readJsonBody(req);
      const reason = pickString(body, url, "reason", "dismissed by the operator")!;
      const by = pickString(body, url, "by");
      json(res, 200, { opportunity: gateOrchestrator(store).dismissOpportunity(opp.id, reason, by) });
      return true;
    }

    if (oppRoute.suffix === "generate" && method === "POST") {
      return startGenerate(res, url, registry, opp, repo);
    }

    if (oppRoute.suffix === "validate" && method === "POST") {
      if (!opp.headSha || !opp.worktreePath) {
        json(res, 409, { error: `opportunity #${opp.id} has no generated artifact to validate` });
        return true;
      }
      if (!["generated", "validated"].includes(opp.status)) {
        json(res, 409, { error: `opportunity #${opp.id} is ${opp.status}, not ready for validation` });
        return true;
      }
      const mode = parseMode(url);
      const job = enqueueValidate(
        registry,
        { id: opp.id, title: opp.title, repoId: opp.repoId },
        mode,
      );
      json(res, 202, { started: true, jobId: job.id, opportunity: opp.id, mode, job });
      return true;
    }

    // --- GATE 2: this exact diff may be pushed ------------------------------
    //
    // A DIFFERENT gate from elect/approve-for-work, and deliberately named differently over HTTP
    // too (`/opportunities/:id/approve-diff` vs `/repos/:id/approve-for-work`), because the two
    // differing only by collection segment is exactly the conflation the design forbids.
    //
    // Everything below is free, local and reversible. SUBMIT IS NOT EXPOSED HERE: it is the one
    // irreversible action in the system and the only one that writes to the network, so it stays
    // a deliberate command-line act. Neither is `--force` or `--allow-synthetic-author`.
    if (oppRoute.suffix === "approve-diff" && method === "POST") {
      const body = await readJsonBody(req);
      const result = await gateOrchestrator(store).approveOpportunity(opp.id, {
        by: pickString(body, url, "by"),
        note: pickString(body, url, "note"),
        prTitle: pickString(body, url, "prTitle") ?? undefined,
        prBody: typeof body.prBody === "string" ? body.prBody : undefined,
      });
      json(res, 200, result);
      return true;
    }

    if (oppRoute.suffix === "request-changes" && method === "POST") {
      const body = await readJsonBody(req);
      const note = pickString(body, url, "note", "changes requested by the operator")!;
      json(res, 200, {
        opportunity: gateOrchestrator(store).requestChanges(
          opp.id,
          note,
          pickString(body, url, "by"),
        ),
      });
      return true;
    }

    if (oppRoute.suffix === "discard" && method === "POST") {
      const body = await readJsonBody(req);
      const note = pickString(body, url, "note", "discarded by the operator")!;
      json(res, 200, {
        opportunity: await gateOrchestrator(store).discardOpportunity(
          opp.id,
          note,
          pickString(body, url, "by"),
        ),
      });
      return true;
    }

    // The rehearsal sheet: fork target, head branch, base repo/branch and the exact rendered PR
    // text, with every pre-network gate run. `previewSubmit` forces dryRun, so this cannot push.
    if (oppRoute.suffix === "submit-preview" && method === "GET") {
      try {
        const plan = await previewSubmit(opp, repo, loadBrief());
        json(res, 200, { plan, sheet: formatSubmitSheet(plan) });
      } catch (err) {
        json(res, 409, { error: (err as Error).message });
      }
      return true;
    }
  }

  const repoRoute = matchIdRoute(pathname, "repos");
  if (repoRoute) {
    const repo = store.getRepo(repoRoute.id);
    if (!repo) {
      json(res, 404, { error: `no repo with id ${repoRoute.id}` });
      return true;
    }

    // Everything `#/repo/:id` renders: qualify rationale, persisted entry points, the Tier-0
    // digest and the ranked Tier-2 assessment. `costUsd` is kept at the top level because the
    // previous console read it there.
    if (repoRoute.suffix === "" && method === "GET") {
      const detail = repoDetail(store, repo, tryBrief());
      json(res, 200, { ...detail, costUsd: detail.cost.totalUsd });
      return true;
    }

    // TIER 2 — cheap, toolless, ~$0.007 with a $0.05 ceiling, and free outright when the digest is
    // unchanged. `force` re-asks the model about bytes it has already seen, so it is an explicit
    // parameter rather than the default.
    if (repoRoute.suffix === "scan" && method === "POST") {
      const mode = parseMode(url);
      const force = url.searchParams.get("force") === "1";
      const job = enqueueScan(registry, repo, mode, { force });
      json(res, 202, { started: true, jobId: job.id, repo: repo.fullName, mode, job });
      return true;
    }

    // `approve-for-work`, not `approve`. This is GATE 1 ("may we open pull requests in this
    // project at all?"); `/opportunities/:id/approve-diff` is GATE 2 ("may THIS diff be pushed?").
    // Two routes differing only by collection segment invite exactly the conflation the whole
    // two-gate design exists to prevent, and a copy-pasted call would pass the wrong one. The old
    // spelling is still accepted so an existing client does not break.
    if ((repoRoute.suffix === "approve-for-work" || repoRoute.suffix === "approve") && method === "POST") {
      const body = await readJsonBody(req);
      const by = pickString(body, url, "by");
      const note = pickString(body, url, "note");
      json(res, 200, { repo: gateOrchestrator(store).approveRepoForWork(repo.id, by, note) });
      return true;
    }

    if ((repoRoute.suffix === "unapprove-for-work" || repoRoute.suffix === "unapprove") && method === "POST") {
      const body = await readJsonBody(req);
      const reason = pickString(body, url, "reason");
      json(res, 200, { repo: gateOrchestrator(store).unapproveRepoForWork(repo.id, reason) });
      return true;
    }
  }

  // --- the Tier-2 assessment layer and THE FUNNEL GATE ----------------------
  //
  // Scanning is automatic and batchable. Deep verify is not: it costs up to $0.75 of agentic
  // sonnet inside a stranger's repository, and `Orchestrator.deepVerifyFinding` refuses anything
  // a human has not elected — before any clone and before any spawn. There is no force parameter
  // on this path and none must be added, for the same reason `--force` on generate has no HTTP
  // route: a remotely-triggerable bypass of a human gate is not a gate.

  /** Batch scan. This is what turns "ten locked clicks" into one action. */
  if (pathname === "/api/scan" && method === "POST") {
    const body = await readJsonBody(req);
    const ids = pickIds(body, url).length > 0 ? pickIds(body, url) : pickRepoIds(body);
    if (ids.length === 0) {
      json(res, 400, { error: "no repos: send { repoIds: [1,2,3] } or ?ids=1,2,3" });
      return true;
    }
    const mode = parseMode(url);
    // NO `force` ON THE BATCH ROUTE, deliberately. `force` re-asks the model about bytes it has
    // already seen and so defeats the `digest_hash` zero-call short circuit that PLAN §4 lists as
    // the primary saving. On one repo that is a $0.05-ceiling decision the operator makes with a
    // button labelled "Re-scan (force a paid call)"; multiplied across a 24-repo selection it is
    // an undisclosed batch spend authorised by a query parameter. A forced re-scan stays a
    // per-repo, per-click act: POST /api/repos/:id/scan?force=1.
    const started: { repoId: number; jobId: number }[] = [];
    const errors: { id: number; error: string }[] = [];
    for (const id of ids) {
      const repo = store.getRepo(id);
      if (!repo) {
        errors.push({ id, error: `no repo with id ${id}` });
        continue;
      }
      started.push({ repoId: id, jobId: enqueueScan(registry, repo, mode).id });
    }
    json(res, errors.length && !started.length ? 404 : 202, { started, errors, mode });
    return true;
  }

  const findingRoute = matchIdRoute(pathname, "findings");
  if (findingRoute) {
    const finding = store.getFinding(findingRoute.id);
    if (!finding) {
      json(res, 404, { error: `no finding with id ${findingRoute.id}` });
      return true;
    }
    const repo = store.getRepo(finding.repoId);
    if (!repo) {
      json(res, 500, { error: `finding #${finding.id} references missing repo ${finding.repoId}` });
      return true;
    }

    if (findingRoute.suffix === "elect" && method === "POST") {
      json(res, 200, { finding: gateOrchestrator(store).electFinding(finding.id) });
      return true;
    }

    if (findingRoute.suffix === "dismiss" && method === "POST") {
      json(res, 200, { finding: gateOrchestrator(store).dismissFinding(finding.id) });
      return true;
    }

    if (findingRoute.suffix === "deep-verify" && method === "POST") {
      if (finding.status !== "elected") {
        json(res, 409, {
          error:
            `refusing to deep-verify finding #${finding.id}: it is "${finding.status}", not ` +
            `"elected". Electing is free, instant and reversible — do that first.`,
          status: finding.status,
        });
        return true;
      }
      // An election authorises ONE verification. Refusing here as well as in the stage is the
      // difference between a named 409 the console can render on the button and a red row in the
      // operator's job history for a mistake the UI could have prevented. The second spend is a
      // new decision and it lives on the command line: `gfh deep-verify <id> --reverify`.
      const paidPrior = store
        .listRuns({ findingId: finding.id, tier: "deep", limit: 50 })
        .filter((r) => (r.costUsd ?? 0) > 0);
      if (paidPrior.length > 0) {
        const spent = paidPrior.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
        json(res, 409, {
          error:
            `finding #${finding.id} has already been deep-verified (${paidPrior.length} prior ` +
            `run${paidPrior.length === 1 ? "" : "s"} costing $${spent.toFixed(4)}). An election ` +
            `authorises one verification, not an unlimited number. Re-run deliberately with: ` +
            `gfh deep-verify ${finding.id} --reverify`,
          status: finding.status,
          priorPaidRuns: paidPrior.length,
          priorSpendUsd: spent,
        });
        return true;
      }
      const mode = parseMode(url);
      const job = enqueueDeepVerify(registry, finding, repo, mode);
      json(res, 202, { started: true, jobId: job.id, findingId: finding.id, mode, job });
      return true;
    }
  }

  // --- the OS handoff -------------------------------------------------------

  if (pathname === "/api/open-local" && method === "POST") {
    const body = await readJsonBody(req);
    const raw = body.opportunityId ?? url.searchParams.get("opportunity");
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      json(res, 400, { error: "missing or invalid opportunityId" });
      return true;
    }
    const opp = store.getOpportunity(id);
    if (!opp) {
      json(res, 404, { error: `no opportunity with id ${id}` });
      return true;
    }
    const repo = store.getRepo(opp.repoId);
    if (!repo) {
      json(res, 500, { error: `opportunity #${id} references missing repo ${opp.repoId}` });
      return true;
    }
    // The path is resolved from the DB row and containment-checked inside localPayloadFor;
    // nothing the client sent reaches the filesystem or the editor argv.
    const local = await localPayloadFor(opp, repo);
    if (!local.available || !local.exists) {
      json(res, 409, {
        error: local.available
          ? "the worktree for this opportunity is no longer on disk (reclaimed by the boot sweep). Re-generate it."
          : "this opportunity has no worktree yet — generate it first.",
      });
      return true;
    }
    const result = openInEditor(local.worktreePath);
    json(res, result.ok ? 202 : 409, result);
    return true;
  }

  // --- jobs -----------------------------------------------------------------

  if (pathname === "/api/job" && method === "GET") {
    json(res, 200, legacyJobView(store));
    return true;
  }

  if (pathname === "/api/jobs" && method === "GET") {
    const state = url.searchParams.get("state") as JobState | null;
    const kind = url.searchParams.get("kind") as JobKind | null;
    const limit = Number(url.searchParams.get("limit") ?? 100);
    json(res, 200, {
      jobs: store.listJobs({
        state: state ?? undefined,
        kind: kind ?? undefined,
        limit: Number.isFinite(limit) ? Math.min(500, Math.max(1, limit)) : 100,
      }),
      activeInProcess: registry.activeIds(),
    });
    return true;
  }

  const jobRoute = matchIdRoute(pathname, "jobs");
  if (jobRoute) {
    const job = store.getJob(jobRoute.id);
    if (!job) {
      json(res, 404, { error: `no job with id ${jobRoute.id}` });
      return true;
    }

    if (jobRoute.suffix === "" && method === "GET") {
      json(res, 200, { job, runs: store.listRuns({ jobId: job.id, limit: 50 }) });
      return true;
    }

    if (jobRoute.suffix === "log" && method === "GET") {
      const from = Number(url.searchParams.get("from") ?? 0);
      json(res, 200, readJobLog(job.id, Number.isFinite(from) ? Math.max(0, from) : 0));
      return true;
    }

    if (jobRoute.suffix === "cancel" && method === "POST") {
      const ok = registry.cancel(job.id);
      json(res, ok ? 202 : 409, {
        cancelled: ok,
        error: ok ? undefined : `job ${job.id} is already ${job.state}`,
      });
      return true;
    }

    if (jobRoute.suffix === "retry" && method === "POST") {
      // Belt and braces alongside `retry()`'s own stripping of `force`: a forced run was a
      // deliberate, one-off command-line decision to bypass a human gate, and re-issuing it
      // belongs on the command line too. `retry()` would re-queue this safely (gates enforced),
      // but refusing here keeps the flag's blast radius where the design says it is.
      if (job.params.force === true) {
        json(res, 409, {
          error:
            `job ${job.id} was run with --force (the human election gate was bypassed). ` +
            `Re-issue it from the CLI, deliberately: gfh generate <id> --force`,
        });
        return true;
      }
      // A kind this process has no handler for must not be re-queued from here. The server
      // binds research/analyze/generate/scan and deliberately NOT submit, so retrying a submit
      // row would mint a job that `pump()` claims, cannot run, and releases forever — a row
      // stuck in `queued` that reads to the operator like a hung submission. Refusing keeps
      // submit exactly where the design puts it: a deliberate command-line act.
      if (!registry.registeredKinds().includes(job.kind)) {
        json(res, 409, {
          error:
            `this process has no handler for '${job.kind}' jobs, so retrying job ${job.id} here ` +
            `would queue work that never runs. ` +
            (job.kind === "submit"
              ? `Submitting is the one irreversible action in the system and stays on the ` +
                `command line: gfh submit ${job.opportunityId ?? "<id>"}`
              : `Re-issue it from the CLI.`),
        });
        return true;
      }
      const next = registry.retry(job.id);
      if (!next) {
        json(res, 409, {
          error:
            job.result?.["errorKind"] === "g7"
              ? `job ${job.id} failed with a G7 stop — billing left the claude.ai subscription. ` +
                `That is never safe to retry blindly; run 'gfh doctor' first.`
              : `job ${job.id} is ${job.state}; only finished jobs can retry`,
        });
        return true;
      }
      json(res, 202, { jobId: next.id, job: next });
      return true;
    }
  }

  // --- cost + audit ---------------------------------------------------------

  if (pathname === "/api/runs" && method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const repoId = Number(url.searchParams.get("repo"));
    const jobId = Number(url.searchParams.get("job"));
    const oppId = Number(url.searchParams.get("opportunity"));
    json(res, 200, {
      runs: store.listRuns({
        limit: Number.isFinite(limit) ? Math.min(1000, Math.max(1, limit)) : 100,
        tier: url.searchParams.get("tier") ?? undefined,
        repoId: Number.isFinite(repoId) && repoId > 0 ? repoId : undefined,
        jobId: Number.isFinite(jobId) && jobId > 0 ? jobId : undefined,
        opportunityId: Number.isFinite(oppId) && oppId > 0 ? oppId : undefined,
        since: url.searchParams.get("since") ?? undefined,
      }),
    });
    return true;
  }

  if (pathname === "/api/cost" && method === "GET") {
    const groupBy = url.searchParams.get("groupBy") ?? "tier";
    const since = url.searchParams.get("since") ?? undefined;
    const totalUsd = store.totalCostUsd();
    if (groupBy === "repo") {
      json(res, 200, { groupBy, totalUsd, rows: store.costByRepo(since) });
    } else if (groupBy === "day") {
      json(res, 200, { groupBy, totalUsd, rows: store.costByDay(30) });
    } else {
      json(res, 200, { groupBy: "tier", totalUsd, rows: store.costByTier(since) });
    }
    return true;
  }

  // --- stage starts (thin aliases over enqueue) -----------------------------

  if (pathname === "/api/research" && method === "POST") {
    const mode = parseMode(url);
    const job = enqueueResearch(registry, mode);
    json(res, 202, { started: true, jobId: job.id, mode, job });
    return true;
  }

  if (pathname === "/api/analyze" && method === "POST") {
    const repoId = parseRepoId(url);
    if (repoId == null) {
      json(res, 400, { error: "missing or invalid ?repo=<id>" });
      return true;
    }
    const repo = store.getRepo(repoId);
    if (!repo) {
      json(res, 404, { error: `no repo with id ${repoId}` });
      return true;
    }
    // THE REPO-LEVEL HALF OF GATE A APPLIES TO EVERY TIER-3 ENTRY POINT, not to two of the three.
    //
    // This route enqueues a repo-wide deep analyze: sonnet, agentic, a $0.75 ceiling, and no
    // election of any kind. Nothing in src/server/public/ calls it — the rebuilt console goes
    // through scan → elect-finding → deep-verify — so it is reachable only by a hand-written
    // request, with no UI affordance that names the cost. `deepVerifyFinding` refuses an unelected
    // finding and `generate` refuses an unapproved repo; this sat at the same tier and ceiling
    // with neither. Requiring the repo approval is the weakest check that still means a human
    // said "yes, this project" before $0.75 of agentic sonnet runs inside it. `gfh analyze <id>`
    // remains the deliberate per-repo operator command it always was.
    if (!repo.workApprovedAt) {
      json(res, 409, {
        error:
          `refusing to deep-analyze ${repo.fullName}: the repo is not approved for work. A ` +
          `repo-wide analyze is Tier 3 — agentic sonnet, up to $0.75 — and every Tier-3 entry ` +
          `point requires a human decision first. Approve it (free, reversible) or run the ` +
          `cheap funnel instead: POST /api/repos/${repo.id}/scan.`,
        gate: "repo-not-approved",
      });
      return true;
    }
    const mode = parseMode(url);
    const job = enqueueAnalyze(registry, repo, mode);
    json(res, 202, { started: true, jobId: job.id, repo: repo.fullName, mode, job });
    return true;
  }

  if (pathname === "/api/generate" && method === "POST") {
    const raw = url.searchParams.get("opportunity");
    const id = raw && /^\d+$/.test(raw) ? Number(raw) : null;
    if (id == null) {
      json(res, 400, { error: "missing or invalid ?opportunity=<id>" });
      return true;
    }
    const opp = store.getOpportunity(id);
    if (!opp) {
      json(res, 404, { error: `no opportunity with id ${id}` });
      return true;
    }
    const repo = store.getRepo(opp.repoId);
    if (!repo) {
      json(res, 500, { error: `opportunity #${id} references missing repo ${opp.repoId}` });
      return true;
    }
    return startGenerate(res, url, registry, opp, repo);
  }

  return false;
}

/**
 * Enqueue a generate run, refusing up front when a human gate is missing.
 *
 * The stage re-checks the gate before it spends, so this is not the enforcement point — but
 * enqueueing work that is certain to be refused would put a red job in the operator's history
 * for a mistake the UI could have named before the click. `force` is not passed and there is no
 * parameter that could set it: the bypass is CLI-only, by construction.
 */
function startGenerate(
  res: ServerResponse,
  url: URL,
  registry: JobRegistry,
  opp: Opportunity,
  repo: Repo,
): boolean {
  const gate = gateViewFor(registry.store, opp, repo);
  if (!gate.passes) {
    json(res, 409, {
      error: `refusing to generate opportunity #${opp.id}: ${gate.blockedReason}`,
      missing: gate.missing,
      gate,
    });
    return true;
  }
  // The second spend is a separate decision and it lives on the command line, exactly like
  // `--force` and `--live`. Do NOT add an `allowRegenerate` query parameter here: the whole point
  // of `RegenerateNotAuthorisedError` is that one election funds one generate, and a parameter a
  // browser can set is not an authorisation. Refusing here rather than at the stage keeps a
  // certain failure out of the operator's job history.
  if (gate.regenerateBlocked) {
    json(res, 409, {
      error: `refusing to generate opportunity #${opp.id}: ${gate.regenerateReason}`,
      missing: gate.missing,
      gate,
    });
    return true;
  }
  const mode = parseMode(url);
  const job = enqueueGenerate(registry, { id: opp.id, title: opp.title, repoId: opp.repoId }, mode);
  json(res, 202, { started: true, jobId: job.id, opportunity: opp.id, mode, job });
  return true;
}

// ---------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------

/**
 * Serve one file out of `src/server/public`.
 *
 * The SPA is three files now (shell, app, diff viewer) rather than one inline `<script>`, so the
 * server has to hand out assets. Only a bare, known-extension basename is accepted and the
 * resolved path is re-checked against the public directory, so no request can walk out of it.
 */
function serveStatic(res: ServerResponse, pathname: string): boolean {
  const name = pathname.replace(/^\/+/, "");
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) return false;
  const type = STATIC_TYPES[extname(name).toLowerCase()];
  if (!type) return false;
  const file = resolve(PUBLIC_DIR, name);
  // isUnder, not startsWith: a bare prefix test accepts `…/public-evil` as being under `public`.
  // Not reachable through the regex above, but this is the exact pattern src/server/local.ts was
  // written to eliminate, and the next endpoint that reads a path should not have to rediscover it.
  if (!isUnder(file, PUBLIC_DIR)) return false;
  try {
    if (!statSync(file).isFile()) return false;
    const body = readFileSync(file);
    res.writeHead(200, {
      "content-type": type,
      "content-length": body.byteLength,
      // The console is a local dev tool being actively edited; a cached app.js that no longer
      // matches the API it talks to is a confusing failure with no visible cause.
      "cache-control": "no-cache",
    });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

/**
 * Put this boot's operator token into the shell so `app.js` can send it back.
 *
 * A meta tag rather than a cookie: cookies are attached to cross-site requests automatically,
 * which is precisely the property that makes CSRF possible. A value the page must read and copy
 * into a custom header cannot be replayed by a form post from another origin.
 */
function injectToken(html: string): string {
  const tag = `<meta name="gfh-token" content="${SESSION_TOKEN}">`;
  return html.includes("</head>") ? html.replace("</head>", `  ${tag}\n</head>`) : `${tag}${html}`;
}

export interface ServeOptions {
  port?: number;
  /**
   * Interface to bind. **Defaults to 127.0.0.1.**
   *
   * It used to default to every interface, which put every human gate and a process-spawning
   * endpoint on the LAN. Widening it is now an explicit act (`gfh serve --host 0.0.0.0`) and
   * prints a warning.
   */
  host?: string;
  registry?: JobRegistry;
}

/** The default bind address. Loopback: the console is a single-operator local tool. */
export const DEFAULT_HOST = "127.0.0.1";

/**
 * Start the operator console.
 *
 * Returns the http.Server so a caller (a test, a future `gfh doctor`) can close it. The boot
 * sweep runs before the listener binds: any job left `running` by a dead process is reconciled
 * and its surviving child tree-killed, so the console can never again report "idle" for a run
 * that is still spending.
 */
export function startServer(port = 4319, o: ServeOptions = {}): Server {
  // Every kind the console can start (scan, and the deep verify filed under `analyze`) is bound
  // by `registerCoreHandlers` inside `getRegistry()`, in EVERY process. The server used to add
  // two of its own on top; that made a job row mean one thing here and another thing in `gfh
  // work` — see the header of src/jobs/handlers.ts for what that cost.
  const registry = o.registry ?? getRegistry();
  const reaped = registry.reapOnBoot();
  if (reaped.length > 0) {
    console.warn(
      `⚠ reconciled ${reaped.length} job(s) left running by a previous process: ` +
        reaped.map((j) => `#${j.id} ${j.label}`).join(", "),
    );
  }
  registry.safePump();
  // A queued job unblocked by a job finishing in ANOTHER process produces no local event, so
  // event-driven pumping alone would leave it sitting until some unrelated request arrived.
  registry.startSweeper();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);

    if (url.pathname.startsWith("/api/")) {
      handleApi(req, res, url, registry)
        .then((handled) => {
          if (!handled) json(res, 404, { error: "not found" });
        })
        .catch((err: unknown) => {
          // A handler that threw after streaming (SSE) cannot be told about it; the guard in
          // json() makes that a no-op instead of an ERR_HTTP_HEADERS_SENT crash.
          json(res, 500, { error: (err as Error).message });
        });
      return;
    }

    // `/index.html` MUST fall through to the shell branch below, not be served raw. serveStatic
    // reads the file straight off disk and so skips `injectToken()`; the console then boots with
    // GFH_TOKEN === "" and every mutating button 403s while every read renders perfectly, which
    // reads as a backend fault rather than a wrong URL. A bookmarked /index.html is ordinary.
    if (url.pathname !== "/" && url.pathname !== "/index.html" && serveStatic(res, url.pathname))
      return;

    // Everything else serves the SPA shell — including `#/…` routes, which never reach the
    // server, and any unknown path, so a bookmarked deep link still boots the console.
    try {
      const html = injectToken(readFileSync(INDEX_HTML, "utf8"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html),
        "cache-control": "no-cache",
      });
      res.end(html);
    } catch {
      res.writeHead(500);
      res.end("UI not built");
    }
  });

  // Without this an EADDRINUSE arrives as an unhandled 'error' event and kills the process with
  // a stack trace instead of the one sentence that actually helps.
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `✗ port ${port} is already in use — another gfh server is probably running.\n` +
          `  Try: gfh serve ${port + 1}`,
      );
    } else if (err.code === "EACCES") {
      console.error(`✗ not allowed to bind port ${port}. Try a port above 1024.`);
    } else {
      console.error(`✗ server error: ${err.message}`);
    }
    process.exitCode = 1;
    server.close();
  });

  // Ctrl-C must not leave a spending child behind.
  const shutdown = (signal: string): void => {
    console.log(`\n${signal} — cancelling in-flight jobs…`);
    registry.shutdown(`server received ${signal}`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  const host = o.host ?? DEFAULT_HOST;
  if (host !== DEFAULT_HOST && host !== "localhost" && host !== "::1") {
    console.warn(
      `⚠ binding ${host}, not loopback. Everything on this network can now reach the console, ` +
        `including the human gates that authorise spending and POST /api/open-local, which ` +
        `starts a process on this machine. The x-gfh-token check still applies, but loopback is ` +
        `the safe default for a reason.`,
    );
  }
  server.listen(port, host, () => console.log(`gfh UI → http://localhost:${port}`));
  return server;
}
