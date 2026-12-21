import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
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
  Command.withHandler((flags) =>
    stackStop(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
);
