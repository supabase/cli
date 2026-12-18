import { Argument, Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { V1CreateAnOrganizationOutput } from "@supabase/api/effect";
import { Schema } from "effect";
import {
  withManagedHandler,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { encodeEnv, encodeSortedJson } from "../../../command-internal/output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
} from "../../../command-internal/struct-output.encoders.ts";
import { ORGANIZATION_RESPONSE_SHAPE } from "../orgs.response-shape.ts";
import { renderOrgsListTable } from "../orgs.format.ts";
import { orgsCreate } from "./create.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  name: Argument.String("name").pipe(
    Argument.withDescription("Display name for the new organization."),
  ),
};
export type OrgsCreateFlags = CliCommand.Command.Config.Infer<typeof config>;

export const orgsCreateDelivery = {
  config,
  handler: orgsCreate,
  output: Schema.Struct({
    ...V1CreateAnOrganizationOutput.fields,
    message: Schema.Literal("Created organization"),
  }),
  hooks: {
    onV3ResultEncode: (
      { hookData: org }: { hookData: typeof V1CreateAnOrganizationOutput.Type },
      { format, outputFlag }: V3ResultEncodeContext,
    ) => {
      const prefix = `Created organization: ${org.id}\n`;
      switch (outputFlag) {
        case "json":
          return prefix + encodeSortedJson(org);
        case "yaml":
          return prefix + encodeStructYaml(org, ORGANIZATION_RESPONSE_SHAPE);
        case "toml":
          return prefix + encodeStructToml(org, ORGANIZATION_RESPONSE_SHAPE);
        case "env":
          return prefix + encodeEnv(org) + "\n";
        default:
          return format === "text" ? prefix + renderOrgsListTable([org]) : undefined;
      }
    },
  },
};

export const orgsCreateCommand = Command.make("create", config).pipe(
  withSearchHints({
    intents: ["create a new organization for my team", "set up a new org to hold projects"],
    keywords: ["new org"],
  }),
  Command.withDescription("Create an organization for the logged-in user."),
  Command.withShortDescription("Create an organization"),
  withPermissions({ operations: [{ operationId: "v1-create-an-organization", kind: "required" }] }),
  withManagedHandler({ ...orgsCreateDelivery, runtime: managementApiRuntime(["orgs", "create"]) }),
  withTargetPolicy({ group: "account", consent: "yes" }),
  withImpact("write"),
);
