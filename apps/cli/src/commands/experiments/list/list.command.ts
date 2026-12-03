import { Command } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { experimentsRuntimeLayer } from "../experiments.layer.ts";
import { experimentsList } from "./list.handler.ts";

export const experimentsListCommand = Command.make("list", {}).pipe(
  Command.withDescription(
    "List experiments and whether each is enabled for this project. The source column names the environment variable, the project config, or the default that decided it.",
  ),
  Command.withShortDescription("List experiments"),
  withPermissions({ operations: [] }),
  Command.withHandler((flags) =>
    experimentsList().pipe(withCommandTelemetry({ flags }), withJsonErrorHandling),
  ),
  Command.provide(experimentsRuntimeLayer(["experiments", "list"])),
  withTargetPolicy({ group: "local-only", consent: "none" }),
);
