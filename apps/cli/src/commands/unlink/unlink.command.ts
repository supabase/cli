import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Layer, Schema } from "effect";
import { Command } from "effect/cli";

import { commandCredentialsLayer } from "../../auth/command-credentials.layer.ts";
import { commandSettingsLayer } from "../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { telemetryStateLayer } from "../../telemetry/telemetry-state.layer.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../command-internal/command-executor.ts";
import { unlink } from "./unlink.handler.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";

// `unlink` makes no Management API calls, so it avoids `managementApiRuntimeLayer`,
// which eagerly resolves an access token and would fail for a token-less `unlink`.
// `commandSettingsLayer` is exposed at the top level too, since `Layer.provide`
// doesn't share to merge siblings.
const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));
const credentials = commandCredentialsLayer.pipe(
  Layer.provide(cliSettings),
  Layer.provide(debugLoggerLayer),
);

const unlinkRuntimeLayer = Layer.mergeAll(
  credentials,
  cliSettings,
  telemetryStateLayer,
  commandRuntimeLayer(["unlink"]),
);

export const unlinkExecution = {
  config: {},
  output: Schema.Struct({ project_ref: Schema.NullOr(Schema.String), message: Schema.String }),
  handler: unlink,
  hooks: {
    onResultReady: (_: unknown, { ux }: ResultReadyContext) =>
      ux.writeStdoutLine("Finished supabase unlink."),
  },
};

export const unlinkCommand = Command.make("unlink").pipe(
  withSearchHints({
    intents: [
      "disconnect this folder from the hosted project",
      "stop pointing the CLI at a remote project",
      "detach from a linked project",
    ],
    keywords: ["disconnect", "detach", "forget project"],
  }),
  withSidebar({ category: "general" }),
  Command.withDescription("Unlink a Supabase project."),
  Command.withShortDescription("Unlink a Supabase project"),
  withPermissions({ operations: [] }),
  withManagedHandler({
    ...unlinkExecution,
    runtime: { required: Layer.empty, completion: unlinkRuntimeLayer },
  }),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
);
