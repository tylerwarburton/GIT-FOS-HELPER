/** Budget ceilings must clamp the in-flight call, not merely refuse the next one. */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { BudgetEngine } from "../src/budget/index.js";
import type { Store } from "../src/store/index.js";

function fakeStore(total: number, daily: number, byStage: Record<string, number>): Store {
  return {
    totalCostUsd: (stage?: string) => (stage ? byStage[stage] ?? 0 : total),
    spentSince: () => daily,
  } as unknown as Store;
}

describe("BudgetEngine.ceilingFor", () => {
  it("clamps to the remaining per-stage allowance", () => {
    const budget = new BudgetEngine(fakeStore(1, 1, { validate: 0.24 }), {
      totalUsd: 10,
      dailyUsd: 10,
      perStageUsd: { validate: 0.25 },
      perCallUsd: { review: 0.2 },
    });
    assert.ok(Math.abs(budget.ceilingFor("review", 0, "validate") - 0.01) < 1e-9);
  });

  it("does not invent a one-cent allowance when less remains", () => {
    const budget = new BudgetEngine(fakeStore(0.999, 0, {}), {
      totalUsd: 1,
      dailyUsd: null,
      perStageUsd: {},
      perCallUsd: { scan: 0.15 },
    });
    assert.ok(Math.abs(budget.ceilingFor("scan") - 0.001) < 1e-9);
  });
});
