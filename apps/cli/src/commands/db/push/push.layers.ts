import { Context, Effect, Layer, type Scope } from "effect";

import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { dbConfigLayer } from "../../../command-internal/db-config.layer.ts";
import { dbConnectionLayer } from "../../../command-internal/db-connection.sql-pg.layer.ts";
import { debugLoggerLayer } from "../../../command-internal/debug-logger.layer.ts";
import { identityStitchLayer } from "../../../command-internal/identity-stitch.ts";
import { lazyManagementApiServices } from "../../../command-internal/management-api-runtime.layer.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";

class PushCompletionScope extends Context.Service<PushCompletionScope, Scope.Scope>()(
  "supabase/db/push/CompletionScope",
) {}

// Acquire settings under the executor so it records profile failures. The registered
// project drains after required cleanup, so its cache must live through completion.
const projectServices = Layer.effectContext(
  PushCompletionScope.use((scope) =>
    Layer.buildWithScope(
      commandProjectLayer.pipe(Layer.provideMerge(lazyManagementApiServices)),
      scope,
    ),
  ),
);

export const dbPushRuntime = {
  required: dbConfigLayer.pipe(
    Layer.provide(debugLoggerLayer),
    Layer.provideMerge(dbConnectionLayer),
    Layer.provideMerge(projectServices),
  ),
  completion: Layer.mergeAll(
    Layer.effect(PushCompletionScope, Effect.scope),
    identityStitchLayer,
    telemetryStateLayer,
    commandRuntimeLayer(["db", "push"]),
  ),
};
