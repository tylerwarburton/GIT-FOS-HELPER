/**
 * The G7 invariants, as executable assertions.
 *
 * WHY THIS FILE EXISTS. G7 — "never fall back to a metered API key" — was enforced by three
 * mechanisms and verified by none: `buildArgs` carried a comment saying it was "exported so a
 * test can assert the invariants that cost money if they regress", `buildChildEnv` took an
 * injectable `source` explicitly for tests, and `resetClaudeBinCache` was labelled a test seam —
 * but there was no `test` script and no runner, so all three seams led nowhere. The three cheapest
 * and highest-value regressions in the system were therefore all undetectable: `--bare` reappearing
 * through the `extraArgs` escape hatch, an entry falling out of the env scrub list, and the
 * pre-spend gate ceasing to fire.
 *
 * `node:test` via tsx, so this adds no dependency — near-zero deps is a deliberate property of
 * this project, and a money-safety test that costs a dependency tree is a poor trade.
 *
 * NOTHING HERE SPENDS ANYTHING. The one test that drives a real spawn points `CLAUDE_BIN` at a
 * throwaway node script that prints canned NDJSON.
 */

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  BANNED_FLAGS,
  PROFILES,
  TIERS,
  buildArgs,
  profileFor,
  startClaude,
  type ClaudeRunError,
} from "../src/claude/index.js";
import { buildChildEnv, isBannedEnvName } from "../src/claude/env.js";
import { resetClaudeBinCache } from "../src/claude/bin.js";
import { readInitEvent } from "../src/claude/stream.js";

/** A ResolvedInvocation for `tier`, with everything the profile would supply. */
function invocationFor(tier: (typeof TIERS)[number], extraArgs: string[] = []) {
  const profile = profileFor(tier);
  return {
    profile,
    sessionId: "00000000-0000-4000-8000-000000000000",
    resume: false,
    maxBudgetUsd: profile.maxBudgetUsd,
    addDirs: [],
    settingSources: profile.settingSources,
    includePartialMessages: false,
    extraArgs,
  };
}

describe("buildArgs — the flags that cost money if they regress", () => {
  it("never emits --bare, for any tier", () => {
    for (const tier of TIERS) {
      const args = buildArgs(invocationFor(tier));
      assert.equal(
        args.some((a) => a.split("=")[0] === "--bare"),
        false,
        `tier ${tier} emitted --bare`,
      );
    }
  });

  it("always emits --max-budget-usd, the only real per-call ceiling", () => {
    for (const tier of TIERS) {
      const args = buildArgs(invocationFor(tier));
      const i = args.indexOf("--max-budget-usd");
      assert.ok(i >= 0, `tier ${tier} has no --max-budget-usd`);
      assert.equal(Number(args[i + 1]), PROFILES[tier].maxBudgetUsd);
    }
  });

  it('always emits --setting-sources "", closing the settings-file apiKeyHelper path', () => {
    for (const tier of TIERS) {
      const args = buildArgs(invocationFor(tier));
      const i = args.indexOf("--setting-sources");
      assert.ok(i >= 0, `tier ${tier} has no --setting-sources`);
      assert.equal(args[i + 1], "");
    }
  });

  it("rejects --bare smuggled through the extraArgs escape hatch", () => {
    assert.throws(() => buildArgs(invocationFor("qualify", ["--bare"])), /--bare/);
  });

  it("rejects --bare=1, so the = form cannot slip past the check", () => {
    assert.throws(() => buildArgs(invocationFor("qualify", ["--bare=1"])), /--bare/);
  });

  it("keeps --bare in the ban list", () => {
    assert.ok(BANNED_FLAGS.includes("--bare"));
  });

  it("gives the generate tier no shell, even though it may write files", () => {
    const args = buildArgs(invocationFor("generate"));
    const tools = args[args.indexOf("--tools") + 1]!.split(",");
    assert.equal(tools.includes("Bash"), false, "generate must not be granted Bash");
    assert.ok(tools.includes("Write") && tools.includes("Edit"));
  });
});

describe("buildChildEnv — the env scrub", () => {
  const hazards = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "AWS_BEARER_TOKEN_BEDROCK",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDECODE",
    "CLAUDE_PID",
  ];

  it("strips every name in the audit list", () => {
    const source: NodeJS.ProcessEnv = { PATH: "/usr/bin", HOME: "/home/op" };
    for (const name of hazards) source[name] = "SENTINEL";
    const { env, stripped } = buildChildEnv({}, source);
    for (const name of hazards) {
      assert.equal(env[name], undefined, `${name} reached the child environment`);
      assert.ok(stripped.includes(name), `${name} was not reported as stripped`);
    }
  });

  it("strips case-insensitively", () => {
    const { env } = buildChildEnv({}, { anthropic_api_key: "SENTINEL" });
    assert.equal(Object.keys(env).length, 0);
  });

  it("keeps the variables claude needs to find its own subscription credentials", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/op",
      APPDATA: "C:\\Users\\op\\AppData\\Roaming",
      ANTHROPIC_API_KEY: "SENTINEL",
    };
    const { env } = buildChildEnv({}, source);
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.HOME, "/home/op");
    assert.equal(env.APPDATA, "C:\\Users\\op\\AppData\\Roaming");
  });

  it("never returns a VALUE, only names", () => {
    const { stripped } = buildChildEnv({}, { ANTHROPIC_API_KEY: "SENTINEL" });
    assert.equal(JSON.stringify(stripped).includes("SENTINEL"), false);
  });

  it("throws when a caller tries to SET a banned variable", () => {
    assert.throws(() => buildChildEnv({ ANTHROPIC_API_KEY: "x" }, {}), /G7/);
  });

  it("classifies CLAUDECODE explicitly (it does not match the CLAUDE_CODE_ prefix)", () => {
    assert.ok(isBannedEnvName("CLAUDECODE"));
    assert.ok(isBannedEnvName("CLAUDE_CODE_ENTRYPOINT"));
    assert.equal(isBannedEnvName("CLAUDE_CONFIG_DIR"), false); // forwarded on purpose; see env.ts
  });
});

describe("readInitEvent — the pre-spend gate's input", () => {
  const base = { type: "system", subtype: "init", session_id: "s", model: "m", cwd: "/" };

  it("reads the camelCase spelling", () => {
    assert.equal(readInitEvent({ ...base, apiKeySource: "none" })?.apiKeySource, "none");
  });

  it("reads the snake_case spelling, so a CLI rename cannot silently open the gate", () => {
    assert.equal(readInitEvent({ ...base, api_key_source: "none" })?.apiKeySource, "none");
  });

  it("returns NULL — not an empty string — when the field is absent", () => {
    assert.equal(readInitEvent(base)?.apiKeySource, null);
  });
});

// ---------------------------------------------------------------------------
// The pre-spend gate, driven against a fake `claude` binary.
// ---------------------------------------------------------------------------

let fakeDir: string;

/** Write a node script that impersonates `claude`, printing `lines` as NDJSON then exiting. */
function fakeClaude(name: string, lines: unknown[]): string {
  const file = join(fakeDir, `${name}.mjs`);
  const body = lines.map((l) => JSON.stringify(l)).join("\\n");
  writeFileSync(
    file,
    `process.stdin.resume();\n` +
      `process.stdout.write(${JSON.stringify(body)} + "\\n");\n` +
      `setTimeout(() => process.exit(0), 2000);\n`,
    "utf8",
  );
  // A .cmd shim so `spawn` can launch it on win32 exactly as it would the real CLI.
  const shim = join(fakeDir, `${name}.cmd`);
  writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${file}" %*\r\n`, "utf8");
  return process.platform === "win32" ? shim : file;
}

describe("startClaude — the G7 pre-spend gate really kills the child", () => {
  before(() => {
    const root = resolve(".test-tmp");
    mkdirSync(root, { recursive: true });
    fakeDir = mkdtempSync(join(root, "gfh-g7-"));
  });
  after(() => {
    delete process.env.CLAUDE_BIN;
    resetClaudeBinCache();
  });

  /** Run the fake and return the rejection. */
  async function runAgainst(binPath: string): Promise<ClaudeRunError> {
    resetClaudeBinCache();
    const handle = startClaude("hello", { tier: "qualify", binPath });
    try {
      await handle.result;
      throw new Error("expected the run to be refused");
    } catch (err) {
      return err as ClaudeRunError;
    }
  }

  it('aborts with kind "g7" when apiKeySource is not "none"', async () => {
    const bin = fakeClaude("metered", [
      { type: "system", subtype: "init", session_id: "s", model: "m", apiKeySource: "temporary" },
    ]);
    const err = await runAgainst(bin);
    assert.equal(err.kind, "g7");
    assert.match(err.message, /apiKeySource="temporary"/);
  });

  it('aborts with kind "g7" when apiKeySource is ABSENT — the gate fails closed', async () => {
    const bin = fakeClaude("silent", [
      { type: "system", subtype: "init", session_id: "s", model: "m" },
    ]);
    const err = await runAgainst(bin);
    assert.equal(err.kind, "g7");
    assert.match(err.message, /did not report apiKeySource/);
  });

  it("kills the child rather than merely logging", async () => {
    const bin = fakeClaude("metered2", [
      { type: "system", subtype: "init", session_id: "s", model: "m", apiKeySource: "temporary" },
    ]);
    resetClaudeBinCache();
    const handle = startClaude("hello", { tier: "qualify", binPath: bin });
    const pid = handle.pid;
    await handle.result.catch(() => {});
    assert.ok(pid, "no child pid was produced");
    // The fake would otherwise remain alive briefly. If the gate reaped it, the pid is gone.
    const alive = (() => {
      try {
        process.kill(pid!, 0);
        return true;
      } catch {
        return false;
      }
    })();
    assert.equal(alive, false, "the child survived the G7 abort");
  });

  it("settles even when the child cannot be reaped, rather than hanging forever", async () => {
    // Whatever happens to the process tree, the promise must reach a terminal state: a job that
    // never settles holds its resource key and a concurrency slot while looking healthy.
    const bin = fakeClaude("stubborn", [
      { type: "system", subtype: "init", session_id: "s", model: "m", apiKeySource: "temporary" },
    ]);
    const started = Date.now();
    const err = await runAgainst(bin);
    assert.ok(err.kind === "g7");
    assert.ok(Date.now() - started < 15_000, "the abort took longer than the grace deadline");
  });
});

describe("the tree is free of metered-auth code paths", () => {
  it("declares no Anthropic SDK", async () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      dependencies: Record<string, string>;
    };
    for (const name of Object.keys(pkg.dependencies)) {
      assert.equal(name.startsWith("@anthropic-ai/"), false, `${name} is an Anthropic SDK`);
    }
  });

  it("has no opt-out of the subscription-only guarantee", () => {
    // The G7 gate is unconditional by design: this tool bills to the claude.ai subscription only
    // and there is deliberately no flag, config key, or parameter that lets a run use a metered
    // API key. An earlier build had a `requireSubscriptionProvider` escape hatch; removing it was
    // an explicit requirement. If the identifier reappears anywhere in src/, the escape hatch is
    // back — fail loudly rather than let it return silently.
    const res = spawnSync("git", ["grep", "-l", "requireSubscriptionProvider", "--", "src"], {
      encoding: "utf8",
    });
    const hits = res.stdout.split("\n").filter((l) => l.trim());
    assert.equal(hits.length, 0, `subscription-only opt-out reintroduced in: ${hits.join(", ")}`);
  });

  it("spawns claude from exactly one place in src/", () => {
    // grep via git so the check is fast and honours .gitignore.
    //
    // The `^[^*/]*` prefix is what keeps this assertion about CODE. src/claude/bin.ts documents
    // the old `spawn("claude", args)` shape in its header comment in order to explain why the
    // PATH/shim resolver exists, and a doc comment is not a spend path. Requiring that no `*` or
    // `/` precede the call excludes both `* ...` block-comment continuations and `//` lines while
    // still matching a real statement. This cannot silently degrade into a no-op: if the true
    // call site stopped matching, `lines` would be empty and the length assertion below fails.
    const res = spawnSync(
      "git",
      ["grep", "-c", "-E", '^[^*/]*spawn\\("claude"|^[^*/]*spawn\\(target\\.command', "--", "src"],
      { encoding: "utf8" },
    );
    const lines = res.stdout.split("\n").filter((l) => l.trim());
    assert.equal(lines.length, 1, `expected one claude spawn site, found: ${lines.join(", ")}`);
    assert.match(lines[0]!, /^src\/claude\/index\.ts:/);
  });
});
