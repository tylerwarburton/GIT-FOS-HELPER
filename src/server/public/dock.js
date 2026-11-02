/**
 * The job dock and `#/jobs` — everything long-running, made observable.
 *
 * THE DOCK LIVES OUTSIDE EVERY RECONCILED CONTAINER. It is a sibling of `<main>`, never a child of
 * a list that re-renders, so no repaint can destroy a Cancel button between mousedown and mouseup.
 * That is not a style preference: the previous console rebuilt its whole page from a string every
 * two seconds and the only way to stop a nine-minute run was to kill the server.
 *
 * `#/jobs` is deliberately the FULL history including failures, because the failures are the
 * expensive ones. A run that timed out after burning a deep-tier budget is the single most
 * important row in the table, and the old console overwrote the previous job's error on every start.
 *
 * The live region is the dock's status line — NOT the spend figure, which repaints constantly and
 * would make a screen reader unusable.
 */

import {
  $,
  ago,
  banner,
  btn,
  el,
  elapsedText,
  empty,
  guard,
  api,
  post,
  reconcile,
  refresh,
  setAttr,
  setClass,
  setHidden,
  setText,
  state,
  usd4,
} from "./core.js";

/** How long a finished job stays in the dock, so a fast job is not invisible. */
const DOCK_LINGER_MS = 25_000;

const ACTIVE_STATES = ["running", "queued"];

export function dockJobs() {
  const now = Date.now();
  return state.jobs
    .filter((j) => {
      if (ACTIVE_STATES.includes(j.state)) return true;
      if (!j.finishedAt) return false;
      return now - Date.parse(j.finishedAt) < DOCK_LINGER_MS;
    })
    .slice(0, 8);
}

function dotClass(job) {
  if (job.state === "running") return "run";
  if (job.state === "queued") return "queued";
  if (job.state === "succeeded") return "ok";
  if (job.state === "cancelled") return "warn";
  return "err";
}

function createDockJob() {
  const node = el("div", "dock-job");
  const dot = el("span", "dot");
  dot.setAttribute("aria-hidden", "true");

  const main = el("div", "dock-main");
  const title = el("div", "dock-title");
  const label = el("span");
  const modeTag = el("span", "tag");
  title.appendChild(label);
  title.appendChild(modeTag);
  const msg = el("div", "dock-msg");
  const bar = el("div", "bar");
  const fill = el("i");
  bar.appendChild(fill);
  main.appendChild(title);
  main.appendChild(msg);
  main.appendChild(bar);

  const right = el("div", "dock-right");
  const elapsed = el("span", "elapsed");
  const cost = el("span", "cost");
  const logBtn = btn("link", "log");
  const cancelBtn = btn("danger sm", "Cancel");
  right.appendChild(elapsed);
  right.appendChild(cost);
  right.appendChild(logBtn);
  right.appendChild(cancelBtn);

  node.appendChild(dot);
  node.appendChild(main);
  node.appendChild(right);
  node._refs = { dot, label, modeTag, msg, bar, fill, elapsed, cost, logBtn, cancelBtn };

  logBtn.addEventListener("click", () => toggleLog(node._job.id));
  cancelBtn.addEventListener("click", () =>
    guard(cancelBtn, "…", async () => {
      await post(`/api/jobs/${node._job.id}/cancel`);
      await refresh();
    }),
  );
  return node;
}

function updateDockJob(node, job) {
  const r = node._refs;
  node._job = job;
  r.dot.className = `dot ${dotClass(job)}`;
  setText(r.label, job.label);
  setText(r.modeTag, job.mode);
  r.modeTag.className = `tag ${job.mode === "live" ? "amber" : ""}`;
  const phase = job.phase ? `${job.phase}: ` : "";
  setText(r.msg, job.error ? `error: ${job.error}` : `${phase}${job.message || job.state}`);
  const total = job.progressTotal;
  setHidden(r.bar, !(total && total > 0));
  if (total && total > 0) r.fill.style.width = `${Math.min(100, (job.progressDone / total) * 100)}%`;
  setText(r.elapsed, elapsedText(job));
  setText(r.cost, job.costUsd > 0 ? usd4(job.costUsd) : "");
  const active = ACTIVE_STATES.includes(job.state);
  r.cancelBtn.disabled = !active;
  setHidden(r.cancelBtn, !active);
  setText(r.logBtn, state.openLogs.has(job.id) ? "hide log" : "log");
}

export function renderDock() {
  const dock = $("dock");
  const jobs = dockJobs();
  const entries = [];
  for (const job of jobs) {
    entries.push({ kind: "job", key: `job-${job.id}`, job });
    if (state.openLogs.has(job.id)) entries.push({ kind: "log", key: `log-${job.id}`, job });
  }
  reconcile(
    dock,
    entries,
    (e) => e.key,
    (e) => (e.kind === "job" ? createDockJob() : el("pre", "dock-log")),
    (node, e) => {
      if (e.kind === "job") updateDockJob(node, e.job);
      else {
        setText(node, (state.jobLogs.get(e.job.id) || []).join("\n") || "(no log yet)");
        // Tail-following, but only while the operator is already at the bottom — otherwise
        // scrolling back to read an error would be yanked away on the next log line.
        if (node.scrollHeight - node.scrollTop - node.clientHeight < 60) {
          node.scrollTop = node.scrollHeight;
        }
      }
    },
  );
  document.documentElement.style.setProperty("--dock-h", `${dock.offsetHeight}px`);
  const running = jobs.filter((j) => j.state === "running");
  setText(
    $("dock-status"),
    jobs.length === 0
      ? "no active jobs"
      : `${running.length} running, ${jobs.length - running.length} queued or finishing`,
  );
}

export function toggleLog(id) {
  if (state.openLogs.has(id)) state.openLogs.delete(id);
  else {
    state.openLogs.add(id);
    loadJobLog(id).catch(() => {});
  }
  renderDock();
  if (state.route.name === "jobs") renderJobsView();
}

export async function loadJobLog(id) {
  const slice = await api(`/api/jobs/${id}/log?from=0`);
  const lines = (slice.entries || []).map(
    (e) => `${(e.at || "").slice(11, 19)} ${String(e.level || "info").padEnd(5)} ${e.msg}`,
  );
  state.jobLogs.set(id, lines.slice(-400));
  renderDock();
  if (state.route.name === "jobs") renderJobsView();
}

/** Append one streamed log line, if that job's pane is open. */
export function appendLogLine(entry) {
  if (!state.openLogs.has(entry.jobId)) return;
  const lines = state.jobLogs.get(entry.jobId) || [];
  lines.push(
    `${(entry.at || "").slice(11, 19)} ${String(entry.level || "info").padEnd(5)} ${entry.msg}`,
  );
  state.jobLogs.set(entry.jobId, lines.slice(-400));
  renderDock();
  if (state.route.name === "jobs") renderJobsView();
}

// ---------------------------------------------------------------------------
// #/jobs — the full history
// ---------------------------------------------------------------------------

const JOB_FILTERS = [
  { key: null, label: "all" },
  { key: "running", label: "running" },
  { key: "queued", label: "queued" },
  { key: "succeeded", label: "succeeded" },
  { key: "failed", label: "failed" },
  { key: "cancelled", label: "cancelled" },
];

function renderJobFilters() {
  const bar = $("job-filters");
  reconcile(
    bar,
    JOB_FILTERS,
    (f) => String(f.key),
    (f) => {
      const node = btn("chipbtn", f.label);
      node.addEventListener("click", () => {
        state.jobStateFilter = state.jobStateFilter === f.key ? null : f.key;
        renderJobsView();
      });
      return node;
    },
    (node, f) => {
      const count =
        f.key == null ? state.jobs.length : state.jobs.filter((j) => j.state === f.key).length;
      setText(node, `${f.label} ${count}`);
      setAttr(node, "aria-pressed", state.jobStateFilter === f.key);
    },
  );
}

function createJobRow() {
  const node = el("div", "jobrow");
  const dot = el("span", "dot");
  dot.setAttribute("aria-hidden", "true");

  const main = el("div", "jobrow-main");
  const title = el("div", "jobrow-title");
  const idTag = el("span", "mono muted");
  const label = el("span");
  const kindTag = el("span", "tag");
  const modeTag = el("span", "tag");
  title.appendChild(idTag);
  title.appendChild(label);
  title.appendChild(kindTag);
  title.appendChild(modeTag);
  const sub = el("div", "dock-msg");
  const bar = el("div", "bar");
  const fill = el("i");
  bar.appendChild(fill);
  main.appendChild(title);
  main.appendChild(sub);
  main.appendChild(bar);

  const right = el("div", "dock-right");
  const cost = el("span", "cost");
  const elapsed = el("span", "elapsed");
  const stamp = el("span", "muted");
  const logBtn = btn("link", "log");
  const cancelBtn = btn("danger sm", "Cancel");
  const retryBtn = btn("ghost sm", "Retry");
  right.appendChild(cost);
  right.appendChild(elapsed);
  right.appendChild(stamp);
  right.appendChild(logBtn);
  right.appendChild(cancelBtn);
  right.appendChild(retryBtn);

  node.appendChild(dot);
  node.appendChild(main);
  node.appendChild(right);
  node._refs = { dot, idTag, label, kindTag, modeTag, sub, bar, fill, cost, elapsed, stamp, logBtn, cancelBtn, retryBtn };

  logBtn.addEventListener("click", () => toggleLog(node._job.id));
  cancelBtn.addEventListener("click", () =>
    guard(cancelBtn, "…", async () => {
      await post(`/api/jobs/${node._job.id}/cancel`);
      await refresh();
    }),
  );
  retryBtn.addEventListener("click", () =>
    guard(retryBtn, "…", async () => {
      const resp = await post(`/api/jobs/${node._job.id}/retry`);
      banner(`re-queued as job #${resp.jobId}`, "ok");
      await refresh();
    }),
  );
  return node;
}

function updateJobRow(node, job) {
  const r = node._refs;
  node._job = job;
  r.dot.className = `dot ${dotClass(job)}`;
  setText(r.idTag, `#${job.id}`);
  setText(r.label, job.label);
  setText(r.kindTag, job.kind);
  setText(r.modeTag, job.mode);
  r.modeTag.className = `tag ${job.mode === "live" ? "amber" : ""}`;
  setText(r.sub, job.error ? `error: ${job.error}` : job.message || job.state);
  setClass(r.sub, "inline-err", !!job.error);
  const total = job.progressTotal;
  setHidden(r.bar, !(total && total > 0 && ACTIVE_STATES.includes(job.state)));
  if (total && total > 0) r.fill.style.width = `${Math.min(100, (job.progressDone / total) * 100)}%`;
  setText(r.cost, job.costUsd > 0 ? usd4(job.costUsd) : "");
  setText(r.elapsed, elapsedText(job));
  setText(r.stamp, ago(job.finishedAt || job.startedAt || job.queuedAt));
  setText(r.logBtn, state.openLogs.has(job.id) ? "hide log" : "log");
  const active = ACTIVE_STATES.includes(job.state);
  setHidden(r.cancelBtn, !active);
  setHidden(r.retryBtn, active);
  // A forced run bypassed a human gate once, deliberately, from the command line. Re-issuing it is
  // a command-line act too — the server refuses the retry, so the button says why up front.
  //
  // `submit` is refused for the same reason and enforced the same way: this process never binds a
  // submit handler, so a retried submit row would sit in `queued` forever, looking to the operator
  // like a hung submission. The server 409s it; the button says so before it is clicked.
  const forced = job.params && job.params.force === true;
  const cliOnly = job.kind === "submit";
  r.retryBtn.disabled = !!forced || cliOnly;
  setAttr(
    r.retryBtn,
    "title",
    forced
      ? "this job ran with --force (a human gate was bypassed) — re-issue it from the CLI, deliberately"
      : cliOnly
        ? "submitting is the one irreversible action in the system and stays on the command line: gfh submit <id>"
        : "re-queue this job as a fresh attempt",
  );
  setClass(node, "failed", job.state === "failed");
}

export function renderJobsView() {
  renderJobFilters();
  const root = $("joblist");
  const jobs = state.jobStateFilter
    ? state.jobs.filter((j) => j.state === state.jobStateFilter)
    : state.jobs;
  if (jobs.length === 0) {
    if (root.dataset.gfhState !== "empty") {
      root.dataset.gfhState = "empty";
      root.replaceChildren(
        empty(
          state.jobStateFilter
            ? `No ${state.jobStateFilter} jobs.`
            : "No jobs yet. Everything that spends money runs as a job, so this is also the spend audit trail.",
        ),
      );
    }
    return;
  }
  if (root.dataset.gfhState !== "list") {
    root.dataset.gfhState = "list";
    root.replaceChildren();
  }
  const entries = [];
  for (const job of jobs) {
    entries.push({ kind: "job", key: `j-${job.id}`, job });
    if (state.openLogs.has(job.id)) entries.push({ kind: "log", key: `jl-${job.id}`, job });
  }
  reconcile(
    root,
    entries,
    (e) => e.key,
    (e) => (e.kind === "job" ? createJobRow() : el("pre", "dock-log inline")),
    (node, e) => {
      if (e.kind === "job") updateJobRow(node, e.job);
      else setText(node, (state.jobLogs.get(e.job.id) || []).join("\n") || "(no log yet)");
    },
  );
}
