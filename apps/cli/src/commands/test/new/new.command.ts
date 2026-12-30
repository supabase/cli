import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { FlagDocumentation } from "../../../command-internal/flag-documentation.ts";
import { Layer, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { commandSettingsLayer } from "../../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../../command-internal/debug-logger.layer.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { bold } from "../../../command-internal/colors.ts";
import { testNew } from "./new.handler.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const TEMPLATE_VALUES = ["pgtap"] as const;

const config = {
  name: Argument.String("name").pipe(Argument.withDescription("Name of the test file to create.")),
  template: Flag.Literals("template", TEMPLATE_VALUES).pipe(
    Flag.withAlias("t"),
    Flag.withDescription("Template framework to generate."),
    Flag.annotate(FlagDocumentation, { defaultValue: "pgtap" }),
    Flag.optional,
  ),
} as const;

export type TestNewFlags = CliCommand.Command.Config.Infer<typeof config>;

// `test new` writes a local file and makes no Management API calls, so it avoids
// `managementApiRuntimeLayer`. `commandSettingsLayer` (providing `workdir`) is
// exposed at the top level too, since `Layer.provide` doesn't share to merge siblings.
const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));

const testNewRuntimeLayer = Layer.mergeAll(
  cliSettings,
  telemetryStateLayer,
  commandRuntimeLayer(["test", "new"]),
);

const TestNewResult = Schema.Struct({
  path: Schema.String,
  template: Schema.Literals(TEMPLATE_VALUES),
  message: Schema.Literal(""),
});

export const testNewDelivery = {
  config,
  output: TestNewResult,
  handler: testNew,
  hooks: {
    onResultReady: (
      { output }: { output: typeof TestNewResult.Type },
      { ux }: ResultReadyContext,
    ) => ux.writeStdoutLine(() => `Created new ${output.template} test at ${bold(output.path)}.`),
  },
};

export const testNewCommand = Command.make("new", config).pipe(
  withSearchHints({
    intents: [
      "scaffold a new database test file",
      "write a new pgTAP test",
      "create a test for my sql",
    ],
    keywords: ["pgtap", "test file"],
  }),
  withSidebar({ title: "Create a new test" }),
  Command.withDescription("Create a new test file."),
  Command.withShortDescription("Create a new test file"),
  withPermissions({ operations: [], noApiEffectFlags: ["template"] }),
  withManagedHandler({
    ...testNewDelivery,
    runtime: { required: Layer.empty, completion: testNewRuntimeLayer },
  }),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
);
