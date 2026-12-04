import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  formatCortexContext,
  loadCortexContext,
  type CortexContextNote,
  type CortexNoteFetcher,
} from "./cortexContext.ts";

class Offline extends Schema.TaggedError<Offline>()("Offline", {}) {}

const note = (id: string, overrides: Partial<CortexContextNote> = {}): CortexContextNote => ({
  id,
  title: `Note ${id}`,
  type: "solution",
  projectKey: "tandem",
  summary: `Summary ${id}`,
  bodyMd: `Body ${id}`,
  stale: false,
  attachments: [],
  ...overrides,
});

const ref = (id: string) => ({
  id,
  title: `Note ${id}`,
  type: "solution",
  projectKey: "tandem",
  tokenEstimate: 10,
});

describe("formatCortexContext", () => {
  it("packs whole notes only and names the ones that did not fit", () => {
    const big = note("big", { bodyMd: "x".repeat(900) });
    const text = formatCortexContext([note("a"), big, note("b")], 400);
    assert.isNotNull(text);
    assert.include(text, "Body a");
    assert.include(text, "Body b");
    assert.notInclude(text, "xxxx");
    assert.include(text, "Omitted to stay within the context budget: Note big.");
    assert.isAtMost(Buffer.byteLength(text, "utf8"), 400 + 100);
  });

  it("returns null when no note fits", () => {
    assert.isNull(formatCortexContext([note("big", { bodyMd: "x".repeat(900) })], 200));
  });

  it("lists attachments by summary and mirror path, never their contents", () => {
    const text = formatCortexContext([
      note("a", {
        projectKey: null,
        attachments: [{ filename: "diagram.png", summary: "Board flow" }],
      }),
    ]);
    assert.include(text, "- ~/brain/unassigned/_assets/diagram.png: Board flow");
  });
});

describe("loadCortexContext", () => {
  it.effect("returns null without refs or a connection, and never calls Cortex", () =>
    Effect.gen(function* () {
      let calls = 0;
      const fetchNotes: CortexNoteFetcher = () => {
        calls += 1;
        return Effect.succeed([]);
      };
      assert.isNull(yield* loadCortexContext({ refs: [], fetchNotes }));
      assert.isNull(yield* loadCortexContext({ refs: [ref("a")], fetchNotes: null }));
      assert.equal(calls, 0);
    }),
  );

  it.effect("keeps ref order and drops notes that no longer exist", () =>
    Effect.gen(function* () {
      const text = yield* loadCortexContext({
        refs: [ref("b"), ref("gone"), ref("a")],
        fetchNotes: () => Effect.succeed([note("a"), note("b")]),
      });
      assert.isNotNull(text);
      assert.isBelow(text.indexOf("Note b"), text.indexOf("Note a"));
    }),
  );

  it.effect("skips silently when Cortex fails", () =>
    Effect.gen(function* () {
      const text = yield* loadCortexContext({
        refs: [ref("a")],
        fetchNotes: () => Effect.fail(new Offline()),
      });
      assert.isNull(text);
    }),
  );

  it.effect("skips silently when Cortex is too slow", () =>
    Effect.gen(function* () {
      const fiber = yield* loadCortexContext({
        refs: [ref("a")],
        fetchNotes: () => Effect.never,
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("4 seconds");
      assert.isNull(yield* Fiber.join(fiber));
    }),
  );
});
