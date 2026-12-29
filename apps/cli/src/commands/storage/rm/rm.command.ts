import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { stdinLayer } from "../../../shared/runtime/stdin.layer.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { storageGatewayRuntime } from "../../../command-internal/storage-runtime.layer.ts";
import { STORAGE_PERMISSIONS, storageTargetFlags } from "../storage.flags.ts";
import { storageRm } from "./rm.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  files: Argument.String("file").pipe(
    Argument.withDescription("File paths to remove."),
    Argument.variadic(),
  ),
  recursive: Flag.Boolean("recursive").pipe(
    Flag.withAlias("r"),
    Flag.withDescription("Recursively remove a directory."),
    Flag.withDefault(false),
  ),
  ...storageTargetFlags,
} as const;

export const storageRmCommand = Command.make("rm", config).pipe(
  withSearchHints({
    intents: ["delete files from a storage bucket", "remove a folder of storage objects"],
    keywords: ["delete file"],
  }),
  withSidebar({ title: "Delete objects from Storage" }),
  Command.withDescription("Remove objects by file path."),
  Command.withShortDescription("Remove objects by file path"),
  Command.withExamples([
    {
      command: "supabase storage rm -r ss:///bucket/docs",
      description: "Recursively remove a directory from storage",
    },
    {
      command: "supabase storage rm ss:///bucket/docs/example.md ss:///bucket/readme.md",
      description: "Remove multiple files from storage",
    },
  ]),
  withPermissions(STORAGE_PERMISSIONS),
  withManagedHandler({
    config,
    output: Schema.Struct({
      deleted: Schema.Array(Schema.String),
      buckets_deleted: Schema.Array(Schema.String),
      message: Schema.Literal(""),
    }),
    handler: (flags: Command.Command.Config.Infer<typeof config>) => storageRm(flags),
    runtime: storageGatewayRuntime(["storage", "rm"]),
  }),
  requiredExperimentalAccess.enforce,
  Command.provide(stdinLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact("destructive"),
);
