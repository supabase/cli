import { Layer } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { machineErrorContextLayer } from "../../../../shared/output/machine-error-context.layer.ts";
import { stdinLayer } from "../../../../shared/runtime/stdin.layer.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { stackDestroy } from "./destroy.handler.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

const config = {
  stack: Flag.String("stack").pipe(
    Flag.withDescription(
      "Destroy a stack by name, else by ID or unique ID prefix; repeat to select several. A full ID, such as a container's `com.supabase.stack` label, also selects the containers a deleted stack left behind. Defaults to SUPABASE_STACK, else the current project stack.",
    ),
    Flag.atLeast(0),
  ),
} as const;

export type StackDestroyFlags = CliCommand.Command.Config.Infer<typeof config>;

export const stackDestroyCommand = Command.make("destroy", config).pipe(
  withSearchHints({
    intents: [
      "delete a local stack and all of its data",
      "wipe a named stack including its storage uploads",
      "get rid of a stack I no longer need",
    ],
    keywords: ["delete", "remove", "wipe", "data"],
  }),
  Command.withDescription(
    "Permanently destroy a managed local stack and its owned data and Storage uploads.",
  ),
  Command.withShortDescription("Destroy a managed local stack"),
  Command.withExamples([
    {
      command: "supabase stack destroy --stack feature-a --yes",
      description: "Permanently destroy the feature-a stack",
    },
    {
      command: "supabase stack destroy --stack 019532ab --stack 019532cd --yes",
      description: "Permanently destroy multiple stacks by id or unique id prefix",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["stack"] }),
  Command.withHandler((flags) =>
    stackDestroy(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  // `stdinLayer` satisfies `promptYesNo`'s `Stdin` requirement. destroy either rejects a
  // non-TTY run up front or short-circuits the prompt via `--yes`, so the layer is here for
  // the effect's type requirements only. `machineErrorContextLayer` lists the stacks a
  // partly failed batch did destroy on the JSON/stream-json error envelope.
  Command.provide(Layer.mergeAll(stdinLayer, machineErrorContextLayer)),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("destructive"),
);
