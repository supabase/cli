import { V1CreateAProjectInput } from "@supabase/api/effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  compose,
  withCondition,
  withContext,
} from "../../../command-internal/command-permissions/model.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { organizationPicker } from "../../../command-internal/organization-picker.ts";
import { Effect, Layer, Schema } from "effect";
import {
  withManagedHandler,
  type ResultReadyContext,
  type V3ResultEncodeContext,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { encodeProjectCreate } from "../../../command-internal/project-create-core.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { RecordTelemetryValue } from "../../../telemetry/command-telemetry.ts";
import { projectsCreate } from "./create.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const AWS_REGIONS = [
  "ap-east-1",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-south-1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ca-central-1",
  "eu-central-1",
  "eu-central-2",
  "eu-north-1",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "sa-east-1",
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
] as const;

// Read from the generated schema so these choices track the `release_channel`/`postgres_engine`
// fields on regen.
const RELEASE_CHANNELS = V1CreateAProjectInput.fields.release_channel.schema.literals;
const POSTGRES_ENGINES = V1CreateAProjectInput.fields.postgres_engine.schema.literals;

const INSTANCE_SIZES = [
  "large",
  "medium",
  "micro",
  "12xlarge",
  "16xlarge",
  "24xlarge",
  "24xlarge_high_memory",
  "24xlarge_optimized_cpu",
  "24xlarge_optimized_memory",
  "2xlarge",
  "48xlarge",
  "48xlarge_high_memory",
  "48xlarge_optimized_cpu",
  "48xlarge_optimized_memory",
  "4xlarge",
  "8xlarge",
  "small",
  "xlarge",
] as const;

const config = {
  name: Argument.String("name").pipe(
    Argument.withDescription("Name of the project to create."),
    Argument.optional,
  ),
  orgId: Flag.String("org-id").pipe(
    Flag.withDescription("Organization ID to create the project in."),
    Flag.annotate(RecordTelemetryValue, true),
    Flag.optional,
  ),
  dbPassword: Flag.String("db-password").pipe(
    Flag.withDescription("Database password of the project."),
    Flag.optional,
  ),
  region: Flag.Literals("region", AWS_REGIONS).pipe(
    Flag.withDescription("Select a region close to you for the best performance."),
    Flag.optional,
  ),
  size: Flag.Literals("size", INSTANCE_SIZES).pipe(
    Flag.withDescription("Select a desired instance size for your project."),
    Flag.optional,
  ),
  highAvailability: Flag.Boolean("high-availability").pipe(
    Flag.withDescription("Enable high availability for the project."),
    Flag.optional,
  ),
  // Hidden and `--experimental`-gated: the upstream OpenAPI spec marks these fields deprecated
  // even though the API accepts them, restored via `packages/api/scripts/openapi-overrides.json`.
  releaseChannel: Flag.Literals("release-channel", RELEASE_CHANNELS).pipe(
    Flag.withDescription("Select a release channel for the project."),
    Flag.optional,
    Flag.withHidden,
  ),
  postgresEngine: Flag.Literals("postgres-engine", POSTGRES_ENGINES).pipe(
    Flag.withDescription("Select the Postgres engine for the project."),
    Flag.optional,
    Flag.withHidden,
  ),
  interactive: Flag.Boolean("interactive").pipe(
    Flag.withDescription("Enables interactive mode."),
    Flag.withAlias("i"),
    Flag.optional,
    Flag.withHidden,
  ),
  plan: Flag.String("plan").pipe(
    Flag.withDescription("Select a plan that suits your needs."),
    Flag.optional,
    Flag.withHidden,
  ),
};
// `--interactive` is read as `interactive ?? true`: absent and `true` can prompt, `false` cannot;
// an optional boolean can't be tested with `is`, so the present entry names the value in its context.
const interactivePicker = withContext(
  organizationPicker,
  "an interactive terminal (stdin TTY and text output)",
);

export type ProjectsCreateFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["projects", "create"]);
type ProjectResult = Effect.Success<ReturnType<typeof projectsCreate>>;
export const projectsCreateDelivery = {
  config,
  handler: projectsCreate,
  output: Schema.Record(Schema.String, Schema.Unknown),
  hooks: {
    onResultReady: ({ hookData }: ProjectResult, { ux }: ResultReadyContext) =>
      ux
        .writeStderrLine(`Created a new project at ${hookData.projectUrl}`)
        .pipe(Effect.andThen(hookData.nextSteps)),
    onV3ResultEncode: ({ hookData }: ProjectResult, context: V3ResultEncodeContext) =>
      encodeProjectCreate(hookData.created, context),
  },
};

export const projectsCreateCommand = Command.make("create", config).pipe(
  withSearchHints({
    intents: [
      "spin up a new hosted project",
      "create a new database project in a region",
      "provision a project from the terminal",
    ],
    keywords: ["new project", "provision", "region"],
  }),
  Command.withDescription("Create a project on Supabase."),
  Command.withShortDescription("Create a project"),
  Command.withExamples([
    {
      command:
        "supabase projects create my-project --org-id cool-green-pqdr0qc --db-password ******** --region us-east-1",
      description: "Create a new project",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [{ operationId: "v1-create-a-project", kind: "required" }],
        noApiEffectFlags: [
          "db-password",
          "region",
          "size",
          "high-availability",
          "release-channel",
          "postgres-engine",
          "plan",
        ],
      },
      withCondition(interactivePicker, { flag: "interactive", present: false }),
      withCondition(withContext(interactivePicker, "--interactive is true, not false"), {
        flag: "interactive",
        present: true,
      }),
      linkedProjectCache,
    ),
  ),
  withManagedHandler({
    ...projectsCreateDelivery,
    runtime: {
      ...runtime,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  withTargetPolicy({ group: "account", consent: "yes" }),
  withImpact("write"),
);
