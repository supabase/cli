import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { Effect, Layer, Schema } from "effect";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../../command-internal/command-executor.ts";
import { stackStop } from "./stop.handler.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import {
  withSearchHints,
  type SearchHintsInput,
} from "../../../../command-internal/search-hints.ts";

const config = {
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Stop every readable managed stack."),
    Flag.optional,
  ),
  stack: Flag.String("stack").pipe(
    Flag.withDescription(
      "Stop a stack by name, else by ID or unique ID prefix (defaults to SUPABASE_STACK, else the current project stack).",
    ),
    Flag.optional,
  ),
} as const;

export type StackStopFlags = CliCommand.Command.Config.Infer<typeof config>;

/** Shared with the top-level `stop` alias, which adds them to the hints both backends share. */
export const stackStopSearchHints = {
  intents: [
    "stop a named stack but keep its data",
    "shut down every local stack at once",
    "stop a stack by its name or ID prefix",
  ],
  keywords: ["halt", "shutdown", "preserve"],
} satisfies SearchHintsInput;

export const stackStopDelivery = {
  config,
  handler: stackStop,
  output: Schema.Union([
    Schema.Struct({ found: Schema.Literal(false), message: Schema.String }),
    Schema.Struct({
      stopped: Schema.Array(Schema.String),
      not_running: Schema.Array(Schema.String),
      message: Schema.String,
    }),
  ]),
  hooks: {
    onResultReady: (
      { output }: Effect.Success<ReturnType<typeof stackStop>>,
      { ux, success }: ResultReadyContext,
    ) =>
      Effect.gen(function* () {
        if ("found" in output) return yield* success(output.message);
        for (const id of output.stopped) yield* ux.writeStdoutLine(`Stack ${id} stopped.`);
        for (const id of output.not_running)
          yield* ux.writeStdoutLine(
            `Stack ${id} was not running; leftover resources were reclaimed.`,
          );
        if (output.stopped.length + output.not_running.length === 0)
          yield* ux.writeStdoutLine("No managed stacks found.");
      }),
  },
};

export const stackStopCommand = Command.make("stop", config).pipe(
  withSearchHints(stackStopSearchHints),
  Command.withDescription("Stop a managed local Supabase stack while preserving its data."),
  Command.withShortDescription("Stop a managed local stack"),
  Command.withExamples([
    {
      command: "supabase stack stop --stack feature-a",
      description: "Stop the existing feature-a stack",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["all", "stack"] }),
  withManagedHandler({
    ...stackStopDelivery,
    runtime: { required: Layer.empty, completion: Layer.empty },
  }),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
);
