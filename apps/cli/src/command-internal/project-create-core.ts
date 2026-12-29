import { type V1CreateAProjectInput, operationDefinitions } from "@supabase/api/effect";
import { Effect } from "effect";

import { CommandPlatformApi } from "../auth/command-platform-api.service.ts";
import { CommandSettings } from "../config/command-settings.service.ts";
import type { V3ResultEncodeContext } from "./command-executor.ts";
import { requireHostedMutationConsent } from "./hosted-consent/hosted-consent.ts";
import type { HostedMutationConsent } from "./hosted-consent/hosted-consent.token.ts";
import { Output } from "../shared/output/output.service.ts";
import { encodeEnv, encodeSortedJson } from "./output.encoders.ts";
import {
  encodeStructToml,
  encodeStructYaml,
  shapeString,
  shapeStruct,
} from "./struct-output.encoders.ts";
import { markPlanGateLink, planGateFromResponse, sanitizeErrorBody } from "./http-errors.ts";
import {
  ProjectsCreateNetworkError,
  ProjectsCreateUnexpectedStatusError,
} from "../commands/projects/projects.errors.ts";
import {
  readProjectField,
  renderProjectCreateTable,
} from "../commands/projects/projects.format.ts";
import {
  promptDbPassword,
  promptOrgId,
  promptProjectName,
  promptProjectRegion,
} from "../commands/projects/projects.prompt.ts";
import { appendPathWithoutCredentials } from "./append-path-without-credentials.ts";

type CreateInput = typeof V1CreateAProjectInput.Type;

/** Struct spec driving `-o yaml|toml` key casing for `projects create`'s raw response. */
const PROJECT_RESPONSE_SHAPE = shapeStruct([
  ["created_at", shapeString],
  ["id", shapeString],
  ["name", shapeString],
  ["organization_id", shapeString],
  ["organization_slug", shapeString],
  ["ref", shapeString],
  ["region", shapeString],
  ["status", shapeString],
]);

export interface ProjectCreateInput {
  readonly name: string;
  readonly orgId: string;
  readonly dbPassword: string;
  readonly region: CreateInput["region"];
  readonly size: CreateInput["desired_instance_size"];
  readonly highAvailability: CreateInput["high_availability"];
  readonly releaseChannel: CreateInput["release_channel"];
  readonly postgresEngine: CreateInput["postgres_engine"];
  readonly templateUrl: string | undefined;
  /** Proof the caller already confirmed the create; without it the core asks before the POST. */
  readonly consent?: HostedMutationConsent;
}

/** Formats `key: value`, padding `key:` to width 20. */
function printKeyValue(key: string, value: string): string {
  return `${key}:${" ".repeat(Math.max(0, 20 - key.length))}${value}`;
}

/**
 * Prompts for missing fields and creates the project via `POST /v1/projects`.
 * Returns the API result, project URL and connection data. Callers own required-flag
 * validation, cache registration and result presentation.
 */
export const projectCreateCore = Effect.fn("ProjectCreate.run")(function* (
  input: ProjectCreateInput,
) {
  const output = yield* Output;
  const api = yield* CommandPlatformApi;
  const cliSettings = yield* CommandSettings;

  let name = input.name;
  let orgId = input.orgId;
  let region: CreateInput["region"] = input.region;
  let dbPassword = input.dbPassword;
  const size = input.size;
  const highAvailability = input.highAvailability;
  const releaseChannel = input.releaseChannel;
  const postgresEngine = input.postgresEngine;

  // Prompt for each empty value and echo the resolved value to stderr in text mode.
  if (name.length === 0) {
    name = yield* promptProjectName();
  } else if (output.format === "text") {
    yield* output.raw(printKeyValue("Creating project", name) + "\n", "stderr");
  }
  if (orgId.length === 0) {
    orgId = yield* promptOrgId();
    if (output.format === "text") {
      yield* output.raw(printKeyValue("Selected org-id", orgId) + "\n", "stderr");
    }
  }
  if (region === undefined) {
    const chosenRegion = yield* promptProjectRegion();
    region = chosenRegion;
    if (output.format === "text") {
      yield* output.raw(printKeyValue("Selected region", chosenRegion) + "\n", "stderr");
    }
  }
  if (dbPassword.length === 0) {
    dbPassword = yield* promptDbPassword();
  }

  const body: CreateInput = {
    name,
    organization_slug: orgId,
    db_pass: dbPassword,
    ...(region !== undefined ? { region } : {}),
    ...(size !== undefined ? { desired_instance_size: size } : {}),
    ...(highAvailability !== undefined ? { high_availability: highAvailability } : {}),
    ...(releaseChannel !== undefined ? { release_channel: releaseChannel } : {}),
    ...(postgresEngine !== undefined ? { postgres_engine: postgresEngine } : {}),
    ...(input.templateUrl !== undefined ? { template_url: input.templateUrl } : {}),
  };

  if (input.consent === undefined) {
    yield* requireHostedMutationConsent({
      action: `Create project "${name}" in organization ${orgId}`,
    });
  }

  const creating = output.format === "text" ? yield* output.task("Creating project...") : undefined;

  // `executeRaw` skips output decoding so the created project is emitted as the API returned it,
  // including fields the generated schema does not declare.
  const response = yield* api.executeRaw(operationDefinitions.v1CreateAProject, body).pipe(
    Effect.tapError(() => creating?.fail() ?? Effect.void),
    Effect.mapError(
      (cause) => new ProjectsCreateNetworkError({ message: `failed to create project: ${cause}` }),
    ),
  );

  if (response.status !== 201) {
    const rawBody = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const errorBody = sanitizeErrorBody(rawBody);
    yield* creating?.fail() ?? Effect.void;
    return yield* new ProjectsCreateUnexpectedStatusError({
      status: response.status,
      body: errorBody,
      message: `Unexpected error creating project: ${markPlanGateLink(errorBody, response.status, rawBody)}`,
      ...planGateFromResponse(response.status, rawBody),
    });
  }

  const created = yield* response.json.pipe(Effect.orElseSucceed((): unknown => ({})));
  yield* creating?.clear ?? Effect.void;

  const id = readProjectField(created, "id");
  const result = {
    ref: id,
    name: readProjectField(created, "name"),
    organizationId: readProjectField(created, "organization_id"),
    organizationSlug: readProjectField(created, "organization_slug"),
    dbPassword,
  };
  yield* Effect.annotateCurrentSpan("project.ref", id);

  const projectUrl = appendPathWithoutCredentials(cliSettings.dashboardUrl, `project/${id}`);
  return { ...result, created, projectUrl, projectHost: cliSettings.projectHost };
});

export function encodeProjectCreate(
  created: unknown,
  { format, outputFlag: outputFlagFormat }: V3ResultEncodeContext,
) {
  if (outputFlagFormat === "json") {
    return encodeSortedJson(created);
  }
  if (outputFlagFormat === "yaml") {
    return encodeStructYaml(created, PROJECT_RESPONSE_SHAPE);
  }
  if (outputFlagFormat === "toml") {
    return encodeStructToml(created, PROJECT_RESPONSE_SHAPE);
  }
  if (outputFlagFormat === "env") {
    return encodeEnv(created) + "\n";
  }

  return format === "text" ? renderProjectCreateTable(created) : undefined;
}
