import { artifactServiceKinds } from "@supabase/stack/internal/artifacts";
import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { Effect, Layer, Schema } from "effect";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../../command-internal/command-executor.ts";
import { renderUpdate, stackUpdate } from "./update.handler.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

const config = {
  services: Argument.String("service").pipe(
    Argument.withDescription(
      `Services to update; every service when omitted. One of: ${artifactServiceKinds().join(", ")}.`,
    ),
    Argument.variadic(),
  ),
} as const;

export type StackUpdateFlags = CliCommand.Command.Config.Infer<typeof config>;

export const stackUpdateDelivery = {
  config,
  handler: stackUpdate,
  output: Schema.Struct({
    lock: Schema.Struct({
      file: Schema.String,
      written: Schema.Boolean,
      added: Schema.Array(
        Schema.Struct({ service: Schema.String, to: Schema.String, reason: Schema.String }),
      ),
      changed: Schema.Array(
        Schema.Struct({
          service: Schema.String,
          from: Schema.String,
          to: Schema.String,
          reason: Schema.String,
        }),
      ),
      unchanged: Schema.Array(Schema.String),
      stale: Schema.Array(Schema.String),
    }),
    message: Schema.Literal(""),
  }),
  hooks: {
    onResultReady: (
      { hookData }: Effect.Success<ReturnType<typeof stackUpdate>>,
      { ux }: ResultReadyContext,
    ) => ux.writeStdout(() => renderUpdate(hookData)),
  },
};

export const stackUpdateCommand = Command.make("update", config).pipe(
  withSearchHints({
    intents: [
      "bump locked service versions to their newest release",
      "re-resolve the version of just auth or studio",
      "refresh supabase.lock without downloading",
    ],
    keywords: ["lockfile", "versions", "upgrade", "bump", "pins"],
  }),
  Command.withDescription(
    "Re-resolve the named local service versions (all when none are named) in supabase/supabase.lock, even when their entries are up to date: " +
      "a release specifier moves to its newest published revision, a bundled entry to this CLI's pin, and an exact revision stays. " +
      "A linked entry re-probes the linked project or branch, which needs a login, and observed or published versions are retried. " +
      "Nothing is downloaded; supabase start and supabase stack install fetch what the lock names.",
  ),
  Command.withShortDescription("Update locked local service versions"),
  Command.withExamples([
    {
      command: "supabase stack update",
      description: "Move every service to what its specifier now resolves to",
    },
    {
      command: "supabase stack update auth studio",
      description: "Update only auth and studio",
    },
  ]),
  withPermissions({
    operations: [
      {
        operationId: "v1-get-project",
        kind: "best-effort",
        context: "supabase/.link.json exists and a linked service is re-resolved",
      },
      {
        operationId: "v1-get-project-api-keys",
        kind: "best-effort",
        request: { query: { reveal: "true" } },
        context: "supabase/.link.json exists and a linked service is re-resolved",
      },
      {
        operationId: "v1-get-a-branch-config",
        kind: "best-effort",
        context: "the linked ref is a branch",
      },
    ],
  }),
  withManagedHandler({
    ...stackUpdateDelivery,
    runtime: { required: Layer.empty, completion: Layer.empty },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({
    group: "local-only",
    consent: "none",
    consentExemptReason: "updates only the local stack lock",
  }),
  withImpact("write"),
);
