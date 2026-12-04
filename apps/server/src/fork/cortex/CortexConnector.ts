/**
 * Fork: syncs this server with Cortex once connected in Settings. Promoted notes become cards
 * named `cortex-<promotion id>`, so a retry after a crash lands on the same card; their status
 * is mirrored back. Unconfigured, it makes no requests.
 */
import {
  CORTEX_WS_METHODS,
  CortexServiceError,
  ProjectBoardItemId,
  type CortexConfigureInput,
  type CortexNoteSummary,
  type CortexSearchInput,
  type CortexStatus,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { registerTurnCortexNotes } from "../../orchestration-v2/turnContextPrompt.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as BoardService from "../../projectBoard/BoardService.ts";
import * as CortexApi from "./CortexApi.ts";

const SECRET_NAME = "cortex-connection";
const CARD_ID_PREFIX = "cortex-";
const HEARTBEAT_INTERVAL = Duration.minutes(2);
const PROMOTION_INTERVAL = Duration.seconds(15);
const SHARED_PROJECT_KEY = "_shared";

const sessionJson = Schema.fromJsonString(CortexApi.CortexSession);
const decodeSession = Schema.decodeUnknownEffect(sessionJson);
const encodeSession = Schema.encodeEffect(sessionJson);

interface ConnectorState {
  readonly session: CortexApi.CortexSession | null;
  readonly connected: boolean;
  readonly syncedProjectCount: number;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
}

const emptyState: ConnectorState = {
  session: null,
  connected: false,
  syncedProjectCount: 0,
  lastSyncAt: null,
  lastError: null,
};

export class CortexConnector extends Context.Service<
  CortexConnector,
  {
    readonly status: Effect.Effect<CortexStatus>;
    readonly configure: (
      input: CortexConfigureInput,
    ) => Effect.Effect<CortexStatus, CortexServiceError>;
    readonly disconnect: Effect.Effect<CortexStatus, CortexServiceError>;
    readonly search: (
      input: CortexSearchInput,
    ) => Effect.Effect<ReadonlyArray<CortexNoteSummary>, CortexServiceError>;
    /** One heartbeat and one promotion pass, now. A no-op while unconfigured. */
    readonly syncNow: Effect.Effect<void>;
  }
>()("t3/fork/cortex/CortexConnector") {}

/** Repository keys Cortex may name a project by, lowercased. */
const projectKeysOf = (project: CortexApi.CortexProject) =>
  [project.key, ...project.aliases].map((key) => key.toLowerCase());

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const board = yield* BoardService.BoardService;
  const state = yield* Ref.make(emptyState);
  const cortexProjects = yield* Ref.make<ReadonlyArray<CortexApi.CortexProject>>([]);
  const mirroredStatus = new Map<string, string>();
  const loops = yield* FiberHandle.make();

  const persist = (session: CortexApi.CortexSession) =>
    encodeSession(session).pipe(
      Effect.flatMap((json) => secrets.set(SECRET_NAME, new TextEncoder().encode(json))),
    );

  const api = yield* CortexApi.make({
    get: Ref.get(state).pipe(Effect.map((current) => current.session)),
    save: (session) =>
      Ref.update(state, (current) => ({
        ...current,
        session,
        ...(CortexApi.isSignedIn(session) ? {} : { connected: false }),
      })).pipe(
        Effect.andThen(persist(session)),
        Effect.catchCause((cause) => Effect.logWarning("Could not save the Cortex session", cause)),
      ),
  });

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const recordError = (error: { readonly message: string }) =>
    Ref.update(state, (current) => ({
      ...current,
      connected: CortexApi.isCortexSignedOutError(error) ? false : current.connected,
      lastError: error.message,
    }));

  /** Each local project with the repository keys it is known by. */
  const localProjects = projects.list().pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(
        rows.filter((row) => row.archivedAt === null),
        (row) =>
          identities.resolve(row.workspaceRoot).pipe(
            Effect.map((identity) => ({
              projectId: row.projectId,
              keys: identity
                ? [identity.canonicalKey, identity.origin?.canonicalKey]
                    .filter((key): key is string => key !== undefined)
                    .map((key) => key.toLowerCase())
                : [],
            })),
          ),
        { concurrency: 4 },
      ),
    ),
    Effect.orElseSucceed(() => []),
  );

  const heartbeat = Effect.fn("CortexConnector.heartbeat")(function* () {
    const environmentKey = yield* environment.getEnvironmentId;
    const { label } = yield* environment.getDescriptor;
    const seenAt = yield* nowIso;
    yield* api.upsertEnvironmentHeartbeat({ environmentKey, label, seenAt });
    const remote = yield* api.listProjects;
    yield* Ref.set(cortexProjects, remote);
    const held = new Set((yield* localProjects).flatMap((project) => project.keys));
    const projectKeys = remote
      .filter((project) => project.key !== SHARED_PROJECT_KEY)
      .filter((project) => projectKeysOf(project).some((key) => held.has(key)))
      .map((project) => project.key);
    yield* api.syncProjectEnvironments({ environmentKey, projectKeys, seenAt });
    yield* Ref.update(state, (current) => ({
      ...current,
      connected: true,
      syncedProjectCount: projectKeys.length,
      lastSyncAt: seenAt,
      lastError: null,
    }));
  });

  /** The local project holding the repository Cortex names `projectKey`, if any. */
  const findLocalProject = Effect.fn("CortexConnector.findLocalProject")(function* (
    projectKey: string,
  ) {
    const known = (yield* Ref.get(cortexProjects)).find((project) => project.key === projectKey);
    const project =
      known ??
      (yield* api.listProjects.pipe(
        Effect.tap((remote) => Ref.set(cortexProjects, remote)),
        Effect.map((remote) => remote.find((entry) => entry.key === projectKey)),
      ));
    const keys = new Set(project ? projectKeysOf(project) : [projectKey.toLowerCase()]);
    const local = yield* localProjects;
    return local.find((entry) => entry.keys.some((key) => keys.has(key)))?.projectId ?? null;
  });

  const handlePromotion = Effect.fn("CortexConnector.handlePromotion")(function* (
    promotion: CortexApi.CortexPromotion,
  ) {
    // Only this environment claims its promotions, so a `claimed` one is our unfinished work.
    if (promotion.status === "pending") {
      const claimed = yield* api.claimPromotion(promotion.id, yield* nowIso);
      if (!claimed) return;
    }
    const fail = (error: string) =>
      nowIso.pipe(
        Effect.flatMap((completedAt) =>
          api.failPromotion({ id: promotion.id, error, completedAt }),
        ),
      );
    if (promotion.project_key === null) return yield* fail("The note has no project.");
    const projectId = yield* findLocalProject(promotion.project_key);
    if (projectId === null) {
      return yield* fail(
        `No project on this Tandem environment holds the repository for "${promotion.project_key}".`,
      );
    }
    const [note] = yield* api.fetchNotesWithAttachments([promotion.note_id]);
    if (note === undefined) return yield* fail("The note no longer exists.");
    const description = [note.summary.trim(), note.bodyMd.trim()].filter(Boolean).join("\n\n");
    const card = yield* board
      .upsert({
        projectId,
        itemId: ProjectBoardItemId.make(`${CARD_ID_PREFIX}${promotion.id}`),
        title: note.title.trim() || "Cortex note",
        status: "backlog",
        notes: description || null,
        source: "user",
        brainRefs: [
          {
            id: note.id,
            title: note.title,
            type: note.type,
            projectKey: note.projectKey,
            tokenEstimate: note.tokenEstimate,
          },
        ],
      })
      .pipe(
        Effect.catchTags({
          BoardServiceError: (error) => fail(error.message).pipe(Effect.as(null)),
        }),
      );
    if (card === null) return;
    mirroredStatus.set(card.id, card.status);
    yield* api.completePromotion({
      id: promotion.id,
      cardId: card.id,
      cardStatus: card.status,
      completedAt: yield* nowIso,
    });
  });

  const pullPromotions = Effect.fn("CortexConnector.pullPromotions")(function* () {
    const environmentKey = yield* environment.getEnvironmentId;
    const pending = yield* api.listPendingPromotions(environmentKey);
    for (const promotion of pending) {
      yield* handlePromotion(promotion).pipe(Effect.catch(recordError));
    }
  });

  const signedIn = Ref.get(state).pipe(
    Effect.map((current) => CortexApi.isSignedIn(current.session)),
  );
  /** Runs `step` only while signed in; a failure becomes `lastError`. */
  const whileSignedIn = <E extends { readonly message: string }>(step: Effect.Effect<void, E>) =>
    signedIn.pipe(
      Effect.flatMap((yes) => (yes ? step.pipe(Effect.catch(recordError)) : Effect.void)),
    );

  const heartbeatStep = whileSignedIn(heartbeat());
  const promotionStep = whileSignedIn(pullPromotions());
  /** Starts right after a heartbeat: promotions now, the next heartbeat after its interval. */
  const loopsAfterHeartbeat = Effect.all(
    [
      Effect.forever(promotionStep.pipe(Effect.andThen(Effect.sleep(PROMOTION_INTERVAL)))),
      Effect.forever(Effect.sleep(HEARTBEAT_INTERVAL).pipe(Effect.andThen(heartbeatStep))),
    ],
    { concurrency: "unbounded", discard: true },
  );

  /** Card status changes on promoted cards, best effort and off the board's write path. */
  const mirrorProject = Effect.fn("CortexConnector.mirrorProject")(function* (
    projectId: ProjectId,
  ) {
    if (!(yield* signedIn)) return;
    const snapshot = yield* board.list(projectId);
    for (const item of snapshot.items) {
      if (!item.id.startsWith(CARD_ID_PREFIX) || mirroredStatus.get(item.id) === item.status) {
        continue;
      }
      yield* api.updatePromotionCardStatus({
        id: item.id.slice(CARD_ID_PREFIX.length),
        cardStatus: item.status,
      });
      mirroredStatus.set(item.id, item.status);
    }
  });
  yield* board.changes.pipe(
    Stream.runForEach((projectId) =>
      mirrorProject(projectId).pipe(
        Effect.catchCause((cause) => Effect.logDebug("Cortex card status mirror failed", cause)),
      ),
    ),
    Effect.forkScoped,
  );

  const fetchNotes = (ids: ReadonlyArray<string>) => api.fetchNotesWithAttachments(ids);

  const toStatus = (current: ConnectorState): CortexStatus => ({
    configured: current.session !== null,
    connected: current.connected && CortexApi.isSignedIn(current.session),
    url: current.session?.url ?? null,
    email: current.session?.email ?? null,
    syncedProjectCount: current.syncedProjectCount,
    lastSyncAt: current.lastSyncAt,
    lastError: current.lastError,
  });
  const status = Ref.get(state).pipe(Effect.map(toStatus));

  const configure = Effect.fn("CortexConnector.configure")(function* (input: CortexConfigureInput) {
    const session = yield* api.signIn(input).pipe(
      Effect.mapError(
        (error) =>
          new CortexServiceError({
            message:
              error.status === 400 || error.status === 401
                ? "Cortex did not accept that email and password."
                : error.message,
          }),
      ),
    );
    yield* persist(session).pipe(
      Effect.mapError(
        () => new CortexServiceError({ message: "Could not save the Cortex connection." }),
      ),
    );
    yield* FiberHandle.clear(loops);
    mirroredStatus.clear();
    yield* Ref.set(state, { ...emptyState, session });
    registerTurnCortexNotes(fetchNotes);
    yield* heartbeatStep.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
    yield* FiberHandle.run(loops, loopsAfterHeartbeat);
    return yield* status;
  });

  const disconnect = Effect.fn("CortexConnector.disconnect")(function* () {
    yield* FiberHandle.clear(loops);
    registerTurnCortexNotes(null);
    yield* api.signOut;
    yield* secrets
      .remove(SECRET_NAME)
      .pipe(
        Effect.mapError(
          () => new CortexServiceError({ message: "Could not remove the Cortex connection." }),
        ),
      );
    yield* Ref.set(state, emptyState);
    yield* Ref.set(cortexProjects, []);
    mirroredStatus.clear();
    return yield* status;
  });

  /** The Cortex project for a local project's repository; `_shared` alone when there is none. */
  const searchScope = Effect.fn("CortexConnector.searchScope")(function* (projectId: ProjectId) {
    const local = (yield* localProjects).find((entry) => entry.projectId === projectId);
    const keys = new Set(local?.keys ?? []);
    const match = (yield* Ref.get(cortexProjects)).find((project) =>
      projectKeysOf(project).some((key) => keys.has(key)),
    );
    // search_notes also resolves aliases, so an unsynced key still finds its project.
    return match?.key ?? local?.keys[0] ?? SHARED_PROJECT_KEY;
  });

  const search = Effect.fn("CortexConnector.search")(
    function* (input: CortexSearchInput) {
      const projectKey = input.includeAllProjects
        ? null
        : (input.projectKey ?? (input.projectId ? yield* searchScope(input.projectId) : null));
      const results = yield* api.searchNotes({
        query: input.query,
        projectKey,
        limit: input.limit ?? 20,
      });
      return results.map((row): CortexNoteSummary => ({
        id: row.id,
        title: row.title,
        summary: row.summary,
        type: row.type,
        projectKey: row.project_key,
        stale: row.stale,
        tokenEstimate: row.token_estimate,
      }));
    },
    Effect.mapError((error) => new CortexServiceError({ message: error.message })),
  );

  const stored = yield* secrets.get(SECRET_NAME).pipe(
    Effect.flatMap((bytes) =>
      Option.isSome(bytes)
        ? decodeSession(new TextDecoder().decode(bytes.value))
        : Effect.succeed(null),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Ignoring an unreadable Cortex connection", cause).pipe(Effect.as(null)),
    ),
  );
  if (stored !== null) {
    yield* Ref.set(state, { ...emptyState, session: stored });
    registerTurnCortexNotes(fetchNotes);
    yield* FiberHandle.run(loops, heartbeatStep.pipe(Effect.andThen(loopsAfterHeartbeat)));
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => registerTurnCortexNotes(null)));

  return CortexConnector.of({
    status,
    configure,
    disconnect: disconnect(),
    search,
    syncNow: heartbeatStep.pipe(Effect.andThen(promotionStep)),
  });
});

export const layer = Layer.effect(CortexConnector, make);

export const makeCortexRpcHandlers = (connector: CortexConnector["Service"]) => ({
  [CORTEX_WS_METHODS.status]: (_input: {}) => connector.status,
  [CORTEX_WS_METHODS.configure]: (input: CortexConfigureInput) => connector.configure(input),
  [CORTEX_WS_METHODS.disconnect]: (_input: {}) => connector.disconnect,
  [CORTEX_WS_METHODS.search]: (input: CortexSearchInput) => connector.search(input),
});
