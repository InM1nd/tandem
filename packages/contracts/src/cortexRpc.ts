/**
 * Cortex connector RPCs. Cortex is a self-hosted notes service; this server signs in to it,
 * turns its promotions into board cards, and lets cards carry Cortex notes into their turn.
 * No method returns a token, refresh token, anon key, or password.
 */
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CORTEX_WS_METHODS = {
  status: "cortex.status",
  configure: "cortex.configure",
  disconnect: "cortex.disconnect",
  search: "cortex.search",
} as const;

export class CortexServiceError extends Schema.TaggedError<CortexServiceError>()(
  "CortexServiceError",
  { message: Schema.String },
) {}

export const CortexStatus = Schema.Struct({
  configured: Schema.Boolean,
  connected: Schema.Boolean,
  url: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  syncedProjectCount: Schema.Number,
  lastSyncAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type CortexStatus = typeof CortexStatus.Type;

export const CortexConfigureInput = Schema.Struct({
  url: TrimmedNonEmptyString,
  anonKey: TrimmedNonEmptyString,
  email: TrimmedNonEmptyString,
  password: Schema.String.check(Schema.isNonEmpty()),
});
export type CortexConfigureInput = typeof CortexConfigureInput.Type;

export const CortexSearchInput = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(2000)),
  /** A Cortex project key or alias; wins over `projectId`. */
  projectKey: Schema.optional(Schema.NullOr(Schema.String)),
  /** Scopes the search to the Cortex project matching this project's repository. */
  projectId: Schema.optional(ProjectId),
  includeAllProjects: Schema.optional(Schema.Boolean),
  limit: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type CortexSearchInput = typeof CortexSearchInput.Type;

export const CortexNoteSummary = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  type: Schema.String,
  projectKey: Schema.NullOr(Schema.String),
  stale: Schema.Boolean,
  tokenEstimate: Schema.Number,
});
export type CortexNoteSummary = typeof CortexNoteSummary.Type;

const cortexError = Schema.Union([CortexServiceError, EnvironmentAuthorizationError]);

export const CortexRpcGroup = RpcGroup.make(
  Rpc.make(CORTEX_WS_METHODS.status, {
    payload: Schema.Struct({}),
    success: CortexStatus,
    error: cortexError,
  }),
  Rpc.make(CORTEX_WS_METHODS.configure, {
    payload: CortexConfigureInput,
    success: CortexStatus,
    error: cortexError,
  }),
  Rpc.make(CORTEX_WS_METHODS.disconnect, {
    payload: Schema.Struct({}),
    success: CortexStatus,
    error: cortexError,
  }),
  Rpc.make(CORTEX_WS_METHODS.search, {
    payload: CortexSearchInput,
    success: Schema.Array(CortexNoteSummary),
    error: cortexError,
  }),
);

/** Spread into `CLIENT_GUARDED_RPC_SCOPES` so the UI can gate these with `permissionAtom`. */
export const CORTEX_CLIENT_GUARDED_RPC_SCOPES = {
  // Configure stores a credential and disconnect deletes it, like other integrations.
  [CORTEX_WS_METHODS.configure]: AuthSettingsWriteScope,
  [CORTEX_WS_METHODS.disconnect]: AuthSettingsWriteScope,
} as const;

export const CORTEX_RPC_REQUIRED_SCOPES = {
  ...CORTEX_CLIENT_GUARDED_RPC_SCOPES,
  [CORTEX_WS_METHODS.status]: AuthOrchestrationReadScope,
  [CORTEX_WS_METHODS.search]: AuthOrchestrationReadScope,
} as const;
