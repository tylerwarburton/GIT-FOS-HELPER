/**
 * Locating the `claude` executable, portably.
 *
 * `spawn("claude", args)` — what this project used to do — works on exactly one class of
 * machine: one where a native `claude.exe` (or a POSIX `claude`) sits on PATH. libuv resolves
 * a bare command name against PATH using only the executable extensions Windows itself will
 * load, so a `.cmd` shim is NOT found, and Node >= 20 refuses to spawn `.cmd`/`.bat` directly
 * anyway (the CVE-2024-27980 fix). Anyone who installed via `npm i -g @anthropic-ai/claude-code`
 * gets exactly such a shim, and EVERY call in this tool fails for them with a bare ENOENT.
 *
 * So we resolve the binary ourselves:
 *   1. an explicit path (brief/config), then
 *   2. $CLAUDE_BIN, then
 *   3. a PATH walk honouring PATHEXT, preferring a natively-spawnable binary over a shim.
 *
 * When only a shim exists we run it through `cmd.exe /d /s /c` with `windowsVerbatimArguments`
 * and our own quoting — NOT `shell: true`. `shell: true` would hand the whole command line
 * back to the shell for re-parsing, reintroducing precisely the metacharacter hazard that
 * moving the prompt to stdin was meant to eliminate. The quoting below is the cross-spawn
 * algorithm: Windows CommandLineToArgvW quoting first, then `^`-escaping of cmd metacharacters.
 */

import { statSync } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";

const IS_WINDOWS = process.platform === "win32";

/** How to launch the CLI: what to spawn, and what to put in front of our own arguments. */
export interface ClaudeBin {
  /** The file we actually found on disk (for diagnostics). */
  path: string;
  /** "native" = spawn directly; "cmd" = an npm/batch shim that must go through cmd.exe. */
  kind: "native" | "cmd";
  /** The command to hand to `spawn`. */
  command: string;
  /** Arguments that must precede ours (e.g. ["/d","/s","/c", "\"C:\\...\\claude.cmd\""]). */
  prefixArgs: string[];
  /** True when Node must not re-quote argv (we did it ourselves). */
  windowsVerbatimArguments: boolean;
}

/** Thrown when no `claude` binary can be found; the message lists everything we tried. */
export class ClaudeBinNotFoundError extends Error {
  constructor(readonly searched: string[]) {
    super(
      `could not find the 'claude' CLI. Looked for: ${searched.join(", ")}. ` +
        `Install Claude Code, or set CLAUDE_BIN to the executable's full path.`,
    );
    this.name = "ClaudeBinNotFoundError";
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Extensions Windows treats as executable, most-preferred first; [""] on POSIX. */
function pathExts(): string[] {
  if (!IS_WINDOWS) return [""];
  const raw = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  const exts = raw.split(";").map((e) => e.trim()).filter(Boolean);
  return exts.length > 0 ? exts : [".COM", ".EXE", ".BAT", ".CMD"];
}

/** True for extensions that cannot be spawned directly and need a cmd.exe wrapper. */
function isShimExt(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

function describe(path: string): ClaudeBin {
  if (IS_WINDOWS && isShimExt(path)) {
    const comspec = process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe";
    return {
      path,
      kind: "cmd",
      command: comspec,
      // /d skips AutoRun, /s fixes cmd's quote-stripping rules, /c runs and exits.
      // The command itself is appended by spawnTargetFor as a single /c argument.
      prefixArgs: ["/d", "/s", "/c"],
      windowsVerbatimArguments: true,
    };
  }
  return { path, kind: "native", command: path, prefixArgs: [], windowsVerbatimArguments: false };
}

/** Candidate absolute paths for an explicit (possibly extensionless) path hint. */
function explicitCandidates(hint: string): string[] {
  const abs = isAbsolute(hint) ? hint : resolve(hint);
  if (!IS_WINDOWS) return [abs];
  return [abs, ...pathExts().map((ext) => abs + ext)];
}

let cached: { key: string; bin: ClaudeBin } | null = null;

/**
 * Resolve the `claude` binary. Results are cached per resolution key so the PATH walk is
 * paid once per process, not once per call.
 *
 * @param explicit Optional path from config (`brief.claudeBinPath`) or a CLI flag.
 * @throws ClaudeBinNotFoundError when nothing executable is found.
 */
export function resolveClaudeBin(explicit?: string): ClaudeBin {
  const hint = explicit ?? process.env.CLAUDE_BIN ?? "";
  const key = hint || "<path>";
  if (cached && cached.key === key) return cached.bin;

  const searched: string[] = [];

  if (hint) {
    for (const candidate of explicitCandidates(hint)) {
      searched.push(candidate);
      if (isFile(candidate)) {
        const bin = describe(candidate);
        cached = { key, bin };
        return bin;
      }
    }
    // An explicit path that does not exist is a configuration error: do not silently
    // fall back to PATH, or the operator will never learn their setting is wrong.
    throw new ClaudeBinNotFoundError(searched);
  }

  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(Boolean);
  const exts = pathExts();
  const nativeExts = IS_WINDOWS ? exts.filter((e) => !isShimExt(e)) : [""];
  const shimExts = IS_WINDOWS ? exts.filter((e) => isShimExt(e)) : [];

  // Two passes: a natively-spawnable binary anywhere on PATH beats a shim earlier on PATH,
  // because the shim path costs an extra process and hand-rolled cmd quoting.
  for (const round of [nativeExts, shimExts]) {
    for (const dir of dirs) {
      for (const ext of round) {
        const candidate = resolve(dir, `claude${ext}`);
        searched.push(candidate);
        if (isFile(candidate)) {
          const bin = describe(candidate);
          cached = { key, bin };
          return bin;
        }
      }
    }
  }

  throw new ClaudeBinNotFoundError(searched.length > 0 ? searched.slice(0, 12) : ["claude (PATH is empty)"]);
}

/** Test seam: forget the cached resolution (e.g. after changing PATH in a test). */
export function resetClaudeBinCache(): void {
  cached = null;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Caret-escape the executable path for a `cmd /c` line. The path is NOT quoted — quoting it
 * and then wrapping the whole line in quotes (which `/s` requires) is what produces cmd's
 * "'...' is not recognized as an internal or external command" failure.
 */
export function escapeCmdCommand(command: string): string {
  return command.replace(CMD_META, "^$1");
}

/**
 * Quote one argument for `cmd.exe /c` under `windowsVerbatimArguments`.
 *
 * Two layers, in this order and no other:
 *   1. CommandLineToArgvW quoting — double any backslashes that precede a quote (and any
 *      trailing run), escape embedded quotes, wrap the whole thing in quotes.
 *   2. cmd.exe metacharacter escaping — `^` before each metacharacter, applied to the
 *      already-quoted string, because cmd parses the line before the quoting is honoured.
 *
 * `doubleEscape` applies layer 2 twice, which is required for a `.cmd`/`.bat` shim: the line
 * is parsed once by the `cmd /c` we spawn, then AGAIN when the batch file forwards `%*` to the
 * real program. npm's global shims are exactly this shape.
 *
 * Exported for tests: `--json-schema` and `--system-prompt` both carry quotes and braces, and
 * getting this wrong is silent argument corruption, not a crash.
 */
export function escapeCmdArgument(arg: string, doubleEscape = false): string {
  let a = String(arg);
  a = a.replace(/(\\*)"/g, '$1$1\\"');
  a = a.replace(/(\\*)$/, "$1$1");
  a = `"${a}"`;
  a = a.replace(CMD_META, "^$1");
  if (doubleEscape) a = a.replace(CMD_META, "^$1");
  return a;
}

/** Final `spawn` inputs for a resolved binary plus our argument list. */
export interface SpawnTarget {
  command: string;
  argv: string[];
  windowsVerbatimArguments: boolean;
}

/** Combine a resolved binary with our arguments, applying shim quoting when required. */
export function spawnTargetFor(bin: ClaudeBin, args: string[]): SpawnTarget {
  if (bin.kind === "cmd") {
    // cmd /c takes the ENTIRE command line as one quoted argument. Splitting it across argv
    // entries makes cmd treat the quoted path as a command name and fail outright.
    const line = [escapeCmdCommand(bin.path), ...args.map((a) => escapeCmdArgument(a, true))].join(" ");
    return {
      command: bin.command,
      argv: [...bin.prefixArgs, `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: bin.command, argv: [...bin.prefixArgs, ...args], windowsVerbatimArguments: false };
}
