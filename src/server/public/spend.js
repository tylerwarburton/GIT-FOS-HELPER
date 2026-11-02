/**
 * `#/spend` — the money screen, and the G7 audit trail.
 *
 * Every stage in this system writes a rich `runs` row — cost, tokens, model, provider, session id,
 * api-key source, the `--max-budget-usd` it was given — on BOTH the success and the failure path.
 * Until now nothing ever read them back. That is the whole reason this screen exists: the operator
 * could see one global number and had no way to ask "what did rclone cost me?", "what did I spend
 * today?", or the question that actually matters, "did any of this leave my subscription?".
 *
 * THREE THINGS ARE RENDERED THAT ARE NOT JUST ARITHMETIC.
 *
 * 1. A CAP OF `null` IS DRAWN AS "no cap", NEVER AS ∞ OR $0.00. The live brief spent weeks silently
 *    missing `maxSpendTotalUsd`, which `loadBrief` maps to null, which makes the budget engine
 *    return on its first line. The system ran completely uncapped and nothing said so.
 *
 * 2. `provider !== "firstParty"` OR `apiKeySource !== "none"` IS A RED ROW. That pair is the only
 *    evidence that G7 held on a given call. Zero is the only acceptable count.
 *
 * 3. AN ESTIMATED COST IS LABELLED. A run aborted before its terminal envelope has its cost filled
 *    in from a deliberately-high local heuristic. Mixing that with measured spend silently is how a
 *    budget query starts lying.
 */

import {
  $,
  api,
  card,
  chip,
  el,
  empty,
  meter,
  mount,
  num,
  row,
  state,
  table,
  usd,
  usd4,
  when,
} from "./core.js";

/** Tier colours, so the stacked meter and the legend cannot drift apart. */
const TIER_ORDER = ["qualify", "scan", "deep", "generate", "validate", "review"];
const tierClass = (tier) => `t-${TIER_ORDER.includes(tier) ? tier : "other"}`;

export async function loadSpend() {
  state.spend = await api("/api/spend");
  renderSpend();
}

export function renderSpend() {
  const root = $("spend");
  const s = state.spend;
  if (!s) {
    mount(root, empty("loading…"));
    return;
  }
  mount(root, kpiCard(s), budgetCard(s), dayCard(s), repoCard(s), runsCard(s));
}

function kpiCard(s) {
  const b = s.budget;
  const kpis = el("div", "kpis");
  kpi(kpis, "total spent", usd4(b.spentUsd), b.totalCapUsd == null ? "no total cap configured" : `of ${usd(b.totalCapUsd)}`);
  kpi(kpis, "today (UTC)", usd4(b.todayUsd), b.dailyCapUsd == null ? "no daily cap configured" : `of ${usd(b.dailyCapUsd)}`);
  kpi(
    kpis,
    "headroom",
    b.remainingUsd == null ? "uncapped" : usd(b.remainingUsd),
    b.remainingUsd == null ? "no cumulative cap is in force" : "under the tightest cap in force",
  );
  kpi(kpis, "runs recorded", num(s.runs.length), `${s.estimatedCostRuns} costed by estimate`);

  const parts = [kpis];
  if (s.offSubscriptionRuns > 0) {
    const callout = el("div", "callout bad");
    callout.appendChild(el("b", null, `${s.offSubscriptionRuns} run(s) did not bill to the subscription · `));
    callout.appendChild(
      el(
        "span",
        null,
        "provider was not firstParty, or an API key source was reported. That means billing left " +
          "claude.ai. Run `gfh doctor` before spending anything else.",
      ),
    );
    parts.push(callout);
  } else if (s.runs.length) {
    const callout = el("div", "callout good");
    callout.textContent =
      "Every recorded run billed to the claude.ai subscription (provider firstParty, no API key source).";
    parts.push(callout);
  }
  if (b.totalCapUsd == null && b.dailyCapUsd == null) {
    const callout = el("div", "callout amber");
    callout.textContent =
      "No cumulative cap is configured, so nothing stops a runaway loop but the per-call ceilings. " +
      "Set budgets.totalUsd and budgets.dailyUsd in config/brief.json.";
    parts.push(callout);
  }
  return card("Spend", ...parts);
}

/** The stacked budget meter split by tier, plus today-vs-daily. */
function budgetCard(s) {
  const b = s.budget;
  const parts = [];

  const byTier = [...s.byTier].sort(
    (x, y) => TIER_ORDER.indexOf(x.tier) - TIER_ORDER.indexOf(y.tier) || y.costUsd - x.costUsd,
  );
  const segments = byTier.map((t) => ({
    label: t.tier || "(untiered)",
    value: t.costUsd,
    cls: tierClass(t.tier),
  }));
  // Against the CAP when there is one, so the bar shows headroom rather than always being full.
  const denominator = b.totalCapUsd != null ? Math.max(b.totalCapUsd, b.spentUsd) : b.spentUsd;

  parts.push(el("h4", null, `By tier — ${usd4(b.spentUsd)}${b.totalCapUsd != null ? ` of ${usd(b.totalCapUsd)}` : ""}`));
  parts.push(meter(segments, denominator));

  const legend = el("div", "legend");
  for (const t of byTier) {
    const item = el("span", "legend-item");
    item.appendChild(el("i", tierClass(t.tier)));
    item.appendChild(el("span", null, `${t.tier || "untiered"} ${usd4(t.costUsd)} · ${t.runs} run(s)`));
    legend.appendChild(item);
  }
  if (!byTier.length) legend.appendChild(el("span", "muted", "nothing recorded yet"));
  parts.push(legend);

  parts.push(el("h4", null, "Today vs the daily cap"));
  if (b.dailyCapUsd == null) {
    parts.push(el("p", "muted", `${usd4(b.todayUsd)} today. No daily cap is configured.`));
  } else {
    const bar = el("div", "meter tall");
    const fill = el("i", b.todayUsd >= b.dailyCapUsd ? "t-over" : "t-today");
    fill.style.width = `${Math.min(100, (b.todayUsd / b.dailyCapUsd) * 100)}%`;
    bar.appendChild(fill);
    parts.push(bar);
    parts.push(
      el("p", "muted small", `${usd4(b.todayUsd)} of ${usd(b.dailyCapUsd)} since 00:00 UTC`),
    );
  }

  const ceilings = el("div", "chips");
  for (const tier of TIER_ORDER) {
    if (b.ceilings[tier] == null) continue;
    ceilings.appendChild(chip(`${tier} ≤ ${usd(b.ceilings[tier])}/call`, `tag ${tierClass(tier)}-chip`));
  }
  parts.push(el("h4", null, "Per-call ceilings in force right now"));
  parts.push(ceilings);
  parts.push(
    el(
      "p",
      "muted small",
      "These are what a call would be given as --max-budget-usd: the tier's own ceiling, lowered by " +
        "whatever headroom the cumulative cap actually leaves. They can only tighten.",
    ),
  );
  return card("Budget", ...parts);
}

function dayCard(s) {
  if (!s.byDay.length) return null;
  const max = Math.max(...s.byDay.map((d) => d.costUsd), 0.0001);
  const chart = el("div", "daychart");
  for (const day of [...s.byDay].reverse()) {
    const col = el("div", "daycol");
    col.title = `${day.day}: ${usd4(day.costUsd)} over ${day.runs} run(s)`;
    const bar = el("i");
    bar.style.height = `${Math.max(2, (day.costUsd / max) * 100)}%`;
    col.appendChild(bar);
    chart.appendChild(col);
  }
  return card(
    "Last 30 days",
    chart,
    el("p", "muted small", "One bar per UTC day, scaled to the busiest day in the window."),
  );
}

function repoCard(s) {
  if (!s.byRepo.length) return card("Per repo", empty("No spend attributed to a repo yet."));
  const t = table(["repo", { label: "cost", cls: "num" }, { label: "runs", cls: "num" }, "share"]);
  const total = s.byRepo.reduce((a, r) => a + r.costUsd, 0) || 1;
  for (const repoCost of s.byRepo) {
    const bar = el("div", "sharebar");
    const fill = el("i");
    fill.style.width = `${(repoCost.costUsd / total) * 100}%`;
    bar.appendChild(fill);
    const name = repoCost.repoId
      ? (() => {
          const link = el("a", null, repoCost.fullName || `repo #${repoCost.repoId}`);
          link.href = `#/repo/${repoCost.repoId}`;
          return link;
        })()
      : el("span", "muted", repoCost.fullName || "(unattributed)");
    t.tbody.appendChild(row([name, usd4(repoCost.costUsd), num(repoCost.runs), bar]));
  }
  return card(
    "Per repo",
    t.wrap,
    el(
      "p",
      "muted small",
      "`runs.repo_id` is what makes this possible. Before it existed the target was free text and " +
        "there was no way to learn that one repo cost $4.31 before spending it again.",
    ),
  );
}

function runsCard(s) {
  if (!s.runs.length) return card("Runs", empty("No runs recorded yet."));
  const t = table([
    "when",
    "tier",
    "target",
    "model",
    "provider",
    "ok",
    { label: "duration", cls: "num" },
    { label: "cost", cls: "num" },
  ]);
  for (const run of s.runs) {
    const offSubscription =
      (run.provider != null && run.provider !== "firstParty") ||
      (run.apiKeySource != null && run.apiKeySource !== "none");
    const providerCell = el("td", offSubscription ? "bad" : "");
    providerCell.textContent = run.provider || "—";
    if (offSubscription) providerCell.title = `apiKeySource=${run.apiKeySource ?? "(not reported)"}`;

    const costCell = el("td", "num");
    costCell.textContent = run.costUsd == null ? "—" : usd4(run.costUsd);
    if (run.costIsEstimate) {
      costCell.appendChild(el("span", "muted small", " est"));
      costCell.title = "estimated locally — this run was aborted before its terminal envelope";
    }

    const tr = row([
      when(run.createdAt),
      chip(run.tier || run.stage, `tag ${tierClass(run.tier)}-chip`),
      el("span", "mono small", run.target),
      run.model || "—",
      providerCell,
      el("span", run.ok ? "ok" : "bad", run.ok ? "yes" : "no"),
      run.durationMs == null ? "—" : `${(run.durationMs / 1000).toFixed(1)}s`,
      costCell,
    ]);
    if (offSubscription) tr.classList.add("danger-row");
    if (!run.ok) tr.classList.add("failed-row");
    t.tbody.appendChild(tr);
  }
  return card(
    `Runs — newest ${s.runs.length}`,
    t.wrap,
    el(
      "p",
      "muted small",
      "Failures are in this table too, and they carry their cost. A stage that logged $0.00 on " +
        "timeout is exactly what made the old spend cap blind.",
    ),
  );
}

function kpi(container, label, value, sub) {
  const node = el("div", "kpi");
  node.appendChild(el("div", "kpi-l", label));
  node.appendChild(el("div", "kpi-v", value));
  if (sub) node.appendChild(el("div", "kpi-s", sub));
  container.appendChild(node);
}
