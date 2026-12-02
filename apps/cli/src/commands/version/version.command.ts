import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { GLOBAL_OUTPUT_FORMATS } from "../../command-internal/global-flags.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { version } from "./version.handler.ts";

const config = {};
export type VersionFlags = CliCommand.Command.Config.Infer<typeof config>;

export const versionHandler = (flags: VersionFlags) =>
  version(flags).pipe(
    withCommandTelemetry({
      flags,
      outputFormats: GLOBAL_OUTPUT_FORMATS,
    }),
    withJsonErrorHandling,
  );

export const versionCommand = Command.make("version", config).pipe(
  withSidebar({ category: "general" }),
  Command.withDescription("Show the Supabase CLI and bundled component versions."),
  Command.withShortDescription("Show CLI and bundled component versions"),
  Command.withExamples([
    {
      command: "supabase version",
      description: "Show CLI and bundled component versions",
    },
    {
      command: "supabase version --output-format json",
      description: "Show CLI and bundled component versions as JSON",
    },
  ]),
  withPermissions({ operations: [] }),
  Command.withHandler(versionHandler),
  Command.provide(commandRuntimeLayer(["version"])),
  withTargetPolicy({ group: "local-only", consent: "none" }),
);
