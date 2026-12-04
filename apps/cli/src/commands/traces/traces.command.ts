import { Effect, Layer } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../command-internal/command-permissions/model.ts";
import { FlagDocumentation } from "../../command-internal/flag-documentation.ts";
import { requiredExperimentalAccess } from "../../command-internal/experimental-gate.ts";
import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { branchResolution } from "../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { projectRefPicker } from "../../config/project-ref.layer.ts";
import { GLOBAL_OUTPUT_FORMATS } from "../../command-internal/global-flags.ts";
import { identityStitchLayer } from "../../command-internal/identity-stitch.ts";
import { lazyManagementApiRuntimeLayer } from "../../command-internal/management-api-runtime.layer.ts";
import { linkedProjectCache } from "../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { tracesGet } from "./traces.handler.ts";

const config = {
  traceId: Flag.String("trace-id").pipe(
    Flag.withDescription(
      "The ID of the trace to look up, as 32 lowercase hexadecimal characters (W3C Trace " +
        "Context format). Trace search is unavailable.",
    ),
    Flag.annotate(FlagDocumentation, { required: true }),
    Flag.optional,
  ),
  ...projectTargetFlags(),
} as const;

export type TracesFlags = CliCommand.Command.Config.Infer<typeof config>;

export const tracesCommand = Command.make("traces", config).pipe(
  Command.withDescription(
    "Look up a trace by ID and print its spans. This command is experimental and in closed " +
      "alpha. Its output might change.",
  ),
  Command.withShortDescription("Look up a trace and print its spans (experimental)"),
  Command.withExamples([
    {
      command: "supabase traces --experimental --trace-id 4bf92f3577b34da6a3ce929d0e0e4736",
      description: "Look up a trace by ID and print its spans",
    },
  ]),
  withPermissions(
    // `--trace-id` only selects which trace the one operation looks up; it never changes which
    // operation runs, so it's a noApiEffectFlags entry rather than a `when` condition.
    compose(
      {
        operations: [{ operationId: "v2-get-trace", kind: "required" }],
        noApiEffectFlags: ["trace-id"],
      },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      yield* requiredExperimentalAccess.check;
      return yield* tracesGet(flags).pipe(
        withCommandTelemetry({ flags, outputFormats: GLOBAL_OUTPUT_FORMATS }),
        Effect.provide(
          lazyManagementApiRuntimeLayer(["traces"]).pipe(Layer.provide(identityStitchLayer)),
        ),
      );
    }).pipe(withJsonErrorHandling),
  ),
  requiredExperimentalAccess.annotate,
  withSidebar({ category: "logs", title: "Look up a trace and print its spans" }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
);
