/**
 * `#/repos` — a real table, and the one place breadth becomes a single action.
 *
 * WHAT WAS WRONG WITH THE OLD SCREEN, concretely. It rendered one merged qualified+active list of
 * cards, never re-sorted after merging (so an analyzed score-95 repo drew below an unanalyzed
 * score-51), had five stat tiles that were inert `<div>`s with three statuses that had no reachable
 * list at all, and offered no way to act on more than one repo — ten qualified repos were ten
 * sequential clicks, each locking the whole console for nine and a half minutes.
 *
 * WHAT THIS IS INSTEAD. One request for every repo, sorted and filtered in the browser so a tile
 * click is instant; every column the operator actually ranks on (score, stars, opportunities,
 * findings, money, last scanned); a text filter; and checkboxes feeding a sticky
 * "Scan selected (7) — up to $0.35" bar.
 *
 * THE MONEY IN THE BUTTON LABEL IS A CEILING, NOT A GUESS. Tier 2 measures ~$0.007 per repo against
 * a $0.05 `--max-budget-usd`, and a repo whose digest has not changed costs exactly nothing because
 * the scan is short-circuited before any call. So the bar says "up to", the sub-line says what it
 * usually is, and neither pretends to know which repos will be free.
 */

import {
  $,
  ago,
  banner,
  btn,
  ceiling,
  chip,
  confirmLive,
  el,
  empty,
  guard,
  modeQuery,
  num,
  post,
  reconcile,
  refresh,
  scoreClass,
  setAttr,
  setClass,
  setHidden,
  setText,
  state,
  usd,
  usd4,
} from "./core.js";

const STAT_ORDER = ["qualified", "active", "discovered", "paused", "blacklisted"];

const COLUMNS = [
  { key: "sel", label: "", sortable: false, cls: "col-sel" },
  { key: "name", label: "repository", get: (r) => r.fullName.toLowerCase() },
  { key: "status", label: "status", get: (r) => r.status },
  { key: "score", label: "score", get: (r) => r.qualifyScore ?? -1, cls: "num" },
  { key: "stars", label: "★", get: (r) => r.stars ?? 0, cls: "num" },
  { key: "findings", label: "findings", get: (r) => r.findingCount ?? 0, cls: "num" },
  { key: "opps", label: "opps", get: (r) => r.opportunityCount ?? 0, cls: "num" },
  { key: "cost", label: "cost", get: (r) => r.costUsd ?? 0, cls: "num" },
  { key: "scanned", label: "last scanned", get: (r) => r.lastScannedAt || "" },
];

// ---------------------------------------------------------------------------
// Derived list
// ---------------------------------------------------------------------------

/** The repos actually on screen: status tile filter, then text filter, then the sort. */
export function visibleRepos() {
  const q = state.reposQuery.trim().toLowerCase();
  const rows = state.repos.filter((r) => {
    if (state.statusFilter && r.status !== state.statusFilter) return false;
    if (!q) return true;
    return (
      r.fullName.toLowerCase().includes(q) ||
      (r.primaryLanguage || "").toLowerCase().includes(q) ||
      (r.qualifyRationale || "").toLowerCase().includes(q)
    );
  });
  const col = COLUMNS.find((c) => c.key === state.reposSort.key);
  if (!col || !col.get) return rows;
  const dir = state.reposSort.dir;
  return rows.sort((a, b) => {
    const x = col.get(a);
    const y = col.get(b);
    if (x === y) return a.fullName.localeCompare(b.fullName);
    return (x > y ? 1 : -1) * dir;
  });
}

// ---------------------------------------------------------------------------
// Stat tiles
// ---------------------------------------------------------------------------

export function renderStats() {
  const counts = (state.status && state.status.counts) || {};
  reconcile(
    $("stats"),
    STAT_ORDER,
    (k) => k,
    (k) => {
      const node = btn("stat");
      node._n = el("div", "n");
      node._l = el("div", "l", k);
      node.appendChild(node._n);
      node.appendChild(node._l);
      node.addEventListener("click", () => {
        state.statusFilter = state.statusFilter === k ? null : k;
        renderStats();
        renderRepos();
      });
      return node;
    },
    (node, k) => {
      setText(node._n, counts[k] ?? 0);
      setAttr(node, "aria-pressed", state.statusFilter === k);
      setAttr(
        node,
        "title",
        state.statusFilter === k ? `showing ${k} only — click to clear` : `show only ${k} repos`,
      );
    },
  );
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

function renderHeader() {
  const tr = $("repos-head");
  reconcile(
    tr,
    COLUMNS,
    (c) => c.key,
    (c) => {
      const th = el("th", c.cls);
      if (c.key === "sel") {
        const all = el("input");
        all.type = "checkbox";
        all.id = "repos-all";
        all.setAttribute("aria-label", "select all visible repos");
        all.addEventListener("change", () => {
          const rows = visibleRepos();
          if (all.checked) for (const r of rows) state.selectedRepos.add(r.id);
          else for (const r of rows) state.selectedRepos.delete(r.id);
          renderRepos();
        });
        th.appendChild(all);
        th._all = all;
        return th;
      }
      if (!c.sortable && c.sortable !== undefined) {
        th.textContent = c.label;
        return th;
      }
      const b = btn("sorter", c.label);
      b.addEventListener("click", () => {
        if (state.reposSort.key === c.key) state.reposSort.dir *= -1;
        else state.reposSort = { key: c.key, dir: c.key === "name" || c.key === "status" ? 1 : -1 };
        renderRepos();
      });
      th.appendChild(b);
      th._sorter = b;
      return th;
    },
    (th, c) => {
      if (c.key === "sel") {
        const rows = visibleRepos();
        const all = rows.length > 0 && rows.every((r) => state.selectedRepos.has(r.id));
        th._all.checked = all;
        th._all.indeterminate = !all && rows.some((r) => state.selectedRepos.has(r.id));
        return;
      }
      if (!th._sorter) return;
      const active = state.reposSort.key === c.key;
      setText(th._sorter, active ? `${c.label} ${state.reposSort.dir > 0 ? "▲" : "▼"}` : c.label);
      setAttr(th, "aria-sort", active ? (state.reposSort.dir > 0 ? "ascending" : "descending") : null);
    },
  );
}

function createRepoRow() {
  const tr = el("tr", "repo-row");

  const selTd = el("td", "col-sel");
  const check = el("input");
  check.type = "checkbox";
  selTd.appendChild(check);

  const nameTd = el("td");
  const nameLine = el("div", "rt-name");
  const link = el("a");
  const langTag = el("span", "tag");
  const approvedTag = el("span", "tag ok", "approved");
  const flagTag = el("span", "tag flag", "blacklisted");
  nameLine.appendChild(link);
  nameLine.appendChild(langTag);
  nameLine.appendChild(approvedTag);
  nameLine.appendChild(flagTag);
  const rationale = el("div", "rt-sub");
  nameTd.appendChild(nameLine);
  nameTd.appendChild(rationale);

  const statusTd = el("td");
  const statusTag = el("span", "tag");
  statusTd.appendChild(statusTag);

  const scoreTd = el("td", "num");
  const score = el("span", "pill");
  scoreTd.appendChild(score);

  const starsTd = el("td", "num");
  const findingsTd = el("td", "num");
  const oppsTd = el("td", "num");
  const costTd = el("td", "num");
  const cost = el("span", "costchip");
  costTd.appendChild(cost);
  const scannedTd = el("td");

  tr.append(selTd, nameTd, statusTd, scoreTd, starsTd, findingsTd, oppsTd, costTd, scannedTd);
  tr._refs = { check, link, langTag, approvedTag, flagTag, rationale, statusTag, score, starsTd, findingsTd, oppsTd, cost, scannedTd };

  check.addEventListener("change", () => {
    if (check.checked) state.selectedRepos.add(tr._repo.id);
    else state.selectedRepos.delete(tr._repo.id);
    renderBulkBar();
    renderHeader();
  });
  return tr;
}

function updateRepoRow(tr, repo) {
  const r = tr._refs;
  tr._repo = repo;
  r.check.checked = state.selectedRepos.has(repo.id);
  r.check.setAttribute("aria-label", `select ${repo.fullName}`);

  setText(r.link, repo.fullName);
  setAttr(r.link, "href", `#/repo/${repo.id}`);
  setText(r.langTag, repo.primaryLanguage || "");
  setHidden(r.langTag, !repo.primaryLanguage);
  setHidden(r.approvedTag, !repo.workApprovedAt);
  setHidden(r.flagTag, repo.status !== "blacklisted" && !repo.rejectReason);
  setText(r.rationale, repo.qualifyRationale || "");

  setText(r.statusTag, repo.status);
  r.statusTag.className = `tag ${repo.status === "active" ? "info" : repo.status === "blacklisted" ? "flag" : ""}`;

  const s = repo.qualifyScore ?? 0;
  setText(r.score, repo.qualifyScore == null ? "—" : s);
  r.score.className = `pill ${scoreClass(s)}`;

  setText(r.starsTd, num(repo.stars));
  setText(
    r.findingsTd,
    repo.findingCount
      ? `${repo.findingCount}${repo.proposedFindingCount ? ` (${repo.proposedFindingCount} new)` : ""}`
      : "—",
  );
  setText(
    r.oppsTd,
    repo.opportunityCount
      ? `${repo.opportunityCount}${repo.electedCount ? ` (${repo.electedCount}★)` : ""}`
      : "—",
  );
  setText(r.cost, repo.costUsd > 0 ? usd4(repo.costUsd) : "$0");
  setClass(r.cost, "zero", !(repo.costUsd > 0));
  setText(r.scannedTd, ago(repo.lastScannedAt));
  setClass(tr, "selected", state.selectedRepos.has(repo.id));
}

export function renderRepos() {
  renderHeader();
  const tbody = $("repos-body");
  const rows = visibleRepos();
  setText(
    $("repos-heading"),
    state.statusFilter ? `${state.statusFilter} repositories` : "All repositories",
  );
  setText($("repos-count"), `${rows.length} of ${state.repos.length} shown`);

  if (rows.length === 0) {
    if (tbody.dataset.gfhState !== "empty") {
      tbody.dataset.gfhState = "empty";
      const tr = el("tr");
      const td = el("td");
      td.colSpan = COLUMNS.length;
      td.appendChild(
        empty(
          state.repos.length === 0
            ? "No repos yet. Run a sweep from #/discover — the free half costs nothing and tells you what the paid half would cost."
            : "Nothing matches this filter.",
        ),
      );
      tr.appendChild(td);
      tbody.replaceChildren(tr);
    }
    renderBulkBar();
    return;
  }
  if (tbody.dataset.gfhState !== "list") {
    tbody.dataset.gfhState = "list";
    tbody.replaceChildren();
  }
  reconcile(tbody, rows, (r) => r.id, createRepoRow, updateRepoRow);
  renderBulkBar();
}

// ---------------------------------------------------------------------------
// The sticky batch bar
// ---------------------------------------------------------------------------

export function renderBulkBar() {
  const bar = $("bulkbar");
  const n = state.selectedRepos.size;
  // The selection belongs to the repo table; it must not follow the operator onto another screen
  // and sit on top of that page's action bar.
  setHidden(bar, n === 0 || state.route.name !== "repos");
  if (n === 0) return;
  setText($("bulk-count"), `${n} repo${n === 1 ? "" : "s"} selected`);
  setText($("bulk-scan"), `Scan selected (${n}) — up to ${usd(n * ceiling("scan"))}`);
  setText(
    $("bulk-est"),
    `Tier 2 measures ~$0.007/repo; a repo whose digest has not changed costs $0.00`,
  );
}

export async function scanSelected(button) {
  const repoIds = [...state.selectedRepos];
  if (repoIds.length === 0) return;
  if (!confirmLive()) return;
  await guard(button, "Queueing…", async () => {
    const resp = await post(`/api/scan?${modeQuery()}`, { repoIds });
    for (const failure of resp.errors || []) banner(`#${failure.id}: ${failure.error}`, "warn");
    const started = (resp.started || []).length;
    if (started) {
      banner(
        `queued ${started} scan job${started === 1 ? "" : "s"} (${resp.mode}) — they run ` +
          `concurrently, and two jobs on one repo still serialize`,
        "ok",
      );
    }
    state.selectedRepos.clear();
    renderRepos();
    await refresh();
  });
}

export function wireRepos() {
  $("repos-filter").addEventListener("input", (event) => {
    state.reposQuery = event.currentTarget.value;
    renderRepos();
  });
  $("bulk-scan").addEventListener("click", (event) => scanSelected(event.currentTarget));
  $("bulk-clear").addEventListener("click", () => {
    state.selectedRepos.clear();
    renderRepos();
  });
}

/** Chips describing a repo's health, shared with `#/repo/:id`. */
export function healthChips(repo) {
  const wrap = el("div", "chips");
  const health = repo.health || {};
  if (repo.primaryLanguage) wrap.appendChild(chip(repo.primaryLanguage, "tag info"));
  if (health.hasContributingGuide) wrap.appendChild(chip("CONTRIBUTING"));
  if (health.hasPrTemplate) wrap.appendChild(chip("PR template"));
  if (health.hasCi) wrap.appendChild(chip("CI"));
  if (health.openIssues != null) wrap.appendChild(chip(`${num(health.openIssues)} open issues`));
  if (health.lastPushedAt) wrap.appendChild(chip(`pushed ${ago(health.lastPushedAt)}`));
  if (health.forbidsAiContributions) wrap.appendChild(chip("forbids AI contributions", "tag flag"));
  return wrap;
}
