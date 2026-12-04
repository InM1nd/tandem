/**
 * The Cortex notes a board card carries, packed for its first turn.
 *
 * Optional by design, like `tabulaContext.ts`: no refs, no Cortex connection, a slow
 * or failing Cortex, or notes that no longer exist all yield `null`.
 */
import type { ProjectBoardBrainRef } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** About 4,000 tokens; whole notes only. */
const MAX_CORTEX_CONTEXT_BYTES = 16_000;
const DEFAULT_TIMEOUT = Duration.seconds(4);

export interface CortexContextAttachment {
  readonly filename: string;
  readonly summary: string | null;
}

export interface CortexContextNote {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  readonly projectKey: string | null;
  readonly summary: string;
  readonly bodyMd: string;
  readonly stale: boolean;
  readonly attachments: ReadonlyArray<CortexContextAttachment>;
}

export type CortexNoteFetcher = (
  ids: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyArray<CortexContextNote>, Error>;

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** Attachments as their summary and where the Cortex mirror keeps the file, never their bytes. */
function renderCortexNote(note: CortexContextNote): string {
  const header = `## ${note.title} (${note.type}${note.stale ? ", stale" : ""})`;
  const lines = [header];
  if (note.summary.trim()) lines.push(note.summary.trim());
  if (note.bodyMd.trim()) lines.push("", note.bodyMd.trim());
  if (note.attachments.length > 0) {
    lines.push("", "Attachments:");
    const folder = note.projectKey ?? "unassigned";
    for (const attachment of note.attachments) {
      const summary = attachment.summary?.trim();
      lines.push(
        `- ~/brain/${folder}/_assets/${attachment.filename}${summary ? `: ${summary}` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * Packs whole notes in ref order until `maxBytes`; a note that does not fit is skipped and
 * named in a closing line, so an agent knows to ask for it.
 */
export function formatCortexContext(
  notes: ReadonlyArray<CortexContextNote>,
  maxBytes = MAX_CORTEX_CONTEXT_BYTES,
): string | null {
  const heading = "Cortex notes attached to this card:";
  let used = utf8Bytes(heading);
  const packed: string[] = [];
  const omitted: string[] = [];
  for (const note of notes) {
    const rendered = renderCortexNote(note);
    const cost = utf8Bytes(rendered) + 2;
    if (used + cost > maxBytes) {
      omitted.push(note.title);
      continue;
    }
    used += cost;
    packed.push(rendered);
  }
  if (packed.length === 0) return null;
  const tail =
    omitted.length > 0
      ? [`(Omitted to stay within the context budget: ${omitted.join("; ")}.)`]
      : [];
  return [heading, ...packed, ...tail].join("\n\n");
}

/** Notes come back in ref order; refs whose note is gone are dropped. */
export const loadCortexContext = (input: {
  readonly refs: ReadonlyArray<ProjectBoardBrainRef>;
  readonly fetchNotes: CortexNoteFetcher | null;
  readonly maxBytes?: number;
  readonly timeout?: Duration.Input;
}): Effect.Effect<string | null> => {
  const fetchNotes = input.fetchNotes;
  if (input.refs.length === 0 || fetchNotes === null) return Effect.succeed(null);
  const ids = input.refs.map((ref) => ref.id);
  return fetchNotes(ids).pipe(
    Effect.map((notes) => {
      const byId = new Map(notes.map((note) => [note.id, note]));
      const ordered = ids.flatMap((id) => byId.get(id) ?? []);
      return formatCortexContext(ordered, input.maxBytes);
    }),
    Effect.timeout(input.timeout ?? DEFAULT_TIMEOUT),
    Effect.catchCause((cause) =>
      Effect.logDebug("Cortex notes skipped for this card", cause).pipe(Effect.as(null)),
    ),
  );
};
