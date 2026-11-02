/**
 * `#/repo/:id` — the assessment screen, and THE HUMAN FUNNEL GATE.
 *
 * This is where the operator's rule "money follows attention" becomes a piece of user interface.
 * Everything above this screen is automatic and effectively free: discovery and enrichment are
 * Tier 0 at zero Claude tokens, and the Tier-2 scan is one toolless haiku call over a deterministic
 * digest — ~$0.007 a repo, $0.00 when the digest has not changed. Everything below it costs real
 * money: a deep verify is agentic sonnet inside a stranger's repository with a $0.75 ceiling.
 *
 * So the ranked scan assessment lives here, with impact/effort/confidence on every row, and the ONLY
 * way past it is a human clicking a button whose label names the ceiling it authorises. There is no
 * auto-elect, no "verify all", and no force parameter anywhere on this path. `deepVerifyFinding`
 * refuses anything not elected before it clones or spawns anything, so even a hand-crafted request
 * cannot buy its way through; this screen exists to make the legitimate path fast, not to be the
 * enforcement.
 *
 * WHY FINDINGS AND OPPORTUNITIES ARE RENDERED SEPARATELY. A finding is an *assessment* — "one of
 * the biggest things to improve" — and need not carry a machine-checkable success criterion. An
 * opportunity must. Blurring them on screen is how the anti-slop rule quietly stops being true, so
 * they are two lists with two different vocabularies and one gate between them.
 */

import {
  $,
  ago,
  api,
  banner,
  btn,
  card,
  chip,
  confirmLive,
  copyButton,
  el,
  empty,
  gateStateOf,
  guard,
  magnitude,
  modeQuery,
  mount,
  num,
  openSheet,
  oppTypeLabel,
  post,
  refresh,
  row,
  scoreClass,
  state,
  table,
  usd,
  usd4,
  when,
} from "./core.js";
import { healthChips } from "./repos.js";

export async function loadRepo(id) {
  state.repoDetail = await api(`/api/repos/${id}`);
  renderRepo();
}

function reload() {
  const id = state.route.id;
  return loadRepo(id).then(() => refresh().catch(() => {}));
}

export function renderRepo() {
  const root = $("repo");
  const d = state.repoDetail;
  if (!d) {
    mount(root, empty("loading…"));
    return;
  }
  mount(
    root,
    crumbs(d.repo),
    header(d),
    gateCard(d),
    qualifyCard(d),
    scanCard(d),
    digestCard(d),
    findingsCard(d),
    opportunitiesCard(d),
    runsCard(d),
  );
}

function crumbs(repo) {
  const node = el("div", "crumbs");
  const back = el("a", null, "← all repositories");
  back.href = "#/repos";
  node.appendChild(back);
  node.appendChild(el("span", null, "  /  "));
  const out = el("a", null, `${repo.fullName} on GitHub ↗`);
  out.href = repo.url;
  out.target = "_blank";
  out.rel = "noopener";
  node.appendChild(out);
  return node;
}

function header(d) {
  const { repo, cost } = d;
  const wrap = el("div", "page-head");

  const score = el("div", `score ${scoreClass(repo.qualifyScore ?? 0)}`);
  score.textContent = repo.qualifyScore == null ? "—" : repo.qualifyScore;
  score.title = "qualify score, 0–100";

  const mid = el("div");
  mid.appendChild(el("h2", "detail-title", repo.fullName));
  const chips = el("div", "chips");
  chips.appendChild(chip(repo.status, `tag ${repo.status === "active" ? "info" : ""}`));
  chips.appendChild(chip(`${num(repo.stars)}★`));
  chips.appendChild(
    chip(
      repo.workApprovedAt ? "approved for work" : "not approved for work",
      `tag ${repo.workApprovedAt ? "ok" : "amber"}`,
    ),
  );
  if (repo.defaultBranch) chips.appendChild(chip(`base ${repo.defaultBranch}`));
  mid.appendChild(chips);
  mid.appendChild(healthChips(repo));

  const money = el("div", "money-col");
  money.appendChild(el("div", "money-total", usd4(cost.totalUsd)));
  const split = el("div", "money-split");
  split.appendChild(chip(`scan ${usd4(cost.scanUsd)}`, "tag"));
  split.appendChild(chip(`deep ${usd4(cost.deepUsd)}`, "tag"));
  split.appendChild(chip(`generate ${usd4(cost.generateUsd)}`, "tag"));
  money.appendChild(split);
  money.appendChild(
    el("div", "muted small", `scanned ${ago(cost.lastScannedAt)} · deep ${ago(cost.lastDeepAnalyzedAt)}`),
  );

  wrap.append(score, mid, money);
  return wrap;
}

/** GATE 1 of 2 — may we open pull requests in this project at all? */
function gateCard(d) {
  const repo = d.repo;
  const bar = el("div", "toolbar");
  const approved = !!repo.workApprovedAt;
  const button = btn(approved ? "ghost" : "good", approved ? "Withdraw repo approval" : "Approve repo for work");
  button.disabled = repo.status === "blacklisted" || !!repo.rejectReason;
  button.title = approved
    ? `approved ${when(repo.workApprovedAt)}${repo.workApprovedBy ? ` by ${repo.workApprovedBy}` : ""}`
    : "Generate refuses on every opportunity in this repo until this is set. Free and reversible.";
  button.addEventListener("click", () =>
    guard(button, "Saving…", async () => {
      if (approved) {
        const result = await openSheet({
          title: `Withdraw approval for ${repo.fullName}?`,
          intro:
            "Generate will refuse on every opportunity in this repo until it is approved again. " +
            "Nothing already generated is deleted.",
          fields: [{ name: "reason", kind: "text", label: "Reason (recorded verbatim)", value: "" }],
          danger: true,
          confirmLabel: "Withdraw approval",
        });
        if (!result) return;
        await post(`/api/repos/${repo.id}/unapprove-for-work`, { reason: result.reason || null });
      } else {
        await post(`/api/repos/${repo.id}/approve-for-work`, {});
        banner(`${repo.fullName} approved for work`, "ok");
      }
      await reload();
    }),
  );
  bar.appendChild(button);
  if (repo.workApprovalNote) bar.appendChild(el("span", "muted small", `note: ${repo.workApprovalNote}`));

  const note = el(
    "p",
    "muted small",
    "Qualifying a repo is a machine judgment about project health. Approving it for work is a human " +
      "judgment about whether we should contribute here at all — deliberately not the same signal. " +
      "Gate 2 (this exact diff may be pushed) lives on each opportunity.",
  );
  return card("Gate 1 — approve this project for work", bar, note);
}

function qualifyCard(d) {
  const repo = d.repo;
  const parts = [];
  if (repo.qualifyRationale) parts.push(el("p", "lede", repo.qualifyRationale));
  else parts.push(el("p", "muted", "No qualify rationale recorded — this repo has not been through research."));

  if (repo.entryPoints && repo.entryPoints.length) {
    const list = el("ul", "pathlist");
    for (const entry of repo.entryPoints) list.appendChild(el("li", "mono", entry));
    parts.push(el("h4", null, "Entry points suggested during qualification"));
    parts.push(list);
    parts.push(
      el(
        "p",
        "muted small",
        "These were generated and paid for by the qualify call. They are threaded into the digest, " +
          "the scan prompt and the deep prompt's “where to look first” block — the cheapest cost " +
          "lever in the system is telling the analyzer where to look.",
      ),
    );
  }
  if (repo.rejectReason) {
    const callout = el("div", "callout bad");
    callout.appendChild(el("b", null, "permanently excluded · "));
    callout.appendChild(el("span", null, repo.rejectReason));
    parts.push(callout);
  }
  return card("Qualification", ...parts);
}

/** TIER 2 — the cheap assessment pass, and the zero-call short circuit made visible. */
function scanCard(d) {
  const bar = el("div", "toolbar");
  const scanBtn = btn(null, `Scan — up to ${usd(d.ceilings.scan)}`);
  scanBtn.title =
    "One toolless call over the deterministic digest. Free outright when the digest has not changed.";
  scanBtn.addEventListener("click", () =>
    guard(scanBtn, "Queueing…", async () => {
      if (!confirmLive()) return;
      const resp = await post(`/api/repos/${d.repo.id}/scan?${modeQuery()}`);
      banner(`scan queued as job #${resp.jobId} (${resp.mode})`, "ok");
      await refresh();
    }),
  );

  const forceBtn = btn("ghost", "Re-scan (force a paid call)");
  forceBtn.title =
    "Ignores the digest-unchanged short circuit and re-asks the model about bytes it has already " +
    "seen. Cheap, but not free.";
  forceBtn.addEventListener("click", () =>
    guard(forceBtn, "Queueing…", async () => {
      if (!confirmLive()) return;
      const resp = await post(`/api/repos/${d.repo.id}/scan?${modeQuery()}&force=1`);
      banner(`forced scan queued as job #${resp.jobId} (${resp.mode})`, "ok");
      await refresh();
    }),
  );

  bar.append(scanBtn, forceBtn);

  const status = el("div", "callout");
  if (!d.repo.digestHash) {
    status.className = "callout amber";
    status.textContent =
      "No digest on file yet. The first scan computes one (Tier 0, zero tokens) before it calls anything.";
  } else if (d.findings.length === 0) {
    status.className = "callout";
    status.textContent = `Digest ${d.repo.digestHash} is on file with no findings — a scan would cost one call.`;
  } else if (d.findingsCurrent) {
    status.className = "callout good";
    status.textContent =
      `Digest ${d.repo.digestHash} unchanged and ${d.findings.length} finding(s) already on file — ` +
      "re-scanning this repo costs $0.00 and makes no call at all.";
  } else {
    status.className = "callout amber";
    status.textContent =
      `The repo has moved since some of these findings were assessed (current digest ${d.repo.digestHash}). ` +
      "A scan would refresh them for one call.";
  }
  if (d.digestUnreadable) {
    const warn = el("div", "callout amber");
    warn.textContent =
      "A digest is stored but predates the current format, so it is being ignored rather than " +
      "half-read. The next scan recomputes it.";
    return card("Tier 2 — assessment", bar, status, warn);
  }
  return card("Tier 2 — assessment", bar, status);
}

/** The Tier-0 digest: what the model was actually shown. Collapsed by default; it is dense. */
function digestCard(d) {
  if (!d.digest) {
    return card(
      "Tier 0 — digest",
      empty("No digest yet. It is computed from the clone with git and regex — zero Claude tokens."),
    );
  }
  const g = d.digest;
  const details = el("details", "fold");
  if (state.digestOpen) details.open = true;
  details.addEventListener("toggle", () => {
    state.digestOpen = details.open;
  });
  const summary = el("summary");
  summary.appendChild(
    el(
      "span",
      null,
      `${num(g.fileCount)} tracked files · ${Object.keys(g.languages || {}).length} languages · ` +
        `${num(g.activity?.commits ?? 0)} commits/${g.activity?.windowDays ?? 90}d · hash ${g.hash}`,
    ),
  );
  details.appendChild(summary);

  const body = el("div", "digest-body");

  body.appendChild(subhead("Detected commands"));
  const cmds = el("dl", "kv wide");
  for (const kind of ["test", "lint", "build"]) {
    const value = g.commands && g.commands[kind];
    cmds.appendChild(el("dt", null, kind));
    const dd = el("dd");
    if (value) {
      dd.appendChild(el("code", null, value));
      dd.appendChild(copyButton(() => value));
      const source = g.commandSource && g.commandSource[kind];
      if (source) dd.appendChild(el("span", "muted small", `from ${source}`));
    } else {
      dd.appendChild(el("span", "muted", "not detected"));
    }
    cmds.appendChild(dd);
  }
  body.appendChild(cmds);

  body.appendChild(subhead("Shape"));
  body.appendChild(histogram(g.languages, "languages"));
  body.appendChild(histogram(g.directories, "top-level directories"));

  if (g.churn && g.churn.length) {
    body.appendChild(subhead("Churn — where the work has actually been happening"));
    body.appendChild(pathList(g.churn, g.churnCounts, "commits"));
  }
  if (g.debt && g.debt.total) {
    body.appendChild(subhead(`Admitted debt — ${num(g.debt.total)} TODO/FIXME markers`));
    body.appendChild(
      pathList(
        (g.debt.topFiles || []).map((f) => f.path),
        Object.fromEntries((g.debt.topFiles || []).map((f) => [f.path, f.count])),
        "markers",
      ),
    );
  }

  body.appendChild(subhead("Dependencies and activity"));
  const facts = el("dl", "kv wide");
  kvText(facts, "manager", g.deps?.manager || "unknown");
  kvText(facts, "direct deps", g.deps?.directCount == null ? "unknown" : num(g.deps.directCount));
  kvText(
    facts,
    "lockfile",
    g.deps?.lockfile ? `${g.deps.lockfile} (${g.deps.lockfileAgeDays ?? "?"}d old)` : "none committed",
  );
  kvText(facts, "commits", `${num(g.activity?.commits ?? 0)} by ${num(g.activity?.authors ?? 0)} authors`);
  kvText(facts, "last commit", when(g.activity?.lastCommitAt));
  kvText(facts, "shallow clone", g.activity?.shallow ? "yes — churn is unreliable" : "no");
  kvText(facts, "manifests", (g.manifests || []).join(", ") || "none");
  kvText(facts, "CI", (g.ci || []).join(", ") || "none detected");
  body.appendChild(facts);

  if (g.ciRunLines && g.ciRunLines.length) {
    body.appendChild(subhead("CI run: lines, verbatim"));
    const pre = el("pre", "code");
    pre.textContent = g.ciRunLines.join("\n");
    body.appendChild(pre);
  }
  if (g.readmeHead) {
    body.appendChild(subhead("README head"));
    const pre = el("pre", "code");
    pre.textContent = g.readmeHead;
    body.appendChild(pre);
  }
  if (g.notes && g.notes.length) {
    const callout = el("div", "callout amber");
    callout.appendChild(el("b", null, "gaps in this digest — treat as UNKNOWN, not as absent · "));
    callout.appendChild(el("span", null, g.notes.join(" · ")));
    body.appendChild(callout);
  }

  details.appendChild(body);
  return card("Tier 0 — digest (zero Claude tokens)", details);
}

function subhead(text) {
  return el("h4", null, text);
}

function kvText(dl, label, value) {
  dl.appendChild(el("dt", null, label));
  dl.appendChild(el("dd", null, value));
}

/** A labelled bar chart over a `{ key: count }` histogram. */
function histogram(map, label) {
  const entries = Object.entries(map || {}).sort((a, b) => b[1] - a[1]);
  const wrap = el("div", "hist");
  wrap.appendChild(el("div", "hist-l", label));
  if (!entries.length) {
    wrap.appendChild(el("div", "muted small", "none"));
    return wrap;
  }
  const max = entries[0][1] || 1;
  for (const [key, count] of entries.slice(0, 12)) {
    const line = el("div", "hist-row");
    line.appendChild(el("span", "hist-k", key));
    const bar = el("span", "hist-b");
    const fill = el("i");
    fill.style.width = `${Math.max(2, (count / max) * 100)}%`;
    bar.appendChild(fill);
    line.appendChild(bar);
    line.appendChild(el("span", "hist-n", num(count)));
    wrap.appendChild(line);
  }
  return wrap;
}

function pathList(paths, counts, unit) {
  const list = el("ul", "pathlist");
  for (const path of paths.slice(0, 12)) {
    const li = el("li", "mono");
    li.appendChild(el("span", null, path));
    const n = counts && counts[path];
    if (n != null) li.appendChild(el("span", "muted small", ` ${num(n)} ${unit}`));
    list.appendChild(li);
  }
  return list;
}

// ---------------------------------------------------------------------------
// Findings — the ranked assessment and the gate itself
// ---------------------------------------------------------------------------

/**
 * Strip the mode namespace from a stored digest key.
 *
 * Mirrors `baseDigestHash` in src/store/scan.ts. Offline findings are keyed `stub:<hash>` so they
 * can never satisfy the paid scan's zero-call short circuit; that prefix says which scanner ran,
 * not that the clone changed, so freshness comparisons must ignore it.
 *
 * @param {string|null|undefined} key
 * @returns {string|null}
 */
function baseDigest(key) {
  if (key == null) return null;
  return key.startsWith("stub:") ? key.slice(5) : key;
}

const FINDING_TAG = {
  proposed: ["tag", "proposed"],
  elected: ["tag ok", "★ elected"],
  promoted: ["tag info", "promoted to an opportunity"],
  dismissed: ["tag flag", "✕ dismissed"],
};

function findingsCard(d) {
  if (!d.findings.length) {
    return card(
      "Tier 2 findings — the biggest things to improve",
      empty(
        "No assessment yet. Scan this repo (one toolless call over the digest) to get a ranked list " +
          "of what is worth fixing. Nothing here is criterion-gated — that is the point of the tier.",
      ),
    );
  }
  const list = el("div", "findings");
  for (const finding of d.findings) list.appendChild(findingRow(finding, d));
  const note = el(
    "p",
    "muted small",
    "A finding is an ASSESSMENT and is deliberately a different kind of thing from an opportunity: " +
      "it need not carry a machine-checkable success criterion, so it can never reach the code " +
      "generator directly. Electing one authorises a deep verify against real source, which is the " +
      "only path from an assessment to a criterion-gated work item.",
  );
  return card(`Tier 2 findings — ${d.findings.length} assessed`, list, note);
}

function findingRow(finding, d) {
  const node = el("article", `finding ${finding.status}`);

  const head = el("div", "finding-head");
  head.appendChild(el("h4", "finding-title", finding.headline));
  const [tagCls, tagText] = FINDING_TAG[finding.status] || ["tag", finding.status];
  head.appendChild(chip(tagText, tagCls));
  if (finding.area) head.appendChild(chip(finding.area, "tag info"));
  if (finding.suggestedType) head.appendChild(chip(oppTypeLabel(finding.suggestedType), "otype"));
  node.appendChild(head);

  const mags = el("div", "mags");
  mags.appendChild(magnitude("impact", finding.impact, "impact"));
  mags.appendChild(magnitude("effort", finding.effort, "effort"));
  mags.appendChild(magnitude("confidence", finding.confidence, "confidence"));
  node.appendChild(mags);

  node.appendChild(el("p", "finding-body", finding.rationale));

  if (finding.entryPaths && finding.entryPaths.length) {
    const paths = el("div", "chips");
    paths.appendChild(el("span", "muted small", "start at"));
    for (const path of finding.entryPaths) paths.appendChild(chip(path, "tag mono"));
    node.appendChild(paths);
  }
  if (finding.verifyHint) {
    const hint = el("div", "cmdline");
    hint.appendChild(el("code", null, finding.verifyHint));
    hint.appendChild(el("span", "spacer"));
    hint.appendChild(copyButton(() => finding.verifyHint, "copy"));
    node.appendChild(hint);
  }
  // Findings recorded offline carry a `stub:` namespace on their digest key so an offline fixture
  // can never satisfy the paid scan's zero-call short circuit. That namespace is a fact about the
  // scanner, not about the clone, so it must not read as "the repo has moved".
  if (baseDigest(finding.digestHash) !== baseDigest(d.repo.digestHash)) {
    node.appendChild(
      el(
        "div",
        "callout amber small",
        `Assessed against digest ${finding.digestHash}, which is not the one currently on file — ` +
          "the repo has moved since. Re-scan to refresh it.",
      ),
    );
  }

  node.appendChild(findingActions(finding, d));
  node.appendChild(
    el("div", "muted small", `finding #${finding.id} · first seen ${ago(finding.createdAt)}`),
  );
  return node;
}

/**
 * The gate controls.
 *
 * The primary button always names the ceiling it authorises, because the click IS the spending
 * decision and a ceiling discovered afterwards is not a decision aid. "Elect only" exists so an
 * operator can stage a batch of decisions without paying for any of them yet — electing is free,
 * instant and reversible, and nothing in the system spends on an elected finding until a deep
 * verify is explicitly started.
 */
function findingActions(finding, d) {
  const bar = el("div", "finding-actions");
  const ceilingUsd = d.ceilings.deep;
  const busy = state.jobs.some(
    (j) => j.findingId === finding.id && (j.state === "running" || j.state === "queued"),
  );

  if (finding.status === "promoted") {
    const promoted = (d.opportunities || []).filter((o) => o.findingId === finding.id);
    for (const opp of promoted) {
      const link = el("a", "linkbtn", `Review opportunity #${opp.id} →`);
      link.href = `#/opportunity/${opp.id}`;
      bar.appendChild(link);
    }
    if (!promoted.length) bar.appendChild(el("span", "muted small", "promoted — see the opportunities below"));
    return bar;
  }

  if (finding.status === "dismissed") {
    const undo = btn("ghost sm", "Re-elect");
    undo.title = "Dismissing is reversible — this puts the finding back in play without spending anything.";
    undo.addEventListener("click", () =>
      guard(undo, "…", async () => {
        await post(`/api/findings/${finding.id}/elect`, {});
        await reload();
      }),
    );
    bar.appendChild(undo);
    return bar;
  }

  const primary = btn(
    "good sm",
    finding.status === "elected"
      ? `Deep verify — up to ${usd(ceilingUsd)}`
      : `Elect → deep verify — up to ${usd(ceilingUsd)}`,
  );
  primary.disabled = busy;
  primary.title = busy
    ? "a deep verify is already queued or running for this finding"
    : `Runs agentic sonnet against the real source with --max-budget-usd ${ceilingUsd}. ` +
      "A finding that does not survive contact with the source produces no opportunity, which is " +
      "the cheapest possible outcome and not a failure.";
  primary.addEventListener("click", () =>
    guard(primary, "Starting…", async () => {
      if (!confirmLive()) return;
      const confirmed = await openSheet({
        title: `Deep verify: ${finding.headline}`,
        intro: [
          `This runs the deep tier against ${d.repo.fullName} with a hard ceiling of ${usd(ceilingUsd)} ` +
            `per call (--max-budget-usd), in ${state.mode.toUpperCase()} mode.`,
          "It reads real source to decide whether the assessment is true and whether it can be " +
            "expressed as a criterion-gated opportunity. It writes nothing to GitHub.",
        ],
        confirmLabel: `Elect and verify — up to ${usd(ceilingUsd)}`,
        danger: state.mode === "live",
      });
      if (!confirmed) return;
      if (finding.status !== "elected") await post(`/api/findings/${finding.id}/elect`, {});
      const resp = await post(`/api/findings/${finding.id}/deep-verify?${modeQuery()}`);
      banner(`deep verify queued as job #${resp.jobId} (${resp.mode})`, "ok");
      await reload();
    }),
  );
  bar.appendChild(primary);

  if (finding.status !== "elected") {
    const electOnly = btn("ghost sm", "Elect only");
    electOnly.title = "Free and reversible. Stages the decision without starting any spend.";
    electOnly.addEventListener("click", () =>
      guard(electOnly, "…", async () => {
        await post(`/api/findings/${finding.id}/elect`, {});
        await reload();
      }),
    );
    bar.appendChild(electOnly);
  }

  const dismiss = btn("danger sm", "Dismiss");
  dismiss.title = "Never propose or spend on this again. Reversible.";
  dismiss.addEventListener("click", () =>
    guard(dismiss, "…", async () => {
      await post(`/api/findings/${finding.id}/dismiss`, {});
      await reload();
    }),
  );
  bar.appendChild(dismiss);
  return bar;
}

// ---------------------------------------------------------------------------
// Opportunities
// ---------------------------------------------------------------------------

function opportunitiesCard(d) {
  if (!d.opportunities.length) {
    return card(
      "Opportunities — criterion-gated work items",
      empty(
        "None yet. These are produced by the deep tier and every one carries an objective, " +
          "machine-checkable success criterion; without that, generate never runs.",
      ),
    );
  }
  const t = table(["type", "title", "success criterion", "gate", "status", ""]);
  for (const opp of d.opportunities) {
    const gate = gateStateOf(opp);
    const link = el("a", null, opp.title);
    link.href = `#/opportunity/${opp.id}`;
    const review = el("a", "linkbtn", "Review →");
    review.href = `#/opportunity/${opp.id}`;
    t.tbody.appendChild(
      row([
        chip(oppTypeLabel(opp.type), "otype"),
        link,
        el("span", "muted", opp.successCriterion),
        chip(
          gate === "elected" ? "★ elected" : gate === "dismissed" ? "✕ dismissed" : "○ not elected",
          `tag ${gate === "elected" ? "ok" : gate === "dismissed" ? "flag" : ""}`,
        ),
        opp.status,
        review,
      ]),
    );
  }
  return card(`Opportunities — ${d.opportunities.length}`, t.wrap);
}

function runsCard(d) {
  if (!d.runs.length) return null;
  const t = table(["when", "stage", "tier", "model", "provider", "ok", "cost", "detail"]);
  for (const run of d.runs) {
    const provider = el("td", run.provider && run.provider !== "firstParty" ? "bad" : "");
    provider.textContent = run.provider || "—";
    t.tbody.appendChild(
      row([
        when(run.createdAt),
        run.stage,
        run.tier || "—",
        run.model || "—",
        provider,
        el("span", run.ok ? "ok" : "bad", run.ok ? "yes" : "no"),
        run.costUsd == null ? "—" : usd4(run.costUsd),
        el("span", "muted", run.detail || ""),
      ]),
    );
  }
  return card(`Runs that spent on ${d.repo.fullName}`, t.wrap);
}
