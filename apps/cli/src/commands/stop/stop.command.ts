import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Layer, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../command-internal/command-executor.ts";
import { commandSettingsLayer } from "../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { telemetryStateLayer } from "../../telemetry/telemetry-state.layer.ts";
import { aqua } from "../../command-internal/colors.ts";
import { stop } from "./stop.handler.ts";
import { withCliConfigFlags } from "../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import {
  mergeSearchHints,
  withSearchHints,
  type SearchHintsInput,
} from "../../command-internal/search-hints.ts";

const config = {
  projectId: Flag.String("project-id").pipe(
    Flag.withDescription("Local project ID to stop."),
    Flag.optional,
  ),
  // Hidden for backward compatibility: `--backup=false` is equivalent to `--no-backup`.
  backup: Flag.Boolean("backup").pipe(
    Flag.withDescription("Backs up the current database before stopping."),
    Flag.withDefault(true),
    Flag.withHidden,
  ),
  noBackup: Flag.Boolean("no-backup").pipe(
    Flag.withDescription("Deletes all data volumes after stopping."),
    Flag.withDefault(false),
  ),
  // `Option<boolean>` so presence means "explicitly set": `--project-id`/`--all` are mutually
  // exclusive whenever both were explicitly set, regardless of `--all`'s value. A plain
  // `Flag.Boolean` couldn't distinguish `--project-id x --all=false` from `--project-id x` alone.
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Stop all local Supabase instances from all projects across the machine."),
    Flag.optional,
  ),
} as const;

export type StopFlags = CliCommand.Command.Config.Infer<typeof config>;

// `stop` talks directly to Docker and needs no Management API access, so it provides only
// the services the handler and instrumentation consume, not `managementApiRuntimeLayer`.
// `ChildProcessSpawner` comes from `NodeServices` in the root runtime instead.
const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));

const stopRuntimeLayer = Layer.mergeAll(
  cliSettings,
  telemetryStateLayer,
  commandRuntimeLayer(["stop"]),
);

/** What both backends' `stop` share; the stack backend's top-level alias adds these to its own hints. */
export const stopSharedSearchHints = {
  intents: ["shut down the local stack", "turn off local development containers"],
  keywords: ["shutdown", "kill"],
} satisfies SearchHintsInput;

export const stopDelivery = {
  config,
  handler: stop,
  output: Schema.Struct({
    project_id_filter: Schema.String,
    backup: Schema.Boolean,
    message: Schema.String,
  }),
  hooks: {
    onResultReady: (_result: unknown, { ux }: ResultReadyContext) =>
      ux.writeStdoutLine(
        () => `Stopped ${aqua("supabase", process.stdout)} local development setup.`,
      ),
  },
};

export const stopCommand = Command.make("stop", config).pipe(
  withSearchHints(
    mergeSearchHints(stopSharedSearchHints, {
      intents: ["tear down local services and optionally wipe data"],
      keywords: ["docker"],
    }),
  ),
  withSidebar({ category: "general" }),
  Command.withDescription("Stop all local Supabase containers."),
  Command.withShortDescription("Stop all local Supabase containers"),
  Command.withExamples([
    {
      command: "supabase stop --all",
      description: "Stop all local Supabase projects on this machine",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: ["project-id", "backup", "no-backup", "all"],
  }),
  withManagedHandler({
    ...stopDelivery,
    runtime: { required: Layer.empty, completion: stopRuntimeLayer },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact({ default: "write", when: [{ flag: "no-backup", impact: "destructive" }] }),
);
