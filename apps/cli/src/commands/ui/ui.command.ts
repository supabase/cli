import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { LOOKS } from "../../shared/output/look.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { ui } from "./ui.handler.ts";

const config = {
  look: Argument.Literals("look", LOOKS).pipe(
    Argument.withDescription("Look to save: current, or next for the v4 layout."),
    Argument.optional,
  ),
};
export type UiFlags = CliCommand.Command.Config.Infer<typeof config>;

// Unlisted until v4 so the command list in `--help` stays as it is today.
export const uiCommand = Command.make("ui", config).pipe(
  Command.withDescription(
    "Show or save the terminal look. `next` is the v4 layout; `--ui` or SUPABASE_UI override it for one run.",
  ),
  Command.withShortDescription("Show or save the terminal look"),
  withPermissions({ operations: [] }),
  Command.withHandler((flags) =>
    ui(flags).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(commandRuntimeLayer(["ui"])),
  withTargetPolicy({ group: "local-only", consent: "none" }),
);
