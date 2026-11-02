/** Brief parsing rejects silent coercions and dead budget/model keys. */

import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { loadBrief } from "../src/config/brief.js";

function fixture(change: (value: Record<string, unknown>) => void): string {
  const value = JSON.parse(readFileSync("config/brief.example.json", "utf8")) as Record<string, unknown>;
  change(value);
  const root = resolve(".test-tmp");
  mkdirSync(root, { recursive: true });
  const path = resolve(root, `brief-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(path, JSON.stringify(value), "utf8");
  return path;
}

describe("brief validation", () => {
  it("keeps Claude as the backwards-compatible engine default", () => {
    const brief = loadBrief(fixture((value) => delete value.modelEngine));
    assert.equal(brief.modelEngine, "claude");
  });

  it("accepts Codex without changing Claude model settings", () => {
    const brief = loadBrief(fixture((value) => {
      value.modelEngine = "codex";
      value.models = { scan: "haiku" };
      value.codexModels = { scan: "gpt-codex-test" };
    }));
    assert.equal(brief.modelEngine, "codex");
    assert.equal(brief.models.scan, "haiku");
    assert.equal(brief.codexModels.scan, "gpt-codex-test");
  });

  it("rejects string booleans instead of treating 'false' as true", () => {
    assert.throws(
      () => loadBrief(fixture((value) => { value.excludeIfForbidsAi = "false"; })),
      /excludeIfForbidsAi must be true or false/,
    );
  });

  it("rejects misspelled budget keys", () => {
    assert.throws(
      () => loadBrief(fixture((value) => {
        value.budgets = { totalUsd: 5, perCallUsd: { generateer: 1 } };
      })),
      /generateer is unknown/,
    );
  });
});
