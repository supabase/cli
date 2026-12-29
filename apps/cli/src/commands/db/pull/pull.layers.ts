import { Context, Effect, Layer } from "effect";

import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { identityStitchLayer } from "../../../command-internal/identity-stitch.ts";
import { lazyManagementApiServices } from "../../../command-internal/management-api-runtime.layer.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import {
  migraRuntimeLayer,
  pgDeltaCommandRuntimeLayer,
  pgDeltaDbConfigServices,
} from "../../../command-internal/pgdelta-engine-runtime.layer.ts";
import type { DbPullFlags } from "./pull.command.ts";
import { resolveRemovedExperimental } from "./pull.handler.ts";

export class PullPreflight extends Context.Service<
  PullPreflight,
  ReturnType<typeof resolveRemovedExperimental>
>()("supabase/db/pull/Preflight") {}

// Only read .env after checking --use-pg-delta. Reuse that snapshot in the handler.
export const pullPreflightLayer = (flags: DbPullFlags) =>
  Layer.effect(PullPreflight, Effect.cached(resolveRemovedExperimental(flags)));

export const dbPullRuntime = {
  completion: Layer.mergeAll(
    commandRuntimeLayer(["db", "pull"]),
    telemetryStateLayer,
    identityStitchLayer,
  ),
  required: Layer.mergeAll(
    pgDeltaDbConfigServices,
    pgDeltaCommandRuntimeLayer,
    migraRuntimeLayer,
    lazyManagementApiServices,
  ),
};
