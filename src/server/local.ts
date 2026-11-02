/**
 * The local-git review surface, server half — this is what closes G4.
 *
 * The operator's headline requirement is to see the AI's proposed change against their LOCAL
 * git and approve it by hand. Until now nothing in the HTTP layer knew that `data/worktrees`
 * or `data/diffs` existed; the server never even imported the clone module. This module is the
 * bridge, and it exists as a separate file because three of its concerns are security-relevant
 * enough to deserve reading in one place:
 *
 *  1. PATH CONTAINMENT. Every filesystem path is derived SERVER-SIDE from a database row —
 *     `clonePath(repo.fullName)`, the stored `worktree_path`, the stored `diff_path` — and is
 *     then re-asserted to live under `WORKTREE_ROOT` / `DIFF_ROOT` / `CLONE_ROOT` before a
 *     single byte is read. No client-supplied path ever reaches the filesystem: the only thing
 *     a request carries is an integer opportunity id. The containment assertion is belt and
 *     braces against a bad DB row (a hand-edited path, a future migration bug), not against the
 *     client, which has no say at all.
 *
 *  2. THE `file://` PROBLEM. A browser will not navigate to `file://` from an `http://` origin.
 *     It does not error — it silently does nothing, which is the worst possible failure for a
 *     "click here to open your change" affordance. So the handoff is two mechanisms that
 *     actually work: an in-browser unified diff viewer (the primary surface), and a
 *     SERVER-SPAWNED editor, with copy-to-clipboard text for the path and for the ready-made
 *     `git -C "<worktree>" diff <base>..<head>` command as the always-available fallback.
 *
 *  3. THE EDITOR IS OPT-IN AND OPERATOR-SUPPLIED. The command comes from `GFH_EDITOR`, from
 *     `editorCommand` in the brief, or from `VISUAL` — never from the request. `EDITOR` is
 *     deliberately NOT consulted: it is conventionally a terminal editor, and detaching `vim`
 *     with no tty produces an invisible orphan rather than a visible window. When nothing is
 *     configured the endpoint refuses with instructions instead of guessing.
 *
 * Nothing here spends money or talks to a model.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";
import {
  CLONE_ROOT,
  DIFF_ROOT,
  WORKTREE_ROOT,
  localReviewHandles,
  type LocalReviewHandles,
} from "../git/index.js";
import { spawnTargetFor, type ClaudeBin } from "../claude/bin.js";
import { loadBrief } from "../config/brief.js";
import type { Opportunity, Repo } from "../types.js";

const IS_WINDOWS = process.platform === "win32";

/**
 * Largest patch we will hand to the browser.
 *
 * A generated change is meant to be small — that is the whole anti-slop premise — so anything
 * past this is a runaway, and shipping 200 MB of text into a DOM renderer helps nobody. The
 * response says it was truncated rather than pretending the diff ended.
 */
export const MAX_DIFF_BYTES = 4 * 1024 * 1024;

/** Thrown when a path derived from the database escapes the directory it must live under. */
export class PathContainmentError extends Error {
  constructor(
    readonly path: string,
    readonly root: string,
  ) {
    super(
      `refusing to read ${path}: it is outside ${root}. ` +
        `Every reviewable path is derived from the repo name and the opportunity id; ` +
        `a path outside the workspace root means the database row is wrong.`,
    );
    this.name = "PathContainmentError";
  }
}

/**
 * True when `child` is `root` itself or lives beneath it.
 *
 * Case-folded on Windows (NTFS is case-insensitive, so a case-differing prefix is the same
 * directory) and boundary-aware everywhere: `data/worktrees-evil` must not pass as being under
 * `data/worktrees`, which a naive `startsWith` would allow.
 */
export function isUnder(child: string, root: string): boolean {
  const a = resolve(child);
  const b = resolve(root);
  const rel = relative(b, a);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const escapes = rel === ".." || rel.startsWith(`..${sep}`);
  if (escapes) return false;
  // relative() is case-sensitive even on Windows; re-check the prefix case-insensitively so a
  // drive-letter or casing difference does not read as an escape.
  if (IS_WINDOWS) return a.toLowerCase().startsWith(b.toLowerCase());
  return true;
}

/**
 * Return `path` resolved, or throw if it is not contained by `root`.
 *
 * @throws PathContainmentError when the path escapes the root.
 */
export function assertUnder(path: string, root: string): string {
  if (!isUnder(path, root)) throw new PathContainmentError(path, root);
  return resolve(path);
}

// ---------------------------------------------------------------------------
// Local review handles
// ---------------------------------------------------------------------------

/** Everything the review screen needs to point the operator at their own filesystem. */
export interface LocalReviewPayload extends LocalReviewHandles {
  /** False until generate has produced a worktree — the panel renders an explanation instead. */
  available: boolean;
  /** Present and non-empty patch artifact under data/diffs. */
  diffAvailable: boolean;
  diffPath: string | null;
  diffBytes: number;
  /** The head sha generate recorded, as opposed to `headSha`, which is the LIVE branch head. */
  recordedHeadSha: string | null;
  /**
   * The branch has moved since the stored patch was produced, so the rendered diff is not what
   * is on the branch. `dirty` does not cover this: a new COMMIT in the worktree leaves the tree
   * clean, and this surface exists precisely to invite the operator to make such commits.
   */
  stale: boolean;
  /** An editor is configured, so `POST /api/open-local` will do something. */
  editorConfigured: boolean;
  /** The configured command, for the UI to name in its tooltip. Never a secret. */
  editorCommand: string | null;
  /** Copy-to-clipboard text for a terminal that is not this machine's default editor. */
  openCommand: string;
}

/** A `LocalReviewPayload` shell for an opportunity that has never been generated. */
function emptyPayload(repoFullName: string): LocalReviewPayload {
  const editor = resolveEditorCommand();
  return {
    clonePath: clonePathFor(repoFullName),
    worktreePath: "",
    branch: "",
    baseSha: "",
    headSha: "",
    range: "",
    gitDiffCommand: "",
    dirty: false,
    exists: false,
    available: false,
    diffAvailable: false,
    diffPath: null,
    diffBytes: 0,
    recordedHeadSha: null,
    stale: false,
    editorConfigured: editor != null,
    editorCommand: editor,
    openCommand: "",
  };
}

/** `clonePath` without importing the whole workspace module into the empty-state path. */
function clonePathFor(fullName: string): string {
  return resolve(CLONE_ROOT, fullName.replace("/", "__"));
}

/**
 * Resolve every local-git handle for one opportunity: worktree, branch, base..head, the
 * ready-made `git diff` command, whether the tree is dirty and whether it still exists.
 *
 * Returns an `available: false` payload rather than throwing when the opportunity has no
 * worktree yet — "not generated" is a normal state the review screen must render, not an error.
 *
 * @throws PathContainmentError if the stored worktree or diff path escapes the workspace roots.
 */
export async function localPayloadFor(
  opp: Opportunity,
  repo: Repo,
): Promise<LocalReviewPayload> {
  if (!opp.worktreePath || !opp.baseSha) return emptyPayload(repo.fullName);

  const worktreePath = assertUnder(opp.worktreePath, WORKTREE_ROOT);
  // NOTE the absent `headSha`. Passing the RECORDED head made `localReviewHandles` skip its live
  // `rev-parse`, so `headSha`, `range` and `gitDiffCommand` all described the old commit and the
  // panel presented a stale patch as current. That is exactly the case this surface exists to
  // serve: the tool actively invites the operator to open the worktree in their editor, and any
  // commit they make there moves the branch WITHOUT making the tree dirty, so `dirty` — the only
  // signal the UI had — stays false. Reading the live head and comparing is what makes the
  // divergence visible.
  const handles = await localReviewHandles({
    repoFullName: repo.fullName,
    worktreePath,
    branch: opp.branchName ?? "",
    baseSha: opp.baseSha,
  });
  // The clone path is derived, never stored, but assert it anyway so one rule covers every path
  // this module hands out.
  assertUnder(handles.clonePath, CLONE_ROOT);

  const diff = diffArtifactInfo(opp);
  const editor = resolveEditorCommand();
  return {
    ...handles,
    available: true,
    diffAvailable: diff.exists,
    diffPath: diff.path,
    diffBytes: diff.bytes,
    recordedHeadSha: opp.headSha,
    stale: opp.headSha != null && handles.headSha !== opp.headSha,
    editorConfigured: editor != null,
    editorCommand: editor,
    openCommand: `cd "${handles.worktreePath}"`,
  };
}

/** Stat the persisted patch artifact without reading it. */
function diffArtifactInfo(opp: Opportunity): { path: string | null; exists: boolean; bytes: number } {
  if (!opp.diffPath) return { path: null, exists: false, bytes: 0 };
  const path = assertUnder(opp.diffPath, DIFF_ROOT);
  try {
    const st = statSync(path);
    return { path, exists: st.isFile() && st.size > 0, bytes: st.size };
  } catch {
    return { path, exists: false, bytes: 0 };
  }
}

/** What `GET /api/opportunities/:id/diff` serves. */
export interface DiffArtifact {
  text: string;
  bytes: number;
  truncated: boolean;
}

/**
 * Read the unified patch generate wrote under `data/diffs/`.
 *
 * Returns null when the opportunity has no artifact — a caller renders "no diff yet", it is not
 * a 500. Truncates at {@link MAX_DIFF_BYTES} and says so rather than silently ending mid-hunk.
 *
 * @throws PathContainmentError if the stored path escapes DIFF_ROOT.
 */
export function readDiffArtifact(opp: Opportunity): DiffArtifact | null {
  if (!opp.diffPath) return null;
  const path = assertUnder(opp.diffPath, DIFF_ROOT);
  if (!existsSync(path)) return null;
  const buf = readFileSync(path);
  if (buf.byteLength <= MAX_DIFF_BYTES) {
    return { text: buf.toString("utf8"), bytes: buf.byteLength, truncated: false };
  }
  return {
    text: buf.subarray(0, MAX_DIFF_BYTES).toString("utf8"),
    bytes: buf.byteLength,
    truncated: true,
  };
}

// ---------------------------------------------------------------------------
// Open in editor
// ---------------------------------------------------------------------------

/**
 * The operator's configured editor command, or null.
 *
 * Precedence: `GFH_EDITOR` → `editorCommand` in `config/brief.json` → `VISUAL`.
 *
 * `loadBrief()` is the single authority for this key, but it is called inside a try/catch: this
 * runs on a UI request path, and a brief that fails validation for some unrelated reason must
 * degrade to the environment variables rather than take the review screen down with it.
 */
export function resolveEditorCommand(): string | null {
  const fromEnv = (process.env.GFH_EDITOR ?? "").trim();
  if (fromEnv) return fromEnv;

  try {
    const fromBrief = loadBrief().editorCommand;
    if (fromBrief) return fromBrief;
  } catch {
    /* no brief, unreadable brief, or malformed JSON — the env vars still apply */
  }

  const visual = (process.env.VISUAL ?? "").trim();
  return visual || null;
}

/**
 * Split a configured command line into argv.
 *
 * Quote-aware so `"C:\Program Files\Microsoft VS Code\code.cmd" -g` works. This parses the
 * OPERATOR's own configuration, never anything from a request.
 */
export function tokenizeCommand(command: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) != null) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out.filter((t) => t.length > 0);
}

function pathExts(): string[] {
  if (!IS_WINDOWS) return [""];
  const raw = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  const exts = raw.split(";").map((e) => e.trim()).filter(Boolean);
  return exts.length > 0 ? exts : [".COM", ".EXE", ".BAT", ".CMD"];
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate an executable on PATH, honouring PATHEXT.
 *
 * Deliberately a separate ~20 lines from `src/claude/bin.ts` rather than a generalisation of it:
 * that module resolves one specific binary and enforces G7-relevant policy around it, and making
 * it generic to serve an editor lookup would put an unrelated caller inside the code path that
 * decides how Claude is launched. The genuinely hard part — Windows shim quoting — IS reused,
 * via `spawnTargetFor` below.
 */
export function whichExecutable(name: string): string | null {
  if (name.includes("/") || name.includes("\\") || isAbsolute(name)) {
    const abs = resolve(name);
    if (isFile(abs)) return abs;
    for (const ext of pathExts()) if (isFile(abs + ext)) return abs + ext;
    return null;
  }
  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of pathExts()) {
      const candidate = resolve(dir, name + ext);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/** Result of trying to hand a path to the operator's editor. */
export interface OpenResult {
  ok: boolean;
  /** The argv we actually spawned, for the job log and for the UI's "what ran" line. */
  command: string;
  error?: string;
}

/**
 * Launch the configured editor on `target`, detached, and return immediately.
 *
 * `{path}` in the configured command is substituted; otherwise the path is appended as the last
 * argument. The child is detached, its stdio discarded and `unref()`ed, so closing the console
 * never closes the operator's editor and a GUI editor that never exits cannot pin the server.
 *
 * Windows `.cmd`/`.bat` shims (which `code` on Windows is) go through `cmd.exe /d /s /c` with
 * the same quoting the Claude launcher uses — NOT `shell: true`, which would re-parse the whole
 * line and reintroduce a metacharacter hazard on a path we do not control the spelling of.
 */
export function openInEditor(target: string): OpenResult {
  const configured = resolveEditorCommand();
  if (!configured) {
    return {
      ok: false,
      command: "",
      error:
        "no editor configured. Set GFH_EDITOR (e.g. GFH_EDITOR=\"code -g\") or add " +
        '"editorCommand" to config/brief.json, then reload. The worktree path and the ' +
        "git diff command are copy-to-clipboard in the meantime.",
    };
  }

  const tokens = tokenizeCommand(configured);
  const program = tokens[0];
  if (!program) return { ok: false, command: configured, error: "editor command is empty" };

  const rest = tokens.slice(1);
  const args = rest.some((a) => a.includes("{path}"))
    ? rest.map((a) => a.replace("{path}", target))
    : [...rest, target];

  const resolved = whichExecutable(program);
  if (!resolved) {
    return {
      ok: false,
      command: [program, ...args].join(" "),
      error: `could not find "${program}" on PATH. Check GFH_EDITOR / brief.editorCommand.`,
    };
  }

  const lower = resolved.toLowerCase();
  const isShim = IS_WINDOWS && (lower.endsWith(".cmd") || lower.endsWith(".bat"));
  const bin: ClaudeBin = isShim
    ? {
        path: resolved,
        kind: "cmd",
        command: process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe",
        prefixArgs: ["/d", "/s", "/c"],
        windowsVerbatimArguments: true,
      }
    : {
        path: resolved,
        kind: "native",
        command: resolved,
        prefixArgs: [],
        windowsVerbatimArguments: false,
      };
  const spawnTarget = spawnTargetFor(bin, args);

  try {
    const child = spawn(spawnTarget.command, spawnTarget.argv, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      windowsVerbatimArguments: spawnTarget.windowsVerbatimArguments,
    });
    // A spawn failure surfaces asynchronously; swallow it here so it cannot become an unhandled
    // 'error' event that takes the whole server down after the response has already been sent.
    child.on("error", () => {
      /* reported by the pre-flight resolution above; nothing useful left to do */
    });
    child.unref();
    return { ok: true, command: [resolved, ...args].join(" ") };
  } catch (err) {
    return { ok: false, command: [resolved, ...args].join(" "), error: (err as Error).message };
  }
}
