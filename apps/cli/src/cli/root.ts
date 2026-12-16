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
  stackRuntimeLayer,
  stackStartRuntimeLayer,
  stackCommand,
} from "../commands/experimental/stack/stack.command.ts";
import { stackStartCommand } from "../commands/experimental/stack/start/start.command.ts";
import { stackStopCommand } from "../commands/experimental/stack/stop/stop.command.ts";
import type { StackBackend } from "../command-internal/stack-backend.ts";
import { isFunctionsServePath, stackBackendLayer } from "../command-internal/stack-backend.ts";
import type {
  ExperimentalFeature,
  ExperimentalFeatureFlagError,
} from "../shared/config/experimental-feature.ts";
import {
  type ProjectStateMode,
  projectStateModeLayer,
} from "../shared/config/project-state-mode.ts";
import { withApiCommands } from "../commands/api/runtime.ts";
import { computeCommand } from "../commands/experimental/compute/compute.command.ts";
import { feedbackCommand } from "../commands/feedback/feedback.command.ts";
import { functionsCommand } from "../commands/functions/functions.command.ts";
import { genCommand } from "../commands/gen/gen.command.ts";
import { initCommand } from "../commands/init/init.command.ts";
import { inspectCommand } from "../commands/inspect/inspect.command.ts";
import { issuesCommand } from "../commands/issues/issues.command.ts";
import { issueCommand } from "../commands/issue/issue.command.ts";
import { linkCommand } from "../commands/link/link.command.ts";
import { logsCommandFor } from "../commands/logs/logs.command.ts";
import { loginCommand } from "../commands/login/login.command.ts";
import { logoutCommand } from "../commands/logout/logout.command.ts";
import { migrationCommand } from "../commands/migration/migration.command.ts";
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
import { skillCommand } from "../commands/skill/skill.command.ts";
import { snippetsCommand } from "../commands/snippets/snippets.command.ts";
import { sslEnforcementCommand } from "../commands/ssl-enforcement/ssl-enforcement.command.ts";
import { ssoCommand } from "../commands/sso/sso.command.ts";
import { startCommand } from "../commands/start/start.command.ts";
import { statusCommand } from "../commands/status/status.command.ts";
import { stackModeStatusCommand } from "../commands/experimental/stack/status/stack-mode-status.command.ts";
import { stopCommand } from "../commands/stop/stop.command.ts";
import { storageCommand } from "../commands/storage/storage.command.ts";
import { testCommand } from "../commands/test/test.command.ts";
import { telemetryCommand } from "../commands/telemetry/telemetry.command.ts";
import { tracesCommand } from "../commands/experimental/traces/traces.command.ts";
import { unlinkCommand } from "../commands/unlink/unlink.command.ts";
import { vanitySubdomainsCommand } from "../commands/vanity-subdomains/vanity-subdomains.command.ts";
import { uiCommand } from "../commands/ui/ui.command.ts";
import { whoamiCommand } from "../commands/whoami/whoami.command.ts";
import { CLI_VERSION, cliBuildChannel } from "../shared/cli/version.ts";
import { commandExecutorLayer } from "../command-internal/command-executor.ts";
import { commandTargetLayer } from "../shared/output/command-target.layer.ts";
import { machineErrorContextLayer } from "../shared/output/machine-error-context.layer.ts";
import { type CommandHeader, outputLayerFor } from "../shared/output/output.layer.ts";
import { isMachineResourceFormat } from "../shared/output/resource-format.ts";
import { quietProgressTextOutputLayer } from "../output/quiet-progress-text-output.layer.ts";
import { AiTool } from "../shared/telemetry/ai-tool.service.ts";
import { aiToolLayer } from "../shared/telemetry/ai-tool.layer.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { commandRuntimeLayer } from "../shared/runtime/command-runtime.layer.ts";
import { extractCommandPath, type CliRootCommand } from "../shared/cli/run.ts";
import { commandHeaderFor } from "../shared/cli/command-docs.ts";
import { applyLook, resolveLook } from "../command-internal/look-setting.ts";
import { isBuiltInTextRequest, resolveAgentOutputFormat } from "../shared/cli/agent-output.ts";
import type { OutputFormat } from "../shared/output/types.ts";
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
  readonly tracesEnabled?: boolean;
  readonly apiFeatures?: ReadonlyArray<ExperimentalFeature>;
}

/**
 * Agents default to json, except stream-json for Stack-backed `functions serve` (which rejects
 * json) and text for `skill display` (whose primary output is a markdown document).
 */
const agentDefaultOutputFormatFor = (
  features: RootCommandFeatures,
  args: ReadonlyArray<string>,
): OutputFormat => {
  const path = extractCommandPath(args);
  if (features.stackBackend === "stack" && isFunctionsServePath(path)) return "stream-json";
  if (path[0] === "skill" && path[1] === "display") return "text";
  return "json";
};

/** The opening header for the command `args` invoke in this same command tree. */
const invokedCommandHeader = (
  features: RootCommandFeatures,
  args: ReadonlyArray<string>,
): CommandHeader | undefined =>
  commandHeaderFor(rootCommandForFeatures(features), extractCommandPath(args));

export const rootCommandForFeatures = (options: RootCommandFeatures = {}) =>
  Command.make("supabase").pipe(
    Command.withDescription(rootDescription(CLI_VERSION)),
    Command.withSubcommands(
      withApiCommands(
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
          issuesCommand,
          linkCommand,
          loginCommand,
          logoutCommand,
          logsCommandFor(),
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
          skillCommand,
          snippetsCommand,
          sslEnforcementCommand,
          ssoCommand,
          ...(options.stackBackend === "stack" ? [stackCommand] : []),
          options.stackBackend === "stack" ? stackStartAliasCommand : startCommand,
          options.stackBackend === "stack" ? stackModeStatusCommand : statusCommand,
          options.stackBackend === "stack" ? stackStopAliasCommand : stopCommand,
          storageCommand,
          telemetryCommand,
          testCommand,
          ...(options.tracesEnabled ? [tracesCommand] : []),
          uiCommand.pipe(Command.unlisted),
          unlinkCommand,
          vanitySubdomainsCommand,
          whoamiCommand,
        ],
        options.apiFeatures ?? [],
      ),
    ),
    Command.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const explicitOutputFormat = yield* OutputFormatFlag;
          const resourceOutput = yield* OutputFlag;
          const agent = yield* AgentFlag;
          const cliArgs = yield* CliArgs;
          yield* applyLook(yield* resolveLook);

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
            : outputLayerFor(outputFormat, invokedCommandHeader(options, cliArgs.args));

          // A command that provides its own `machineErrorContextLayer` shadows the default cell.
          return Layer.mergeAll(
            options.projectState === undefined
              ? Layer.empty
              : projectStateModeLayer(options.projectState),
            options.stackBackend === undefined
              ? Layer.empty
              : stackBackendLayer(options.stackBackend),
            commandTargetLayer.pipe(Layer.provideMerge(outputLayer)),
            machineErrorContextLayer,
            commandExecutorLayer,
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
