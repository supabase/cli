import { Layer } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../shared/output/json-error-handling.ts";
import { cliConfigProviderLayer } from "../../shared/config/cli-config-provider.layer.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { stdinLayer } from "../../shared/runtime/stdin.layer.ts";
import { withCommandTelemetry } from "../../telemetry/command-telemetry.ts";
import { init } from "./init.handler.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";

const interactive = Flag.Boolean("interactive").pipe(
  Flag.withDescription("Enables interactive mode to configure IDE settings."),
  Flag.withAlias("i"),
  Flag.withDefault(false),
);

const fileFlags = {
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Write a fresh supabase/config.toml, replacing an existing config.toml and removing any config.json or config.jsonc.",
    ),
    Flag.withDefault(false),
  ),
  withVscodeWorkspace: Flag.Boolean("with-vscode-workspace").pipe(
    Flag.withDescription("Generate VS Code workspace."),
    Flag.withHidden,
    Flag.withDefault(false),
  ),
  withVscodeSettings: Flag.Boolean("with-vscode-settings").pipe(
    Flag.withDescription("Generate VS Code settings for Deno."),
    Flag.withHidden,
    Flag.withDefault(false),
  ),
  withIntellijSettings: Flag.Boolean("with-intellij-settings").pipe(
    Flag.withDescription("Generate IntelliJ IDEA settings for Deno."),
    Flag.withHidden,
    Flag.withDefault(false),
  ),
} as const;

const sparkConfig = { interactive, ...fileFlags } as const;

const config = {
  interactive,
  useOrioledb: Flag.Boolean("use-orioledb").pipe(
    Flag.withDescription("Use OrioleDB storage engine for Postgres."),
    Flag.withDefault(false),
  ),
  ...fileFlags,
} as const;

export type InitFlags = CliCommand.Command.Config.Infer<typeof config>;

const noApiEffectFlags = [
  "interactive",
  "force",
  "with-vscode-workspace",
  "with-vscode-settings",
  "with-intellij-settings",
];

/** `init` with `config`; `sparkOptIn` reads from the parsed flags whether it writes the Spark opt-in. */
const initWith = <const Config extends CliCommand.Command.Config>(
  config: Config,
  extraFlags: ReadonlyArray<string>,
  toInit: (flags: CliCommand.Command.Config.Infer<Config>) => {
    readonly flags: InitFlags;
    readonly sparkOptIn: boolean;
  },
) =>
  Command.make("init", config).pipe(
    Command.withDescription("Initialize a local project."),
    Command.withShortDescription("Initialize a local project"),
    withPermissions({ operations: [], noApiEffectFlags: [...noApiEffectFlags, ...extraFlags] }),
    Command.withHandler((parsed) => {
      const { flags, sparkOptIn } = toInit(parsed);
      return init(flags, sparkOptIn).pipe(withCommandTelemetry({ flags }), withJsonErrorHandling);
    }),
    // `stdinLayer` satisfies `promptYesNo`'s `Stdin` requirement (via the
    // shared `initProject` IDE prompts). The prompts are gated on a TTY stdin, so
    // init never actually reads a piped line at runtime — the layer is here for
    // the effect's type requirements only. `cliConfigProviderLayer` satisfies
    // experimental-stack env reads so ConfigProvider does not leak to the root.
    Command.provide(
      Layer.mergeAll(commandRuntimeLayer(["init"]), stdinLayer, cliConfigProviderLayer),
    ),
    withTargetPolicy({ group: "local-only", consent: "none" }),
  );

export const initCommand = initWith(config, ["use-orioledb"], (flags) => ({
  flags,
  sparkOptIn: false,
}));

/**
 * The `init` of a Spark project's tree: it always writes the Spark opt-in. It takes `--engine spark`
 * so the `inplace` surface's form of `init` also runs on a project that is already on Spark.
 */
export const sparkInitCommand = initWith(
  {
    ...sparkConfig,
    engine: Flag.Literals("engine", ["spark"]).pipe(
      Flag.withDescription("Database engine of the new project."),
      Flag.withHidden,
      Flag.withDefault("spark"),
    ),
  },
  ["engine"],
  ({ engine, ...flags }) => ({
    flags: { ...flags, useOrioledb: false },
    sparkOptIn: engine === "spark",
  }),
);

/** `init` that writes the Spark opt-in with `--engine spark`. */
export const initWithEngineCommand = initWith(
  {
    ...config,
    engine: Flag.Literals("engine", ["postgres", "spark"]).pipe(
      Flag.withDescription("Database engine of the new project."),
      Flag.withDefault("postgres"),
    ),
  },
  ["use-orioledb", "engine"],
  ({ engine, ...flags }) => ({ flags, sparkOptIn: engine === "spark" }),
);

/** `init` that writes the Spark opt-in with `--spark`. */
export const initWithSparkFlagCommand = initWith(
  {
    ...config,
    spark: Flag.Boolean("spark").pipe(
      Flag.withDescription("Create a Spark project."),
      Flag.withDefault(false),
    ),
  },
  ["use-orioledb", "spark"],
  ({ spark, ...flags }) => ({ flags, sparkOptIn: spark }),
);
