import { Layer, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withImpact } from "../../../../command-internal/command-impact.ts";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../../command-internal/command-permissions/model.ts";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../../../command-internal/command-executor.ts";
import { sanitizeInlineName } from "../../../../command-internal/http-errors.ts";
import { managementApiRuntime } from "../../../../command-internal/management-api-runtime.layer.ts";
import { withOutputFlagPolicy } from "../../../../command-internal/output-flag-policy.ts";
import { unsupportedOutputFlagMessage } from "../../../../command-internal/output-formats.ts";
import { EnvSetOutputFlagUnsupportedError } from "../env.errors.ts";
import { parentScopedProjectRef } from "../../../../command-internal/target/parent-scoped-project-ref.ts";
import { projectTargetFlags } from "../../../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { projectRefPicker } from "../../../../config/project-ref.layer.ts";
import { stdinLayer } from "../../../../shared/runtime/stdin.layer.ts";
import { ttyLayer } from "../../../../shared/runtime/tty.layer.ts";
import { linkedProjectCache } from "../../../../telemetry/linked-project-cache.layer.ts";
import { envSet, resolveEnvSetProject } from "./set.handler.ts";
import { withSearchHints } from "../../../../command-internal/search-hints.ts";

const ENVIRONMENT_NAMES = ["production", "development"] as const;

const config = {
  ...projectTargetFlags({ parent: true }),
  name: Argument.String("NAME").pipe(
    Argument.withDescription(
      "Name of the secret or variable. Letters, digits and underscores; it cannot start with a digit or `SUPABASE_`.",
    ),
  ),
  value: Argument.String("VALUE").pipe(
    Argument.withDescription(
      "Value of a variable set with `--visible`. Secrets never take a value argument: you are prompted for it, or it is read from stdin.",
    ),
    Argument.optional,
  ),
  environment: Flag.Literals("environment", ENVIRONMENT_NAMES).pipe(
    Flag.withDescription(
      "Environment to write to. The default branch uses `production`; every other branch uses `development`.",
    ),
  ),
  visible: Flag.Boolean("visible").pipe(
    Flag.withDescription(
      "Store a readable variable instead of a secret. Secrets are write-only and cannot be read back.",
    ),
    Flag.withDefault(false),
  ),
} as const;

export type EnvSetFlags = CliCommand.Command.Config.Infer<typeof config>;

const envSetRuntime = () => {
  const runtime = managementApiRuntime(["env", "set"]);
  return {
    required: Layer.merge(runtime.required, stdinLayer.pipe(Layer.provide(ttyLayer))),
    completion: runtime.completion,
  };
};

export const envSetDeclaration = {
  config,
  output: Schema.Struct({
    project_ref: Schema.String,
    environment: Schema.Literals(ENVIRONMENT_NAMES),
    name: Schema.String,
    kind: Schema.Literals(["secret", "variable"]),
    // Last, so the encoded result keeps the key order of the pre-migration output.
    message: Schema.Literal("Finished supabase env set."),
  }),
  resolveProject: resolveEnvSetProject,
  handler: envSet,
  hooks: {
    onResultReady: (
      { output }: { output: { kind: string; name: string; environment: string } },
      { ux }: ResultReadyContext,
    ) =>
      ux.writeStdoutLine(
        () =>
          `Set ${output.kind} ${sanitizeInlineName(output.name)} on the ${output.environment} environment. Branches that use it receive the value on their next deploy.`,
      ),
  },
};

export const envSetCommand = Command.make("set", config).pipe(
  withSearchHints({
    intents: [
      "set a secret for my production environment",
      "add an environment variable that preview branches pick up",
      "store a readable variable instead of a write-only secret",
    ],
    keywords: ["env var", "branching", "staging"],
  }),
  Command.withDescription(
    "Set a secret or variable on an environment of the linked project. Values are stored as write-only secrets unless `--visible` is passed. Branches that use the environment receive the value on their next deploy.",
  ),
  Command.withShortDescription("Set a secret or variable on an environment"),
  Command.withExamples([
    {
      command: "supabase env set STRIPE_SECRET_KEY --environment development",
      description: "Set a secret, entering its value at a hidden prompt",
    },
    {
      command:
        'printf %s "$STRIPE_SECRET_KEY" | supabase env set STRIPE_SECRET_KEY --environment production --yes',
      description: "Set a secret from stdin in a script or CI",
    },
    {
      command:
        "supabase env set SITE_URL https://preview.example.com --environment development --visible",
      description: "Set a readable variable",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [
          {
            operationId: "v2-set-environment-secret",
            kind: "required",
            when: [{ flag: "visible", is: false }],
          },
          {
            operationId: "v2-set-environment-variable",
            kind: "required",
            when: [{ flag: "visible", is: true }],
          },
        ],
        noApiEffectFlags: ["environment"],
      },
      parentScopedProjectRef,
      projectRefPicker,
      linkedProjectCache,
    ),
  ),
  withManagedHandler({ ...envSetDeclaration, runtime: envSetRuntime() }),
  withOutputFlagPolicy({
    unsupported: () =>
      new EnvSetOutputFlagUnsupportedError({ message: unsupportedOutputFlagMessage("env set") }),
  }),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact("destructive"),
);
