/**
 * Reporter parsers — turning a wall of test-runner output into a comparable SET of named results.
 *
 * Why this exists at all: an exit code cannot answer the operator's question. "Did we break
 * anything?" is a set difference — which named tests passed before and fail now — and a repo with
 * one pre-existing red test exits non-zero at base *and* at head, which under exit-code-only
 * comparison is indistinguishable from a change that broke everything. Named results are what
 * make `compareRuns` able to say "these 3 were already failing, this 1 is new" instead of
 * "non-zero, blocked".
 *
 * Three formats are worth the code because they cover the three toolchains and are all
 * machine-designed rather than human-designed output:
 *
 *   - **TAP** — `node --test` emits TAP whenever stdout is not a TTY, which inside a container it
 *     never is. Also covers mocha/ava/tape with a tap reporter.
 *   - **`go test -json`** — NDJSON, one record per event. The most reliable of the three.
 *   - **pytest** — parsed from the `-rA` short summary (`PASSED path::test`), which is why
 *     `defaultPhases` asks for `-q -rA` rather than plain `-q`. Plain `-q` prints dots and no
 *     names, and dots cannot be diffed.
 *
 * Everything else falls through to `parsed: false`, and the run result reports
 * `comparability: "per-command"` so the caller knows the base/head comparison is coarse. Guessing
 * at an unrecognised format would produce a *confident wrong* regression list, which is worse
 * than an honest coarse one — a false regression costs a full re-generate.
 */

import type { ParseReport, ReporterKind, TestOutcome } from "./types.js";

const MAX_TESTS = 20_000; // a pathological suite must not blow the result row up

/** Parsed results plus the honesty report. */
export interface ParseResult {
  tests: TestOutcome[];
  report: ParseReport;
}

/**
 * Parse a phase's captured output into named results.
 *
 * @param reporter `auto` sniffs; `none` short-circuits to coarse.
 * @param stdout   the full captured stdout (parsers need all of it, not the tail)
 * @param stderr   some runners emit their summary on stderr; sniffing looks at both
 */
export function parseTests(reporter: ReporterKind, stdout: string, stderr: string): ParseResult {
  const kind = reporter === "auto" ? sniff(stdout, stderr) : reporter;

  switch (kind) {
    case "tap":
      return finish("tap", parseTap(stdout), "node --test / TAP13");
    case "go-json":
      return finish("go-json", parseGoJson(stdout), "go test -json");
    case "pytest": {
      const text = stdout + "\n" + stderr;
      // Measured: pytest's short summary renders skips as `SKIPPED [1] path:line: reason` — with
      // a source location and NO test id. Those cannot be attributed to a name, so they are
      // absent from the result set rather than guessed at. A test that goes pass→skip therefore
      // surfaces as pass→absent, which `compareRuns` reports as inconclusive — the right answer,
      // but the caller deserves to know why.
      const unattributed = (text.match(/^SKIPPED \[\d+\]/gm) ?? []).length;
      const note =
        unattributed > 0
          ? `pytest short summary (-rA); ${unattributed} SKIPPED line(s) carry no test id and are omitted`
          : "pytest short summary (-rA)";
      return finish("pytest", parsePytest(text), note);
    }
    case "none":
      return {
        tests: [],
        report: {
          reporter: "none",
          parsed: false,
          counts: { pass: 0, fail: 0, skip: 0 },
          note:
            reporter === "auto"
              ? "no recognised reporter format in the output — comparison for this phase is exit-code only"
              : "reporter parsing disabled for this phase — comparison is exit-code only",
        },
      };
  }
}

function finish(reporter: Exclude<ReporterKind, "auto">, tests: TestOutcome[], note: string): ParseResult {
  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const t of tests) counts[t.status] += 1;
  const truncated = tests.length >= MAX_TESTS;
  return {
    tests,
    report: {
      reporter,
      parsed: tests.length > 0,
      counts,
      note:
        tests.length === 0
          ? `${note} was detected but produced no named results — comparison falls back to exit code`
          : truncated
            ? `${note}; truncated at ${MAX_TESTS} results`
            : note,
    },
  };
}

/** Cheap format detection over the first few kilobytes. */
function sniff(stdout: string, stderr: string): Exclude<ReporterKind, "auto"> {
  const head = stdout.slice(0, 8192);
  if (/^TAP version \d+/m.test(head) || /^\s*(not )?ok \d+/m.test(head)) return "tap";
  if (/^\{"(Time|Action)":/m.test(head)) return "go-json";
  const both = head + "\n" + stderr.slice(0, 4096);
  if (/^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b/m.test(both)) return "pytest";
  if (/={5,}\s*(short test summary info|test session starts)/.test(both)) return "pytest";
  return "none";
}

// ---------------------------------------------------------------------------------------------
// TAP 13
// ---------------------------------------------------------------------------------------------

const TAP_LINE = /^(?<indent>\s*)(?<neg>not )?ok(?:\s+(?<num>\d+))?(?:\s+-)?(?<rest>.*)$/;

/**
 * Parse TAP, preserving nesting as a name path.
 *
 * `node --test` emits subtests indented under their parent and then repeats the parent as its own
 * `ok`/`not ok` line. Names alone therefore collide ("should work" appears in five suites), which
 * would make the base/head diff pair unrelated tests. Tracking the indent stack and joining with
 * " > " gives a stable, unique identity — the same identity at base and at head as long as the
 * suite structure is unchanged, which is exactly the condition under which a comparison is
 * meaningful anyway.
 *
 * Container ("parent") entries are kept: a parent that flips to failing when all its children
 * still pass is real information (a hook or teardown broke).
 */
export function parseTap(stdout: string): TestOutcome[] {
  const out: TestOutcome[] = [];
  // stack[i] = the name of the most recent test seen at indent width i
  const stack: Array<{ width: number; name: string }> = [];
  const seen = new Map<string, number>();

  for (const raw of stdout.split(/\r?\n/)) {
    if (out.length >= MAX_TESTS) break;
    const m = TAP_LINE.exec(raw);
    if (!m?.groups) continue;
    // Guard against prose that happens to start with "ok" — a real TAP line has a number or a
    // dash separator.
    if (m.groups["num"] === undefined && !/^\s*-/.test(m.groups["rest"] ?? "")) continue;

    const width = (m.groups["indent"] ?? "").length;
    const failed = Boolean(m.groups["neg"]);
    let rest = (m.groups["rest"] ?? "").trim();

    let status: TestOutcome["status"] = failed ? "fail" : "pass";
    let message: string | undefined;

    // Directives: "# SKIP reason", "# TODO reason". A TODO that fails is not a failure.
    const directive = /#\s*(SKIP|TODO)\b(.*)$/i.exec(rest);
    if (directive) {
      rest = rest.slice(0, directive.index).trim();
      const kind = (directive[1] ?? "").toUpperCase();
      if (kind === "SKIP") status = "skip";
      else if (kind === "TODO") status = failed ? "skip" : "pass";
      const reason = (directive[2] ?? "").trim();
      if (reason) message = reason;
    }

    while (stack.length > 0 && (stack[stack.length - 1]?.width ?? 0) >= width) stack.pop();
    const path = [...stack.map((s) => s.name), rest].filter(Boolean).join(" > ");
    stack.push({ width, name: rest });

    if (!path) continue;
    // Duplicate names inside one parent (parameterised tests without indices) get a stable
    // ordinal suffix rather than being merged — merging would silently hide a regression.
    const n = (seen.get(path) ?? 0) + 1;
    seen.set(path, n);
    const name = n === 1 ? path : `${path} #${n}`;

    out.push({ name, status, ...(message !== undefined ? { message } : {}) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// go test -json
// ---------------------------------------------------------------------------------------------

interface GoEvent {
  Action?: string;
  Package?: string;
  Test?: string;
  Elapsed?: number;
  Output?: string;
}

/**
 * Parse `go test -json`. Identity is `package.TestName`, which is exactly how `go test -run`
 * addresses a test, so a regression list can be pasted straight back into a command.
 *
 * Package-level events (no `Test`) are skipped as results but a package-level `fail` with no test
 * events at all means a *compile* failure — recorded as a synthetic `fail` named
 * `<pkg> [build]`, because "this package no longer compiles" is the most important regression
 * there is and it produces zero test events.
 */
export function parseGoJson(stdout: string): TestOutcome[] {
  const out: TestOutcome[] = [];
  const testsPerPackage = new Map<string, number>();
  const failedPackages = new Set<string>();
  const messages = new Map<string, string>();

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev: GoEvent;
    try {
      ev = JSON.parse(trimmed) as GoEvent;
    } catch {
      continue;
    }
    const pkg = ev.Package ?? "?";
    if (ev.Test && ev.Action === "output" && ev.Output) {
      const key = `${pkg}.${ev.Test}`;
      const line0 = ev.Output.trim();
      if (/^(---\s+)?FAIL|Error|panic:|\.go:\d+:/.test(line0) && !messages.has(key)) {
        messages.set(key, line0.slice(0, 300));
      }
      continue;
    }
    if (!ev.Action || !["pass", "fail", "skip"].includes(ev.Action)) continue;

    if (!ev.Test) {
      if (ev.Action === "fail") failedPackages.add(pkg);
      continue;
    }
    testsPerPackage.set(pkg, (testsPerPackage.get(pkg) ?? 0) + 1);
    if (out.length >= MAX_TESTS) continue;
    const key = `${pkg}.${ev.Test}`;
    const message = messages.get(key);
    out.push({
      name: key,
      status: ev.Action as TestOutcome["status"],
      ...(ev.Elapsed !== undefined ? { durationMs: Math.round(ev.Elapsed * 1000) } : {}),
      ...(ev.Action === "fail" && message !== undefined ? { message } : {}),
    });
  }

  for (const pkg of failedPackages) {
    if ((testsPerPackage.get(pkg) ?? 0) === 0) {
      out.push({ name: `${pkg} [build]`, status: "fail", message: "package failed with no test events (build or vet failure)" });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// pytest
// ---------------------------------------------------------------------------------------------

const PYTEST_SUMMARY = /^(?<status>PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\s+(?<name>\S+)(?:\s+-\s+(?<msg>.*))?$/;
const PYTEST_VERBOSE = /^(?<name>\S+::\S+)\s+(?<status>PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b(?:\s+-\s+(?<msg>.*))?/;

/**
 * Parse pytest's `-rA` short summary, falling back to `-v` progress lines.
 *
 * `ERROR` maps to `fail`: a collection error means the test did not run *and* something is
 * broken, and treating it as a skip would let a change that breaks imports look clean.
 * `XFAIL` maps to `skip` (an expected failure is not a regression) but `XPASS` maps to `pass`.
 */
export function parsePytest(text: string): TestOutcome[] {
  const out: TestOutcome[] = [];
  const seen = new Set<string>();

  for (const raw of text.split(/\r?\n/)) {
    if (out.length >= MAX_TESTS) break;
    const line = raw.trim();
    const m = PYTEST_SUMMARY.exec(line) ?? PYTEST_VERBOSE.exec(line);
    if (!m?.groups) continue;
    const name = m.groups["name"];
    const statusWord = m.groups["status"];
    if (!name || !statusWord || !name.includes("::")) continue;
    if (seen.has(name)) continue;
    seen.add(name);

    const status: TestOutcome["status"] =
      statusWord === "PASSED" || statusWord === "XPASS"
        ? "pass"
        : statusWord === "SKIPPED" || statusWord === "XFAIL"
          ? "skip"
          : "fail";
    const msg = m.groups["msg"]?.trim();
    out.push({ name, status, ...(msg ? { message: msg.slice(0, 300) } : {}) });
  }
  return out;
}
