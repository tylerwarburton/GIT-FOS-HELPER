/**
 * Portable resolution for the Codex CLI.
 *
 * Codex is commonly installed through npm, which leaves a `.cmd` shim on Windows. Node does not
 * launch those shims directly, so this mirrors the already-audited Claude launcher and reuses its
 * quoting implementation. Keeping resolution here also lets the operator pin `codexBinPath`
 * without changing the process-wide PATH.
 */

import { statSync } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";
import type { ClaudeBin } from "../claude/bin.js";

const IS_WINDOWS = process.platform === "win32";

/** Raised before a paid call when no Codex executable can be located. */
export class CodexBinNotFoundError extends Error {
  constructor(readonly searched: string[]) {
    super(
      `could not find the 'codex' CLI. Looked for: ${searched.join(", ")}. ` +
        `Install @openai/codex, or set CODEX_BIN / brief.codexBinPath.`,
    );
    this.name = "CodexBinNotFoundError";
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function extensions(): string[] {
  if (!IS_WINDOWS) return [""];
  return (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((value) => value.trim())
    .filter(Boolean);
}

function describe(path: string): ClaudeBin {
  const shim = IS_WINDOWS && /\.(?:cmd|bat)$/i.test(path);
  return shim
    ? {
        path,
        kind: "cmd",
        command: process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe",
        prefixArgs: ["/d", "/s", "/c"],
        windowsVerbatimArguments: true,
      }
    : { path, kind: "native", command: path, prefixArgs: [], windowsVerbatimArguments: false };
}

let cached: { key: string; bin: ClaudeBin } | null = null;

/** Resolve Codex from an explicit path, `$CODEX_BIN`, or PATH (in that order). */
export function resolveCodexBin(explicit?: string): ClaudeBin {
  const hint = explicit ?? process.env.CODEX_BIN ?? "";
  const key = hint || "<path>";
  if (cached?.key === key) return cached.bin;

  const searched: string[] = [];
  if (hint) {
    const absolute = isAbsolute(hint) ? hint : resolve(hint);
    const candidates = IS_WINDOWS ? [absolute, ...extensions().map((ext) => absolute + ext)] : [absolute];
    for (const candidate of candidates) {
      searched.push(candidate);
      if (isFile(candidate)) return (cached = { key, bin: describe(candidate) }).bin;
    }
    throw new CodexBinNotFoundError(searched);
  }

  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(Boolean);
  const exts = extensions();
  const rounds = IS_WINDOWS
    ? [exts.filter((ext) => !/\.(?:cmd|bat)$/i.test(ext)), exts.filter((ext) => /\.(?:cmd|bat)$/i.test(ext))]
    : [[""]];
  for (const round of rounds) {
    for (const dir of dirs) {
      for (const ext of round) {
        const candidate = resolve(dir, `codex${ext}`);
        searched.push(candidate);
        if (isFile(candidate)) return (cached = { key, bin: describe(candidate) }).bin;
      }
    }
  }

  throw new CodexBinNotFoundError(searched.length ? searched.slice(0, 12) : ["codex (PATH is empty)"]);
}

/** Test seam for PATH and explicit-path resolution cases. */
export function resetCodexBinCache(): void {
  cached = null;
}
