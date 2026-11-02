/**
 * The operator console — router, transport lifecycle and boot.
 *
 * Six routed views over a persistent job dock, still vanilla ES modules with no build step and no
 * dependency. This file owns three things and delegates everything else to a view module:
 *
 * 1. THE ROUTE. `#/discover`, `#/repos`, `#/repo/:id`, `#/opportunity/:id`, `#/jobs`, `#/spend`.
 *    Sections are shown and hidden rather than rebuilt, so switching views does not re-fetch what
 *    is already on screen.
 *
 * 2. THE REFRESH. One `refresh()` reads status, jobs and the repo table; each view loads its own
 *    detail. Concurrent calls coalesce onto a single in-flight promise, which is what stops an SSE
 *    burst from turning into a fetch storm.
 *
 * 3. THE CONNECTION. SSE is the transport; an idle page makes zero requests. Polling exists only as
 *    the fallback for a dropped stream, and the connection chip says which one is in force —
 *    because the old console swallowed poll failures entirely and left stale data on screen looking
 *    authoritative.
 *
 * ROBUSTNESS IS NOT OPTIONAL HERE. Every handler goes through `guard()`, every fetch failure raises
 * a banner, `window.onunhandledrejection` raises one too, and a lost stream changes the chip rather
 * than doing nothing visible.
 */

import {
  $,
  api,
  banner,
  confirmLive,
  guard,
  modeQuery,
  post,
  renderMode,
  setAttr,
  setClass,
  setHidden,
  setRefresher,
  setText,
  state,
  usd,
  usd4,
} from "./core.js";
import { renderDock, renderJobsView, dockJobs, appendLogLine } from "./dock.js";
import { loadDiscover, renderDiscover } from "./discover.js";
import { renderRepos, renderStats, renderBulkBar, wireRepos } from "./repos.js";
import { loadRepo, renderRepo } from "./repo.js";
import { loadOpportunity, renderOpportunity } from "./opportunity.js";
import { loadSpend, renderSpend } from "./spend.js";

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const VIEWS = [
  ["discover", "view-discover"],
  ["repos", "view-repos"],
  ["repo", "view-repo"],
  ["opportunity", "view-opportunity"],
  ["jobs", "view-jobs"],
  ["spend", "view-spend"],
];

/** Which nav tab is highlighted for a given route — details belong to their list. */
const NAV_OF = { discover: "discover", repos: "repos", repo: "repos", opportunity: "repos", jobs: "jobs", spend: "spend" };

function parseRoute() {
  const parts = window.location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [head, id] = parts;
  if (head === "discover") return { name: "discover", id: null };
  if (head === "jobs") return { name: "jobs", id: null };
  if (head === "spend") return { name: "spend", id: null };
  if (head === "repo" && id) return { name: "repo", id: Number(id) };
  if (head === "opportunity" && id) return { name: "opportunity", id: Number(id) };
  return { name: "repos", id: null };
}

function applyRoute() {
  const previous = state.route;
  state.route = parseRoute();
  for (const [name, id] of VIEWS) setHidden($(id), state.route.name !== name);
  const nav = NAV_OF[state.route.name];
  for (const link of document.querySelectorAll("nav.tabs a")) {
    setAttr(link, "aria-current", link.getAttribute("data-route") === nav ? "page" : null);
  }
  renderBulkBar();

  // Dropping the previous view's detail is what makes a route change show a spinner rather than
  // the last repo's findings under the new repo's name for one frame.
  if (state.route.name === "repo" && previous.id !== state.route.id) state.repoDetail = null;
  if (state.route.name === "opportunity" && previous.id !== state.route.id) {
    state.detail = null;
    state.diff = null;
  }
  loadRouteData();
}

function loadRouteData() {
  switch (state.route.name) {
    case "discover":
      renderDiscover();
      loadDiscover().catch((err) => banner(`could not load discovery: ${err.message}`));
      break;
    case "repos":
      renderStats();
      renderRepos();
      break;
    case "repo":
      renderRepo();
      loadRepo(state.route.id).catch((err) => banner(`could not load repo: ${err.message}`));
      break;
    case "opportunity":
      renderOpportunity();
      loadOpportunity(state.route.id).catch((err) =>
        banner(`could not load opportunity: ${err.message}`),
      );
      break;
    case "jobs":
      renderJobsView();
      break;
    case "spend":
      renderSpend();
      loadSpend().catch((err) => banner(`could not load spend: ${err.message}`));
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function renderHeader() {
  const s = state.status;
  if (!s) return;
  const cap = s.spendCapUsd;
  const over = cap != null && s.spendUsd >= cap;
  setText($("spend-value"), `${usd4(s.spendUsd)}${cap != null ? ` / ${usd(cap)}` : ""}`);
  setClass($("spend-value"), "over", over);
  setText(
    $("spend-today"),
    s.dailyCapUsd != null
      ? `today ${usd4(s.todayUsd || 0)} / ${usd(s.dailyCapUsd)}`
      : `today ${usd4(s.todayUsd || 0)}`,
  );
  const bar = $("spend-bar-fill");
  if (cap != null && cap > 0) {
    setHidden($("spend-bar"), false);
    bar.style.width = `${Math.min(100, (s.spendUsd / cap) * 100)}%`;
    setClass(bar, "over", over);
  } else {
    setHidden($("spend-bar"), true);
  }
  setHidden($("nobrief"), s.briefLoaded !== false);
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

let refreshing = null;

async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const [status, jobsResp, reposResp] = await Promise.all([
        api("/api/status"),
        api("/api/jobs?limit=120"),
        api("/api/repos?status=all"),
      ]);
      state.status = status;
      state.jobs = jobsResp.jobs || [];
      state.repos = reposResp.repos || [];

      if (state.connection !== "live") setConnectionPolling();
      renderHeader();
      renderStats();
      renderDock();
      if (state.route.name === "repos") renderRepos();
      if (state.route.name === "jobs") renderJobsView();
    } catch (err) {
      // The old console swallowed poll failures entirely. Now the chip goes red and the reason is
      // named once, because stale data presented as current is worse than no data.
      setConnectionOffline(err.message);
      throw err;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}
setRefresher(refresh);

function setConnectionPolling() {
  const node = $("conn");
  node.className = "conn polling";
  state.connection = "polling";
  setText($("conn-label"), "polling");
}
function setConnectionOffline(message) {
  const node = $("conn");
  node.className = "conn offline";
  state.connection = "offline";
  setText($("conn-label"), `offline — ${message}`);
}

let refreshTimer = null;
/** Coalesce a burst of SSE frames into one refresh a few hundred ms later. */
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refresh().catch(() => {});
    // A job finishing changes the screen the operator is looking at, so the open detail reloads too.
    if (state.route.name === "repo" && state.route.id) loadRepo(state.route.id).catch(() => {});
    if (state.route.name === "opportunity" && state.route.id) {
      loadOpportunity(state.route.id).catch(() => {});
    }
    if (state.route.name === "spend") loadSpend().catch(() => {});
  }, 350);
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

let sse = null;
let polling = null;

function startPolling() {
  if (polling) return;
  polling = setInterval(() => refresh().catch(() => {}), 3000);
}
function stopPolling() {
  if (!polling) return;
  clearInterval(polling);
  polling = null;
}

function mergeJob(job) {
  const i = state.jobs.findIndex((j) => j.id === job.id);
  if (i >= 0) state.jobs[i] = job;
  else state.jobs.unshift(job);
  renderDock();
  if (state.route.name === "jobs") renderJobsView();
}

function connectSse() {
  if (typeof EventSource === "undefined") {
    startPolling();
    return;
  }
  try {
    sse = new EventSource("/api/events");
  } catch {
    startPolling();
    return;
  }
  sse.addEventListener("hello", (e) => {
    try {
      const snapshot = JSON.parse(e.data);
      if (snapshot.jobs) state.jobs = snapshot.jobs;
      renderDock();
    } catch {
      /* the scheduled refresh is authoritative anyway */
    }
    scheduleRefresh();
  });
  sse.addEventListener("job", (e) => {
    try {
      mergeJob(JSON.parse(e.data));
    } catch {
      /* ignore a malformed frame; the refresh below re-reads the table */
    }
    scheduleRefresh();
  });
  sse.addEventListener("log", (e) => {
    try {
      appendLogLine(JSON.parse(e.data));
    } catch {
      /* ignore */
    }
  });
  sse.addEventListener("cost", scheduleRefresh);
  sse.onopen = () => {
    const node = $("conn");
    node.className = "conn live";
    state.connection = "live";
    setText($("conn-label"), "live");
    stopPolling();
    scheduleRefresh();
  };
  // EventSource reconnects on its own; polling covers the gap so the page never goes stale.
  sse.onerror = () => {
    const node = $("conn");
    node.className = "conn polling";
    state.connection = "polling";
    setText($("conn-label"), "stream lost — polling");
    startPolling();
  };
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function wireChrome() {
  $("mode-stub").addEventListener("click", () => {
    state.mode = "stub";
    renderMode();
    loadRouteData();
  });
  $("mode-live").addEventListener("click", () => {
    state.mode = "live";
    renderMode();
    loadRouteData();
  });
  $("refresh").addEventListener("click", (e) =>
    guard(e.currentTarget, "…", async () => {
      await refresh();
      loadRouteData();
    }),
  );
  $("run-research").addEventListener("click", (e) =>
    guard(e.currentTarget, "Starting…", async () => {
      // The mode confirm lives in core so every entry point to a live run shares one dialogue.
      if (!confirmLive()) return;
      const resp = await post(`/api/research?${modeQuery()}`);
      banner(`research queued as job #${resp.jobId} (${resp.mode})`, "ok");
      await refresh();
    }),
  );
}

// Elapsed timers live outside the reconciled DOM, so ticking them costs one text write per job.
setInterval(() => {
  if (dockJobs().some((j) => j.state === "running")) renderDock();
}, 1000);

window.addEventListener("hashchange", applyRoute);
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  banner(`unexpected error: ${(reason && reason.message) || reason}`);
});

wireChrome();
wireRepos();
renderMode();
applyRoute();
connectSse();
refresh()
  .then(() => loadRouteData())
  .catch((err) => banner(`could not load the console: ${err.message}`));
