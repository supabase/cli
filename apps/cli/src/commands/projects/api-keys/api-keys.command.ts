import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { projectApiKeys } from "../../../command-internal/get-api-keys.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { isMachineResourceFormat } from "../../../shared/output/resource-format.ts";
import { machineErrorContextLayer } from "../../../shared/output/machine-error-context.layer.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { Effect, Layer, Schema } from "effect";
import { V1GetProjectApiKeysOutput } from "@supabase/api/effect";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { apiKeysToEnv } from "../../../command-internal/api-keys.format.ts";
import {
  encodeEnv,
  encodeSortedJson,
  encodeToml,
} from "../../../command-internal/output.encoders.ts";
import {
  encodeStructYaml,
  shapeAny,
  shapeMap,
  shapeNullable,
  shapeSlice,
  shapeString,
  shapeStruct,
  shapeTime,
} from "../../../command-internal/struct-output.encoders.ts";
import { renderProjectApiKeysTable } from "../projects.format.ts";
import { projectsApiKeys } from "./api-keys.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";

const config = {
  ...projectTargetFlags(),
  reveal: Flag.Boolean("reveal").pipe(
    Flag.withDescription("Reveal the secret API keys in full (e.g. sb_secret_...)."),
    Flag.withDefault(false),
  ),
};
export type ProjectsApiKeysFlags = CliCommand.Command.Config.Infer<typeof config>;

const keysShape = shapeSlice(
  shapeStruct([
    ["api_key", shapeNullable(shapeString)],
    ["description", shapeNullable(shapeString)],
    ["hash", shapeNullable(shapeString)],
    ["id", shapeNullable(shapeString)],
    ["inserted_at", shapeNullable(shapeTime)],
    ["name", shapeString],
    ["prefix", shapeNullable(shapeString)],
    ["secret_jwt_template", shapeNullable(shapeMap(shapeAny))],
    ["type", shapeNullable(shapeString)],
    ["updated_at", shapeNullable(shapeTime)],
  ]),
);

export const apiKeysDelivery = {
  config,
  handler: projectsApiKeys,
  output: Schema.Struct({ keys: V1GetProjectApiKeysOutput, message: Schema.Literal("") }),
  hooks: {
    onV3ResultEncode: (
      { output: { keys } }: Effect.Success<ReturnType<typeof projectsApiKeys>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "toml") return encodeToml(apiKeysToEnv(keys)) + "\n";
      if (outputFlag === "env") return encodeEnv(apiKeysToEnv(keys)) + "\n";
      if (outputFlag === "json") return encodeSortedJson(keys);
      if (outputFlag === "yaml") return encodeStructYaml(keys, keysShape);
      return format === "text" ? renderProjectApiKeysTable(keys) : undefined;
    },
  },
};

const runtime = managementApiRuntime(["projects", "api-keys"]);

export const projectsApiKeysCommand = Command.make("api-keys", config).pipe(
  withSidebar({ title: "Show API keys for a project" }),
  Command.withDescription("List all API keys for a Supabase project."),
  Command.withShortDescription("List API keys"),
  Command.withExamples([
    {
      command: "supabase projects api-keys --remote=abcdefghijklmnopqrst",
      description: "List all API keys for a project",
    },
    {
      command: "supabase projects api-keys --reveal --output json",
      description: "List API keys with the secret keys revealed in full",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v1-get-project-api-keys",
            kind: "required",
            when: [{ flag: "reveal", is: true }],
            request: { query: { reveal: "true" } },
          },
        ],
      },
      withCondition(projectApiKeys, { flag: "reveal", is: false }),
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedHandler({
    ...apiKeysDelivery,
    runtime: {
      // Raw -o formats historically omitted the target from failures; plain machine output includes it.
      required: Layer.unwrap(
        Effect.map(OutputFlag, (flag) =>
          isMachineResourceFormat(flag)
            ? Layer.merge(runtime.required, machineErrorContextLayer)
            : runtime.required,
        ),
      ),
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  withTargetPolicy({ group: "hosted", consent: "none" }),
);
