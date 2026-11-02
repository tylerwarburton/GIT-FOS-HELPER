/**
 * Toolchain detection, base images, and the default setup/test phase sets.
 *
 * This is the "safely set up" half of the operator's requirement. Two things live here and they
 * are separable on purpose:
 *
 *  - **Which image.** One small base image per ecosystem, pinned to a major version, pulled once
 *    and cached by the docker daemon forever. Alpine variants where the ecosystem tolerates musl
 *    (node, go — both ship static-ish toolchains), Debian slim for Python because a huge fraction
 *    of PyPI ships manylinux wheels that simply do not install on musl, and falling back to
 *    source builds inside a sandbox is slow and fails often.
 *
 *  - **Which commands.** Detected from the files actually present in the worktree. This is a
 *    Tier-0 signal in `PLAN.md` terms: pure filesystem sniffing, zero Claude tokens, ~5 ms. Step 9
 *    will produce a richer digest with the same information; `defaultPhases` therefore takes an
 *    optional `detected` override so the digest can supersede this without touching the sandbox.
 *
 * **The critical property: dependency installation happens INSIDE the container.**
 * `npm ci` runs `postinstall` hooks. `pip install` executes `setup.py` and PEP 517 build
 * backends. Both are arbitrary code execution by design and both are the single most likely
 * place hostile code in a third-party repo actually runs — far more likely than the test command
 * itself. Isolating only `npm test` would leave the front door open. So install is a `setup`
 * phase in the same container, with network ON (it must reach the registry), and the test phase
 * that follows runs with `--network none`.
 *
 * Where the ecosystem lets us skip lifecycle scripts we do (`npm ci --ignore-scripts`), and where
 * it does not we say so in `PhaseSpec.note` and in `SandboxRunResult.warnings` rather than
 * quietly pretending the run was script-free. `--ignore-scripts` is a real reduction in exposure
 * but it is not a boundary: the container is the boundary.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PhaseSpec, Toolchain } from "./types.js";

/** A base image plus the identity the untrusted commands run as inside it. */
export interface ImageSpec {
  /** Fully-qualified, tagged reference. Never `:latest` for a toolchain — reproducibility. */
  ref: string;
  /**
   * `--user` value. Numeric on purpose: no /etc/passwd lookup, no surprise root.
   * node:22-alpine ships uid 1000 (`node`) with a real home, which npm is happiest with.
   * The Debian and golang images have no uid 1000, so those run as 65534 (`nobody`) with
   * `HOME` pointed at the writable scratch volume instead.
   */
  user: string;
  /** Approximate uncompressed size, for the doctor report before anything is pulled. */
  approxSizeMb: number;
  why: string;
}

/**
 * The image set. Kept tiny and boring: three images, ~600 MB total, pulled once.
 * `alpine:3.20` is the utility image used for seeding the scratch volume and for the doctor's
 * hello-world round trip — it is 12 MB and is never the image an untrusted command runs in.
 */
export const IMAGES: Readonly<Record<Toolchain, ImageSpec>> = {
  node: {
    ref: "node:22-alpine",
    user: "1000:1000",
    approxSizeMb: 230,
    why: "matches the project's own Node >=22 floor; alpine keeps the pull to ~230 MB",
  },
  go: {
    ref: "golang:1.23-alpine",
    user: "65534:65534",
    approxSizeMb: 370,
    why: "go test needs the full toolchain; alpine variant avoids the ~800 MB Debian image",
  },
  python: {
    ref: "python:3.12-slim",
    user: "65534:65534",
    approxSizeMb: 177,
    why: "Debian slim, NOT alpine: manylinux wheels do not install against musl and the source-build fallback fails constantly",
  },
  unknown: {
    ref: "alpine:3.20",
    user: "65534:65534",
    approxSizeMb: 12,
    why: "no toolchain detected — only shell commands can run; the caller must supply explicit phases",
  },
};

/** The 12 MB utility image used for volume seeding and the doctor round trip. */
export const UTILITY_IMAGE = "alpine:3.20";

/** What `detectToolchain` found, with the evidence that decided it. */
export interface Detection {
  toolchain: Toolchain;
  /** Files that decided it, relative to the worktree — printable so a human can sanity-check. */
  evidence: string[];
  /** Package manager for node; null elsewhere. */
  packageManager: "npm" | "yarn" | "pnpm" | null;
  /** Detected setup command, before phase assembly. */
  setupCommand: string | null;
  /** Detected test command, before phase assembly. */
  testCommand: string | null;
  /** True when lifecycle scripts could NOT be skipped during install. */
  runsUntrustedInstallScripts: boolean;
  notes: string[];
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function scripts(pkg: Record<string, unknown> | null): Record<string, string> {
  const raw = pkg?.["scripts"];
  if (typeof raw !== "object" || raw === null) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/**
 * Sniff the ecosystem from the files in a worktree. Zero cost, no network, no model.
 *
 * Order matters: a polyglot repo (a Go service with a JS dashboard) is resolved by manifest
 * position — `go.mod` at the root beats a nested `package.json` — and the caller can always
 * override by passing `toolchain` explicitly. Being wrong here shows up as a `setup-failed`,
 * which is exactly the distinct, non-alarming signal the operator asked for.
 */
export function detectToolchain(worktreePath: string): Detection {
  const has = (rel: string): boolean => existsSync(join(worktreePath, rel));
  const notes: string[] = [];

  if (has("go.mod")) {
    return {
      toolchain: "go",
      evidence: ["go.mod"],
      packageManager: null,
      setupCommand: "go mod download",
      testCommand: "go test -json ./...",
      // Go has no install-time hook: `go mod download` fetches and verifies module zips against
      // go.sum and executes nothing from them. Code in the dependency only runs at test time,
      // which is already inside the container with the network off.
      runsUntrustedInstallScripts: false,
      notes: ["go mod download executes no third-party code (module zips are data, verified against go.sum)"],
    };
  }

  if (has("package.json")) {
    const pkg = readJson(join(worktreePath, "package.json"));
    const s = scripts(pkg);
    const packageManager: "npm" | "yarn" | "pnpm" = has("pnpm-lock.yaml")
      ? "pnpm"
      : has("yarn.lock")
        ? "yarn"
        : "npm";

    let setupCommand: string;
    if (packageManager === "pnpm") {
      // corepack ships with the node image; enabling it is the supported way to get pnpm without
      // a network-installed global. `--ignore-scripts` is honoured by pnpm too.
      setupCommand = "corepack enable && pnpm install --frozen-lockfile --ignore-scripts";
      notes.push("pnpm project: pnpm is provisioned via corepack inside the container");
    } else if (packageManager === "yarn") {
      setupCommand = "corepack enable && yarn install --immutable --mode=skip-build";
      notes.push("yarn project: --mode=skip-build is yarn's equivalent of --ignore-scripts");
    } else if (has("package-lock.json")) {
      setupCommand = "npm ci --ignore-scripts --no-audit --no-fund";
    } else {
      setupCommand = "npm install --ignore-scripts --no-audit --no-fund";
      notes.push("no package-lock.json: `npm install` resolves fresh, so the base and head runs could theoretically install different versions");
    }

    const testCommand = s["test"]
      ? `${packageManager === "npm" ? "npm" : packageManager} test`
      : "node --test --test-reporter=tap";
    if (!s["test"]) notes.push("package.json has no `test` script; falling back to node --test");

    return {
      toolchain: "node",
      evidence: ["package.json", ...(has("package-lock.json") ? ["package-lock.json"] : []), ...(has("yarn.lock") ? ["yarn.lock"] : []), ...(has("pnpm-lock.yaml") ? ["pnpm-lock.yaml"] : [])],
      packageManager,
      setupCommand,
      testCommand,
      runsUntrustedInstallScripts: false,
      notes,
    };
  }

  const pyManifests = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "tox.ini"].filter(has);
  if (pyManifests.length > 0) {
    // A venv on the scratch volume, not `pip install --user`: the rootfs is read-only, so
    // site-packages must live somewhere writable, and a venv keeps that explicit.
    const installTarget = has("requirements.txt")
      ? "pip install -r requirements.txt"
      : "pip install -e .";
    const setupCommand = `python -m venv /work/venv && . /work/venv/bin/activate && pip install --upgrade pip -q && ${installTarget} && pip install -q pytest`;
    notes.push(
      "pip CANNOT skip build scripts: setup.py and PEP 517 backends are executed during install by design. " +
        "This is the strongest argument for containerising the install phase rather than only the test phase.",
    );
    return {
      toolchain: "python",
      evidence: pyManifests,
      packageManager: null,
      setupCommand,
      testCommand: ". /work/venv/bin/activate && python -m pytest -q -rA",
      runsUntrustedInstallScripts: true,
      notes,
    };
  }

  return {
    toolchain: "unknown",
    evidence: [],
    packageManager: null,
    setupCommand: null,
    testCommand: null,
    runsUntrustedInstallScripts: false,
    notes: ["no package.json / go.mod / pyproject.toml found at the worktree root"],
  };
}

/** Pick the base image for a toolchain. */
export function imageFor(toolchain: Toolchain): ImageSpec {
  return IMAGES[toolchain];
}

/**
 * Environment every phase gets. All of it points caches at the writable scratch volume, because
 * the container rootfs is `--read-only` and the default cache locations (`$HOME/.npm`,
 * `/root/.cache`, `/go/pkg`) are on it. Getting this wrong shows up as an EROFS during install,
 * not as a security failure — but it makes the whole stage unusable.
 *
 * `cpus` IS NOT DECORATION. `--cpus 2` is a CFS quota, not a cpuset: measured inside a phase
 * container, `nproc` reports the host's 24 while `cpu.cfs_quota_us/cpu.cfs_period_us` is
 * 200000/100000. Every runner that sizes its worker pool from `os.cpus()` / `runtime.NumCPU()` /
 * `os.cpu_count()` — jest, vitest, pytest-xdist, `go test` — therefore starts 24 workers that
 * contend for 2 CPUs' worth of quota inside a 2 GB ceiling. The realistic outcomes are a wall-clock
 * timeout or an OOM kill, i.e. a `run-incomplete` verdict for a repo that is merely bigger than the
 * box. Telling the runners the truth is cheaper than raising the ceiling.
 *
 * @param toolchain ecosystem to configure
 * @param cpus      the resolved `--cpus` value the container actually runs under
 */
export function toolchainEnv(toolchain: Toolchain, cpus = 2): Record<string, string> {
  const jobs = String(Math.max(1, Math.floor(cpus)));
  const common: Record<string, string> = {
    HOME: "/work/home",
    XDG_CACHE_HOME: "/work/home/.cache",
    XDG_DATA_HOME: "/work/home/.local/share",
    XDG_CONFIG_HOME: "/work/home/.config",
    TMPDIR: "/tmp",
    CI: "1",
    // Many runners emit ANSI colour when they cannot see a TTY but see a CI variable. Colour
    // codes inside test names would break base/head comparison, so force them off everywhere.
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    TERM: "dumb",
    LC_ALL: "C.UTF-8",
    LANG: "C.UTF-8",
    // Read by make(1), several build backends, and anything that shells out to a build tool.
    MAKEFLAGS: `-j${jobs}`,
  };
  switch (toolchain) {
    case "node":
      return {
        ...common,
        npm_config_cache: "/work/home/.npm",
        npm_config_update_notifier: "false",
        npm_config_fund: "false",
        npm_config_audit: "false",
        COREPACK_HOME: "/work/home/.corepack",
        NODE_OPTIONS: "--no-warnings",
        npm_config_jobs: jobs,
        UV_THREADPOOL_SIZE: jobs,
        JEST_WORKERS: jobs,
        VITEST_MAX_THREADS: jobs,
      };
    case "go":
      return {
        ...common,
        GOPATH: "/work/home/go",
        GOCACHE: "/work/home/.cache/go-build",
        GOMODCACHE: "/work/home/go/pkg/mod",
        GOFLAGS: "-mod=mod",
        GOMAXPROCS: jobs,
        // Off in the test phase anyway (no network), but explicit beats a 30 s DNS timeout
        // during setup on a machine behind a proxy.
        GOTOOLCHAIN: "local",
      };
    case "python":
      return {
        ...common,
        PIP_CACHE_DIR: "/work/home/.cache/pip",
        PIP_DISABLE_PIP_VERSION_CHECK: "1",
        PIP_NO_INPUT: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONUNBUFFERED: "1",
        VIRTUAL_ENV: "/work/venv",
        PYTEST_XDIST_AUTO_NUM_WORKERS: jobs,
      };
    case "unknown":
      return common;
  }
}

/**
 * Build the default `[setup, test]` phase pair for a worktree.
 *
 * The shape is the whole point of the module: **setup with network, test without.** Callers may
 * append phases (lint, build) but `runInSandbox` will refuse any `test`-kind phase that asks for
 * network, so the guarantee cannot be edited away from the call site.
 *
 * @param worktreePath directory to sniff
 * @param override     supply commands from the Step 9 digest instead of sniffing
 */
export function defaultPhases(
  worktreePath: string,
  override?: { toolchain?: Toolchain; setupCommand?: string | null; testCommand?: string | null },
): { detection: Detection; phases: PhaseSpec[] } {
  const detected = detectToolchain(worktreePath);
  const detection: Detection = {
    ...detected,
    ...(override?.toolchain ? { toolchain: override.toolchain } : {}),
    ...(override?.setupCommand !== undefined ? { setupCommand: override.setupCommand } : {}),
    ...(override?.testCommand !== undefined ? { testCommand: override.testCommand } : {}),
  };

  const phases: PhaseSpec[] = [];
  if (detection.setupCommand) {
    phases.push({
      id: "install",
      kind: "setup",
      command: detection.setupCommand,
      // The ONE place network is on. Registries, module proxies and PyPI all need it.
      network: true,
      reporter: "none",
      ...(detection.runsUntrustedInstallScripts
        ? { note: "install executes third-party build scripts — contained, not prevented" }
        : {}),
    });
  }
  if (detection.testCommand) {
    phases.push({
      id: "test",
      kind: "test",
      command: detection.testCommand,
      network: false,
      reporter:
        detection.toolchain === "go" ? "go-json" : detection.toolchain === "python" ? "pytest" : "auto",
    });
  }
  return { detection, phases };
}
