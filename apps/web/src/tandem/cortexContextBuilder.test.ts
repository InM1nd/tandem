import { PROJECT_BOARD_BRAIN_REF_LIMIT, type CortexNoteSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { brainRefTokenTotal, cortexBudgetTone, toggleBrainRef } from "./cortexContextBuilder.ts";

const note = (id: string, tokenEstimate = 100): CortexNoteSummary => ({
  id,
  title: `Note ${id}`,
  summary: "",
  type: "decision",
  projectKey: "tandem",
  stale: false,
  tokenEstimate,
});

describe("cortexContextBuilder", () => {
  it("toggles notes, totals tokens, and stops at the card limit", () => {
    const added = toggleBrainRef([], note("a", 3_300));
    expect(brainRefTokenTotal(added)).toBe(3_300);
    expect(cortexBudgetTone(brainRefTokenTotal(added))).toBe("warn");
    expect(toggleBrainRef(added, note("a"))).toEqual([]);

    let full = added;
    for (let index = 1; index < PROJECT_BOARD_BRAIN_REF_LIMIT; index += 1) {
      full = toggleBrainRef(full, note(String(index)));
    }
    expect(toggleBrainRef(full, note("extra"))).toBe(full);
    expect(cortexBudgetTone(brainRefTokenTotal(full))).toBe("over");
  });
});
