import { Effect, type Exit, Layer } from "effect";
import { Command } from "effect/cli";
import { backupsCommand } from "../commands/backups/backups.command.ts";
import { bootstrapCommand } from "../commands/bootstrap/bootstrap.command.ts";
import { branchesCommand } from "../commands/branches/branches.command.ts";
import { completionCommand } from "../commands/completion/completion.command.ts";
import { configCommand } from "../commands/config/config.command.ts";
import { dbCommand } from "../commands/db/db.command.ts";
import { domainsCommand } from "../commands/domains/domains.command.ts";
import { encryptionCommand } from "../commands/encryption/encryption.command.ts";
import {
  stackDestroyCommand,
  stackRuntimeLayer,
  stackStartRuntimeLayer,
  stackCommand,
} from "../commands/experimental/stack/stack.command.ts";
import { stackStartCommand } from "../commands/experimental/stack/start/start.command.ts";
import { stackStopCommand } from "../commands/experimental/stack/stop/stop.command.ts";
import { stackStatusCommand } from "../commands/experimental/stack/status/status.command.ts";
import type { StackBackend } from "../command-internal/stack-backend.ts";
import { isFunctionsServePath, stackBackendLayer } from "../command-internal/stack-backend.ts";
import type { ExperimentalFeatureFlagError } from "../shared/config/experimental-feature.ts";
import {
  type ProjectStateMode,
  projectStateModeLayer,
} from "../shared/config/project-state-mode.ts";
import { computeCommand } from "../commands/experimental/compute/compute.command.ts";
import { sparkCommands } from "../commands/experimental/spark/spark.command.ts";
import { feedbackCommand } from "../commands/feedback/feedback.command.ts";
import { functionsCommand } from "../commands/functions/functions.command.ts";
import { genCommand } from "../commands/gen/gen.command.ts";
import {
  initCommand,
  initWithEngineCommand,
  initWithSparkFlagCommand,
  sparkInitCommand,
} from "../commands/init/init.command.ts";
import { inspectCommand } from "../commands/inspect/inspect.command.ts";
import { issueCommand } from "../commands/issue/issue.command.ts";
import { linkCommand } from "../commands/link/link.command.ts";
import { loginCommand } from "../commands/login/login.command.ts";
import { logoutCommand } from "../commands/logout/logout.command.ts";
import { migrationCommand } from "../commands/migration/migration.command.ts";
import { migrationNewCommand } from "../commands/migration/new/new.command.ts";
import { networkBansCommand } from "../commands/network-bans/network-bans.command.ts";
import { networkRestrictionsCommand } from "../commands/network-restrictions/network-restrictions.command.ts";
import { notebooksCommand } from "../commands/notebooks/notebooks.command.ts";
import { orgsCommand } from "../commands/orgs/orgs.command.ts";
import { postgresConfigCommand } from "../commands/postgres-config/postgres-config.command.ts";
import { projectsCommand } from "../commands/projects/projects.command.ts";
import { pullCommand } from "../commands/pull/pull.command.ts";
import { secretsCommand } from "../commands/secrets/secrets.command.ts";
import { seedCommand } from "../commands/seed/seed.command.ts";
import { servicesCommand } from "../commands/services/services.command.ts";
import { snippetsCommand } from "../commands/snippets/snippets.command.ts";
import { sslEnforcementCommand } from "../commands/ssl-enforcement/ssl-enforcement.command.ts";
import { ssoCommand } from "../commands/sso/sso.command.ts";
import { startCommand } from "../commands/start/start.command.ts";
import { statusCommand } from "../commands/status/status.command.ts";
import { stopCommand } from "../commands/stop/stop.command.ts";
import { storageCommand } from "../commands/storage/storage.command.ts";
import { testCommand } from "../commands/test/test.command.ts";
import { telemetryCommand } from "../commands/telemetry/telemetry.command.ts";
import { unlinkCommand } from "../commands/unlink/unlink.command.ts";
import { vanitySubdomainsCommand } from "../commands/vanity-subdomains/vanity-subdomains.command.ts";
import { whoamiCommand } from "../commands/whoami/whoami.command.ts";
import { CLI_VERSION, cliBuildChannel } from "../shared/cli/version.ts";
import { commandTargetLayer } from "../shared/output/command-target.layer.ts";
import { machineErrorContextLayer } from "../shared/output/machine-error-context.layer.ts";
import { outputLayerFor } from "../shared/output/output.layer.ts";
import { isMachineResourceFormat } from "../shared/output/resource-format.ts";
import { quietProgressTextOutputLayer } from "../output/quiet-progress-text-output.layer.ts";
import { AiTool } from "../shared/telemetry/ai-tool.service.ts";
import { aiToolLayer } from "../shared/telemetry/ai-tool.layer.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { commandRuntimeLayer } from "../shared/runtime/command-runtime.layer.ts";
import { extractCommandPath, type CliRootCommand } from "../shared/cli/run.ts";
import { isBuiltInTextRequest, resolveAgentOutputFormat } from "../shared/cli/agent-output.ts";
import type { OutputFormat } from "../shared/output/types.ts";
import { sparkProjectLayer } from "../shared/spark-surface/command-name.ts";
import { commandSet } from "../shared/spark-surface/spark-commands.ts";
import type { CommandRef, ProjectInfo, SurfaceCommand } from "../shared/spark-surface/strategy.ts";
import { surfaceStrategy } from "../shared/spark-surface/surface-strategy.ts";
import { groupWith, mapTree } from "../shared/spark-surface/tree.ts";
import {
  ROOT_GLOBAL_FLAGS,
  AgentFlag,
  OutputFlag,
  OutputFormatFlag,
} from "../command-internal/global-flags.ts";

// The stack backend's `start`/`status`/`stop` are the same commands as `stack
// start`/`stack status`/`stack stop`, aliased to the top level — their help text
// is rewritten below so `--help` refers to `supabase start` etc., not `stack start`.
export const stackStartAliasCommand = stackStartCommand.pipe(
  Command.provide(commandRuntimeLayer(["start"])),
  Command.provide(stackRuntimeLayer),
  Command.provide(stackStartRuntimeLayer),
  Command.withShortDescription("Start the local Supabase stack"),
  Command.withExamples([
    {
      command: "supabase start",
      description: "Start the current project stack",
    },
    {
      command: "supabase start --stack feature-a --runtime docker",
      description: "Start a named Docker stack",
    },
  ]),
);
export const stackStopAliasCommand = stackStopCommand.pipe(
  Command.provide(commandRuntimeLayer(["stop"])),
  Command.provide(stackRuntimeLayer),
  Command.withShortDescription("Stop the local Supabase stack"),
  Command.withExamples([
    {
      command: "supabase stop --stack feature-a",
      description: "Stop the existing feature-a stack",
    },
  ]),
);
export const stackStatusAliasCommand = stackStatusCommand.pipe(
  Command.provide(commandRuntimeLayer(["status"])),
  Command.provide(stackRuntimeLayer),
  Command.withShortDescription("Show the local Supabase stack status"),
  Command.withExamples([
    {
      command: "supabase status",
      description: "Show the current project stack",
    },
    {
      command: "supabase status --stack feature-a",
      description: "Show a named stack",
    },
    {
      command: "supabase status --env --output-format text > .env.local",
      description: "Export connection variables as dotenv",
    },
  ]),
);

/** Stable builds carry no label; other builds say what they are so help output never claims stability it lacks. */
export function rootDescription(version: string): string {
  switch (cliBuildChannel(version)) {
    case "stable":
      return "Supabase CLI.";
    case "beta":
      return "Supabase CLI (beta channel).";
    case "next":
      return "Supabase CLI (next channel).";
    case "preview":
      return "Supabase CLI (preview build).";
    case "development":
      return "Supabase CLI (development build).";
  }
}

interface RootCommandFeatures {
  readonly projectState?: Exit.Exit<ProjectStateMode, ExperimentalFeatureFlagError>;
  readonly stackBackend?: StackBackend;
  readonly computeEnabled?: boolean;
  /** The project opted into Spark; the surface strategy arranges its tree. */
  readonly sparkEnabled?: boolean;
}

/** Agents default to stream-json for Stack-backed `functions serve`, which rejects json. */
const agentDefaultOutputFormatFor = (
  features: RootCommandFeatures,
  args: ReadonlyArray<string>,
): OutputFormat =>
  features.stackBackend === "stack" && isFunctionsServePath(extractCommandPath(args))
    ? "stream-json"
    : "json";

/** The root commands of a Postgres project. */
export const postgresCommands = (options: RootCommandFeatures) =>
  [
    backupsCommand,
    bootstrapCommand,
    branchesCommand,
    completionCommand,
    ...(options.computeEnabled ? [computeCommand] : []),
    configCommand,
    dbCommand,
    domainsCommand,
    encryptionCommand,
    feedbackCommand,
    functionsCommand,
    genCommand,
    initCommand,
    inspectCommand,
    issueCommand,
    linkCommand,
    loginCommand,
    logoutCommand,
    migrationCommand,
    networkBansCommand,
    networkRestrictionsCommand,
    notebooksCommand,
    orgsCommand,
    postgresConfigCommand,
    projectsCommand,
    pullCommand,
    secretsCommand,
    seedCommand,
    servicesCommand,
    snippetsCommand,
    sslEnforcementCommand,
    ssoCommand,
    ...(options.stackBackend === "stack" ? [stackCommand] : []),
    options.stackBackend === "stack" ? stackStartAliasCommand : startCommand,
    options.stackBackend === "stack" ? stackStatusAliasCommand : statusCommand,
    options.stackBackend === "stack" ? stackStopAliasCommand : stopCommand,
    storageCommand,
    telemetryCommand,
    testCommand,
    unlinkCommand,
    vanitySubdomainsCommand,
    whoamiCommand,
  ] as const;

/** Every command of the Spark command table, as it runs on a Spark project, at its root path. */
export const sparkTreeCommands = [
  sparkInitCommand,
  stackStartAliasCommand,
  stackStatusAliasCommand,
  stackStopAliasCommand,
  sparkCommands.link,
  loginCommand,
  projectsCommand,
  orgsCommand,
  sparkCommands.db,
  groupWith(sparkCommands.migration, [
    sparkCommands.migrationFetch,
    sparkCommands.migrationList,
    migrationNewCommand,
  ]),
  sparkCommands.gen,
  groupWith(stackCommand, [stackDestroyCommand]),
] as const;

type ServicesOf<C> =
  C extends Command.Command<infer _N, infer _I, infer _C, infer _E, infer R> ? R : never;
type TreeServices = ServicesOf<
  ReturnType<typeof postgresCommands>[number] | (typeof sparkTreeCommands)[number]
>;

/** The root's subcommands as this build's surface arranges them for `project`. */
const surfaceCommands = (options: RootCommandFeatures, project: ProjectInfo) => {
  const decorate = (
    tree: CommandRef["tree"],
    commands: ReadonlyArray<SurfaceCommand<TreeServices>>,
  ) =>
    mapTree(commands, (command, path) =>
      surfaceStrategy.decorateCommand(command, { path, set: commandSet(path), tree }, project),
    );
  return surfaceStrategy.mountTree<TreeServices>(
    {
      postgres: decorate("postgres", postgresCommands(options)),
      spark: decorate("spark", sparkTreeCommands),
      init: { engineFlag: initWithEngineCommand, sparkFlag: initWithSparkFlagCommand },
    },
    project,
  );
};

/** The Postgres tree with every optional family mounted, which names every command any surface mounts. */
export const postgresRoot = Command.make("supabase").pipe(
  Command.withSubcommands(postgresCommands({ stackBackend: "stack", computeEnabled: true })),
);

export const rootCommandForFeatures = (options: RootCommandFeatures = {}) =>
  Command.make("supabase").pipe(
    Command.withDescription(rootDescription(CLI_VERSION)),
    Command.withSubcommands(surfaceCommands(options, { spark: options.sparkEnabled === true })),
    Command.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const explicitOutputFormat = yield* OutputFormatFlag;
          const resourceOutput = yield* OutputFlag;
          const agent = yield* AgentFlag;
          const cliArgs = yield* CliArgs;

          const aiTool = yield* AiTool.pipe(Effect.provide(aiToolLayer));
          // An explicit --output is a complete format choice (even `-o pretty` keeps its
          // human table), so the agent JSON default only applies when it's absent.
          const outputFormat = resolveAgentOutputFormat({
            explicitOutputFormat,
            agentDefaultOutputFormat: agentDefaultOutputFormatFor(options, cliArgs.args),
            outputFlagFormat: resourceOutput,
            agentOverride: agent,
            detectedAgentName: aiTool.name,
            isBuiltInTextRequest: isBuiltInTextRequest(cliArgs.args),
          });

          // Machine formats keep the text layer's error rendering but suppress the progress
          // spinner, which would otherwise corrupt the stdout payload. `-o pretty`/`-o table`
          // (db query's human default) and no `-o` keep the normal text/json layers.
          const outputLayer = isMachineResourceFormat(resourceOutput)
            ? quietProgressTextOutputLayer
            : outputLayerFor(outputFormat);

          // A command that provides its own `machineErrorContextLayer` shadows the default cell.
          return Layer.mergeAll(
            options.projectState === undefined
              ? Layer.empty
              : projectStateModeLayer(options.projectState),
            options.stackBackend === undefined
              ? Layer.empty
              : stackBackendLayer(options.stackBackend),
            sparkProjectLayer({ spark: options.sparkEnabled === true }),
            commandTargetLayer.pipe(Layer.provideMerge(outputLayer)),
            machineErrorContextLayer,
            Layer.succeed(AiTool, aiTool),
          );
        }),
      ),
    ),
    Command.withGlobalFlags(ROOT_GLOBAL_FLAGS),
  ) satisfies CliRootCommand;

/** Pairs the root with the agent default `runCli` applies before this root parses. */
export const cliEntrypointForFeatures = (
  features: RootCommandFeatures,
  args: ReadonlyArray<string>,
) => ({
  rootCommand: rootCommandForFeatures(features),
  agentDefaultOutputFormat: agentDefaultOutputFormatFor(features, args),
});

export const rootCommand = rootCommandForFeatures();
