/**
 * `#/discover` — breadth, made legible and priced before it is bought.
 *
 * THE POINT OF THIS SCREEN is the word "easily" in G1. Discovery is Tier 0: `gh api`, regex and
 * caching, zero Claude tokens. Exactly one paid call happens per research run — the qualify call —
 * and until now the operator had no way to see what it would contain or what it would cost before
 * committing. **Dry run** does the whole free half for real (search, enrichment, the AI-policy
 * prescan), builds the exact prompt, and reports its size and estimated cost INSTEAD of sending it.
 *
 * THE CURSOR TABLE is the other half. `sort=stars` with no `page` returns the same head of the
 * distribution every run, which is why all 11 live repos sit in one 52k–60k star band and a fresh
 * run kept returning repos it already knew. The band cursors are persisted, and rendering them —
 * "Go · 2,000–10,000 · page 3 of 40" — is how the operator can SEE that consecutive scans walk
 * deeper instead of re-fetching the top.
 *
 * A dry run is never wasted work: the candidates it enriches are written to `candidate_cache`, so
 * the real run that follows reuses them for zero `gh` calls. It deliberately does not advance the
 * cursors, so previewing cannot silently skip a page for the run that follows.
 */

import {
  $,
  api,
  banner,
  btn,
  card,
  ceiling,
  chip,
  confirmLive,
  el,
  empty,
  guard,
  modeQuery,
  mount,
  num,
  post,
  refresh,
  row,
  state,
  table,
  usd,
  usd4,
  when,
} from "./core.js";

const bandLabel = (lo, hi) => `${compact(lo)}–${compact(hi)}★`;

function compact(n) {
  if (n >= 1000) return `${Math.round(n / 100) / 10}k`.replace(".0k", "k");
  return String(n);
}

export async function loadDiscover() {
  state.discover = await api("/api/discover");
  const root = $("discover");
  delete root.dataset.built;
  renderDiscover();
}

/**
 * The static half is built ONCE per load; the dry-run result gets its own container.
 *
 * This split is not cosmetic. Re-mounting the whole view when `previewRunning` flips would destroy
 * the pool `<input>` (resetting a value the operator just typed) and the very button being clicked,
 * so `withBusy` would restore a detached node and the sweep would appear to do nothing. Anything
 * that changes while an interaction is in flight has to live in its own container.
 */
export function renderDiscover() {
  const root = $("discover");
  const d = state.discover;
  if (!d) {
    mount(root, empty("loading…"));
    delete root.dataset.built;
    return;
  }
  if (root.dataset.built !== "1") {
    const previewMount = el("div");
    previewMount.id = "discover-preview";
    mount(root, briefCard(d), cursorCard(d), actionCard(d), previewMount);
    root.dataset.built = "1";
  }
  renderPreview();
}

function renderPreview() {
  const node = $("discover-preview");
  if (!node) return;
  if (!state.preview && !state.previewRunning) {
    node.replaceChildren();
    return;
  }
  mount(node, previewCard());
}

/** What the brief asks for. Read-only here on purpose: the brief is a file the operator owns. */
function briefCard(d) {
  const chips = el("div", "chips");
  for (const language of d.languages.length ? d.languages : ["(any language)"]) {
    chips.appendChild(chip(language, "tag info"));
  }
  for (const domain of d.domains) chips.appendChild(chip(domain));

  const dl = el("dl", "kv wide");
  kv(dl, "star range", `${num(d.minStars)} – ${num(d.maxStars)}`);
  kv(dl, "active within", `${d.requireActiveWithinDays} days`);
  kv(dl, "CONTRIBUTING required", d.requireContributingGuide ? "yes" : "no");
  kv(dl, "AI-hostile policy", d.excludeIfForbidsAi ? "excluded" : "allowed through");
  kv(dl, "pool per run", `${d.config.poolSize} candidates`);
  kv(dl, "shortlist width", `${d.config.shortlistSize} repos`);
  kv(dl, "search passes", `${d.config.passes} (${d.config.perPage}/page, ≤${d.config.maxSearchCalls} searches)`);
  kv(dl, "enrichment", `${d.config.enrichConcurrency} concurrent · re-enrich after ${d.config.requalifyAfterDays}d`);
  kv(dl, "cached candidates", `${num(d.knownCandidates)} reusable for $0.00`);

  const note = el(
    "p",
    "muted small",
    "Everything on this card is Tier 0 — GitHub search, enrichment and the AI-policy prescan cost " +
      "zero Claude tokens. Edit config/brief.json to change it.",
  );
  return card("Search brief", chips, dl, note);
}

function kv(dl, label, value) {
  dl.appendChild(el("dt", null, label));
  dl.appendChild(el("dd", null, value));
}

/** The visible scan-cursor position — "page 3 of the 2k–10k band". */
function cursorCard(d) {
  const t = table([
    "language",
    "star band",
    "next page",
    { label: "depth", title: "GitHub search will not serve past this page at the configured page size" },
    "last advanced",
  ]);
  for (const c of d.cursors) {
    const depth = el("div", "depthbar");
    const fill = el("i");
    fill.style.width = `${Math.min(100, (c.nextPage / Math.max(1, c.maxPage)) * 100)}%`;
    depth.appendChild(fill);
    t.tbody.appendChild(
      row([
        c.language,
        bandLabel(c.bandLo, c.bandHi),
        el("span", "mono", `page ${c.nextPage}`),
        depth,
        c.exhausted ? chip("exhausted — rewinds to page 1", "tag amber") : when(c.updatedAt),
      ]),
    );
  }
  if (!d.cursors.length) {
    return card("Scan cursors", empty("No languages in the brief, so there are no bands to walk."));
  }
  return card(
    "Scan cursors — where the next sweep resumes",
    t.wrap,
    el(
      "p",
      "muted small",
      "One cursor per (language × star band), advanced after each run. This is what makes " +
        "consecutive sweeps walk deeper into the distribution instead of re-fetching the same head.",
    ),
  );
}

/** Dry run (free) and the real research run (one paid call), side by side and clearly different. */
function actionCard(d) {
  const bar = el("div", "toolbar");

  const poolWrap = el("label", "field");
  poolWrap.appendChild(el("span", "field-label", "pool"));
  const pool = el("input");
  pool.type = "number";
  pool.min = "1";
  pool.max = "200";
  pool.value = String(d.config.poolSize);
  pool.id = "discover-pool";
  poolWrap.appendChild(pool);

  const dry = btn("good", "Dry run — $0.00");
  dry.title =
    "Runs discovery and builds the exact qualify prompt without sending it. Zero Claude tokens. " +
    "Does not advance the band cursors.";
  dry.disabled = state.previewRunning;
  dry.addEventListener("click", () =>
    guard(dry, "Sweeping GitHub…", async () => {
      state.previewRunning = true;
      state.preview = null;
      renderPreview();
      try {
        state.preview = await post("/api/discover/preview", {
          poolSize: Number(pool.value) || undefined,
        });
      } finally {
        state.previewRunning = false;
        renderPreview();
      }
    }),
  );

  const run = btn(null, `Run research — up to ${usd(ceiling("qualify"))}`);
  run.title = "Discovery is free; this also makes the single paid qualify call that ranks the pool.";
  run.addEventListener("click", () =>
    guard(run, "Starting…", async () => {
      if (!confirmLive()) return;
      const resp = await post(`/api/research?${modeQuery()}`);
      banner(`research queued as job #${resp.jobId} (${resp.mode})`, "ok");
      await refresh();
    }),
  );

  bar.appendChild(poolWrap);
  bar.appendChild(dry);
  bar.appendChild(run);
  bar.appendChild(el("span", "spacer"));
  const counts = el("span", "muted small");
  counts.textContent =
    `${num(d.repoCounts.qualified || 0)} qualified · ${num(d.repoCounts.active || 0)} active · ` +
    `${num(d.repoCounts.blacklisted || 0)} blacklisted already persisted`;
  bar.appendChild(counts);

  return card("Sweep", bar);
}

/** The dry-run result: what the paid call would contain, and what it would cost. */
function previewCard() {
  if (state.previewRunning) {
    return card(
      "Dry run",
      empty("Searching GitHub and enriching candidates… this is the free half and takes a few seconds."),
    );
  }
  const p = state.preview;
  const kpis = el("div", "kpis");
  kpi(kpis, "prompt", `${num(p.promptChars)} chars`, `≈${num(p.approxInputTokens)} input tokens`);
  kpi(kpis, "estimated cost", usd4(p.estimatedCostUsd), `${p.model} · biased high on purpose`);
  kpi(kpis, "candidates", num(p.candidates.length), `shortlist would be ${p.shortlistSize}`);
  kpi(kpis, "gh calls", `${p.stats.searchCalls} search · ${p.stats.enrichCalls} enrich`, `${p.stats.reusedFromCache} reused from cache, ${p.stats.skippedSeen} already known`);

  const parts = [kpis];
  if (p.warnings && p.warnings.length) {
    const warn = el("div", "callout amber");
    warn.appendChild(el("b", null, "warnings · "));
    warn.appendChild(el("span", null, p.warnings.join(" · ")));
    parts.push(warn);
  }

  const t = table(["repo", "★", "language", "AI policy", "band", "source"]);
  for (const c of p.candidates) {
    const link = el("a", null, c.fullName);
    link.href = c.url;
    link.target = "_blank";
    link.rel = "noopener";
    t.tbody.appendChild(
      row([
        link,
        num(c.stars),
        c.primaryLanguage || "—",
        chip(c.aiPolicy, `tag ${c.aiPolicy === "forbidden" ? "flag" : c.aiPolicy === "allowed" ? "ok" : ""}`),
        c.band ? bandLabel(c.band.lo, c.band.hi) : "—",
        c.fromCache ? "cache ($0.00)" : "fresh",
      ]),
    );
  }
  parts.push(t.wrap);

  if (p.rejected && p.rejected.length) {
    const rt = table(["excluded repo", "★", "reason", "permanent?"]);
    for (const c of p.rejected) {
      rt.tbody.appendChild(
        row([
          c.fullName,
          num(c.stars),
          (c.rejection && c.rejection.reason) || "—",
          c.rejection && c.rejection.permanent
            ? chip("banked — never sent to a model again", "tag flag")
            : chip("this run only", "tag"),
        ]),
      );
    }
    const details = el("details", "fold");
    const summary = el("summary", null, `${p.rejected.length} candidate(s) excluded — see why`);
    details.appendChild(summary);
    details.appendChild(rt.wrap);
    parts.push(details);
    parts.push(
      el(
        "p",
        "muted small",
        "Only an anti-AI policy is banked permanently. “No CONTRIBUTING guide” and “outside the " +
          "star range” are properties that change, so they exclude a candidate from this pool and " +
          "are never written down as a permanent rejection.",
      ),
    );
  }

  return card(`Dry run — ${num(p.stats.freshEnriched)} freshly enriched in ${(p.stats.durationMs / 1000).toFixed(1)}s`, ...parts);
}

function kpi(container, label, value, sub) {
  const node = el("div", "kpi");
  node.appendChild(el("div", "kpi-l", label));
  node.appendChild(el("div", "kpi-v", value));
  if (sub) node.appendChild(el("div", "kpi-s", sub));
  container.appendChild(node);
}
