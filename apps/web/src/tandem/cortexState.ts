import { CORTEX_WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const cortexStatus = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "cortex:status",
  tag: CORTEX_WS_METHODS.status,
  staleTimeMs: 30_000,
});

/** Read only while the card editor's note picker is open. */
export const cortexSearch = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "cortex:search",
  tag: CORTEX_WS_METHODS.search,
  staleTimeMs: 30_000,
  idleTtlMs: 60_000,
});

export const cortexConfigure = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cortex:configure",
  tag: CORTEX_WS_METHODS.configure,
});

export const cortexDisconnect = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cortex:disconnect",
  tag: CORTEX_WS_METHODS.disconnect,
});
