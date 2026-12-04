/**
 * Fork: HTTP client for a Cortex (self-hosted Supabase) instance: GoTrue auth, PostgREST tables,
 * and the `search` Edge Function. Built-in `fetch` only.
 *
 * Supabase rotates refresh tokens and revokes a family when one is reused, so every token read
 * and refresh goes through one semaphore and the rotated token is saved before anyone uses it.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { CortexContextNote } from "../../projectBoard/cortexContext.ts";

/** Tests swap in a fake; production uses the global `fetch`. */
export const CortexFetch = Context.Reference<typeof globalThis.fetch>(
  "t3/fork/cortex/CortexFetch",
  {
    defaultValue: () => globalThis.fetch,
  },
);

export class CortexRequestError extends Schema.TaggedError<CortexRequestError>()(
  "CortexRequestError",
  {
    operation: Schema.String,
    status: Schema.NullOr(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.status === null
      ? `Could not reach Cortex (${this.operation}).`
      : `Cortex ${this.operation} failed with HTTP ${this.status}.`;
  }
}

export class CortexSignedOutError extends Schema.TaggedError<CortexSignedOutError>()(
  "CortexSignedOutError",
  {},
) {
  override get message(): string {
    return "The Cortex session ended. Connect again in Settings.";
  }
}

export type CortexApiError = CortexRequestError | CortexSignedOutError;

/** Stored in the server secret store. Empty tokens mean the session ended. */
export const CortexSession = Schema.Struct({
  url: Schema.String,
  anonKey: Schema.String,
  email: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  /** Epoch milliseconds. */
  expiresAt: Schema.Number,
});
export type CortexSession = typeof CortexSession.Type;

export const isCortexSignedOutError = Schema.is(CortexSignedOutError);

export const isSignedIn = (session: CortexSession | null): session is CortexSession =>
  session !== null && session.refreshToken !== "";

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Number,
});

const SearchResponse = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      project_key: Schema.NullOr(Schema.String),
      type: Schema.String,
      title: Schema.String,
      summary: Schema.String,
      stale: Schema.Boolean,
      token_estimate: Schema.Number,
    }),
  ),
});
export type CortexSearchResult = (typeof SearchResponse.Type)["results"][number];

const NoteRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    project_key: Schema.NullOr(Schema.String),
    type: Schema.String,
    title: Schema.String,
    summary: Schema.String,
    body_md: Schema.String,
    stale: Schema.Boolean,
    token_estimate: Schema.Number,
    attachments: Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        summary: Schema.NullOr(Schema.String),
        status: Schema.String,
      }),
    ),
  }),
);
export type CortexNote = CortexContextNote & { readonly tokenEstimate: number };

const ProjectRows = Schema.Array(
  Schema.Struct({ key: Schema.String, aliases: Schema.Array(Schema.String) }),
);
export type CortexProject = (typeof ProjectRows.Type)[number];

const PromotionRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    note_id: Schema.String,
    project_key: Schema.NullOr(Schema.String),
    status: Schema.String,
  }),
);
export type CortexPromotion = (typeof PromotionRows.Type)[number];

const IdRows = Schema.Array(Schema.Struct({ id: Schema.String }));

/** Refresh this long before expiry so a request does not race the deadline. */
const REFRESH_MARGIN_MS = 60_000;
const NOTE_COLUMNS =
  "id,project_key,type,title,summary,body_md,stale,token_estimate,attachments(filename,summary,status)";

/** PostgREST `in.(...)` list; quoting keeps commas and parentheses in values literal. */
function postgrestList(values: ReadonlyArray<string>): string {
  return `(${values.map((value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`).join(",")})`;
}

const baseUrl = (url: string) => url.trim().replace(/\/+$/u, "");

export interface CortexSessionStore {
  readonly get: Effect.Effect<CortexSession | null>;
  /** Persists before resolving; never fails (the caller logs a failed write). */
  readonly save: (session: CortexSession) => Effect.Effect<void>;
}

interface CortexRequest {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly headers: Record<string, string>;
  /** Sent as JSON. */
  readonly body?: unknown;
}

const jsonCodec = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeEffect(jsonCodec);
const decodeJson = Schema.decodeEffect(jsonCodec);

const sendWith = (fetch: typeof globalThis.fetch) =>
  Effect.fnUntraced(function* <S extends Schema.Top>(
    operation: string,
    url: string,
    request: CortexRequest,
    schema: S,
  ): Effect.fn.Return<S["Type"], CortexRequestError, S["DecodingServices"]> {
    const body =
      request.body === undefined
        ? undefined
        : yield* encodeJson(request.body).pipe(
            Effect.mapError((cause) => new CortexRequestError({ operation, status: null, cause })),
          );
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(url, {
          method: request.method,
          headers: request.headers,
          ...(body === undefined ? {} : { body }),
          signal,
        }),
      catch: (cause) => new CortexRequestError({ operation, status: null, cause }),
    });
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) => new CortexRequestError({ operation, status: response.status, cause }),
    });
    if (!response.ok) return yield* new CortexRequestError({ operation, status: response.status });
    const json =
      text.trim() === ""
        ? null
        : yield* decodeJson(text).pipe(
            Effect.mapError(
              (cause) => new CortexRequestError({ operation, status: response.status, cause }),
            ),
          );
    return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
      Effect.mapError(
        (cause) => new CortexRequestError({ operation, status: response.status, cause }),
      ),
    );
  });

const jsonHeaders = (anonKey: string, extra?: Record<string, string>) => ({
  apikey: anonKey,
  "Content-Type": "application/json",
  ...extra,
});

export const make = Effect.fn("CortexApi.make")(function* (store: CortexSessionStore) {
  const fetch = yield* CortexFetch;
  const send = sendWith(fetch);
  const tokenLock = yield* Semaphore.make(1);

  /** GoTrue password sign-in; the result is a full session ready to store. */
  const signIn = Effect.fn("CortexApi.signIn")(function* (input: {
    readonly url: string;
    readonly anonKey: string;
    readonly email: string;
    readonly password: string;
  }) {
    const url = baseUrl(input.url);
    const token = yield* send(
      "sign-in",
      `${url}/auth/v1/token?grant_type=password`,
      {
        method: "POST",
        headers: jsonHeaders(input.anonKey),
        body: { email: input.email, password: input.password },
      },
      TokenResponse,
    );
    const now = yield* Clock.currentTimeMillis;
    return {
      url,
      anonKey: input.anonKey,
      email: input.email,
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: now + token.expires_in * 1000,
    } satisfies CortexSession;
  });

  /** A usable session; refreshes when the token is near expiry or equals `rejected`. */
  const session = (rejected?: string) =>
    Semaphore.withPermits(
      tokenLock,
      1,
    )(
      Effect.gen(function* () {
        const current = yield* store.get;
        if (!isSignedIn(current)) return yield* new CortexSignedOutError();
        const now = yield* Clock.currentTimeMillis;
        const stale =
          rejected === undefined
            ? current.expiresAt - REFRESH_MARGIN_MS <= now
            : current.accessToken === rejected;
        if (!stale) return current;
        const token = yield* send(
          "refresh",
          `${current.url}/auth/v1/token?grant_type=refresh_token`,
          {
            method: "POST",
            headers: jsonHeaders(current.anonKey),
            body: { refresh_token: current.refreshToken },
          },
          TokenResponse,
        ).pipe(
          Effect.catchTags({
            CortexRequestError: (error) =>
              error.status !== null && error.status >= 400 && error.status < 500
                ? store
                    .save({ ...current, accessToken: "", refreshToken: "" })
                    .pipe(Effect.andThen(Effect.fail(new CortexSignedOutError())))
                : Effect.fail(error),
          }),
        );
        const next: CortexSession = {
          ...current,
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresAt: now + token.expires_in * 1000,
        };
        yield* store.save(next);
        return next;
      }),
    );

  const authed = <S extends Schema.Top>(
    operation: string,
    path: string,
    init: {
      readonly method: CortexRequest["method"];
      readonly body?: unknown;
      readonly prefer?: string;
    },
    schema: S,
  ): Effect.Effect<S["Type"], CortexApiError, S["DecodingServices"]> => {
    const attempt = (current: CortexSession) =>
      send(
        operation,
        `${current.url}${path}`,
        {
          method: init.method,
          body: init.body,
          headers: jsonHeaders(current.anonKey, {
            Authorization: `Bearer ${current.accessToken}`,
            ...(init.prefer ? { Prefer: init.prefer } : {}),
          }),
        },
        schema,
      );
    return session().pipe(
      Effect.flatMap((current) =>
        attempt(current).pipe(
          Effect.catchTags({
            CortexRequestError: (error) =>
              error.status === 401
                ? session(current.accessToken).pipe(Effect.flatMap(attempt))
                : Effect.fail(error),
          }),
        ),
      ),
    );
  };

  const searchNotes = Effect.fn("CortexApi.searchNotes")(function* (input: {
    readonly query: string;
    readonly projectKey: string | null;
    readonly limit: number;
  }) {
    const response = yield* authed(
      "search",
      "/functions/v1/search",
      {
        method: "POST",
        body: {
          mode: "search",
          query: input.query,
          project_key: input.projectKey,
          include_shared: true,
          limit: input.limit,
        },
      },
      SearchResponse,
    );
    return response.results;
  });

  const fetchNotesWithAttachments = Effect.fn("CortexApi.fetchNotesWithAttachments")(function* (
    ids: ReadonlyArray<string>,
  ) {
    if (ids.length === 0) return [];
    const query = new URLSearchParams({ select: NOTE_COLUMNS, id: `in.${postgrestList(ids)}` });
    const rows = yield* authed(
      "load notes",
      `/rest/v1/notes?${query}`,
      { method: "GET" },
      NoteRows,
    );
    return rows.map((row): CortexNote => ({
      id: row.id,
      title: row.title,
      type: row.type,
      projectKey: row.project_key,
      summary: row.summary,
      bodyMd: row.body_md,
      stale: row.stale,
      tokenEstimate: row.token_estimate,
      attachments: row.attachments
        .filter((attachment) => attachment.status !== "failed")
        .map((attachment) => ({ filename: attachment.filename, summary: attachment.summary })),
    }));
  });

  const listProjects = authed(
    "list projects",
    "/rest/v1/projects?select=key,aliases",
    { method: "GET" },
    ProjectRows,
  );

  const upsertEnvironmentHeartbeat = (input: {
    readonly environmentKey: string;
    readonly label: string;
    readonly seenAt: string;
  }) =>
    authed(
      "heartbeat",
      "/rest/v1/tandem_environments?on_conflict=owner_id,environment_key",
      {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=minimal",
        body: [
          { environment_key: input.environmentKey, label: input.label, last_seen: input.seenAt },
        ],
      },
      Schema.Unknown,
    ).pipe(Effect.asVoid, Effect.withSpan("CortexApi.upsertEnvironmentHeartbeat"));

  /** Makes this environment's project list exactly `projectKeys`. */
  const syncProjectEnvironments = Effect.fn("CortexApi.syncProjectEnvironments")(function* (input: {
    readonly environmentKey: string;
    readonly projectKeys: ReadonlyArray<string>;
    readonly seenAt: string;
  }) {
    const stale = new URLSearchParams({ environment_key: `eq.${input.environmentKey}` });
    if (input.projectKeys.length > 0)
      stale.set("project_key", `not.in.${postgrestList(input.projectKeys)}`);
    yield* authed(
      "sync projects",
      `/rest/v1/project_environments?${stale}`,
      { method: "DELETE", prefer: "return=minimal" },
      Schema.Unknown,
    );
    if (input.projectKeys.length === 0) return;
    yield* authed(
      "sync projects",
      "/rest/v1/project_environments?on_conflict=owner_id,project_key,environment_key",
      {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=minimal",
        body: input.projectKeys.map((projectKey) => ({
          project_key: projectKey,
          environment_key: input.environmentKey,
          last_seen: input.seenAt,
        })),
      },
      Schema.Unknown,
    );
  });

  /** Pending promotions plus ones this environment claimed but never finished. */
  const listPendingPromotions = (environmentKey: string) => {
    const query = new URLSearchParams({
      select: "id,note_id,project_key,status",
      environment_key: `eq.${environmentKey}`,
      status: "in.(pending,claimed)",
      order: "created_at.asc",
      limit: "20",
    });
    return authed(
      "list promotions",
      `/rest/v1/promotions?${query}`,
      { method: "GET" },
      PromotionRows,
    ).pipe(Effect.withSpan("CortexApi.listPendingPromotions"));
  };

  const patchPromotions = (operation: string, filter: Record<string, string>, body: object) =>
    authed(
      operation,
      `/rest/v1/promotions?${new URLSearchParams(filter)}`,
      { method: "PATCH", prefer: "return=representation", body: body },
      IdRows,
    );

  /** True only for the caller whose update moved it out of `pending`. */
  const claimPromotion = (id: string, claimedAt: string) =>
    patchPromotions(
      "claim promotion",
      { id: `eq.${id}`, status: "eq.pending", select: "id" },
      { status: "claimed", claimed_at: claimedAt },
    ).pipe(
      Effect.map((rows) => rows.length === 1),
      Effect.withSpan("CortexApi.claimPromotion"),
    );

  const completePromotion = (input: {
    readonly id: string;
    readonly cardId: string;
    readonly cardStatus: string;
    readonly completedAt: string;
  }) =>
    patchPromotions(
      "complete promotion",
      { id: `eq.${input.id}`, select: "id" },
      {
        status: "created",
        card_id: input.cardId,
        card_status: input.cardStatus,
        error: null,
        completed_at: input.completedAt,
      },
    ).pipe(Effect.asVoid, Effect.withSpan("CortexApi.completePromotion"));

  const failPromotion = (input: {
    readonly id: string;
    readonly error: string;
    readonly completedAt: string;
  }) =>
    patchPromotions(
      "fail promotion",
      { id: `eq.${input.id}`, select: "id" },
      { status: "failed", error: input.error, completed_at: input.completedAt },
    ).pipe(Effect.asVoid, Effect.withSpan("CortexApi.failPromotion"));

  const updatePromotionCardStatus = (input: { readonly id: string; readonly cardStatus: string }) =>
    patchPromotions(
      "update card status",
      { id: `eq.${input.id}`, select: "id" },
      { card_status: input.cardStatus },
    ).pipe(Effect.asVoid, Effect.withSpan("CortexApi.updatePromotionCardStatus"));

  /** Revokes the refresh token; best effort. */
  const signOut = store.get.pipe(
    Effect.flatMap((current) =>
      isSignedIn(current)
        ? send(
            "sign-out",
            `${current.url}/auth/v1/logout`,
            {
              method: "POST",
              headers: jsonHeaders(current.anonKey, {
                Authorization: `Bearer ${current.accessToken}`,
              }),
            },
            Schema.Unknown,
          ).pipe(Effect.asVoid)
        : Effect.void,
    ),
    Effect.timeout("3 seconds"),
    Effect.ignore,
  );

  return {
    signIn,
    searchNotes,
    fetchNotesWithAttachments,
    listProjects,
    upsertEnvironmentHeartbeat,
    syncProjectEnvironments,
    listPendingPromotions,
    claimPromotion,
    completePromotion,
    failPromotion,
    updatePromotionCardStatus,
    signOut,
  };
});

export type CortexApi = Effect.Success<ReturnType<typeof make>>;
