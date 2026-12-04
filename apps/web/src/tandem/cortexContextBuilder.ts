import {
  PROJECT_BOARD_BRAIN_REF_LIMIT,
  type CortexNoteSummary,
  type ProjectBoardBrainRef,
} from "@t3tools/contracts";

/** Matches the server's card-start packing budget (16,000 bytes, about 4,000 tokens). */
export const CORTEX_TOKEN_BUDGET = 4_000;

export function brainRefTokenTotal(refs: ReadonlyArray<ProjectBoardBrainRef>): number {
  return refs.reduce((total, ref) => total + ref.tokenEstimate, 0);
}

/** `warn` from 80% of the budget; `over` past it, when some notes will be left out. */
export function cortexBudgetTone(total: number): "ok" | "warn" | "over" {
  if (total > CORTEX_TOKEN_BUDGET) return "over";
  return total >= CORTEX_TOKEN_BUDGET * 0.8 ? "warn" : "ok";
}

/** Adds the note, or removes it when already attached; never past the card's limit. */
export function toggleBrainRef(
  refs: ReadonlyArray<ProjectBoardBrainRef>,
  note: CortexNoteSummary,
): ReadonlyArray<ProjectBoardBrainRef> {
  if (refs.some((ref) => ref.id === note.id)) return refs.filter((ref) => ref.id !== note.id);
  if (refs.length >= PROJECT_BOARD_BRAIN_REF_LIMIT) return refs;
  return [
    ...refs,
    {
      id: note.id,
      title: note.title,
      type: note.type,
      projectKey: note.projectKey,
      tokenEstimate: note.tokenEstimate,
    },
  ];
}
