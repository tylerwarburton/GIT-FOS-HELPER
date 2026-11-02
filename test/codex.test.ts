/** Codex adapter safety, parsing, and subscription-auth isolation. No live model is called. */

import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { buildCodexArgs, startCodex } from "../src/codex/index.js";
import { buildCodexChildEnv, isBannedCodexEnvName } from "../src/codex/env.js";
import { resetCodexBinCache } from "../src/codex/bin.js";

describe("Codex argv safety", () => {
  it("uses JSONL, an explicit sandbox, isolated config, and stdin", () => {
    assert.deepEqual(
      buildCodexArgs({
        sandbox: "read-only",
        skipGitRepoCheck: true,
        ignoreRules: true,
        extraArgs: [],
      }),
      [
        "exec",
        "--json",
        "--sandbox",
        "read-only",
        "--ignore-user-config",
        "--ignore-rules",
        "--skip-git-repo-check",
        "-",
      ],
    );
  });

  it("rejects every sandbox bypass, including the split danger-full-access form", () => {
    for (const flag of ["--full-auto", "--dangerously-bypass-approvals-and-sandbox"]) {
      assert.throws(
        () => buildCodexArgs({ sandbox: "read-only", skipGitRepoCheck: false, ignoreRules: false, extraArgs: [flag] }),
        /refusing/,
      );
    }
    assert.throws(
      () => buildCodexArgs({
        sandbox: "read-only",
        skipGitRepoCheck: false,
        ignoreRules: false,
        extraArgs: ["--sandbox", "danger-full-access"],
      }),
      /sandbox/,
    );
    assert.throws(
      () => buildCodexArgs({
        sandbox: "read-only",
        skipGitRepoCheck: false,
        ignoreRules: false,
        extraArgs: ["--sandbox=danger-full-access"],
      }),
      /owns sandbox/,
    );
  });
});

describe("Codex child environment", () => {
  it("strips metered keys and endpoint overrides case-insensitively", () => {
    const { env, stripped } = buildCodexChildEnv({}, {
      PATH: "x",
      OPENAI_API_KEY: "secret",
      codex_api_key: "secret2",
      OPENAI_BASE_URL: "https://example.invalid",
      CODEX_HOME: "C:/codex",
    });
    assert.equal(env.PATH, "x");
    assert.equal(env.CODEX_HOME, "C:/codex");
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.deepEqual(stripped.sort(), ["OPENAI_API_KEY", "OPENAI_BASE_URL", "codex_api_key"].sort());
    assert.ok(isBannedCodexEnvName("OpenAI_Api_Key"));
  });
});

describe("Codex JSONL adapter", () => {
  it("returns the final agent message and normalized token usage from a fake CLI", async () => {
    const root = resolve(".test-tmp");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "gfh-codex-"));
    const script = join(dir, "fake-codex.mjs");
    writeFileSync(
      script,
      [
        '#!/usr/bin/env node',
        'process.stdin.resume();',
        'process.stdout.write(JSON.stringify({type:"thread.started",thread_id:"thread-1"})+"\\n");',
        'process.stdout.write(JSON.stringify({type:"turn.started"})+"\\n");',
        'process.stdout.write(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"{\\\"ok\\\":true}"}})+"\\n");',
        'process.stdout.write(JSON.stringify({type:"turn.completed",usage:{input_tokens:100,cached_input_tokens:40,output_tokens:10,reasoning_output_tokens:2}})+"\\n");',
        'process.exit(0);',
      ].join("\n"),
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(script, 0o755);
    const shim = join(dir, "codex.cmd");
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
    resetCodexBinCache();
    const run = await startCodex("hello", {
      tier: "scan",
      engine: "codex",
      codexBinPath: process.platform === "win32" ? shim : script,
      profile: { model: "" },
    }).result;
    assert.equal(run.text, '{"ok":true}');
    assert.equal(run.usage.sessionId, "thread-1");
    assert.equal(run.usage.inputTokens, 60);
    assert.equal(run.usage.cacheReadTokens, 40);
    assert.equal(run.usage.outputTokens, 10);
    assert.equal(run.usage.engine, "codex");
    assert.equal(run.usage.costIsEstimate, true);
  });
});
