import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { Effect, Layer, Schema } from "effect";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../../command-internal/command-executor.ts";
import { frozenFlag } from "../stack.flags.ts";
import { renderInstall, stackInstall } from "./install.handler.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

const config = {
  runtime: Flag.Literals("runtime", ["auto", "docker", "podman", "native"] as const).pipe(
    Flag.withDescription(
      "Runtime to download artifacts for. auto selects Docker, then Podman, then native, based on what is available. native downloads archives; docker and podman pull images.",
    ),
    Flag.withDefault("auto" as const),
  ),
  frozen: frozenFlag,
} as const;

export type StackInstallFlags = CliCommand.Command.Config.Infer<typeof config>;

export const stackInstallDelivery = {
  config,
  handler: stackInstall,
  output: Schema.Struct({
    runtime: Schema.Literals(["native", "docker", "podman"]),
    lock: Schema.NullOr(
      Schema.Struct({
        file: Schema.String,
        written: Schema.Boolean,
        added: Schema.Array(Schema.Struct({ service: Schema.String, to: Schema.String })),
        changed: Schema.Array(
          Schema.Struct({ service: Schema.String, from: Schema.String, to: Schema.String }),
        ),
        unchanged: Schema.Array(Schema.String),
      }),
    ),
    artifacts: Schema.Array(
      Schema.Struct({
        service: Schema.String,
        release: Schema.String,
        outcome: Schema.Literals(["downloaded", "cached"]),
      }),
    ),
    downloaded: Schema.Int,
    cached: Schema.Int,
    message: Schema.Literal(""),
  }),
  hooks: {
    onResultReady: (
      { output }: Effect.Success<ReturnType<typeof stackInstall>>,
      { ux }: ResultReadyContext,
    ) => ux.writeStdout(() => renderInstall(output)),
  },
};

export const stackInstallCommand = Command.make("install", config).pipe(
  withSearchHints({
    intents: [
      "download local service images or archives ahead of time",
      "resolve the lock file without starting anything",
      "fail CI when supabase.lock is stale",
    ],
    keywords: ["download", "pull", "prefetch", "lockfile", "artifacts", "frozen"],
  }),
  Command.withDescription(
    "Resolve the local service versions in supabase/supabase.lock and download everything the lock pins for the chosen runtime, without creating or starting a stack. " +
      "A missing or out-of-date lock is resolved and written; --frozen (or CI with an existing lock) fails instead.",
  ),
  Command.withShortDescription("Resolve and download local stack artifacts"),
  Command.withExamples([
    {
      command: "supabase stack install",
      description: "Resolve the lock and download artifacts for the available runtime",
    },
    {
      command: "supabase stack install --frozen --runtime native",
      description: "Download the locked native archives, failing if the lock is stale",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["runtime", "frozen"] }),
  withManagedHandler({
    ...stackInstallDelivery,
    runtime: { required: Layer.empty, completion: Layer.empty },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
);
