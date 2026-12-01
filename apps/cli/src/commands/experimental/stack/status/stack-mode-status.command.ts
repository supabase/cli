import { Command } from "effect/cli";

import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  compose,
  withCondition,
  withContext,
} from "../../../../command-internal/command-permissions/model.ts";
import { withOutputFlagRejected } from "../../../../command-internal/output-formats.ts";
import { branchTarget } from "../../../../command-internal/branch-target.ts";
import { lazyPlatformApiFactoryLayer } from "../../../../auth/lazy-platform-api-factory.layer.ts";
import { identityStitchLayer } from "../../../../command-internal/identity-stitch.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { commandRuntimeLayer } from "../../../../shared/runtime/command-runtime.layer.ts";
import { machineErrorContextLayer } from "../../../../shared/output/machine-error-context.layer.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { stackRuntimeLayer } from "../stack.command.ts";
import { stackStatusConfig } from "./status.command.ts";
import { stackModeStatus } from "./stack-mode-status.handler.ts";

export const stackModeStatusCommand = Command.make("status", stackStatusConfig).pipe(
  Command.withDescription(
    "Show the linked project and the state of the managed local Supabase stack.",
  ),
  Command.withShortDescription("Show the local Supabase stack status"),
  Command.withExamples([
    {
      command: "supabase status",
      description: "Show the current project stack",
    },
    {
      command: "supabase status --stack feature-a",
      description: "Show a named stack",
    },
    {
      command: "supabase status --env --output-format text > .env.local",
      description: "Export connection variables as dotenv",
    },
  ]),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["stack", "override-name"] },
      withCondition(
        withContext(
          branchTarget,
          "the linked project ref (SUPABASE_PROJECT_ID or supabase/.link.json) differs from its parent project, and an access token resolves",
        ),
        { flag: "env", is: false },
      ),
    ),
  ),
  Command.withHandler((flags) =>
    stackModeStatus(flags).pipe(
      withCommandTelemetry({ flags, config: stackStatusConfig }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(commandRuntimeLayer(["status"])),
  Command.provide(stackRuntimeLayer),
  Command.provide(lazyPlatformApiFactoryLayer),
  Command.provide(identityStitchLayer),
  Command.provide(machineErrorContextLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(stackStatusConfig),
  withOutputFlagRejected,
  withTargetPolicy({ group: "local-only", consent: "none" }),
);
