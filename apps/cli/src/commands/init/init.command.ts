import { withSidebar } from "../../command-internal/command-sidebar.ts";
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
import { withImpact } from "../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";

const config = {
  interactive: Flag.Boolean("interactive").pipe(
    Flag.withDescription("Enables interactive mode to configure IDE settings."),
    Flag.withAlias("i"),
    Flag.withDefault(false),
  ),
  useOrioledb: Flag.Boolean("use-orioledb").pipe(
    Flag.withDescription("Use OrioleDB storage engine for Postgres."),
    Flag.withDefault(false),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Write a fresh supabase/config.jsonc, replacing an existing config.jsonc and removing any config.json or config.toml.",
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

export type InitFlags = CliCommand.Command.Config.Infer<typeof config>;

export const initCommand = Command.make("init", config).pipe(
  withSearchHints({
    intents: [
      "initialize my project folder for the first time",
      "create the supabase directory and its config file",
      "start over with a fresh config file",
    ],
    keywords: ["config.jsonc", "scaffold", "orioledb", "vscode", "intellij", "ide"],
  }),
  withSidebar({ category: "general" }),
  Command.withDescription("Initialize a local project."),
  Command.withShortDescription("Initialize a local project"),
  Command.withExamples([
    {
      command: "supabase init --use-orioledb",
      description: "Initialize a project using OrioleDB as the Postgres storage engine",
    },
  ]),
  withPermissions({
    operations: [],
    noApiEffectFlags: [
      "interactive",
      "use-orioledb",
      "force",
      "with-vscode-workspace",
      "with-vscode-settings",
      "with-intellij-settings",
    ],
  }),
  Command.withHandler((flags) =>
    init(flags).pipe(withCommandTelemetry({ flags, aliasConfig: config }), withJsonErrorHandling),
  ),
  // `stdinLayer` satisfies `promptYesNo`'s `Stdin` requirement (via the
  // shared `initProject` IDE prompts). The prompts are gated on a TTY stdin, so
  // init never actually reads a piped line at runtime — the layer is here for
  // the effect's type requirements only. `cliConfigProviderLayer` satisfies
  // experimental-stack env reads so ConfigProvider does not leak to the root.
  Command.provide(
    Layer.mergeAll(commandRuntimeLayer(["init"]), stdinLayer, cliConfigProviderLayer),
  ),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact({ default: "write", when: [{ flag: "force", impact: "destructive" }] }),
);
