import type { EnvironmentId, ProjectBoardBrainRef, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";

import { useDebouncedValue } from "../state/queries";
import { useEnvironmentQuery } from "../state/query";
import {
  CORTEX_TOKEN_BUDGET,
  brainRefTokenTotal,
  cortexBudgetTone,
  toggleBrainRef,
} from "./cortexContextBuilder";
import { cortexSearch, cortexStatus } from "./cortexState";

const tokens = new Intl.NumberFormat();

const TONE_CLASS = {
  ok: "text-muted-foreground",
  warn: "text-warning-foreground",
  over: "text-destructive-foreground",
} as const;

// Fork: Cortex notes a card carries into its first turn; see apps/server/src/projectBoard/cortexContext.ts.
export function TandemCortexContextBuilder(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly refs: ReadonlyArray<ProjectBoardBrainRef>;
  readonly onChange: (refs: ReadonlyArray<ProjectBoardBrainRef>) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [allProjects, setAllProjects] = useState(false);
  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  const status = useEnvironmentQuery(
    cortexStatus({ environmentId: props.environmentId, input: {} }),
  );
  const connected = status.data?.connected === true;
  const results = useEnvironmentQuery(
    open && connected
      ? cortexSearch({
          environmentId: props.environmentId,
          input: {
            query: debouncedQuery,
            projectId: props.projectId,
            includeAllProjects: allProjects,
            limit: 20,
          },
        })
      : null,
  );
  const total = brainRefTokenTotal(props.refs);
  const attached = new Set(props.refs.map((ref) => ref.id));

  if (!connected && props.refs.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        {gt("Connect Cortex in Settings, under Source control, to attach notes to cards.")}
      </p>
    );
  }

  return (
    <section className="flex flex-col gap-1.5 border-t border-border pt-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-medium">{gt("Cortex notes")}</h4>
        <span className={cn("text-xs tabular-nums", TONE_CLASS[cortexBudgetTone(total)])}>
          {gt("{used} / {budget} tok", {
            used: tokens.format(total),
            budget: tokens.format(CORTEX_TOKEN_BUDGET),
          })}
        </span>
      </div>
      {props.refs.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {props.refs.map((ref) => (
            <Badge key={ref.id} variant="outline" className="max-w-full">
              <span className="truncate">{ref.title}</span>
              <span className="text-muted-foreground">
                {gt("{type} · ~{count} tok", {
                  type: ref.type,
                  count: tokens.format(ref.tokenEstimate),
                })}
              </span>
              <Button
                type="button"
                size="icon-tiny"
                variant="ghost-muted"
                aria-label={gt("Remove {title}", { title: ref.title })}
                onClick={() => props.onChange(props.refs.filter((entry) => entry.id !== ref.id))}
              >
                <XIcon />
              </Button>
            </Badge>
          ))}
        </div>
      ) : null}
      {connected ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="self-start"
          onClick={() => setOpen(!open)}
        >
          {open ? gt("Done") : gt("Add notes")}
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">
          {gt("Cortex is not connected. Attached notes are kept and load once it reconnects.")}
        </p>
      )}
      {open && connected ? (
        <div className="flex flex-col gap-1.5">
          <Input
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={gt("Search Cortex notes")}
            aria-label={gt("Search Cortex notes")}
          />
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch size="sm" checked={allProjects} onCheckedChange={setAllProjects} />
            {gt("All projects")}
          </label>
          {results.error ? <p className="text-xs text-muted-foreground">{results.error}</p> : null}
          {results.data !== null && results.data.length === 0 ? (
            <p className="text-xs text-muted-foreground">{gt("No matching notes.")}</p>
          ) : null}
          <ul className="flex max-h-64 flex-col overflow-y-auto">
            {(results.data ?? []).map((note) => (
              <li key={note.id}>
                <button
                  type="button"
                  aria-pressed={attached.has(note.id)}
                  className="flex w-full items-start gap-2 rounded-md px-1.5 py-1 text-left hover:bg-accent"
                  onClick={() => props.onChange(toggleBrainRef(props.refs, note))}
                >
                  <CheckIcon
                    className={cn(
                      "mt-0.5 size-3.5 shrink-0",
                      attached.has(note.id) ? "opacity-100" : "opacity-0",
                    )}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-xs">{note.title}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {[
                        note.type,
                        note.projectKey ?? gt("unassigned"),
                        gt("~{count} tok", { count: tokens.format(note.tokenEstimate) }),
                        note.stale ? gt("stale") : null,
                        note.summary || null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
