/**
 * Unified-diff parsing and rendering — the centre of the local review screen.
 *
 * Why this is a module of its own, and why it renders with DOM calls rather than an HTML string:
 *
 *  - THE PATCH IS UNTRUSTED TEXT. It is produced by a model editing a third party's source. Every
 *    character of it reaches the page through `textContent`, never `innerHTML`. There is no
 *    escaping helper here to forget to call, because there is no interpolation to escape.
 *  - IT IS STATEFUL. Files collapse, context runs expand. Rebuilding it from a string on every
 *    poll — which is what the old console did to the repo list — would slam every section shut
 *    mid-read. The rendered tree is built once per patch and then left alone.
 *  - LONG LINES MUST NOT BREAK THE PAGE. Each file's line area is its own `overflow-x: auto`
 *    box, so a 4,000-column minified line scrolls inside its file instead of making the whole
 *    document scroll sideways.
 *
 * `parseUnified` is deliberately tolerant: it is fed `git diff` output, which mixes hunks with
 * mode changes, renames, binary markers and "\ No newline at end of file". Anything it does not
 * recognise inside a file becomes a `meta` line rather than being dropped, because silently
 * losing a line of a diff a human is about to approve is the one unacceptable failure here.
 */

/** Context lines kept either side of a collapsed run. */
const CONTEXT_KEEP = 3;
/** Runs of unchanged lines longer than this collapse behind a click. */
const COLLAPSE_OVER = 6;

/**
 * Parse a unified diff into files → hunks → lines.
 *
 * @param {string} patch Raw `git diff` output.
 * @returns {{files: Array, additions: number, deletions: number}}
 */
export function parseUnified(patch) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;

  const startFile = (header) => {
    file = {
      header,
      oldPath: null,
      newPath: null,
      status: "modified", // added | deleted | renamed | modified
      binary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
      meta: [],
    };
    files.push(file);
    hunk = null;
  };

  const lines = String(patch || "").split(/\r?\n/);
  // A patch file ends with a newline, so the split leaves one trailing "" that would otherwise
  // be rendered as a phantom context line with a real line number attached to it.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      startFile(line);
      if (m) {
        file.oldPath = m[1];
        file.newPath = m[2];
      }
      continue;
    }
    if (!file) {
      // Leading junk before the first `diff --git` (e.g. a commit header). Ignore it rather
      // than inventing a file for it.
      continue;
    }
    if (line.startsWith("new file mode")) { file.status = "added"; file.meta.push(line); continue; }
    if (line.startsWith("deleted file mode")) { file.status = "deleted"; file.meta.push(line); continue; }
    if (line.startsWith("rename from ")) { file.status = "renamed"; file.oldPath = line.slice(12); file.meta.push(line); continue; }
    if (line.startsWith("rename to ")) { file.status = "renamed"; file.newPath = line.slice(10); file.meta.push(line); continue; }
    if (line.startsWith("similarity index") || line.startsWith("index ") || line.startsWith("old mode") || line.startsWith("new mode")) {
      file.meta.push(line);
      continue;
    }
    if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) {
      file.binary = true;
      file.meta.push(line);
      continue;
    }
    if (line.startsWith("--- ")) {
      const p = line.slice(4);
      if (p !== "/dev/null") file.oldPath = p.replace(/^a\//, "");
      else file.status = "added";
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4);
      if (p !== "/dev/null") file.newPath = p.replace(/^b\//, "");
      else file.status = "deleted";
      continue;
    }
    const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hm) {
      oldNo = Number(hm[1]);
      newNo = Number(hm[3]);
      hunk = { header: line, section: (hm[5] || "").trim(), lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (line.length) file.meta.push(line);
      continue;
    }
    if (line.startsWith("+")) {
      hunk.lines.push({ type: "add", text: line.slice(1), oldNo: null, newNo: newNo++ });
      file.additions++;
    } else if (line.startsWith("-")) {
      hunk.lines.push({ type: "del", text: line.slice(1), oldNo: oldNo++, newNo: null });
      file.deletions++;
    } else if (line.startsWith(" ")) {
      hunk.lines.push({ type: "ctx", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    } else if (line.startsWith("\\")) {
      hunk.lines.push({ type: "meta", text: line, oldNo: null, newNo: null });
    } else if (line.length === 0) {
      // A genuinely empty context line: git emits " " but some tools trim trailing space.
      hunk.lines.push({ type: "ctx", text: "", oldNo: oldNo++, newNo: newNo++ });
    } else {
      hunk.lines.push({ type: "meta", text: line, oldNo: null, newNo: null });
    }
  }

  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    additions += f.additions;
    deletions += f.deletions;
    if (!f.newPath && f.oldPath) f.newPath = f.oldPath;
    if (!f.oldPath && f.newPath) f.oldPath = f.newPath;
  }
  return { files, additions, deletions };
}

/** Human path label for a file entry, showing a rename as `old → new`. */
export function displayPath(file) {
  if (file.status === "renamed" && file.oldPath !== file.newPath) {
    return `${file.oldPath} → ${file.newPath}`;
  }
  return file.newPath || file.oldPath || "(unknown)";
}

function el(tag, cls, txt) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (txt != null) node.textContent = txt;
  return node;
}

/** The 5-cell green/red proportion bar GitHub-style file headers use. */
function statBar(add, del) {
  const bar = el("span", "statbar");
  const total = add + del;
  const cells = 5;
  const green = total === 0 ? 0 : Math.max(add > 0 ? 1 : 0, Math.round((add / total) * cells));
  const red = total === 0 ? 0 : Math.min(cells - green, Math.max(del > 0 ? 1 : 0, cells - green));
  for (let i = 0; i < cells; i++) {
    bar.appendChild(el("i", i < green ? "a" : i < green + red ? "d" : ""));
  }
  return bar;
}

function lineNode(line) {
  const row = el("div", `dline ${line.type}`);
  const oldCell = el("span", "no", line.oldNo == null ? "" : String(line.oldNo));
  const newCell = el("span", "no", line.newNo == null ? "" : String(line.newNo));
  oldCell.setAttribute("aria-hidden", "true");
  newCell.setAttribute("aria-hidden", "true");
  const sign = el("span", "sign", line.type === "add" ? "+" : line.type === "del" ? "-" : " ");
  sign.setAttribute("aria-hidden", "true");
  row.appendChild(oldCell);
  row.appendChild(newCell);
  row.appendChild(sign);
  row.appendChild(el("span", "txt", line.text));
  return row;
}

/**
 * Group a hunk's lines into runs, collapsing unchanged stretches longer than
 * {@link COLLAPSE_OVER} into an expandable placeholder.
 */
function collapseRuns(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== "ctx") {
      out.push({ kind: "line", line: lines[i] });
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j].type === "ctx") j++;
    const run = lines.slice(i, j);
    const atEdge = i === 0 || j === lines.length;
    // A run at the very start or end of a hunk only needs one side of context kept.
    const keepHead = i === 0 ? 0 : CONTEXT_KEEP;
    const keepTail = j === lines.length ? 0 : CONTEXT_KEEP;
    if (run.length <= COLLAPSE_OVER || run.length <= keepHead + keepTail + 1) {
      for (const l of run) out.push({ kind: "line", line: l });
    } else {
      for (const l of run.slice(0, keepHead)) out.push({ kind: "line", line: l });
      out.push({ kind: "gap", lines: run.slice(keepHead, run.length - keepTail), atEdge });
      for (const l of run.slice(run.length - keepTail)) out.push({ kind: "line", line: l });
    }
    i = j;
  }
  return out;
}

function hunkNode(hunk) {
  const wrap = el("div", "dhunk");
  const head = el("div", "dhunk-head", hunk.header);
  wrap.appendChild(head);
  const body = el("div", "dlines");
  for (const item of collapseRuns(hunk.lines)) {
    if (item.kind === "line") {
      body.appendChild(lineNode(item.line));
      continue;
    }
    const n = item.lines.length;
    const btn = el("button", "dexpand", `⋯ show ${n} unchanged line${n === 1 ? "" : "s"}`);
    btn.type = "button";
    btn.setAttribute("aria-expanded", "false");
    btn.addEventListener("click", () => {
      const frag = document.createDocumentFragment();
      for (const l of item.lines) frag.appendChild(lineNode(l));
      btn.replaceWith(frag);
    });
    body.appendChild(btn);
  }
  wrap.appendChild(body);
  return wrap;
}

/**
 * Render a parsed diff into `container`, replacing whatever was there.
 *
 * @param {HTMLElement} container Mount point. MUST live outside any reconciled list.
 * @param {{files: Array, additions: number, deletions: number}} parsed From {@link parseUnified}.
 * @param {{truncated?: boolean, bytes?: number, warnings?: string[]}} [opts]
 */
export function renderDiff(container, parsed, opts = {}) {
  container.replaceChildren();
  const wrap = el("div", "diffwrap");

  const summary = el("div", "diff-summary");
  const n = parsed.files.length;
  summary.appendChild(el("span", null, `${n} file${n === 1 ? "" : "s"} changed`));
  summary.appendChild(el("span", "tag ok", `+${parsed.additions}`));
  summary.appendChild(el("span", "tag flag", `-${parsed.deletions}`));
  for (const w of opts.warnings || []) summary.appendChild(el("span", "tag amber", w));
  if (opts.truncated) {
    summary.appendChild(
      el("span", "tag flag", `patch truncated — ${(opts.bytes / 1048576).toFixed(1)} MB on disk`),
    );
  }
  wrap.appendChild(summary);

  if (n === 0) {
    wrap.appendChild(el("div", "empty", "The patch contains no file changes."));
    container.appendChild(wrap);
    return;
  }

  for (const file of parsed.files) {
    const section = el("section", "dfile");

    const head = el("button", "dfile-head");
    head.type = "button";
    head.setAttribute("aria-expanded", "true");
    head.appendChild(el("span", "chev", "▾"));
    const badge =
      file.status === "added" ? "ok" : file.status === "deleted" ? "flag" : file.status === "renamed" ? "info" : "";
    if (badge) head.appendChild(el("span", `tag ${badge}`, file.status));
    head.appendChild(el("span", "dfile-path", displayPath(file)));
    const stat = el("span", "dfile-stat");
    stat.appendChild(el("span", "add", `+${file.additions}`));
    stat.appendChild(el("span", "del", `-${file.deletions}`));
    stat.appendChild(statBar(file.additions, file.deletions));
    head.appendChild(stat);
    section.appendChild(head);

    const body = el("div", "dfile-body");
    if (file.binary) {
      body.appendChild(el("div", "dbinary", "Binary file — not shown. Review it in your editor."));
    } else if (file.hunks.length === 0) {
      body.appendChild(el("div", "dbinary", file.meta.join("\n") || "No textual changes."));
    } else {
      for (const hunk of file.hunks) body.appendChild(hunkNode(hunk));
    }
    section.appendChild(body);

    head.addEventListener("click", () => {
      const open = head.getAttribute("aria-expanded") === "true";
      head.setAttribute("aria-expanded", open ? "false" : "true");
      body.hidden = open;
    });

    wrap.appendChild(section);
  }

  container.appendChild(wrap);
}
