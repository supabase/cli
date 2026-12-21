import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { storageGatewayRuntimeLayer } from "../../../command-internal/storage-runtime.layer.ts";
import { STORAGE_PERMISSIONS, storageTargetFlags } from "../storage.flags.ts";
import { storageLs } from "./ls.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  path: Argument.String("path").pipe(
    Argument.withDescription("Storage path to list (e.g. ss:///bucket/docs)."),
    Argument.optional,
  ),
  recursive: Flag.Boolean("recursive").pipe(
    Flag.withAlias("r"),
    Flag.withDescription("Recursively list a directory."),
    Flag.withDefault(false),
  ),
  ...storageTargetFlags,
} as const;

export type StorageLsFlags = CliCommand.Command.Config.Infer<typeof config>;

export const storageLsCommand = Command.make("ls", config).pipe(
  withSearchHints({
    intents: [
      "list files in a storage bucket",
      "browse buckets and folders",
      "see what is stored in a bucket",
    ],
    keywords: ["list files", "dir", "bucket"],
  }),
  Command.withDescription("List objects by path prefix."),
  Command.withShortDescription("List objects by path prefix"),
  Command.withExamples([
    {
      command: "supabase storage ls ss:///bucket/docs",
      description: "List objects at a storage path",
    },
  ]),
  withPermissions(STORAGE_PERMISSIONS),
  Command.withHandler((flags) =>
    storageLs(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  requiredExperimentalAccess.enforce,
  Command.provide(storageGatewayRuntimeLayer(["storage", "ls"])),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "none", consentExemptReason: "read-only" }),
  withImpact("read"),
);
