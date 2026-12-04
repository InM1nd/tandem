import { assert, it } from "@effect/vitest";
import { ProjectBoardItemId, ThreadId, type ProjectBoardItem } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { afterEach } from "vite-plus/test";

import { applyTurnContext, registerTurnCortexNotes } from "./turnContextPrompt.ts";

const CARD_ID = "c0e7e0a3-0000-4000-8000-000000000000";

afterEach(() => registerTurnCortexNotes(null));

const card: ProjectBoardItem = {
  id: ProjectBoardItemId.make(CARD_ID),
  title: "Cortex context",
  status: "ready",
  source: "user",
  brainRefs: [
    { id: "note-1", title: "Decision", type: "decision", projectKey: "tandem", tokenEstimate: 5 },
  ],
  createdAt: "2026-12-03T00:00:00.000Z",
  updatedAt: "2026-12-03T00:00:00.000Z",
};

it.effect("puts the card's Cortex notes after its brief, once per thread", () =>
  Effect.gen(function* () {
    registerTurnCortexNotes(() =>
      Effect.succeed([
        {
          id: "note-1",
          title: "Decision",
          type: "decision",
          projectKey: "tandem",
          summary: "Short",
          bodyMd: "Whole body.",
          stale: false,
          attachments: [],
        },
      ]),
    );
    const turn = applyTurnContext({
      text: `Implement board card ${CARD_ID.slice(0, 8)}`,
      userText: `Implement board card ${CARD_ID.slice(0, 8)}`,
      threadId: ThreadId.make("cortex-thread"),
      worktreePath: null,
      branch: null,
      boardItems: [card],
      portDiscovery: { scan: () => Effect.succeed([]) },
      getThreadTitle: () => Effect.succeed(null),
    });
    const text = yield* turn;
    assert.include(text, "</t3_board_card>\n\nCortex notes attached to this card:");
    assert.include(text, "Whole body.");
    assert.notInclude(yield* turn, "Cortex notes attached");
  }),
);
