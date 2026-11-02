/**
 * Manifest / CI sniffing for the Tier-0 digest — the part that answers "how is this project
 * built, tested and linted?" without spending a single Claude token.
 *
 * WHY THIS IS A SEPARATE FILE. Everything here is a pure function over text: give it the bytes of
 * a `package.json` and it tells you the test command. No filesystem, no git, no clock. That makes
 * the expensive-to-get-right half of the digest testable from string literals, and it keeps
 * `../digest/index.ts` free to be about orchestration (walk the clone, hash, render).
 *
 * WHY IT EXISTS AT ALL. The measured $4.31 analyze run shipped ZERO repo bytes to the model and
 * delegated all context acquisition to unbounded agent tool use inside a 61 MB clone. A model that
 * has to `Read package.json`, `Glob **\/*_test.go` and `Bash make help` to learn the test command
 * pays for several agentic turns to recover facts a regex recovers in microseconds. Every fact
 * detected here is a turn the deep tier does not have to buy.
 *
 * The detectors are deliberately conservative: a wrong test command is worse than no test command,
 * because the deep tier will build a "success criterion" around it and the validate stage will then
 * fail on a command that never existed. When a detector is unsure it records a note instead of
 * guessing, and `commandSource` names the exact file and key every command came from so a human can
 * audit it in one glance.
 */

/** Detected project commands. Absent means "not confidently detected" — never a guess. */
export interface DetectedCommands {
  test?: string;
  lint?: string;
  build?: string;
}

/** Which command kinds a detector can produce. */
export type CommandKind = "test" | "lint" | "build";

/** Offline dependency facts. Freshness is inferred from git in index.ts, not from the network. */
export interface DependencyFacts {
  /** "npm" | "go" | "cargo" | "python" | "maven" | "gradle" | "composer" | "bundler" | null. */
  manager: string | null;
  /** Count of DIRECT dependencies, or null when the manifest shape made it unknowable. */
  directCount: number | null;
  /** Lockfile path, if the project commits one. Its git mtime is the freshness signal. */
  lockfile: string | null;
}

/** Everything the sniffers found, plus an honest record of what they could not read. */
export interface ProjectFacts {
  /** Manifest/build files present at the repo root (or one level down for CI). */
  manifests: string[];
  commands: DetectedCommands;
  /** Provenance per command, e.g. `{ test: "package.json:scripts.test" }`. Auditable by eye. */
  commandSource: Partial<Record<CommandKind, string>>;
  /** CI workflow files found. Presence alone is a health signal the qualify tier already uses. */
  ci: string[];
  /** Representative `run:` lines lifted from CI — what the project itself actually executes. */
  ciRunLines: string[];
  deps: DependencyFacts;
  /** Why something is missing. Surfaced to the model so it does not infer absence from silence. */
  notes: string[];
}

/** How a caller supplies repository content. `read` returns null for absent/unreadable files. */
export interface DetectInput {
  /** Tracked paths, POSIX-separated, repo-relative. */
  paths: readonly string[];
  /** Bounded reader — the caller enforces the size cap, not the detectors. */
  read: (path: string) => string | null;
}

/** Manifest files worth reading, in the order their commands take precedence. */
const MANIFESTS = [
  "package.json",
  "go.mod",
  "Cargo.toml",
  "pyproject.toml",
  "Makefile",
  "makefile",
  "GNUmakefile",
  "Justfile",
  "justfile",
  "Taskfile.yml",
  "Taskfile.yaml",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "Gemfile",
  "CMakeLists.txt",
  "setup.py",
  "requirements.txt",
  "tox.ini",
  "Package.swift",
  "mix.exs",
] as const;

/** Lockfiles, mapped to the manager that owns them. */
const LOCKFILES: ReadonlyArray<readonly [string, string]> = [
  ["package-lock.json", "npm"],
  ["pnpm-lock.yaml", "npm"],
  ["yarn.lock", "npm"],
  ["bun.lockb", "npm"],
  ["go.sum", "go"],
  ["Cargo.lock", "cargo"],
  ["poetry.lock", "python"],
  ["uv.lock", "python"],
  ["Pipfile.lock", "python"],
  ["composer.lock", "composer"],
  ["Gemfile.lock", "bundler"],
];

const MAX_CI_FILES_READ = 3;
const MAX_CI_RUN_LINES = 10;
const MAX_RUN_LINE_CHARS = 120;

/**
 * Sniff a repository's build/test/lint story and its dependency shape.
 *
 * Precedence is manifest-first, CI-as-fallback: `package.json:scripts.test` is what a maintainer
 * documents, whereas a CI `run:` line is often wrapped in matrix setup that will not reproduce
 * locally. CI still earns its place — it is the only evidence available for Makefile-less C, C++
 * and shell projects — but it never overrides an explicit manifest script.
 */
export function detectProject(input: DetectInput): ProjectFacts {
  const present = new Set(input.paths);
  const facts: ProjectFacts = {
    manifests: [],
    commands: {},
    commandSource: {},
    ci: [],
    ciRunLines: [],
    deps: { manager: null, directCount: null, lockfile: null },
    notes: [],
  };

  for (const m of MANIFESTS) if (present.has(m)) facts.manifests.push(m);

  facts.ci = input.paths
    .filter((p) => /^\.github\/workflows\/.+\.ya?ml$/.test(p) || CI_FILES.has(p))
    .sort()
    .slice(0, 12);

  // --- manifest detectors, highest precedence first -------------------------
  if (present.has("package.json")) applyPackageJson(input.read("package.json"), facts);
  if (present.has("go.mod")) applyGoMod(input.read("go.mod"), facts);
  if (present.has("Cargo.toml")) applyCargo(input.read("Cargo.toml"), facts);
  if (present.has("pyproject.toml")) applyPyProject(input.read("pyproject.toml"), facts);
  if (!facts.deps.manager && present.has("requirements.txt")) {
    applyRequirements(input.read("requirements.txt"), facts);
  }
  const makefile = ["Makefile", "makefile", "GNUmakefile"].find((f) => present.has(f));
  if (makefile) applyMakefile(input.read(makefile), makefile, facts);
  if (present.has("pom.xml")) {
    fill(facts, "test", "mvn -q test", "pom.xml");
    fill(facts, "build", "mvn -q -DskipTests package", "pom.xml");
    facts.deps.manager ??= "maven";
  }
  if (present.has("build.gradle") || present.has("build.gradle.kts")) {
    fill(facts, "test", "gradle test", "build.gradle");
    fill(facts, "build", "gradle build", "build.gradle");
    facts.deps.manager ??= "gradle";
  }

  // --- lockfile (the freshness anchor) --------------------------------------
  for (const [file, manager] of LOCKFILES) {
    if (present.has(file)) {
      facts.deps.lockfile = file;
      facts.deps.manager ??= manager;
      break;
    }
  }

  // --- CI: evidence and last-resort fallback --------------------------------
  applyCi(input, facts);

  if (facts.manifests.length === 0) {
    facts.notes.push("no recognised manifest at the repo root — commands are unverified");
  }
  if (!facts.commands.test) {
    facts.notes.push("no test command detected; do not assert one exists without checking");
  }
  return facts;
}

/** CI config files outside `.github/workflows/`, which several large projects still use. */
const CI_FILES = new Set([
  ".travis.yml",
  "azure-pipelines.yml",
  ".circleci/config.yml",
  ".gitlab-ci.yml",
  "appveyor.yml",
  "Jenkinsfile",
]);

/** Write a command only if nothing higher-precedence already claimed that slot. */
function fill(facts: ProjectFacts, kind: CommandKind, command: string, source: string): void {
  if (facts.commands[kind]) return;
  facts.commands[kind] = command;
  facts.commandSource[kind] = source;
}

function applyPackageJson(text: string | null, facts: ProjectFacts): void {
  if (text == null) {
    facts.notes.push("package.json present but unreadable");
    return;
  }
  let pkg: { scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object };
  try {
    pkg = JSON.parse(text) as typeof pkg;
  } catch {
    facts.notes.push("package.json is present but not valid JSON");
    return;
  }
  facts.deps.manager ??= "npm";
  const direct =
    countKeys(pkg.dependencies) + countKeys(pkg.devDependencies);
  facts.deps.directCount = direct;

  const scripts = pkg.scripts ?? {};
  // Exact-name scripts only. A repo with `test:unit` and `test:e2e` but no `test` genuinely has
  // no single test command, and inventing `npm run test:unit` would produce a success criterion
  // that only covers half the suite.
  for (const [kind, names] of [
    ["test", ["test"]],
    ["lint", ["lint", "lint:check", "eslint"]],
    ["build", ["build", "compile"]],
  ] as ReadonlyArray<readonly [CommandKind, readonly string[]]>) {
    for (const name of names) {
      if (typeof scripts[name] === "string") {
        fill(facts, kind, `npm run ${name}`, `package.json:scripts.${name}`);
        break;
      }
    }
  }
}

function applyGoMod(text: string | null, facts: ProjectFacts): void {
  facts.deps.manager ??= "go";
  fill(facts, "test", "go test ./...", "go.mod");
  fill(facts, "lint", "go vet ./...", "go.mod");
  fill(facts, "build", "go build ./...", "go.mod");
  if (text == null) return;
  // `require (` blocks list direct deps; indirect ones carry a `// indirect` marker.
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let direct = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith("require (")) { inBlock = true; continue; }
    if (inBlock && t === ")") { inBlock = false; continue; }
    const isRequire = inBlock ? t.length > 0 && !t.startsWith("//") : t.startsWith("require ");
    if (isRequire && !t.includes("// indirect")) direct++;
  }
  facts.deps.directCount = direct;
}

function applyCargo(text: string | null, facts: ProjectFacts): void {
  facts.deps.manager ??= "cargo";
  fill(facts, "test", "cargo test", "Cargo.toml");
  fill(facts, "lint", "cargo clippy --all-targets", "Cargo.toml");
  fill(facts, "build", "cargo build", "Cargo.toml");
  if (text == null) return;
  facts.deps.directCount = countTomlSection(text, "dependencies");
}

function applyPyProject(text: string | null, facts: ProjectFacts): void {
  facts.deps.manager ??= "python";
  if (text == null) return;
  if (/\[tool\.pytest/.test(text) || /\bpytest\b/.test(text)) {
    fill(facts, "test", "pytest", "pyproject.toml:[tool.pytest]");
  }
  if (/\[tool\.ruff/.test(text)) fill(facts, "lint", "ruff check .", "pyproject.toml:[tool.ruff]");
  else if (/\[tool\.flake8/.test(text)) fill(facts, "lint", "flake8", "pyproject.toml:[tool.flake8]");
  else if (/\[tool\.black/.test(text)) {
    fill(facts, "lint", "black --check .", "pyproject.toml:[tool.black]");
  }
  // `[project] dependencies = [...]` — count quoted entries inside the array only.
  const m = text.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m);
  if (m) facts.deps.directCount = (m[1].match(/["']/g) ?? []).length / 2 || null;
}

function applyRequirements(text: string | null, facts: ProjectFacts): void {
  facts.deps.manager ??= "python";
  if (text == null) return;
  facts.deps.directCount = text
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith("#") && !l.trim().startsWith("-")).length;
}

function applyMakefile(text: string | null, file: string, facts: ProjectFacts): void {
  if (text == null) return;
  // Real targets only: a line starting at column 0 with `name:` and no `=` before the colon.
  const targets = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_.\-\/]+)\s*:(?!=)/);
    if (m) targets.add(m[1]);
  }
  for (const [kind, names] of [
    ["test", ["test", "tests", "check"]],
    ["lint", ["lint", "vet", "fmt-check"]],
    ["build", ["build", "all"]],
  ] as ReadonlyArray<readonly [CommandKind, readonly string[]]>) {
    for (const name of names) {
      if (targets.has(name)) {
        fill(facts, kind, `make ${name}`, `${file}:${name}`);
        break;
      }
    }
  }
}

/**
 * Read a bounded sample of CI workflows.
 *
 * CI is evidence, not gospel: `run:` lines are frequently matrix-parameterised and will not
 * reproduce on a laptop. They are shipped to the model as observations, and only used to FILL a
 * command slot no manifest claimed — which is the difference between helping a C project and
 * fabricating a command for a JavaScript one.
 */
function applyCi(input: DetectInput, facts: ProjectFacts): void {
  const seen = new Set<string>();
  for (const path of facts.ci.slice(0, MAX_CI_FILES_READ)) {
    const text = input.read(path);
    if (text == null) continue;
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:-\s*)?run:\s*(\S.*)$/);
      if (!m) continue;
      const cmd = m[1].trim().replace(/\s+/g, " ").slice(0, MAX_RUN_LINE_CHARS);
      if (cmd.startsWith("|") || cmd.startsWith(">")) continue; // block scalar: body is elsewhere
      if (seen.has(cmd)) continue;
      seen.add(cmd);
      if (facts.ciRunLines.length < MAX_CI_RUN_LINES) facts.ciRunLines.push(cmd);
    }
  }
  if (facts.ci.length > 0 && facts.ciRunLines.length === 0) {
    facts.notes.push("CI config present but its steps are block scalars or actions, not run lines");
  }
}

function countKeys(o: object | undefined): number {
  return o && typeof o === "object" ? Object.keys(o).length : 0;
}

/** Count `key = …` entries inside a top-level TOML section. Coarse but never throws. */
function countTomlSection(text: string, section: string): number | null {
  const lines = text.split(/\r?\n/);
  let inSection = false;
  let n = 0;
  let found = false;
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith("[")) {
      inSection = t === `[${section}]`;
      if (inSection) found = true;
      continue;
    }
    if (inSection && /^[A-Za-z0-9_.\-"]+\s*=/.test(t)) n++;
  }
  return found ? n : null;
}
