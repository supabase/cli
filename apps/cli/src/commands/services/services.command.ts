import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withContext } from "../../command-internal/command-permissions/model.ts";
import {
  linkedServiceVersions,
  renderServicesTable,
} from "../../shared/services/services.shared.ts";
import { linkedProjectCache } from "../../telemetry/linked-project-cache.layer.ts";
import { withCliConfigFlags } from "../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { Effect, Layer, Schema } from "effect";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { encodeSortedJson } from "../../command-internal/output.encoders.ts";
import {
  encodeStructYaml,
  encodeStructToml,
  shapeSlice,
  shapeString,
  shapeStruct,
  shapeTomlListWrapper,
} from "../../command-internal/struct-output.encoders.ts";
import type * as CliCommand from "effect/cli/Command";
import { services } from "./services.handler.ts";
import { servicesRuntimeLayer } from "./services.layers.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";

const config = {};
export type ServicesFlags = CliCommand.Command.Config.Infer<typeof config>;

// Legacy encoders preserve this field order and emit remote even when empty.
const IMAGE_VERSION_SHAPE = shapeStruct([
  ["name", shapeString],
  ["local", shapeString],
  ["remote", shapeString],
]);
const SERVICES_LIST_SHAPE = shapeSlice(IMAGE_VERSION_SHAPE);
const SERVICES_TOML_WRAPPER_SHAPE = shapeTomlListWrapper("services", IMAGE_VERSION_SHAPE);

export const servicesDelivery = {
  config,
  handler: services,
  output: Schema.Struct({
    services: Schema.Array(
      Schema.Struct({ name: Schema.String, local: Schema.String, remote: Schema.String }),
    ),
    message: Schema.Literal(""),
  }),
  hooks: {
    onV3ResultEncode: (
      { output: { services: rows } }: Effect.Success<ReturnType<typeof services>>,
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      if (outputFlag === "json") return encodeSortedJson(rows);
      if (outputFlag === "yaml") return encodeStructYaml(rows, SERVICES_LIST_SHAPE);
      if (outputFlag === "toml")
        return encodeStructToml({ services: rows }, SERVICES_TOML_WRAPPER_SHAPE);
      return format === "text" ? renderServicesTable(rows) : undefined;
    },
  },
};

export const servicesCommand = Command.make("services", config).pipe(
  withSearchHints({
    intents: [
      "see which versions of postgres, auth and other services I run",
      "compare local and remote service versions",
      "check image versions of the stack",
    ],
    keywords: ["versions", "images", "version"],
  }),
  withSidebar({ category: "services" }),
  Command.withDescription("Show versions of all Supabase services."),
  Command.withShortDescription("Show versions of all Supabase services"),
  withPermissions(
    compose(
      withContext(
        linkedServiceVersions,
        "a 20-letter linked project ref (SUPABASE_PROJECT_ID, else supabase/.temp/project-ref) and an access token",
      ),
      withContext(
        linkedProjectCache,
        "a linked project ref (SUPABASE_PROJECT_ID, else supabase/.temp/project-ref; not format-checked)",
      ),
    ),
  ),
  withManagedHandler({
    ...servicesDelivery,
    runtime: {
      required: Layer.empty,
      completion: commandProjectLayer.pipe(Layer.provideMerge(servicesRuntimeLayer)),
    },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
