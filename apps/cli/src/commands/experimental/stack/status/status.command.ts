import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { stringSliceFlag } from "../../../../command-internal/string-slice-flag.ts";
import { Effect, Layer } from "effect";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../../command-internal/command-executor.ts";
import { StackStatusResult } from "../stack-results.ts";
import { stackStatus } from "./status.handler.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

export const stackStatusConfig = {
  stack: Flag.String("stack").pipe(
    Flag.withDescription(
      "Inspect a stack by name, else by ID or unique ID prefix (defaults to SUPABASE_STACK, else the current project stack).",
    ),
    Flag.optional,
  ),
  env: Flag.Boolean("env").pipe(
    Flag.withDescription("Export connection URLs and credentials as environment variables."),
    Flag.withDefault(false),
  ),
  overrideName: stringSliceFlag(
    "override-name",
    "Rename an exported variable: API_URL=NEXT_PUBLIC_SUPABASE_URL (requires --env).",
  ),
} as const;

export type StackStatusFlags = CliCommand.Command.Config.Infer<typeof stackStatusConfig>;

export const stackStatusDelivery = {
  config: stackStatusConfig,
  handler: stackStatus,
  output: StackStatusResult,
  hooks: {
    onResultReady: (
      { text }: Effect.Success<ReturnType<typeof stackStatus>>,
      { ux }: ResultReadyContext,
    ) => (text === undefined ? Effect.void : ux.writeStdout(text)),
  },
};

export const stackStatusCommand = Command.make("status", stackStatusConfig).pipe(
  withSearchHints({
    intents: [
      "check whether a named stack is ready",
      "export local URLs and keys to a .env file",
      "see if a stack drifted from its config",
    ],
    keywords: ["readiness", "drift", "endpoints", "dotenv", "env", "keys"],
  }),
  Command.withDescription("Show the state of a managed local Supabase stack."),
  Command.withShortDescription("Show stack status"),
  Command.withExamples([
    {
      command: "supabase stack status",
      description: "Show the current project stack",
    },
    {
      command: "supabase stack status --stack feature-a",
      description: "Show a named stack",
    },
    {
      command: "supabase stack status --env --output-format text > .env.local",
      description: "Export connection variables as dotenv",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: ["stack", "env", "override-name"],
  }),
  withManagedHandler({
    ...stackStatusDelivery,
    runtime: { required: Layer.empty, completion: Layer.empty },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(stackStatusConfig),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
