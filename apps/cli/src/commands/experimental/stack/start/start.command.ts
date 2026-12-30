import { Effect, Layer, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../../command-internal/command-executor.ts";
import { machineErrorContextLayer } from "../../../../shared/output/machine-error-context.layer.ts";
import { StackEndpoints } from "../stack-results.ts";
import { stringSliceFlag } from "../../../../command-internal/string-slice-flag.ts";
import { stdinLayer } from "../../../../shared/runtime/stdin.layer.ts";
import { frozenFlag } from "../stack.flags.ts";
import { stackStart } from "./start.handler.ts";
import { STACK_START_EXCLUDABLE_CAPABILITIES } from "./start.options.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../../command-internal/command-impact.ts";
import { stackSelectorFlagsLayer } from "../../../../command-internal/stack-target.ts";
import {
  withFlagSearchHints,
  withSearchHints,
  type SearchHintsInput,
} from "../../../../command-internal/search-hints.ts";

const excludeFlag = stringSliceFlag(
  "exclude",
  `Capabilities to leave disabled. [${STACK_START_EXCLUDABLE_CAPABILITIES.join(", ")}]`,
  { alias: "x" },
);

const config = {
  exclude: excludeFlag,
  stack: Flag.String("stack").pipe(
    Flag.withDescription(
      "Open the stack with this name, else by ID or unique ID prefix; a new stack takes this name (defaults to SUPABASE_STACK, else the current project stack).",
    ),
    Flag.optional,
  ),
  runtime: Flag.Literals("runtime", ["auto", "docker", "podman", "native"] as const).pipe(
    Flag.withDescription(
      "Runtime to use for a new stack. auto selects Docker, then Podman, then native, based on what is available.",
    ),
    Flag.withDefault("auto" as const),
  ),
  preparation: Flag.Literals("preparation", ["background", "on-demand"] as const).pipe(
    Flag.withDescription("Artifact preparation policy."),
    Flag.withDefault("background" as const),
  ),
  frozen: frozenFlag,
  eager: Flag.Boolean("eager").pipe(
    withFlagSearchHints({
      intents: [
        "start every service now instead of on first request",
        "keep services from stopping when idle",
      ],
      keywords: ["lazy", "idle", "warm", "wake"],
    }),
    Flag.withDescription(
      "Activate all enabled capabilities before returning and disable automatic idle stops.",
    ),
    Flag.withDefault(false),
  ),
} as const;

export type StackStartFlags = CliCommand.Command.Config.Infer<typeof config>;

/** Shared with the top-level `start` alias, which adds them to the general local-development hints. */
export const stackStartSearchHints = {
  intents: [
    "create a named local stack for this project",
    "choose Docker, Podman or native to run local services",
    "start a separate stack per branch or worktree",
  ],
  keywords: ["create", "resume", "runtime", "podman", "native", "named"],
} satisfies SearchHintsInput;

type StackStartResult = Effect.Success<ReturnType<typeof stackStart>>;
export const stackStartDelivery = {
  config,
  handler: stackStart,
  output: Schema.Struct({
    id: Schema.String,
    runtime: Schema.String,
    endpoints: StackEndpoints,
    lazy_services: Schema.Array(Schema.String),
    env: Schema.Record(Schema.String, Schema.String),
    endpoint_changes: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          endpoint: Schema.String,
          keys: Schema.Array(Schema.String),
          from: Schema.Finite,
          to: Schema.Finite,
        }),
      ),
    ),
    message: Schema.String,
  }),
  hooks: {
    onResultReady: ({ output, text }: StackStartResult, { ux, success }: ResultReadyContext) =>
      Effect.gen(function* () {
        if (output.message.length > 0) yield* success(output.message);
        yield* ux.writeStdout(text);
      }),
  },
};

export const stackStartCommand = Command.make("start", config).pipe(
  withSearchHints(stackStartSearchHints),
  Command.withDescription(
    "Create or resume a managed local Supabase stack using the project config file when present. " +
      "Without a config file, default settings are used and no file is created. " +
      "For a new stack, auto selects Docker when its engine is reachable, then Podman, then native on supported platforms; the choice is persisted for that stack. " +
      "Explicit runtime choices are honored. Values support explicit env(NAME) references and automatic SUPABASE_* overrides.",
  ),
  Command.withShortDescription("Start a managed local stack"),
  Command.withExamples([
    {
      command: "supabase stack start",
      description: "Start the current project stack",
    },
    {
      command: "supabase stack start --stack feature-a --runtime docker",
      description: "Start a named Docker stack",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: ["exclude", "stack", "runtime", "preparation", "frozen", "eager"],
  }),
  withManagedHandler({
    ...stackStartDelivery,
    runtime: { required: Layer.empty, completion: Layer.empty },
  }),
  // `stackStart`'s bucket-seeding path satisfies `promptYesNo`'s `Stdin` requirement here even
  // though it always passes `yes: true`/`interactive: false` and never reaches the prompt.
  // `machineErrorContextLayer` carries the structured incompatible-change payload onto the
  // JSON/stream-json error envelope.
  Command.provide(Layer.mergeAll(stdinLayer, machineErrorContextLayer)),
  Command.provide((flags) => stackSelectorFlagsLayer(flags)),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
);
