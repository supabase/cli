import { type Effect, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { encryptionGetRootKey } from "./get-root-key.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  reveal: Flag.Boolean("reveal").pipe(
    Flag.withDescription("Reveal the root encryption key in full."),
    Flag.withDefault(false),
  ),
} as const;

export type EncryptionGetRootKeyFlags = CliCommand.Command.Config.Infer<typeof config>;

export const encryptionGetRootKeyDelivery = {
  config,
  resolveProject: (flags: EncryptionGetRootKeyFlags) => resolveProjectTarget(flags),
  handler: encryptionGetRootKey,
  output: Schema.Struct({ root_key: Schema.String, message: Schema.Literal("") }),
  hooks: {
    onResultReady: (
      result: Effect.Success<ReturnType<typeof encryptionGetRootKey>>,
      { ux }: ResultReadyContext,
    ) => ux.writeStdoutLine(result.output.root_key),
  },
};

export const encryptionGetRootKeyCommand = Command.make("get-root-key", config).pipe(
  withSearchHints({
    intents: [
      "show the root key used for encrypted data",
      "export the pgsodium key to back it up",
      "look up the project's root encryption key",
    ],
    keywords: ["pgsodium"],
  }),
  Command.withDescription("Get the root encryption key of a Supabase project"),
  Command.withShortDescription("Get root encryption key"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-get-pgsodium-config", kind: "required" }],
        noApiEffectFlags: ["reveal"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...encryptionGetRootKeyDelivery,
    runtime: managementApiRuntime(["encryption", "get-root-key"]),
  }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
