/**
 * Shared machinery for the operator console — DOM, transport, state, chrome.
 *
 * The console is six routed views now (discover, repos, repo, opportunity, jobs, spend) and each
 * lives in its own ES module. There is still NO BUILD STEP and NO DEPENDENCY: these are plain
 * modules the browser loads directly, and the server hands them out as flat basenames. Everything
 * every view needs in common lives here, which is what keeps the view modules from importing each
 * other and forming a cycle.
 *
 * FOUR PROPERTIES THIS FILE EXISTS TO PROTECT.
 *
 * 1. KEYED RECONCILIATION, NEVER `innerHTML`. `reconcile()` matches elements by key, creates once,
 *    and thereafter patches text nodes and classes. A text selection, a focused button, a scrolled
 *    diff, a ticked checkbox and an open <details> all survive a re-render. The original console
 *    rebuilt its list from a string every two seconds, which is why it could not host a diff viewer.
 *
 * 2. EVERY FAILURE IS VISIBLE. `api()` throws with `.status` and the parsed `.body` attached, so a
 *    409 can be reported by naming the gate it names rather than as "failed". `withBusy()` restores
 *    its button in a `finally` — the old Analyze button disabled itself before an unguarded `await`
 *    and stranded itself forever on any 4xx.
 *
 * 3. STUB IS THE DEFAULT AND LIVE IS LOUD. The mode control is a segmented toggle defaulting to
 *    STUB, with a persistent amber badge and a first-live-action-per-session confirm that names the
 *    per-call ceilings. Live used to be the default with no confirmation and no cost estimate.
 *
 * 4. UNTRUSTED TEXT IS TEXT. Every string that came from GitHub, from a third party's CONTRIBUTING
 *    file, or from a model goes into the DOM through `textContent` — never `innerHTML`. `el()` is
 *    the only node factory and it takes text, not markup, so there is no ergonomic way to get this
 *    wrong.
 */

// ---------------------------------------------------------------------------
// Tiny DOM layer
// ---------------------------------------------------------------------------

export const $ = (id) => document.getElementById(id);

/** Create an element. `txt` goes in as TEXT — this factory cannot inject markup. */
export function el(tag, cls, txt) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (txt != null) node.textContent = txt;
  return node;
}

/** A `<button type=button>`, because a bare <button> inside a form submits it. */
export function btn(cls, txt, title) {
  const node = el("button", cls, txt);
  node.type = "button";
  if (title) node.title = title;
  return node;
}

/** Set text only when it actually changed, so we never disturb a selection needlessly. */
export function setText(node, value) {
  const s = value == null ? "" : String(value);
  if (node.textContent !== s) node.textContent = s;
}

export function setAttr(node, name, value) {
  if (value == null || value === false) {
    if (node.hasAttribute(name)) node.removeAttribute(name);
  } else if (node.getAttribute(name) !== String(value)) {
    node.setAttribute(name, String(value));
  }
}

export function setClass(node, cls, on) {
  node.classList.toggle(cls, !!on);
}

export function setHidden(node, hidden) {
  if (node.hidden !== !!hidden) node.hidden = !!hidden;
}

/** Replace a container's children with freshly-built nodes. For panels, never for live lists. */
export function mount(container, ...nodes) {
  container.replaceChildren(...nodes.filter(Boolean));
  return container;
}

/**
 * Patch `container`'s children to match `items`, matching by key.
 *
 * `create(item)` builds a fresh element (and may stash sub-node references on it);
 * `update(node, item)` mutates an existing one. Nodes are moved rather than recreated.
 */
export function reconcile(container, items, keyOf, create, update) {
  const existing = new Map();
  for (const node of Array.from(container.children)) {
    const key = node.dataset ? node.dataset.gfhKey : null;
    if (key != null) existing.set(key, node);
    else node.remove();
  }
  let cursor = container.firstChild;
  for (const item of items) {
    const key = String(keyOf(item));
    let node = existing.get(key);
    if (node) existing.delete(key);
    else {
      node = create(item);
      node.dataset.gfhKey = key;
    }
    update(node, item);
    if (node !== cursor) container.insertBefore(node, cursor);
    else cursor = cursor.nextSibling;
  }
  for (const stale of existing.values()) stale.remove();
}

/** Copy text to the clipboard, with a fallback for non-secure origins. */
export async function copyText(value) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = el("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** A `[copy]` chip that reports success in place. */
export function copyButton(getValue, label = "copy") {
  const node = btn("copy", label);
  node.addEventListener("click", async () => {
    const ok = await copyText(getValue());
    node.textContent = ok ? "copied" : "copy failed";
    setClass(node, "copied", ok);
    setTimeout(() => {
      node.textContent = label;
      setClass(node, "copied", false);
    }, 1400);
  });
  return node;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export const usd = (n) => `$${Number(n || 0).toFixed(2)}`;
export const usd4 = (n) => `$${Number(n || 0).toFixed(4)}`;
/** Money the operator is about to authorise: never rounded to $0.00 when it is not zero. */
export const usdSmart = (n) => (Number(n || 0) >= 0.01 || !n ? usd(n) : usd4(n));
export const num = (n) => Number(n || 0).toLocaleString();

/** ISO → "2026-07-24 13:55". Local-agnostic on purpose: the DB stores UTC ISO strings. */
export function when(iso) {
  return iso ? String(iso).replace("T", " ").slice(0, 16) : "—";
}

/** "3d ago" / "12m ago" / "never" — the form a decision is actually made on. */
export function ago(iso) {
  if (!iso) return "never";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function elapsedText(job) {
  const start = job.startedAt ? Date.parse(job.startedAt) : null;
  if (!start) return "queued";
  const end = job.finishedAt ? Date.parse(job.finishedAt) : Date.now();
  const secs = Math.max(0, Math.round((end - start) / 1000));
  const m = Math.floor(secs / 60);
  return m > 0 ? `${m}m${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
}

export function oppTypeLabel(t) {
  return (
    {
      lint_test_docs: "lint/test/docs",
      bug_fix: "bug fix",
      review_comment: "review",
      refactor_perf: "refactor",
    }[t] || t
  );
}

export function scoreClass(n) {
  return n >= 75 ? "hi" : n >= 50 ? "" : "lo";
}

/** Gate state for one opportunity, as three mutually exclusive words. */
export function gateStateOf(opp) {
  if (["ignored", "discarded", "withdrawn"].includes(opp.status)) return "dismissed";
  return opp.electedAt ? "elected" : "unelected";
}

export const GATE_LABEL = {
  elected: "★ elected",
  unelected: "○ not elected",
  dismissed: "✕ dismissed",
};

/**
 * A 1–5 magnitude badge: "impact ●●●●○".
 *
 * Impact/effort/confidence is the thing G2 asks for and that nothing recorded before the scan tier
 * existed. Rendered as pips rather than a number because the operator is comparing findings against
 * each other down a column, not reading an absolute score.
 */
export function magnitude(label, value, kind = "") {
  const wrap = el("span", `mag ${kind}`);
  wrap.appendChild(el("span", "mag-l", label));
  const pips = el("span", "mag-p");
  const n = Math.max(0, Math.min(5, Number(value) || 0));
  for (let i = 1; i <= 5; i += 1) pips.appendChild(el("i", i <= n ? "on" : null));
  wrap.appendChild(pips);
  wrap.setAttribute("title", `${label} ${n} of 5`);
  wrap.setAttribute("aria-label", `${label} ${n} of 5`);
  return wrap;
}

/** A proportional bar. `segments` is `[{ label, value, cls }]`; zero-value segments are dropped. */
export function meter(segments, total) {
  const wrap = el("div", "meter");
  const sum = total || segments.reduce((a, s) => a + (s.value || 0), 0);
  for (const seg of segments) {
    if (!seg.value || sum <= 0) continue;
    const i = el("i", seg.cls);
    i.style.width = `${Math.max(0.5, (seg.value / sum) * 100)}%`;
    i.title = `${seg.label}: ${usd4(seg.value)}`;
    wrap.appendChild(i);
  }
  if (!wrap.children.length) wrap.appendChild(el("i", "empty"));
  return wrap;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/**
 * This boot's operator token, injected into the shell by the server.
 *
 * Every mutating request carries it as `x-gfh-token`. A custom header cannot be set by a
 * cross-origin form, and requiring one forces a CORS preflight such a form can never satisfy —
 * which is what stops a page the operator happens to visit from driving the human gates.
 */
export const GFH_TOKEN = document.querySelector('meta[name="gfh-token"]')?.content || "";

/** One fetch wrapper. Throws on any non-2xx with `.status` and the parsed `.body` attached. */
export async function api(path, opts) {
  const res = await fetch(path, opts);
  const type = res.headers.get("content-type") || "";
  let body = null;
  try {
    body = type.includes("json") ? await res.json() : await res.text();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const message =
      (body && body.error) ||
      (typeof body === "string" && body.trim()) ||
      res.statusText ||
      `HTTP ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

export const post = (path, payload) =>
  api(path, {
    method: "POST",
    headers: payload
      ? { "content-type": "application/json", "x-gfh-token": GFH_TOKEN }
      : { "x-gfh-token": GFH_TOKEN },
    body: payload ? JSON.stringify(payload) : undefined,
  });

/** Run an action with a button in a busy state, restoring it in `finally`. */
export async function withBusy(button, label, fn) {
  if (button && button.disabled) return undefined;
  const previous = button ? button.textContent : null;
  if (button) {
    button.disabled = true;
    button.textContent = label;
  }
  try {
    return await fn();
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = previous;
    }
  }
}

/** `withBusy` plus a banner on failure. The default handler for every click in the console. */
export function guard(button, label, fn) {
  return withBusy(button, label, fn).catch((err) => {
    if (err && err.status === 409 && err.body && Array.isArray(err.body.missing)) {
      banner(`blocked: ${err.body.missing.join(", ")}`, "warn");
      return;
    }
    banner(err.message);
  });
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export const state = {
  route: { name: "repos", id: null },
  status: null,

  // #/repos
  repos: [],
  statusFilter: null,
  reposQuery: "",
  reposSort: { key: "score", dir: -1 },
  selectedRepos: new Set(),

  // #/discover
  discover: null,
  preview: null,
  previewRunning: false,

  // #/repo/:id
  repoDetail: null,
  digestOpen: false,

  // #/opportunity/:id
  detail: null,
  diff: null,

  // #/spend
  spend: null,

  // jobs (global)
  jobs: [],
  jobLogs: new Map(),
  openLogs: new Set(),
  jobStateFilter: null,

  // chrome
  mode: "stub",
  liveConfirmed: false,
  connection: "connecting",
};

export const CEILING_FALLBACK = { generate: 1.5, deep: 0.75, scan: 0.15, qualify: 0.2, review: 0.25 };

/** The `--max-budget-usd` one call on `tier` would be given, as the server currently computes it. */
export function ceiling(tier) {
  const fromStatus = state.status && state.status.ceilings && state.status.ceilings[tier];
  return typeof fromStatus === "number" ? fromStatus : CEILING_FALLBACK[tier] ?? 1.5;
}

// ---------------------------------------------------------------------------
// Banners + connection chip
// ---------------------------------------------------------------------------

export function banner(message, kind = "error") {
  const box = $("banners");
  const node = el("div", `banner${kind === "error" ? "" : ` ${kind}`}`);
  node.appendChild(el("span", null, message));
  const close = btn(null, "×");
  close.setAttribute("aria-label", "Dismiss");
  close.addEventListener("click", () => node.remove());
  node.appendChild(close);
  box.appendChild(node);
  if (kind === "ok") setTimeout(() => node.remove(), 4000);
  while (box.children.length > 4) box.firstChild.remove();
}

export function setConnection(kind, label) {
  state.connection = kind;
  const node = $("conn");
  node.className = `conn ${kind}`;
  setText($("conn-label"), label);
}

// ---------------------------------------------------------------------------
// Refresh hook
// ---------------------------------------------------------------------------
//
// Views need to say "the world changed, reload it" without importing the router (which imports
// them). One indirection removes the cycle entirely.

let refresher = async () => {};
export function setRefresher(fn) {
  refresher = fn;
}
export function refresh() {
  return refresher();
}

// ---------------------------------------------------------------------------
// Mode (stub / live)
// ---------------------------------------------------------------------------

export function renderMode() {
  setAttr($("mode-stub"), "aria-pressed", state.mode === "stub");
  setAttr($("mode-live"), "aria-pressed", state.mode === "live");
  setHidden($("modebadge"), state.mode !== "live");
  setClass(document.body, "live-mode", state.mode === "live");
}

/**
 * Live spends real tokens; the first live action per session must be confirmed explicitly.
 *
 * The confirm names the ceilings rather than asking an abstract "are you sure?", because the
 * decision the operator is actually making is "am I willing to spend up to this much".
 */
export function confirmLive() {
  if (state.mode !== "live") return true;
  if (state.liveConfirmed) return true;
  const engine = (state.status && state.status.modelEngine) || "claude";
  const account = engine === "codex" ? "saved Codex CLI / ChatGPT account" : "claude.ai subscription";
  state.liveConfirmed = window.confirm(
    `LIVE mode spends real tokens or credits on your ${account}.\n\n` +
      `Per-call ceilings right now:\n` +
      `  qualify (research)  ${usd(ceiling("qualify"))}\n` +
      `  scan (per repo)     ${usd(ceiling("scan"))}\n` +
      `  deep (per finding)  ${usd(ceiling("deep"))}\n` +
      `  generate            ${usd(ceiling("generate"))}\n` +
      `  self-review         ${usd(ceiling("review"))}\n\nProceed?`,
  );
  return state.liveConfirmed;
}

export const modeQuery = () => `mode=${state.mode}`;

// ---------------------------------------------------------------------------
// Confirm sheet
// ---------------------------------------------------------------------------

/**
 * A modal confirm sheet — the shape the approve flow needs and `window.confirm` cannot provide.
 *
 * `fields` may include editable text, which is the whole point for approve: the operator edits the
 * exact PR title and body that will be posted before anything leaves the machine. Returns a promise
 * resolving to the collected values, or null if dismissed.
 *
 * Focus is moved into the sheet and restored on close, Escape dismisses, and the primary button is
 * a real <button> so keyboard users get the same affordance as mouse users.
 */
export function openSheet({ title, intro, fields = [], danger = false, confirmLabel = "Confirm" }) {
  return new Promise((resolve) => {
    const previouslyFocused = document.activeElement;
    const backdrop = el("div", "sheet-backdrop");
    const sheet = el("div", "sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-label", title);

    sheet.appendChild(el("h3", "sheet-title", title));
    if (intro) {
      for (const line of Array.isArray(intro) ? intro : [intro]) {
        sheet.appendChild(line instanceof Node ? line : el("p", "sheet-intro", line));
      }
    }

    const inputs = new Map();
    for (const field of fields) {
      const wrap = el("label", "sheet-field");
      wrap.appendChild(el("span", "sheet-label", field.label));
      const input =
        field.kind === "textarea" ? el("textarea") : field.kind === "text" ? el("input") : null;
      if (input) {
        input.value = field.value ?? "";
        if (field.rows) input.rows = field.rows;
        if (field.placeholder) input.placeholder = field.placeholder;
        wrap.appendChild(input);
        inputs.set(field.name, input);
      }
      if (field.hint) wrap.appendChild(el("span", "sheet-hint", field.hint));
      sheet.appendChild(wrap);
    }

    const bar = el("div", "sheet-actions");
    const cancel = btn("ghost", "Cancel");
    const ok = btn(danger ? "warnbtn" : "good", confirmLabel);
    bar.appendChild(el("span", "spacer"));
    bar.appendChild(cancel);
    bar.appendChild(ok);
    sheet.appendChild(bar);
    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);

    const close = (value) => {
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus();
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close(null);
      }
    };
    document.addEventListener("keydown", onKey, true);
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) close(null);
    });
    cancel.addEventListener("click", () => close(null));
    ok.addEventListener("click", () => {
      const out = {};
      for (const [name, input] of inputs) out[name] = input.value;
      close(out);
    });

    (inputs.values().next().value || ok).focus();
  });
}

// ---------------------------------------------------------------------------
// Small shared widgets
// ---------------------------------------------------------------------------

/** A titled panel. Every view is built from these, so spacing is consistent by construction. */
export function card(heading, ...children) {
  const node = el("section", "card");
  if (heading) node.appendChild(el("h3", null, heading));
  for (const child of children) if (child) node.appendChild(child);
  return node;
}

/** A definition-list row with an optional copy chip. */
export function kvRow(dl, label, value, { copy = true, mono = true } = {}) {
  if (value == null || value === "") return;
  dl.appendChild(el("dt", null, label));
  const dd = el("dd");
  dd.appendChild(el("span", mono ? "mono" : null, value));
  if (copy) dd.appendChild(copyButton(() => String(value)));
  dl.appendChild(dd);
}

/** A `<table class="tbl">` with a header row. Returns `{ table, tbody }`. */
export function table(headers) {
  const wrap = el("div", "table-wrap");
  const node = el("table", "tbl");
  const thead = el("thead");
  const tr = el("tr");
  for (const h of headers) {
    const th = el("th", h && h.cls, typeof h === "string" ? h : h.label);
    if (h && h.title) th.title = h.title;
    tr.appendChild(th);
  }
  thead.appendChild(tr);
  node.appendChild(thead);
  const tbody = el("tbody");
  node.appendChild(tbody);
  wrap.appendChild(node);
  return { wrap, table: node, tbody };
}

/** A row of cells built from strings or nodes. */
export function row(cells) {
  const tr = el("tr");
  for (const cell of cells) {
    if (cell instanceof Node && cell.tagName === "TD") {
      tr.appendChild(cell);
      continue;
    }
    const td = el("td");
    if (cell instanceof Node) td.appendChild(cell);
    else td.textContent = cell == null ? "—" : String(cell);
    tr.appendChild(td);
  }
  return tr;
}

/** An empty-state block. Says what to do next, never just "nothing here". */
export function empty(message) {
  return el("div", "empty", message);
}

export function chip(text, cls = "tag") {
  return el("span", cls, text);
}
