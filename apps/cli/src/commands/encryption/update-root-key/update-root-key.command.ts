import { type Effect, Layer, Schema } from "effect";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { aqua } from "../../../command-internal/colors.ts";
import { stdinLayer } from "../../../shared/runtime/stdin.layer.ts";
import { ttyLayer } from "../../../shared/runtime/tty.layer.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { encryptionUpdateRootKey } from "./update-root-key.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type EncryptionUpdateRootKeyFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["encryption", "update-root-key"]);
export const encryptionUpdateRootKeyDelivery = {
  config,
  handler: encryptionUpdateRootKey,
  output: Schema.Struct({ root_key: Schema.String, message: Schema.Literal("") }),
  hooks: {
    onResultReady: (
      _result: Effect.Success<ReturnType<typeof encryptionUpdateRootKey>>,
      { ux }: ResultReadyContext,
    ) =>
      ux.writeStderrLine(`Finished ${aqua("supabase root-key update")}.`, {
        suppressInMachineMode: true,
      }),
  },
};

export const encryptionUpdateRootKeyCommand = Command.make("update-root-key", config).pipe(
  withSearchHints({
    intents: [
      "rotate the root encryption key",
      "set a new pgsodium root key",
      "replace the project's root encryption key",
    ],
    keywords: ["rotate key", "pgsodium"],
  }),
  Command.withDescription("Update root encryption key of a Supabase project"),
  Command.withShortDescription("Update the root encryption key"),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-update-pgsodium-config", kind: "required" }],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...encryptionUpdateRootKeyDelivery,
    runtime: {
      required: Layer.merge(runtime.required, stdinLayer.pipe(Layer.provide(ttyLayer))),
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("write"),
);
