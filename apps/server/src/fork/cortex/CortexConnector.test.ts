import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  ExecutionEnvironmentDescriptor,
  ProjectBoardItemId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { runForkMigrations } from "../../persistence/ForkMigrations.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as BoardService from "../../projectBoard/BoardService.ts";
import * as CortexApi from "./CortexApi.ts";
import * as CortexConnector from "./CortexConnector.ts";

const projectId = ProjectId.make("project-1");
const environmentId = EnvironmentId.make("env-1");
const workspaceRoot = "/tmp/tandem";
const descriptor = Schema.decodeSync(ExecutionEnvironmentDescriptor)({
  environmentId,
  label: "workstation",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0",
  capabilities: {},
});

interface Promotion {
  id: string;
  note_id: string;
  project_key: string | null;
  status: string;
  card_id: string | null;
  card_status: string | null;
  error: string | null;
}

/** An in-memory Cortex answering the routes the connector uses, with refresh-token rotation. */
function makeFakeCortex(options: { readonly expiresIn?: number } = {}) {
  const calls: string[] = [];
  const promotions: Promotion[] = [];
  const environments: unknown[] = [];
  let projectEnvironments: string[] = [];
  let refreshToken = "refresh-0";
  let accessToken = "access-0";
  let refreshCount = 0;
  let reusedRefresh = false;
  const waiters: Array<() => void> = [];
  const notify = () => waiters.splice(0).forEach((resolve) => resolve());
  const json = (body: unknown, status = 200) =>
    new Response(body === null ? null : JSON.stringify(body), { status });
  const tokens = () => ({
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: options.expiresIn ?? 3600,
  });

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get("Authorization");
    try {
      if (url.pathname === "/auth/v1/token") {
        if (url.searchParams.get("grant_type") === "password") return json(tokens());
        if (body.refresh_token !== refreshToken) {
          reusedRefresh = true;
          return json({ error: "invalid_grant" }, 400);
        }
        refreshCount += 1;
        refreshToken = `refresh-${refreshCount}`;
        accessToken = `access-${refreshCount}`;
        return json(tokens());
      }
      if (auth !== `Bearer ${accessToken}`) return json({ message: "JWT expired" }, 401);
      if (url.pathname === "/rest/v1/tandem_environments") {
        environments.push(...body);
        return json(null, 201);
      }
      if (url.pathname === "/rest/v1/projects") {
        return json([
          { key: "tandem", aliases: ["github.com/inm1nd/tandem"] },
          { key: "other", aliases: [] },
          { key: "_shared", aliases: [] },
        ]);
      }
      if (url.pathname === "/rest/v1/project_environments") {
        if (method === "POST") {
          projectEnvironments = body.map((row: { project_key: string }) => row.project_key);
        }
        return json(null, method === "POST" ? 201 : 204);
      }
      if (url.pathname === "/rest/v1/promotions" && method === "GET") {
        return json(promotions.filter((row) => ["pending", "claimed"].includes(row.status)));
      }
      if (url.pathname === "/rest/v1/promotions" && method === "PATCH") {
        const id = url.searchParams.get("id")?.replace(/^eq\./u, "");
        const onlyPending = url.searchParams.get("status") === "eq.pending";
        const row = promotions.find(
          (entry) => entry.id === id && (!onlyPending || entry.status === "pending"),
        );
        if (row) Object.assign(row, body);
        return json(row ? [{ id: row.id }] : []);
      }
      if (url.pathname === "/rest/v1/notes") {
        return json([
          {
            id: "note-1",
            project_key: "tandem",
            type: "decision",
            title: "Use Cortex for context",
            summary: "Why cards carry notes",
            body_md: "Cards pull whole notes at start.",
            stale: false,
            token_estimate: 9,
            attachments: [],
          },
        ]);
      }
      if (url.pathname === "/functions/v1/search") {
        return json({
          results: [
            {
              id: "note-1",
              project_key: body.project_key,
              type: "decision",
              title: "Use Cortex for context",
              summary: "Why cards carry notes",
              stale: false,
              token_estimate: 9,
            },
          ],
        });
      }
      return json({ message: "not found" }, 404);
    } finally {
      queueMicrotask(notify);
    }
  };

  /** Resolves once `predicate` holds after some request; no polling. */
  const until = (predicate: () => boolean) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          const check = () => (predicate() ? resolve() : waiters.push(check));
          check();
        }),
    );

  return {
    fetch,
    calls,
    promotions,
    environments,
    until,
    get projectEnvironments() {
      return projectEnvironments;
    },
    get refreshCount() {
      return refreshCount;
    },
    get reusedRefresh() {
      return reusedRefresh;
    },
  };
}

function makeLayer(fake: ReturnType<typeof makeFakeCortex>, secrets: Map<string, Uint8Array>) {
  return CortexConnector.layer.pipe(
    Layer.provideMerge(BoardService.layer),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provide(
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) => Effect.sync(() => Option.fromNullishOr(secrets.get(name))),
        set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
        remove: (name) => Effect.sync(() => void secrets.delete(name)),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.succeed(descriptor),
      }),
    ),
    Layer.provide(
      Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
        resolve: (cwd) =>
          Effect.succeed(
            cwd === workspaceRoot
              ? {
                  canonicalKey: "github.com/inm1nd/tandem",
                  locator: {
                    source: "git-remote" as const,
                    remoteName: "origin",
                    remoteUrl: "git@github.com:InM1nd/tandem.git",
                  },
                }
              : null,
          ),
      }),
    ),
    Layer.provide(Layer.succeed(CortexApi.CortexFetch, fake.fetch)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
}

const seedProject = Effect.gen(function* () {
  yield* runMigrations();
  yield* runForkMigrations();
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("event-project-1"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: "2026-12-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Tandem",
      workspaceRoot,
      defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      scripts: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  });
});

const connect = CortexConnector.CortexConnector.pipe(
  Effect.flatMap((cortex) =>
    cortex.configure({
      url: "https://cortex.test/",
      anonKey: "anon",
      email: "me@example.com",
      password: "secret",
    }),
  ),
);

it.effect("does nothing at all while unconfigured", () => {
  const fake = makeFakeCortex();
  return Effect.gen(function* () {
    yield* seedProject;
    const cortex = yield* CortexConnector.CortexConnector;
    const board = yield* BoardService.BoardService;
    yield* cortex.syncNow;
    yield* board.upsert({
      projectId,
      itemId: ProjectBoardItemId.make("cortex-p0"),
      title: "Card",
      status: "inProgress",
    });
    const status = yield* cortex.status;
    assert.isFalse(status.configured);
    assert.isFalse(status.connected);
    assert.deepStrictEqual(fake.calls, []);
  }).pipe(Effect.provide(makeLayer(fake, new Map())));
});

it.effect("turns promotions into cards, fails unknown projects, and mirrors status", () => {
  const fake = makeFakeCortex();
  const secrets = new Map<string, Uint8Array>();
  fake.promotions.push(
    {
      id: "p1",
      note_id: "note-1",
      project_key: "tandem",
      status: "pending",
      card_id: null,
      card_status: null,
      error: null,
    },
    {
      id: "p2",
      note_id: "note-1",
      project_key: "other",
      status: "pending",
      card_id: null,
      card_status: null,
      error: null,
    },
  );
  return Effect.gen(function* () {
    yield* seedProject;
    const board = yield* BoardService.BoardService;
    const status = yield* connect;
    assert.isTrue(status.connected);
    assert.equal(status.syncedProjectCount, 1);
    assert.deepStrictEqual(fake.projectEnvironments, ["tandem"]);
    assert.isTrue(secrets.has("cortex-connection"));

    const [created, failed] = fake.promotions;
    yield* fake.until(() => created?.status === "created" && failed?.status === "failed");
    assert.include(failed?.error ?? "", "other");
    assert.equal(created?.card_id, "cortex-p1");
    assert.equal(created?.card_status, "backlog");

    const card = (yield* board.list(projectId)).items.find((item) => item.id === "cortex-p1");
    assert.equal(card?.title, "Use Cortex for context");
    assert.equal(card?.notes, "Why cards carry notes\n\nCards pull whole notes at start.");
    assert.deepStrictEqual(card?.brainRefs, [
      {
        id: "note-1",
        title: "Use Cortex for context",
        type: "decision",
        projectKey: "tandem",
        tokenEstimate: 9,
      },
    ]);

    yield* board.upsert({
      projectId,
      itemId: ProjectBoardItemId.make("cortex-p1"),
      title: "Use Cortex for context",
      status: "inProgress",
    });
    yield* fake.until(() => created?.card_status === "inProgress");

    const cortex = yield* CortexConnector.CortexConnector;
    const after = yield* cortex.disconnect;
    assert.isFalse(after.configured);
    assert.isFalse(secrets.has("cortex-connection"));
  }).pipe(Effect.provide(makeLayer(fake, secrets)));
});

it.effect("refreshes an expired token once for concurrent requests and saves the new one", () => {
  const fake = makeFakeCortex();
  const secrets = new Map<string, Uint8Array>();
  return Effect.gen(function* () {
    yield* seedProject;
    const cortex = yield* CortexConnector.CortexConnector;
    yield* connect;
    yield* TestClock.adjust("1 hour");
    const results = yield* Effect.forEach(
      [1, 2, 3],
      () => cortex.search({ query: "context", projectId }),
      { concurrency: "unbounded" },
    );
    assert.equal(results[0]?.[0]?.projectKey, "tandem");
    assert.equal(fake.refreshCount, 1);
    assert.isFalse(fake.reusedRefresh);
    const stored = new TextDecoder().decode(secrets.get("cortex-connection"));
    assert.include(stored, '"refreshToken":"refresh-1"');
  }).pipe(Effect.provide(makeLayer(fake, secrets)));
});
