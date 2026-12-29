import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer, Schema, type Effect } from "effect";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import {
  encodeFunctionsListJson,
  encodeFunctionsListToml,
  encodeFunctionsListYaml,
} from "./list.encoders.ts";
import { renderFunctionsTable } from "./list.format.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { functionsList } from "./list.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
} as const;

export type FunctionsListFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["functions", "list"]);

export const functionsListDelivery = {
  config,
  handler: functionsList,
  output: Schema.Struct({
    functions: Schema.Array(Schema.Unknown),
    message: Schema.Literal(""),
  }),
  hooks: {
    onV3ResultEncode: (
      {
        output: { functions },
        hookData: { isNil },
      }: Effect.Success<ReturnType<typeof functionsList>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "json") return encodeFunctionsListJson({ functions, isNil });
      if (outputFlag === "yaml") return encodeFunctionsListYaml(functions);
      if (outputFlag === "toml") return encodeFunctionsListToml({ functions, isNil });
      // -o pretty wins over an explicit machine --output-format.
      return outputFlag === "pretty" || format === "text"
        ? renderFunctionsTable(functions)
        : undefined;
    },
  },
};

export const functionsListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: [
      "see which edge functions are deployed",
      "show all functions in my project",
      "check deployed function versions",
    ],
    keywords: ["deployed"],
  }),
  withSidebar({ title: "List all functions" }),
  Command.withDescription("List all Functions in the linked Supabase project."),
  Command.withShortDescription("List all Functions in Supabase"),
  Command.withExamples([
    {
      command: "supabase functions list",
      description: "List all deployed functions in the linked project",
    },
    {
      command: "supabase functions list --remote=abcdefghijklmnopqrst",
      description: "List all deployed functions in a specific project",
    },
  ]),
  withPermissions(
    compose(
      { operations: [{ operationId: "v1-list-all-functions", kind: "required" }] },
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...functionsListDelivery,
    runtime: {
      required: runtime.required,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
