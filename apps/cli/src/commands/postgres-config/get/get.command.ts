import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { postgresConfigRead } from "../postgres-config.shared.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { postgresConfigDelivery } from "../postgres-config.shared.ts";
import { requiredExperimentalAccess } from "../../../command-internal/experimental-gate.ts";
import { RESOURCE_OUTPUT_FORMATS } from "../../../command-internal/output-formats.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { validateOutputFormat } from "../../../telemetry/command-telemetry.ts";
import { postgresConfigGet } from "./get.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type PostgresConfigGetFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["postgres-config", "get"]);
export const postgresConfigGetDelivery = {
  ...postgresConfigDelivery,
  config,
  handler: postgresConfigGet,
};
export const postgresConfigGetCommand = Command.make("get", config).pipe(
  withSearchHints({
    intents: [
      "see current custom postgres settings",
      "show postgres parameter overrides on my project",
    ],
    keywords: ["show settings", "gucs"],
  }),
  withSidebar({ title: "Retrieve the current Postgres config overrides" }),
  Command.withDescription("Get the current Postgres database config overrides."),
  Command.withShortDescription("Get Postgres database config"),
  withPermissions(
    compose(
      { operations: [] },
      postgresConfigRead,
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...postgresConfigGetDelivery,
    runtime: {
      required: runtime.required,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  requiredExperimentalAccess.enforce,
  Command.provideEffectDiscard(validateOutputFormat(RESOURCE_OUTPUT_FORMATS)),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
