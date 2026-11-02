/**
 * `#/opportunity/:id` — the payoff screen, and the whole point of G4.
 *
 * The operator's requirement is to see the AI's proposed change AGAINST THEIR LOCAL GIT and approve
 * it by hand. So this screen is built around three facts and nothing else: what was promised (the
 * success criterion), what actually exists on disk (the local-git panel and the unified diff), and
 * what happens next (the sticky action bar).
 *
 * THREE THINGS THAT ARE DELIBERATE.
 *
 * 1. THE `file://` PROBLEM IS SOLVED, NOT PAPERED OVER. A browser silently refuses to navigate to
 *    `file://` from an `http://` origin — it does not error, it just does nothing, which is the
 *    worst possible failure for a "click to open your change" affordance. The in-browser diff is the
 *    primary surface; the copy-path chip and the SERVER-SPAWNED editor are the OS handoff.
 *
 * 2. STALENESS IS LOUD. `dirty` only catches UNCOMMITTED work. A commit made in the worktree — which
 *    this screen actively invites — moves the branch and leaves the tree clean, so the stored patch
 *    would otherwise be presented as current with no signal at all. `local.stale` is rendered first,
 *    above everything it invalidates.
 *
 * 3. APPROVE IS TWO STEPS AND NAMES ITS BLAST RADIUS. The confirm sheet states the fork, head
 *    branch, base repo and base branch, carries an EDITABLE PR title and body — the operator edits
 *    the exact text that will be posted — and its primary button reads
 *    "Approve — this authorizes a push to <fork>". The approval is pinned to the head sha and voids
 *    the moment the branch moves. Submit itself is NOT on this screen: it is the one irreversible
 *    action in the system and stays a deliberate command-line act.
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
  GATE_LABEL,
  guard,
  kvRow,
  magnitude,
  modeQuery,
  mount,
  openSheet,
  oppTypeLabel,
  post,
  refresh,
  row,
  setAttr,
  state,
  table,
  usd,
  usd4,
  when,
} from "./core.js";
import { parseUnified, renderDiff } from "./diff.js";

const STEPS = [
  "identified",
  "generating",
  "generated",
  "validating",
  "validated",
  "approved",
  "submitted",
];
const FAILED_STATUSES = ["ignored", "discarded", "withdrawn", "rejected", "changes_requested"];

export async function loadOpportunity(id) {
  const detail = await api(`/api/opportunities/${id}`);
  state.detail = detail;
  renderOpportunity();
  if (detail.local && detail.local.diffAvailable) {
    try {
      const res = await fetch(`/api/opportunities/${id}/diff`);
      state.diff = res.ok
        ? {
            text: await res.text(),
            truncated: res.headers.get("x-gfh-diff-truncated") === "true",
            bytes: Number(res.headers.get("x-gfh-diff-bytes") || 0),
          }
        : null;
    } catch (err) {
      state.diff = null;
      banner(`could not load the patch: ${err.message}`, "warn");
    }
    renderDiffPanel();
  }
}

const reload = () => loadOpportunity(state.route.id).then(() => refresh().catch(() => {}));

export function renderOpportunity() {
  const root = $("detail");
  if (!state.detail) {
    mount(root, empty("loading…"));
    return;
  }
  const d = state.detail;
  mount(
    root,
    crumbs(d),
    header(d),
    stepper(d.opportunity.status),
    criterionCard(d),
    gateCard(d),
    localCard(d),
    diffCard(d),
    validationCard(d),
    actionBar(d),
    runsCard(d),
  );
  renderDiffPanel();
}

function crumbs(d) {
  const node = el("div", "crumbs");
  const back = el("a", null, "← all repositories");
  back.href = "#/repos";
  node.appendChild(back);
  node.appendChild(el("span", null, "  /  "));
  const repoLink = el("a", null, d.repo.fullName);
  repoLink.href = `#/repo/${d.repo.id}`;
  node.appendChild(repoLink);
  return node;
}

function header(d) {
  const { opportunity: opp, repo } = d;
  const wrap = el("div");
  wrap.appendChild(el("h2", "detail-title", opp.title));
  const chips = el("div", "chips");
  chips.appendChild(chip(oppTypeLabel(opp.type), "otype"));
  chips.appendChild(chip(`status ${opp.status}`));
  const gate = gateStateOf(opp);
  chips.appendChild(
    chip(GATE_LABEL[gate], `tag ${gate === "elected" ? "ok" : gate === "dismissed" ? "flag" : ""}`),
  );
  chips.appendChild(
    chip(
      repo.workApprovedAt ? "repo approved for work" : "repo not approved",
      `tag ${repo.workApprovedAt ? "ok" : "amber"}`,
    ),
  );
  if (opp.findingId != null) chips.appendChild(chip(`from finding #${opp.findingId}`, "tag info"));
  wrap.appendChild(chips);

  if (opp.impact != null || opp.effort != null || opp.confidence != null) {
    const mags = el("div", "mags");
    if (opp.impact != null) mags.appendChild(magnitude("impact", opp.impact, "impact"));
    if (opp.effort != null) mags.appendChild(magnitude("effort", opp.effort, "effort"));
    if (opp.confidence != null) mags.appendChild(magnitude("confidence", opp.confidence, "confidence"));
    wrap.appendChild(mags);
  }
  return wrap;
}

function stepper(status) {
  const container = el("div", "stepper");
  container.setAttribute("aria-label", "opportunity progress");
  const failed = FAILED_STATUSES.includes(status);
  const index = STEPS.indexOf(status);
  STEPS.forEach((label, i) => {
    if (i > 0) container.appendChild(el("span", "step-sep"));
    const node = el("span", "step");
    node.appendChild(el("span", "num", String(i + 1)));
    node.appendChild(el("span", null, label));
    if (index >= 0 && i < index) node.classList.add("done");
    else if (index >= 0 && i === index) node.classList.add("current");
    container.appendChild(node);
  });
  if (failed) {
    container.appendChild(el("span", "step-sep"));
    const node = el("span", "step failed");
    node.appendChild(el("span", "num", "!"));
    node.appendChild(el("span", null, status));
    container.appendChild(node);
  }
  return container;
}

function criterionCard(d) {
  const opp = d.opportunity;
  const crit = el("div", "crit");
  crit.appendChild(el("b", null, "must be objectively true after the change · "));
  crit.appendChild(el("span", null, opp.successCriterion));
  const desc = el("p", "muted", opp.description);
  desc.style.marginBottom = "0";
  return card("Success criterion", crit, desc);
}

/** GATE 1 of 2 — which work gets done. Free, reversible, and required before any generate spend. */
function gateCard(d) {
  const { opportunity: opp, repo, gate } = d;
  const gateState = gateStateOf(opp);
  const bar = el("div", "toolbar");

  const electBtn = btn(
    gateState === "elected" ? "ghost" : "good",
    gateState === "elected" ? "Elected ✓" : `Elect — up to ${usd(gate.generateCeilingUsd)}`,
  );
  electBtn.title =
    gateState === "elected"
      ? `elected ${when(opp.electedAt)}${opp.electedBy ? ` by ${opp.electedBy}` : ""} — re-electing is a no-op`
      : `Authorise generate to spend up to ${usd(gate.generateCeilingUsd)} on this opportunity. Free and reversible.`;
  electBtn.addEventListener("click", () =>
    guard(electBtn, "Electing…", async () => {
      await post(`/api/opportunities/${opp.id}/elect`, {});
      await reload();
    }),
  );

  const dismissBtn = btn("danger", "Dismiss");
  dismissBtn.disabled = gateState === "dismissed";
  dismissBtn.addEventListener("click", () =>
    guard(dismissBtn, "Dismissing…", async () => {
      const result = await openSheet({
        title: "Dismiss this opportunity?",
        intro: "Nothing is deleted; it stops being a candidate for generate.",
        fields: [{ name: "reason", kind: "text", label: "Reason (optional, recorded verbatim)" }],
        danger: true,
        confirmLabel: "Dismiss",
      });
      if (!result) return;
      await post(`/api/opportunities/${opp.id}/dismiss`, {
        reason: result.reason || "dismissed by the operator",
      });
      await reload();
    }),
  );

  const repoBtn = btn("ghost", repo.workApprovedAt ? "Withdraw repo approval" : "Approve repo for work");
  repoBtn.disabled = repo.status === "blacklisted" || !!repo.rejectReason;
  repoBtn.addEventListener("click", () =>
    guard(repoBtn, "Saving…", async () => {
      const path = repo.workApprovedAt ? "unapprove-for-work" : "approve-for-work";
      await post(`/api/repos/${repo.id}/${path}`, {});
      await reload();
    }),
  );

  bar.append(electBtn, dismissBtn, repoBtn);

  const verdict = el("p", gate.passes ? "callout good" : "callout amber");
  verdict.textContent = gate.passes
    ? "Both pre-spend gates pass — generate may spend on this opportunity."
    : `Blocked: ${gate.blockedReason}. Generate refuses before a worktree exists and before any ` +
      "process is spawned, so a blocked click costs nothing.";

  const note = el(
    "p",
    "muted small",
    "Gate 2 — “this exact diff may be pushed” — is the Approve button in the action bar below. The " +
      "two are different decisions and are deliberately not the same control.",
  );
  return card("Gate 1 — election (which work gets done)", bar, verdict, note);
}

/** The LOCAL GIT panel: worktree, branch, base..head, copy chips, Open in editor. */
function localCard(d) {
  const { opportunity: opp, local } = d;
  if (!local.available) {
    return card(
      "Local git",
      empty(
        "No worktree yet. Generate creates an isolated checkout under data/worktrees and writes the " +
          "unified patch to data/diffs — nothing touches the shared analyze clone.",
      ),
    );
  }

  const parts = [];
  const warn = el("div", "chips");
  if (!local.exists) {
    warn.appendChild(chip("worktree missing on disk — reclaimed by the boot sweep", "tag flag"));
  }
  if (local.dirty) warn.appendChild(chip("worktree is dirty — uncommitted changes present", "tag amber"));
  if (local.stale) {
    warn.appendChild(
      chip(
        "branch has moved since this patch was generated — the diff below is NOT what is on the branch",
        "tag amber",
      ),
    );
  }
  const undeclared = (opp.artifact && opp.artifact.undeclaredFiles) || [];
  if (undeclared.length) {
    warn.appendChild(chip(`${undeclared.length} file(s) touched but not declared by the model`, "tag amber"));
  }
  if (warn.children.length) parts.push(warn);

  const dl = el("dl", "kv");
  kvRow(dl, "worktree", local.worktreePath);
  kvRow(dl, "branch", local.branch);
  kvRow(dl, "base", local.baseSha);
  kvRow(dl, "head (live)", local.headSha);
  if (local.stale) kvRow(dl, "head (patch)", local.recordedHeadSha || "—");
  kvRow(dl, "range", local.range);
  if (undeclared.length) {
    dl.appendChild(el("dt", null, "undeclared"));
    const dd = el("dd");
    dd.appendChild(el("span", "mono", undeclared.join(", ")));
    dl.appendChild(dd);
  }
  parts.push(dl);

  const cmd = el("div", "cmdline");
  cmd.appendChild(el("code", null, local.gitDiffCommand));
  cmd.appendChild(el("span", "spacer"));
  cmd.appendChild(copyButton(() => local.gitDiffCommand, "copy command"));
  parts.push(cmd);

  const openRow = el("div", "toolbar");
  const openBtn = btn("ghost", "Open in editor");
  openBtn.disabled = !local.editorConfigured || !local.exists;
  setAttr(
    openBtn,
    "title",
    local.editorConfigured
      ? `spawns: ${local.editorCommand}  (server-side — a browser cannot navigate file:// from http://)`
      : 'no editor configured. Set GFH_EDITOR="code -g" or add "editorCommand" to config/brief.json.',
  );
  openBtn.addEventListener("click", () =>
    guard(openBtn, "Opening…", async () => {
      const result = await post("/api/open-local", { opportunityId: opp.id });
      banner(`launched: ${result.command}`, "ok");
    }),
  );
  openRow.appendChild(openBtn);
  openRow.appendChild(copyButton(() => local.worktreePath, "copy path"));
  openRow.appendChild(
    el(
      "span",
      "muted small",
      "Browsers block file:// links from an http:// page — copy the path, or let the server launch your editor.",
    ),
  );
  parts.push(openRow);

  return card("Local git", ...parts);
}

function diffCard(d) {
  const opp = d.opportunity;
  const parts = [];
  if (opp.artifact && opp.artifact.summary) parts.push(el("p", "muted", opp.artifact.summary));
  if (opp.artifact && opp.artifact.reason && !opp.headSha) {
    const declined = el("div", "callout amber");
    declined.textContent = `The model declined in scope: ${opp.artifact.reason}`;
    parts.push(declined);
  }
  const mount_ = el("div");
  mount_.id = "diffmount";
  parts.push(mount_);
  return card("Proposed change", ...parts);
}

export function renderDiffPanel() {
  const node = $("diffmount");
  const detail = state.detail;
  if (!node || !detail) return;
  if (!detail.local.diffAvailable) {
    node.replaceChildren(
      empty(
        detail.opportunity.headSha
          ? "The patch artifact is missing from data/diffs — re-generate to rebuild it."
          : "Nothing generated yet.",
      ),
    );
    return;
  }
  if (!state.diff) {
    node.replaceChildren(empty("loading patch…"));
    return;
  }
  const warnings = [];
  // Named first because it invalidates everything below it: this patch is not the branch.
  if (detail.local.stale) {
    warnings.push("STALE — the branch has moved past this patch; this is not what would be pushed");
  }
  if (detail.local.dirty) warnings.push("worktree dirty");
  const undeclared = (detail.opportunity.artifact && detail.opportunity.artifact.undeclaredFiles) || [];
  if (undeclared.length) warnings.push(`${undeclared.length} undeclared file(s)`);
  renderDiff(node, parseUnified(state.diff.text), {
    truncated: state.diff.truncated,
    bytes: state.diff.bytes,
    warnings,
  });
}

/** Validation evidence for the exact generated head. */
function validationCard(d) {
  const validation = d.opportunity.validation;
  if (!validation) {
    return card(
      "Validation",
      empty(
        "No test/lint/build run is recorded. Validate compares the pinned base and generated head " +
          "in Docker, then runs a fresh adversarial review.",
      ),
    );
  }
  const parts = [];
  const comparison = validation.comparison || {};
  const regressions = Array.isArray(validation.regressions) ? validation.regressions : [];
  const verdict = el("div", validation.passed ? "callout good" : "callout bad");
  verdict.textContent = validation.passed
    ? `PASS — ${comparison.summary || "no regressions and self-review passed"}`
    : `BLOCKED — ${comparison.summary || "validation did not establish a safe result"}`;
  parts.push(verdict);
  if (regressions.length) {
    const callout = el("div", "callout bad");
    callout.appendChild(el("b", null, "REGRESSIONS — passed at base, fail now · "));
    callout.appendChild(el("span", null, regressions.join(", ")));
    parts.push(callout);
  }
  const dl = el("dl", "kv");
  kvRow(dl, "validated head", validation.validatedHeadSha || "—");
  kvRow(dl, "baseline", validation.baselineCached ? "cache hit" : "fresh run");
  kvRow(dl, "comparison", comparison.comparability || "unknown");
  kvRow(dl, "fixed", String((comparison.fixed || []).length));
  kvRow(dl, "inconclusive", String((comparison.inconclusive || []).length));
  kvRow(dl, "self-review", (validation.selfReview && validation.selfReview.verdict) || "unknown");
  parts.push(dl);
  if (validation.selfReview && validation.selfReview.summary) {
    parts.push(el("p", "muted", validation.selfReview.summary));
  }
  return card("Validation", ...parts);
}

// ---------------------------------------------------------------------------
// The sticky action bar
// ---------------------------------------------------------------------------

function actionBar(d) {
  const { opportunity: opp, gate } = d;
  const bar = el("div", "actionbar");

  const busy = state.jobs.some(
    (j) => j.kind === "generate" && j.opportunityId === opp.id && (j.state === "running" || j.state === "queued"),
  );
  const genBtn = btn(null, opp.headSha ? "Re-generate" : `Generate — up to ${usd(gate.generateCeilingUsd)}`);
  // `regenerateBlocked` is disabled here rather than left to fail server-side: an election
  // authorises ONE generate, so this button used to post a job that `Orchestrator.generate` was
  // certain to refuse and left a red row in the job history every time it was clicked. Naming the
  // reason on a disabled button is the outcome the whole gate-view exists to produce. The second
  // spend stays on the command line (`gfh generate <id> --regenerate`) on purpose — there is no
  // query parameter that expresses it and none must be added.
  genBtn.disabled = !gate.passes || gate.leaseHeld || busy || gate.regenerateBlocked;
  setAttr(
    genBtn,
    "title",
    busy
      ? "a generate job is already running for this opportunity"
      : gate.regenerateBlocked
        ? gate.regenerateReason
        : gate.passes && !gate.leaseHeld
          ? `spends up to ${usd(gate.generateCeilingUsd)} on this opportunity`
          : `blocked: ${gate.blockedReason}`,
  );
  genBtn.addEventListener("click", () =>
    guard(genBtn, "Starting…", async () => {
      if (!confirmLive()) return;
      const resp = await post(`/api/opportunities/${opp.id}/generate?${modeQuery()}`);
      banner(`generate queued as job #${resp.jobId} (${resp.mode})`, "ok");
      await refresh();
    }),
  );

  const validating = state.jobs.some(
    (j) => j.kind === "validate" && j.opportunityId === opp.id && (j.state === "running" || j.state === "queued"),
  );
  const validateBtn = btn("ghost", validating ? "Validating…" : "Validate");
  validateBtn.disabled = !opp.headSha || validating || !["generated", "validated"].includes(opp.status);
  validateBtn.title = !opp.headSha
    ? "generate a committed artifact first"
    : "Run the same suite at base and head in Docker, then adversarially review the patch.";
  validateBtn.addEventListener("click", () =>
    guard(validateBtn, "Starting…", async () => {
      if (!confirmLive()) return;
      const resp = await post(`/api/opportunities/${opp.id}/validate?${modeQuery()}`);
      banner(`validation queued as job #${resp.jobId} (${resp.mode})`, "ok");
      await refresh();
    }),
  );

  const approveBtn = btn("good", "Approve…");
  const validationPassed =
    opp.validation && opp.validation.passed === true && opp.validation.validatedHeadSha === opp.headSha;
  approveBtn.disabled = !opp.headSha || opp.status === "approved" || !validationPassed;
  approveBtn.title = !opp.headSha
    ? "there is no generated commit to approve yet"
    : opp.status === "approved"
      ? `already approved at ${opp.approvedSha ? opp.approvedSha.slice(0, 12) : "?"}`
      : !validationPassed
        ? "a passing validation for this exact head is required; use the CLI override only after manual review"
        : "GATE 2 of 2 — authorise THIS diff to be pushed. Pinned to the head sha; voids if the branch moves.";
  approveBtn.addEventListener("click", () => guard(approveBtn, "…", () => openApproveSheet(d, approveBtn)));

  const changesBtn = btn("warnbtn", "Request changes");
  changesBtn.disabled = !opp.headSha;
  changesBtn.title = "Keeps the worktree so a re-generate builds on the feedback.";
  changesBtn.addEventListener("click", () =>
    guard(changesBtn, "…", async () => {
      const result = await openSheet({
        title: "Request changes",
        intro: "The worktree is KEPT, so a re-generate starts from the existing branch and your note.",
        fields: [
          { name: "note", kind: "textarea", rows: 4, label: "What needs to change", value: "" },
        ],
        confirmLabel: "Request changes",
      });
      if (!result) return;
      await post(`/api/opportunities/${opp.id}/request-changes`, {
        note: result.note || "changes requested by the operator",
      });
      await reload();
    }),
  );

  const discardBtn = btn("danger", "Discard");
  discardBtn.disabled = !opp.worktreePath;
  discardBtn.title = "Removes the worktree — the counterpart to Request changes, not a variant of it.";
  discardBtn.addEventListener("click", () =>
    guard(discardBtn, "…", async () => {
      const result = await openSheet({
        title: "Discard this change?",
        intro: "The worktree and branch are removed. The opportunity row and its history are kept.",
        fields: [{ name: "note", kind: "text", label: "Reason (recorded verbatim)", value: "" }],
        danger: true,
        confirmLabel: "Discard and remove the worktree",
      });
      if (!result) return;
      await post(`/api/opportunities/${opp.id}/discard`, {
        note: result.note || "discarded by the operator",
      });
      await reload();
    }),
  );

  bar.append(genBtn, validateBtn, approveBtn, changesBtn, discardBtn, el("span", "spacer"));
  bar.appendChild(
    el(
      "span",
      "muted small",
      "Submit is not on this screen. It is the only irreversible action in the system and stays a " +
        "deliberate command-line act: gfh submit <id>.",
    ),
  );
  return bar;
}

/**
 * THE APPROVE FLOW.
 *
 * The sheet names the fork target, the head branch, the base repo and the base branch, and lets the
 * operator edit the exact PR title and body that would be posted. The primary button names the push
 * target explicitly, because "Approve" alone does not tell you what you are authorising.
 *
 * The rehearsal comes from `GET /api/opportunities/:id/submit-preview`, which forces a dry run and
 * therefore cannot push. When it refuses (no artifact, gates unmet) the reason is shown instead of
 * a fabricated plan.
 */
async function openApproveSheet(d, button) {
  const opp = d.opportunity;
  let plan = null;
  let planError = null;
  try {
    const resp = await api(`/api/opportunities/${opp.id}/submit-preview`);
    plan = resp.plan;
  } catch (err) {
    planError = err.message;
  }

  const intro = [];
  if (plan) {
    const dl = el("dl", "kv wide");
    const put = (label, value) => {
      dl.appendChild(el("dt", null, label));
      dl.appendChild(el("dd", null, value));
    };
    put("push to (fork)", plan.forkFullName || (plan.forkWouldBeCreated ? "would be created on submit" : "—"));
    put("head branch", plan.headRef || plan.branch);
    put("base repo", plan.baseRepo);
    put("base branch", plan.baseBranch);
    put("head sha", plan.headSha);
    put("diff", `${plan.filesChanged} file(s), +${plan.insertions}/-${plan.deletions}`);
    put("commit author", plan.commitAuthor + (plan.commitSignedOff ? " (DCO signed off)" : ""));
    intro.push(dl);
    for (const warning of plan.warnings || []) {
      const callout = el("div", "callout amber");
      callout.textContent = warning;
      intro.push(callout);
    }
  } else {
    const callout = el("div", "callout amber");
    callout.textContent =
      `The submit rehearsal could not be built: ${planError}. You can still record the approval; ` +
      "submit will re-run every gate before anything leaves the machine.";
    intro.push(callout);
  }
  const pin = el("p", "sheet-intro");
  pin.textContent =
    "The approval is pinned to the head sha above. If the branch moves — including a commit you " +
    "make yourself in the worktree — submit refuses and the approval must be given again.";
  intro.push(pin);

  const fork = (plan && plan.forkFullName) || "your fork";
  const result = await openSheet({
    title: "Approve this diff for push",
    intro,
    fields: [
      {
        name: "prTitle",
        kind: "text",
        label: "PR title",
        value: opp.prTitle || (plan && plan.title) || opp.title,
      },
      {
        name: "prBody",
        kind: "textarea",
        rows: 12,
        label: "PR body — this is the exact text that would be posted",
        value: opp.prBody || (plan && plan.body) || "",
      },
      { name: "note", kind: "text", label: "Decision note (recorded verbatim)", value: "" },
    ],
    confirmLabel: `Approve — this authorizes a push to ${fork}`,
    danger: true,
  });
  if (!result) return;

  const resp = await post(`/api/opportunities/${opp.id}/approve-diff`, {
    prTitle: result.prTitle,
    prBody: result.prBody,
    note: result.note || null,
  });
  for (const warning of resp.warnings || []) banner(warning, "warn");
  banner(
    `approved at ${String(resp.approvedSha || "").slice(0, 12)} — submit still defaults to a dry run`,
    "ok",
  );
  await reload();
  if (button) button.blur();
}

function runsCard(d) {
  if (!d.runs.length && !d.submissions.length) return null;
  const parts = [];
  if (d.runs.length) {
    const t = table(["when", "stage", "tier", "model", "provider", "ok", "cost", "detail"]);
    for (const run of d.runs) {
      const expectedProvider = run.provider === "firstParty" || run.provider === "openai" || !run.provider;
      const provider = el("td", expectedProvider ? "" : "bad");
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
    parts.push(t.wrap);
  }
  if (d.submissions.length) {
    const t = table(["submitted", "kind", "dry run", "outcome", "PR"]);
    for (const sub of d.submissions) {
      const link = sub.prUrl ? el("a", null, sub.prUrl) : el("span", "muted", "—");
      if (sub.prUrl) {
        link.href = sub.prUrl;
        link.target = "_blank";
        link.rel = "noopener";
      }
      t.tbody.appendChild(
        row([
          when(sub.submittedAt),
          sub.kind,
          sub.dryRun ? chip("rehearsal — nothing left this machine", "tag ok") : chip("live", "tag amber"),
          sub.outcome,
          link,
        ]),
      );
    }
    parts.push(el("h4", null, "Submissions"));
    parts.push(t.wrap);
  }
  parts.push(el("p", "muted small", `last updated ${ago(d.opportunity.updatedAt)}`));
  return card("Audit", ...parts);
}
