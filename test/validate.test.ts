/** Pure validation verdict tests. Docker and model CLIs are not invoked. */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { coerceSelfReview } from "../src/validate/index.js";
import { compareRuns, type SandboxRunResult, type TestOutcome } from "../src/sandbox/index.js";

function run(label: string, tests: TestOutcome[]): SandboxRunResult {
  const at = "2000-01-01T00:00:00.000Z";
  return {
    outcome: tests.some((test) => test.status === "fail") ? "tests-failed" : "ok",
    ok: tests.every((test) => test.status !== "fail"),
    image: "fixture",
    imageSizeBytes: 0,
    toolchain: "node",
    ref: label,
    label,
    phases: [{
      id: "test",
      kind: "test",
      command: "npm test",
      network: false,
      exitCode: tests.some((test) => test.status === "fail") ? 1 : 0,
      killedBy: "none",
      ok: tests.every((test) => test.status !== "fail"),
      durationMs: 1,
      stdoutTail: "",
      stderrTail: "",
      truncated: false,
      tests,
      parse: {
        reporter: "tap",
        parsed: true,
        counts: {
          pass: tests.filter((test) => test.status === "pass").length,
          fail: tests.filter((test) => test.status === "fail").length,
          skip: tests.filter((test) => test.status === "skip").length,
        },
      },
      containerName: "fixture",
    }],
    comparability: "per-test",
    startedAt: at,
    finishedAt: at,
    durationMs: 1,
    warnings: [],
    resources: { volume: "", containers: [] },
    copiedOut: [],
  };
}

describe("validation evidence", () => {
  it("distinguishes fixes from regressions", () => {
    const comparison = compareRuns(
      run("base", [{ name: "fixed", status: "fail" }, { name: "regressed", status: "pass" }]),
      run("head", [{ name: "fixed", status: "pass" }, { name: "regressed", status: "fail" }]),
    );
    assert.deepEqual(comparison.fixed.map((item) => item.name), ["fixed"]);
    assert.deepEqual(comparison.regressed.map((item) => item.name), ["regressed"]);
  });

  it("turns blockers into a concerns verdict even when the model labels it pass", () => {
    assert.equal(
      coerceSelfReview({ verdict: "pass", summary: "mixed", blockers: ["unsafe"], warnings: [] }).verdict,
      "concerns",
    );
  });

  it("rejects malformed review output", () => {
    assert.throws(() => coerceSelfReview({ verdict: "maybe" }), /verdict/);
  });
});
