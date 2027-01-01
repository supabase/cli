import * as Platform from "../runtime/platform.ts";
import { CliConfigStore } from "@supabase/config/effect/io";
import {
  Cause,
  Config,
  Console,
  Effect,
  Exit,
  FileSystem,
  Fiber,
  Layer,
  Option,
  Path,
  PlatformError,
  Predicate,
  Ref,
  Runtime,
  Scope,
  Stdio,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { CliConfig, CliError, CliOutput, Command } from "effect/cli";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { CLI_BUILT_INS } from "../../command-internal/global-flags.ts";
import { REMOTE_FLAG_NAME } from "../../command-internal/target/remote-vocabulary.ts";
import { CLI_VERSION } from "./version.ts";
import type { CliProjectHome } from "../config/cli-project-home.service.ts";
import type { CliSettings } from "../config/cli-settings.service.ts";
import type { ProjectLinkState } from "../config/project-link-state.service.ts";
import { legacyProjectStateLayer } from "../config/legacy-project-state.layer.ts";
import type { LegacyProjectState } from "../config/legacy-project-state.service.ts";
import { jsonCliOutputFormatter } from "../output/json-formatter.ts";
import { textCliOutputLayer } from "../output/text-cli-output.layer.ts";
import { outputLayerFor } from "../output/output.layer.ts";
import { failureBesideClosedStdout, ignoreStdoutClosed } from "../output/errors.ts";
import { normalizeCause, withUpgradeSuggestion } from "../output/normalize-error.ts";
import {
  emitAgentSignupHint,
  isMissingLoginError,
  resolveRelayArmForHint,
} from "../../command-internal/agent-signup-hint.ts";
import type { OutputFormat } from "../output/types.ts";
import { Output } from "../output/output.service.ts";
import { cliSettingsLayer } from "../config/cli-settings.layer.ts";
import { cliConfigProviderLayer } from "../config/cli-config-provider.layer.ts";
import { cliProjectHomeLayer } from "../config/cli-project-home.layer.ts";
import { cliProjectContextLayer } from "../config/cli-project-context.layer.ts";
import { projectLinkStateLayer } from "../config/project-link-state.layer.ts";
import { processControlLayer } from "../runtime/process-control.layer.ts";
import { runtimeInfoLayer } from "../runtime/runtime-info.layer.ts";
import { ttyLayer } from "../runtime/tty.layer.ts";
import { CommandRuntime } from "../runtime/command-runtime.service.ts";
import { ProcessControl } from "../runtime/process-control.service.ts";
import type { RuntimeInfo } from "../runtime/runtime-info.service.ts";
import type { Tty } from "../runtime/tty.service.ts";
import type { Analytics } from "../telemetry/analytics.service.ts";
import { aiToolLayer } from "../telemetry/ai-tool.layer.ts";
import { AiTool } from "../telemetry/ai-tool.service.ts";
import { telemetryRuntimeLayer } from "../telemetry/runtime.layer.ts";
import type { TelemetryRuntime } from "../telemetry/runtime.service.ts";
import {
  resolveTraceSettings,
  withDebugConsole,
  withTraceExport,
} from "../telemetry/trace-export.layer.ts";
import { CliArgs, type CliArgsShape } from "./cli-args.service.ts";
import { GLOBAL_VALUE_FLAG_TOKENS } from "./flag-groups.ts";
import {
  BOOLEAN_FLAG_VALUES,
  resolveAgentOutputFormatFromArgs,
  resolveAgentModeFromArgs,
  ROOT_BOOLEAN_FLAGS,
} from "./agent-output.ts";
import {
  bareRemoteOperand,
  hasConflictingRemotes,
  joinRemoteOperands,
  remoteOperandCapacity,
  type RemoteArgvLeaf,
} from "./remote-argv.ts";
import { isSqlStartingWithComment, moveSqlBehindDoubleDash } from "./sql-operand-argv.ts";
import { commandInternals } from "../../docs/docs-introspection.ts";
import { SuccessTrailer, successTrailerLayer } from "./success-trailer.ts";
import { TerminalResponse } from "./terminal-response.service.ts";
import type { ConfigFileRef } from "../../command-internal/config-advice.ts";
import type { CliErrorSuggestionContext, OptInRoot } from "./subcommand-flag-suggestions.ts";
import {
  findCommand,
  flagAliasesFor,
  isRemoteFlagMisuse,
  isValueTakingFlagTokenFor,
  resolvedCommandPathForArgv,
} from "./subcommand-flag-suggestions.ts";

/**
 * Services available before evaluating the root command. Keep this list explicit: preserving the
 * root command's requirement channel here makes an accidentally unprovided service fail at the
 * shell boundary instead of becoming a runtime missing-service defect. Every entry must be
 * genuinely satisfied at the root by `cliProgramFor`'s provide chain (including
 * `fallbackCommandLayer`'s root `CommandRuntime` placeholder). Never widen this union to silence
 * a leaked command requirement; provide the layer in the command instead.
 */
export type AllowedRunCliServices =
  | Analytics
  | ChildProcessSpawner.ChildProcessSpawner
  | CliArgs
  | CliProjectHome
  | CliSettings
  | CommandRuntime
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom
  | Digest.Digest
  | LegacyProjectState
  | Path.Path
  | ProcessControl
  | ProjectLinkState
  | RuntimeInfo
  | Scope.Scope
  | Stdio.Stdio
  | TelemetryRuntime
  | Tty;

export type CliRootCommand = Command.Command<"supabase", {}, {}, unknown, AllowedRunCliServices>;

// Global flags that consume their following argv token as a value; missing one here would make
// `extractCommandPath` mistake its value for a command-path segment, and leave scanners below
// unable to skip past it. See `GLOBAL_VALUE_FLAG_TOKENS` for what it holds.
//
// `extractCommandPath` treats a recognized bare boolean literal (`--debug false`) as consuming a
// token too, but `rootFlagTokens`/`firstPositionalIndex` keep the stricter rule that a bare
// boolean never consumes the next token — don't unify these; they answer different questions.
const globalFlagsWithValues: ReadonlySet<string> = GLOBAL_VALUE_FLAG_TOKENS;

// Commands that run their own foreground signal loop (serve/start daemons) and must not be
// wrapped by the global signal-interrupt handler, which would otherwise race their graceful
// shutdown. Matched by leading command-path segments.
//
// `start` and `db start` are not listed here even though they sound similar: their
// native implementations install no signal handling of their own, and instead rely on the global
// handler's interruption to trigger their own rollback-on-error cleanup. Listing them would let a
// raw Ctrl-C skip that cleanup entirely.
const selfManagedSignalCommands: ReadonlyArray<ReadonlyArray<string>> = [["functions", "serve"]];

/** Positional command-path tokens from argv, skipping global flags and their values. */
export function extractCommandPath(
  args: ReadonlyArray<string>,
  isValueTakingToken: (token: string) => boolean = isGlobalValueFlagToken,
): ReadonlyArray<string> {
  return Array.from(commandPathTokens(args, isValueTakingToken), ({ token }) => token);
}

/** The command-path tokens `extractCommandPath` reads, with their positions in argv. */
function* commandPathTokens(
  args: ReadonlyArray<string>,
  isValueTakingToken: (token: string) => boolean,
): Generator<{ readonly token: string; readonly index: number }> {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--") return;
    if (arg.startsWith("-")) {
      const [flag] = arg.split("=", 1);
      if (!arg.includes("=") && flag !== undefined && isValueTakingToken(flag)) {
        index += 1;
      } else if (shortClusterConsumesNextToken(arg, isValueTakingToken)) {
        index += 1;
      } else if (
        !arg.includes("=") &&
        flag !== undefined &&
        ROOT_BOOLEAN_FLAGS.includes(flag) &&
        BOOLEAN_FLAG_VALUES.has(args[index + 1] ?? "")
      ) {
        index += 1;
      }
      continue;
    }
    yield { token: arg, index };
  }
}

/**
 * Yields argv tokens that are actual flag occurrences, with their positions,
 * honoring flag boundaries: everything after a bare `--` is an operand,
 * and a token consumed as a value-taking global flag's value (`--profile -v`)
 * is not a flag.
 */
export function* rootFlagTokens(
  args: ReadonlyArray<string>,
  isValueTakingToken: (token: string) => boolean = isGlobalValueFlagToken,
): Generator<{ readonly token: string; readonly index: number }> {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--") return;
    if (!arg.startsWith("-")) continue;
    yield { token: arg, index };
    const [flag] = arg.split("=", 1);
    if (!arg.includes("=") && flag !== undefined && isValueTakingToken(flag)) {
      index += 1;
    } else if (shortClusterConsumesNextToken(arg, isValueTakingToken)) {
      index += 1;
    }
  }
}

const isGlobalValueFlagToken = (token: string): boolean => globalFlagsWithValues.has(token);

/**
 * The full value-taking-token predicate for a real invocation: the global
 * flags plus the resolved leaf command's own value flags — parsing uses
 * the resolved command's complete flagset, so `login --name --debug` hands
 * `--debug` to `--name` and never sets the debug flag.
 */
function valueTakingFlagTokenPredicateForArgv(
  rootCommand: Command.Command.Any,
  args: ReadonlyArray<string>,
): (token: string) => boolean {
  const leafPredicate = isValueTakingFlagTokenFor(
    rootCommand,
    resolvedCommandPathForArgv(rootCommand, extractCommandPath(args)),
  );
  return (token) => isGlobalValueFlagToken(token) || leafPredicate(token);
}

const isDbQuery = (path: ReadonlyArray<string>): boolean => path[1] === "db" && path[2] === "query";

/** How the resolved command reads operands; `undefined` unless `--remote` is given and accepted. */
export function remoteArgvLeafFor(
  rootCommand: Command.Command.Any,
  args: ReadonlyArray<string>,
): RemoteArgvLeaf | undefined {
  if (!args.some((arg) => arg === "--remote" || arg.startsWith("--remote="))) return undefined;
  const path = resolvedCommandPathForArgv(rootCommand, extractCommandPath(args));
  const operandCapacity = remoteOperandCapacity(rootCommand, path);
  if (operandCapacity === undefined) return undefined;
  const isValueTakingToken = valueTakingFlagTokenPredicateForArgv(rootCommand, args);
  return {
    pathLength: path.length - 1,
    operandCapacity,
    consumesNextToken: (token) => {
      const [flag] = token.split("=", 1);
      return (
        (!token.includes("=") && flag !== undefined && isValueTakingToken(flag)) ||
        shortClusterConsumesNextToken(token, isValueTakingToken)
      );
    },
    ...(isDbQuery(path) && { isDashedOperand: isSqlStartingWithComment }),
  };
}

/** `args` with `db query`'s SQL moved behind `--` when it starts with a comment. */
function moveDbQuerySql(
  rootCommand: Command.Command.Any,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const path = resolvedCommandPathForArgv(rootCommand, extractCommandPath(args));
  if (isDbQuery(path)) {
    return moveSqlBehindDoubleDash(args, valueTakingFlagTokenPredicateForArgv(rootCommand, args));
  }
  return args;
}

/**
 * `rawArgs` with `db query`'s SQL moved behind `--` when it starts with a comment, and a bare
 * `--remote <word>` joined to `--remote=<word>` wherever the command's operands leave no other
 * reading, plus the word a bare `--remote` is still followed by and
 * whether `--remote` is given more than once with different values.
 */
export function prepareCliArgs(
  rootCommand: Command.Command.Any,
  rawArgs: ReadonlyArray<string>,
): CliArgsShape {
  const leaf = remoteArgvLeafFor(rootCommand, rawArgs);
  if (leaf === undefined) return { args: moveDbQuerySql(rootCommand, rawArgs) };
  const args = joinRemoteOperands(rawArgs, leaf);
  return {
    args: moveDbQuerySql(rootCommand, args),
    bareRemoteOperand: bareRemoteOperand(args, leaf),
    remoteConflict: hasConflictingRemotes(args, leaf),
  };
}

/** `CliArgs` and a `Stdio` sharing one argv, so every reader sees the rewritten command line. */
export const cliArgsLayer = (cliArgs: CliArgsShape) =>
  Layer.mergeAll(
    Layer.succeed(CliArgs, cliArgs),
    Layer.effect(
      Stdio.Stdio,
      Effect.map(Stdio.Stdio, (stdio) =>
        Stdio.make({ ...stdio, args: Effect.succeed(cliArgs.args) }),
      ),
    ),
  );

/** Whether `token` is an occurrence of the long or exact-short boolean flag `name`, bare or valued (`--help`, `--help=false`). */
function isFlagOccurrence(token: string, name: string): boolean {
  return token === name || token.startsWith(`${name}=`);
}

/**
 * The boolean true spellings (`1`, `t`, `T`, `TRUE`, `true`, `True`), used to resolve `--version=<value>` here. This answers a
 * different question than `BOOLEAN_FLAG_VALUES` (`agent-output.ts`), which asks whether the
 * shipped parser accepts the value at all — the two sets must not be merged.
 */
const BOOL_TRUE_VALUES = new Set(["1", "t", "T", "TRUE", "true", "True"]);

/**
 * A single-dash token is read as a cluster of shorthand flags until a
 * value-taking shorthand consumes the rest of the cluster as its value.
 */
function* shortClusterFlagNames(
  token: string,
  isValueTakingToken: (token: string) => boolean,
): Generator<string> {
  if (!token.startsWith("-") || token.startsWith("--")) return;
  for (let rest = token.slice(1); rest.length > 0; rest = rest.slice(1)) {
    const short = `-${rest.charAt(0)}`;
    if (isValueTakingToken(short)) return;
    if (rest[1] === "=") {
      yield short;
      return;
    }
    yield short;
  }
}

/** Whether a short cluster ends in a value-taking shorthand with no inline value, which consumes the NEXT argv token (`-ho json`). */
function shortClusterConsumesNextToken(
  token: string,
  isValueTakingToken: (token: string) => boolean,
): boolean {
  if (!token.startsWith("-") || token.startsWith("--")) return false;
  for (let rest = token.slice(1); rest.length > 0; rest = rest.slice(1)) {
    if (isValueTakingToken(`-${rest.charAt(0)}`)) return rest.length === 1;
    if (rest[1] === "=") return false;
  }
  return false;
}

/**
 * Index of the first positional token, with flags and their
 * consumed values skipped and everything from a bare `--` on positional —
 * or `args.length` when there is none.
 */
function firstPositionalIndex(
  args: ReadonlyArray<string>,
  isValueTakingToken: (token: string) => boolean,
): number {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--") return index + 1;
    if (!arg.startsWith("-")) return index;
    const [flag] = arg.split("=", 1);
    if (!arg.includes("=") && flag !== undefined && isValueTakingToken(flag)) {
      index += 1;
    } else if (shortClusterConsumesNextToken(arg, isValueTakingToken)) {
      index += 1;
    }
  }
  return args.length;
}

/**
 * `args` without the help flag when it would hide an unrecognised subcommand, else `args` itself.
 * The CLI library serves `--help` before it reports `UnknownSubcommand`, so `bogus --help` would
 * print the parent's help and exit 0; without the flag the parser reports the unknown word.
 */
export function argsWithoutHelpForUnknownSubcommand(
  rootCommand: Command.Command.Any,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const isValueTakingToken = valueTakingFlagTokenPredicateForArgv(rootCommand, args);
  const helpIndexes = helpFlagIndexes(args, isValueTakingToken);
  if (helpIndexes.size === 0) return args;

  const positionals = extractCommandPath(args, isValueTakingToken);
  const path = resolvedCommandPathForArgv(rootCommand, positionals);
  const next = positionals[path.length - 1];
  const leaf = findCommand(rootCommand, path.slice(1));
  // A command that takes operands reads the next word as one, so only a pure group can reject it.
  if (
    next === undefined ||
    leaf === undefined ||
    leaf.subcommands.length === 0 ||
    commandInternals(leaf).config.arguments.length > 0
  ) {
    return args;
  }
  return args.flatMap((arg, index) => {
    if (!helpIndexes.has(index)) return [arg];
    if (arg.startsWith("--")) return [];
    const remaining = withoutShortHelp(arg, isValueTakingToken);
    return remaining === "-" ? [] : [remaining];
  });
}

/** Positions of the help flag in argv, as `--help`, `-h` or `-h` inside a short cluster. */
function helpFlagIndexes(
  args: ReadonlyArray<string>,
  isValueTakingToken: (token: string) => boolean = isGlobalValueFlagToken,
): ReadonlySet<number> {
  const helpIndexes = new Set<number>();
  for (const { token, index } of rootFlagTokens(args, isValueTakingToken)) {
    if (isFlagOccurrence(token, "--help") || isFlagOccurrence(token, "-h")) {
      helpIndexes.add(index);
    } else if ([...shortClusterFlagNames(token, isValueTakingToken)].includes("-h")) {
      helpIndexes.add(index);
    }
  }
  return helpIndexes;
}

/**
 * Whether argv is a bare `help`: `help` is the whole command path and no help flag is set. The
 * parser reads it as the root (see `argsWithoutBareHelp`), so feature routing must too.
 */
export const isBareHelp = (
  path: ReadonlyArray<string>,
  args: ReadonlyArray<string>,
  isValueTakingToken: (token: string) => boolean = isGlobalValueFlagToken,
): boolean =>
  path.length === 1 && path[0] === "help" && helpFlagIndexes(args, isValueTakingToken).size === 0;

/**
 * `args` without the word `help` when it is the whole command path, so `supabase help` prints the
 * root help as `supabase` does. The `help` group holds only `search`, and people type `help` alone
 * to see every command. `help --help` still describes the group.
 */
function argsWithoutBareHelp(
  rootCommand: Command.Command.Any,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (findCommand(rootCommand, ["help"]) === undefined) return args;
  const isValueTakingToken = valueTakingFlagTokenPredicateForArgv(rootCommand, args);
  const path = [...commandPathTokens(args, isValueTakingToken)];
  const tokens = path.map(({ token }) => token);
  const [help] = path;
  // The scan that reads the path also gives where `help` is, so a flag value before it
  // (`--debug false help`) never shifts it.
  return help !== undefined && isBareHelp(tokens, args, isValueTakingToken)
    ? args.toSpliced(help.index, 1)
    : args;
}

/** The argv the root command parses: a bare `help` is the root help, and `--help` never hides an unknown subcommand. */
export const argsForParse = (
  rootCommand: Command.Command.Any,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  argsWithoutHelpForUnknownSubcommand(rootCommand, argsWithoutBareHelp(rootCommand, args));

/** A short cluster with every `-h` removed, along with an inline `=value` that belonged to it. */
function withoutShortHelp(token: string, isValueTakingToken: (token: string) => boolean): string {
  let kept = "-";
  for (let index = 1; index < token.length; index += 1) {
    const name = token.charAt(index);
    if (name !== "h" && isValueTakingToken(`-${name}`)) return kept + token.slice(index);
    if (token.charAt(index + 1) === "=") {
      return name === "h" ? kept : kept + token.slice(index);
    }
    if (name !== "h") kept += name;
  }
  return kept;
}

/**
 * Whether argv sets the root `--version` flag, in any spelling that marks it as changed: bare,
 * valued (`--version=false` included), or followed by a space-form operand (`--version true`,
 * since the version built-in is served before the stray operand is validated). A subcommand's
 * own `--version` (`db reset --version x`) does not count, since a positional precedes it.
 */
export function hasRootVersionFlag(
  args: ReadonlyArray<string>,
  isValueTakingToken: (token: string) => boolean = isGlobalValueFlagToken,
): boolean {
  const positional = firstPositionalIndex(args, isValueTakingToken);
  for (const { token, index } of rootFlagTokens(args, isValueTakingToken)) {
    if (index >= positional) continue;
    if (isFlagOccurrence(token, "--version")) return true;
  }
  return false;
}

/**
 * Whether this argv resolves to a built-in action — help at any depth, or the root version —
 * without ever running a command handler. Help counts on presence, regardless of value. The
 * version flag resolves last-value-wins: a true value counts as the version
 * built-in, `--version=false <leaf>` counts as running the leaf, and only a bare invocation with
 * no positional falls back to the root's help. Used only by the upgrade-notice checks below.
 */
export function hasRootHelpOrVersionFlag(
  args: ReadonlyArray<string>,
  isValueTakingToken: (token: string) => boolean = isGlobalValueFlagToken,
): boolean {
  const positional = firstPositionalIndex(args, isValueTakingToken);
  let version: boolean | undefined;
  for (const { token, index } of rootFlagTokens(args, isValueTakingToken)) {
    if (isFlagOccurrence(token, "--help") || isFlagOccurrence(token, "-h")) return true;
    const shortFlags = [...shortClusterFlagNames(token, isValueTakingToken)];
    if (shortFlags.includes("-h")) return true;
    if (index < positional) {
      if (token === "--version") version = true;
      else if (token.startsWith("--version=")) {
        version = BOOL_TRUE_VALUES.has(token.slice("--version=".length));
      }
    }
  }
  if (version === undefined) return false;
  return version || positional >= args.length;
}

/** The last value a root-level `--<name>`/`--<name>=<value>` occurrence sets. `name` must be a value-taking global flag, whose space-form value the token walk already skips. */
export function lastGlobalFlagValue(
  args: ReadonlyArray<string>,
  name: string,
  isValueTakingToken: (token: string) => boolean = isGlobalValueFlagToken,
): string | undefined {
  let value: string | undefined;
  for (const { token, index } of rootFlagTokens(args, isValueTakingToken)) {
    if (token === name) value = args[index + 1];
    else if (token.startsWith(`${name}=`)) value = token.slice(name.length + 1);
  }
  return value;
}

/** Whether the global signal-interrupt handler should wrap this invocation. */
export function shouldUseGlobalSignalInterrupt(args: ReadonlyArray<string>): boolean {
  const commandPath = extractCommandPath(args);
  return !selfManagedSignalCommands.some((command) =>
    command.every((segment, index) => commandPath[index] === segment),
  );
}

function suggestionContextFor(
  rootCommand: Command.Command.Any,
  args: ReadonlyArray<string>,
  options: Pick<RunCliOptions, "optInRoots" | "configFile">,
): CliErrorSuggestionContext {
  return {
    rootCommand,
    args,
    ...(options.optInRoots ? { optInRoots: options.optInRoots } : {}),
    ...(options.configFile ? { configFile: options.configFile } : {}),
  };
}

function formatterLayerFor(
  context: CliErrorSuggestionContext,
  format: OutputFormat,
  agentMode: boolean,
) {
  return format === "json" || format === "stream-json"
    ? CliOutput.layer(jsonCliOutputFormatter(context))
    : textCliOutputLayer(context, undefined, agentMode);
}

/**
 * Process exit code for a failed CLI run. Delegates to Effect's own `Runtime` exit-code protocol
 * rather than hand-rolling classification: a bare group command's default handler failing with
 * `ShowHelp({ errors: [] })` (no subcommand given) reads as exit `0`; a `ShowHelp` with a
 * non-empty `errors` array, or any other failure, falls back to exit `1`. An explicit `--help`
 * invocation never reaches this function — it exits 0 via the success path.
 */
export function exitCodeForFailure(cause: Cause.Cause<unknown>): number {
  if (Cause.hasInterruptsOnly(cause)) return 130;
  return Runtime.getErrorExitCode(Cause.squash(cause));
}

/**
 * Whether `handledProgram` should render its generic `output.fail` stderr line for a failed run.
 * False only for a clean exit (`0`) or an interrupt (`130`); every other exit code reports.
 */
export function shouldReportFailure(exitCode: number): boolean {
  return exitCode !== 0 && exitCode !== 130;
}

/**
 * A single `Console.log`/`Console.error` call captured while `withoutParseErrorHelpDump` runs, so
 * it can be replayed once the run's outcome is known instead of being written immediately.
 */
interface BufferedConsoleWrite {
  readonly method: "log" | "error";
  readonly args: ReadonlyArray<unknown>;
}

/**
 * A `Console.Console` that captures `log`/`error` calls into `sink` instead of writing them, and
 * forwards every other method straight through to the real console. The vendored CLI library only
 * ever calls `log`/`error`, but every method is implemented so this stays a faithful
 * `Console.Console` rather than a partial stand-in.
 */
function bufferingConsole(sink: Array<BufferedConsoleWrite>): Console.Console {
  const real = globalThis.console;
  return {
    assert: real.assert.bind(real),
    clear: real.clear.bind(real),
    count: real.count.bind(real),
    countReset: real.countReset.bind(real),
    debug: real.debug.bind(real),
    dir: real.dir.bind(real),
    dirxml: real.dirxml.bind(real),
    error: (...args: ReadonlyArray<unknown>) => {
      sink.push({ method: "error", args });
    },
    group: real.group.bind(real),
    groupCollapsed: real.groupCollapsed.bind(real),
    groupEnd: real.groupEnd.bind(real),
    info: real.info.bind(real),
    log: (...args: ReadonlyArray<unknown>) => {
      sink.push({ method: "log", args });
    },
    table: real.table.bind(real),
    time: real.time.bind(real),
    timeEnd: real.timeEnd.bind(real),
    timeLog: real.timeLog.bind(real),
    trace: real.trace.bind(real),
    warn: real.warn.bind(real),
  };
}

/**
 * How `withoutParseErrorHelpDump` disposes of its buffered `Console` writes for a failed run.
 * `"drop"` applies only when a required flag was never given at all (see
 * `isMissingFlagTokenPresent`) — a required flag that's present but missing its value is a
 * different, earlier parse error and must render normally. Every other genuine parse/validation
 * failure gets its help doc redirected to stderr instead of stdout; the library's own duplicate
 * error line is always dropped, since `handledProgram`/`normalizeCause` render that separately.
 */
export type ParseErrorConsoleDisposition = "flush-unchanged" | "drop" | "flush-help-doc-to-stderr";

/**
 * Whether `option`'s flag token, or one of its `aliases`, appears anywhere in argv before a live
 * `--` terminator — used to tell a genuinely-absent required flag (usage suppressed) apart from
 * one that's present but missing its value (a separate, earlier parse error that still shows
 * usage). `isValueTakingToken` skips tokens consumed as another flag's value (including a literal
 * `--`), so a consumed token is never mistaken for `option`'s own occurrence.
 */
function isMissingFlagTokenPresent(
  option: string,
  args: ReadonlyArray<string>,
  aliases: ReadonlyArray<string> = [],
  isValueTakingToken: (token: string) => boolean = () => false,
): boolean {
  const tokens = [`--${option}`, ...aliases];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;
    // A literal "--" only terminates parsing when reached live — if it was already skipped as a
    // value-taking flag's consumed value below, this check never runs for it.
    if (arg === "--") break;
    if (tokens.some((token) => arg === token || arg.startsWith(`${token}=`))) return true;
    const equalIndex = arg.indexOf("=");
    const bareToken = equalIndex === -1 ? arg : arg.slice(0, equalIndex);
    if (equalIndex === -1 && isValueTakingToken(bareToken)) {
      // The following argv entry is consumed as `bareToken`'s value unconditionally — even a
      // literal "--" — so skip it here too, before the terminator check ever sees it.
      index++;
    }
  }
  return false;
}

export function classifyParseErrorConsoleOutput(
  cause: Cause.Cause<unknown>,
  context: CliErrorSuggestionContext,
): ParseErrorConsoleDisposition {
  const error = Cause.squash(cause);
  if (
    !CliError.isCliError(error) ||
    !Predicate.isTagged(error, "ShowHelp") ||
    error.errors.length === 0
  ) {
    return "flush-unchanged";
  }
  // `isValueTakingFlagTokenFor` only inspects the resolved leaf command's own flags, so
  // value-taking global flags (`--network-id`, `--profile`, etc.) must be OR'd in — otherwise a
  // global flag consuming the very next token could leave a genuinely-required flag looking
  // "present" to the scan below.
  const isLeafValueTakingToken = isValueTakingFlagTokenFor(context.rootCommand, error.commandPath);
  const isValueTakingToken = (token: string) =>
    globalFlagsWithValues.has(token) || isLeafValueTakingToken(token);
  const isSuppressedMissingFlag = (inner: (typeof error.errors)[number]) =>
    Predicate.isTagged(inner, "MissingOption") &&
    !isMissingFlagTokenPresent(
      inner.option,
      context.args,
      flagAliasesFor(context.rootCommand, error.commandPath, inner.option),
      isValueTakingToken,
    );
  const isRemoteFlagError = (inner: (typeof error.errors)[number]) =>
    (Predicate.isTagged(inner, "InvalidValue") &&
      inner.kind === "flag" &&
      inner.option === REMOTE_FLAG_NAME) ||
    isRemoteFlagMisuse(inner, context.rootCommand);
  return error.errors.every((inner) => isSuppressedMissingFlag(inner) || isRemoteFlagError(inner))
    ? "drop"
    : "flush-help-doc-to-stderr";
}

/**
 * The inner error when `cause` is `ShowHelp` carrying only invalid values of global flags. The
 * library wraps those in `ShowHelp`, but the CLI reports them as the plain `InvalidValue`.
 */
function globalFlagValueError(cause: Cause.Cause<unknown>): CliError.InvalidValue | undefined {
  const error = Cause.squash(cause);
  if (!CliError.isCliError(error) || !Predicate.isTagged(error, "ShowHelp")) return undefined;
  const isGlobalFlagValueError = (
    inner: (typeof error.errors)[number],
  ): inner is CliError.InvalidValue =>
    Predicate.isTagged(inner, "InvalidValue") &&
    inner.kind === "flag" &&
    globalFlagsWithValues.has(`--${inner.option}`);
  const globalFlagErrors = error.errors.filter(isGlobalFlagValueError);
  return globalFlagErrors.length === error.errors.length ? globalFlagErrors[0] : undefined;
}

/**
 * Wraps `Command.runWith(rootCommand, ...)(args)` so the vendored CLI library's own
 * `Console.log`/`Console.error` writes are captured instead of reaching the real console, then
 * disposed of per `classifyParseErrorConsoleOutput`: dropped for a missing-required-flag failure,
 * replayed to stderr for other parse/validation failures, and replayed unchanged otherwise. An
 * invalid global-flag value drops it all and fails with the bare `InvalidValue`. Safe
 * to wrap the whole call since no handler here writes through `Console` directly.
 *
 * TODO: remove once https://github.com/Effect-TS/effect/issues/6313 is fixed upstream.
 */
export function withoutParseErrorHelpDump<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  context: CliErrorSuggestionContext,
): Effect.Effect<A, E | CliError.InvalidValue, R> {
  return Effect.gen(function* () {
    const sink: Array<BufferedConsoleWrite> = [];
    const exit = yield* effect.pipe(
      Effect.provideService(Console.Console, bufferingConsole(sink)),
      Effect.exit,
    );
    const globalFlagError = Exit.isFailure(exit) ? globalFlagValueError(exit.cause) : undefined;
    if (globalFlagError !== undefined) {
      return yield* globalFlagError;
    }
    const disposition = Exit.isFailure(exit)
      ? classifyParseErrorConsoleOutput(exit.cause, context)
      : "flush-unchanged";
    if (disposition === "drop") {
      return yield* exit;
    }
    for (const write of sink) {
      // The library's own duplicate error render never survives a genuine parse failure — only
      // its help-doc `log` write gets a second look, redirected to stderr.
      if (disposition === "flush-help-doc-to-stderr" && write.method === "error") continue;
      const method = disposition === "flush-help-doc-to-stderr" ? "error" : write.method;
      yield* Console.consoleWith((console) =>
        Effect.sync(() => {
          console[method](...write.args);
        }),
      );
    }
    return yield* exit;
  });
}

function cliProjectContextLayerFor(runtimeLayer: Layer.Layer<never>) {
  return cliProjectContextLayer.pipe(Layer.provide(runtimeLayer), Layer.provide(Platform.layer));
}

function cliSettingsLayerFor(runtimeLayer: Layer.Layer<never>) {
  return cliSettingsLayer.pipe(
    Layer.provide(cliProjectContextLayerFor(runtimeLayer)),
    Layer.provide(runtimeLayer),
    Layer.provide(Platform.layer),
  );
}

function cliProjectHomeLayerFor(runtimeLayer: Layer.Layer<never>) {
  return cliProjectHomeLayer.pipe(
    Layer.provide(cliSettingsLayerFor(runtimeLayer)),
    Layer.provide(cliProjectContextLayerFor(runtimeLayer)),
    Layer.provide(runtimeLayer),
    Layer.provide(Platform.layer),
  );
}

export interface RunCliOptions<BeforeParseError = never> {
  /** Runs after runtime services are installed and before command parsing. */
  readonly beforeParse?: Effect.Effect<void, BeforeParseError, FileSystem.FileSystem | Path.Path>;
  /** The selected root's agent default, applied to failures `runCli` renders itself. */
  readonly agentDefaultOutputFormat: OutputFormat;
  /** Roots for each experimental feature that is off, so a rejected command or flag can name its setting. */
  readonly optInRoots?: ReadonlyArray<OptInRoot>;
  /** The project's config file, so opt-in advice can name it. */
  readonly configFile?: ConfigFileRef;
  readonly analyticsLayer: Layer.Layer<
    Analytics,
    Config.ConfigError | PlatformError.PlatformError,
    | CliSettings
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | Path.Path
    | RuntimeInfo
    | Stdio.Stdio
    | Tty
  >;
  /**
   * Runs just before the process exits on any invocation that exits 0 — the seam for the CLI's
   * upgrade notice. `cleanShowHelp` marks the exit-0 `ShowHelp` failure branch (a bare group
   * command). Must never fail, and cannot change the exit code.
   */
  readonly afterSuccess?: (
    args: ReadonlyArray<string>,
    info: {
      readonly cleanShowHelp: boolean;
      readonly workingDirectory?: string;
      /** Value-taking-token predicate for this argv (global + resolved leaf flags) — see `valueTakingFlagTokenPredicateForArgv`. */
      readonly isValueTakingFlagToken: (token: string) => boolean;
    },
  ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path | RuntimeInfo | Stdio.Stdio>;
}

export function cliProgramFor<
  Name extends string,
  Input,
  ContextInput,
  E,
  R extends AllowedRunCliServices,
  BeforeParseError,
>(
  rootCommand: Command.Command<Name, Input, ContextInput, E, R>,
  cliArgs: CliArgsShape,
  options: RunCliOptions<BeforeParseError>,
  outputFormat: OutputFormat,
  agentMode = false,
) {
  const { args } = cliArgs;
  const runtimeLayer = Layer.mergeAll(processControlLayer, runtimeInfoLayer, ttyLayer);
  const fallbackCommandLayer = Layer.mergeAll(
    // Root command env inference leaks some subcommand-provided services; these stand-ins die
    // if a root-level invocation ever touches them.
    Layer.succeed(CliConfigStore, {
      load: () => Effect.die("unexpected root cli-config access"),
      loadFile: () => Effect.die("unexpected root cli-config file access"),
      save: () => Effect.die("unexpected root cli-config write"),
    }),
    Layer.succeed(
      CommandRuntime,
      CommandRuntime.of({
        commandPath: ["root"],
        commandRunId: "root-command-run-id",
      }),
    ),
  );
  const commandProgram = options.beforeParse ?? Effect.void;
  const commandLayer = formatterLayerFor(
    suggestionContextFor(rootCommand, args, options),
    outputFormat,
    agentMode,
  ).pipe(Layer.provideMerge(options.analyticsLayer));
  const cliProgramLayer = telemetryRuntimeLayer.pipe(
    Layer.provideMerge(cliSettingsLayerFor(runtimeLayer)),
    Layer.provideMerge(cliProjectHomeLayerFor(runtimeLayer)),
    Layer.provideMerge(cliProjectContextLayerFor(runtimeLayer)),
    Layer.provideMerge(projectLinkStateLayer),
    Layer.provideMerge(legacyProjectStateLayer),
    Layer.provideMerge(runtimeLayer),
    Layer.provideMerge(fallbackCommandLayer),
    Layer.provideMerge(cliArgsLayer(cliArgs)),
    Layer.provideMerge(
      Layer.mergeAll(Platform.layer, Platform.secureRandomLayer, Platform.digestLayer),
    ),
  );
  return withoutParseErrorHelpDump(
    commandProgram.pipe(
      Effect.andThen(
        Command.runWith(rootCommand, { version: CLI_VERSION })(
          argsForParse(rootCommand, args),
        ).pipe(
          Effect.provideService(CliConfig.CliConfig, CliConfig.make({ builtIns: CLI_BUILT_INS })),
        ),
      ),
    ),
    {
      rootCommand,
      args,
    },
  ).pipe(
    // The root reporter prints the sign-up hint after `commandLayer` has closed, so the relay
    // login arm is read here.
    Effect.tapCause((cause) => {
      const error = Option.getOrUndefined(Cause.findErrorOption(cause));
      return agentMode && isMissingLoginError(error)
        ? resolveRelayArmForHint({ error })
        : Effect.void;
    }),
    Effect.provide(commandLayer),
    withDebugConsole,
    Effect.provide(cliProgramLayer),
  );
}

/**
 * Marks `cli.run` failed for a non-zero exit, after the outcome is already rendered and reported.
 * It is recovered to the exit code right outside the span, so it is a span signal, not a CLI error.
 */
class CliNonZeroExit {
  readonly _tag = "CliNonZeroExit";
  readonly name = "CliNonZeroExit";
  readonly code: number;
  constructor(code: number) {
    this.code = code;
  }
}

export const runCli = Effect.fnUntraced(function* <
  Name extends string,
  Input,
  ContextInput,
  E,
  R extends AllowedRunCliServices,
  BeforeParseError,
>(
  rootCommand: Command.Command<Name, Input, ContextInput, E, R>,
  options: RunCliOptions<BeforeParseError>,
) {
  const bootMs = Math.round(performance.now());
  const rawArgs = yield* Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    return yield* stdio.args;
  }).pipe(Effect.provide(Platform.layer));
  const cliArgs = prepareCliArgs(rootCommand, rawArgs);
  const { args } = cliArgs;

  // Same shape `formatterLayerFor` builds below, so `normalizeCause`'s fallback path can reuse
  // `formatCliErrorsForDisplay` and surface the same subcommand-flag hint the formatters would.
  const suggestionContext = suggestionContextFor(rootCommand, args, options);
  const useGlobalSignalInterrupt = shouldUseGlobalSignalInterrupt(args);
  const { outputFormat, agentMode } = yield* Effect.gen(function* () {
    const aiTool = yield* AiTool;
    return {
      outputFormat: resolveAgentOutputFormatFromArgs(
        args,
        aiTool.name,
        options.agentDefaultOutputFormat,
      ),
      agentMode: resolveAgentModeFromArgs(args, aiTool.name),
    };
  }).pipe(Effect.provide(aiToolLayer));
  const cliProgram = cliProgramFor(rootCommand, cliArgs, options, outputFormat, agentMode);

  const signalAwareLayer = processControlLayer.pipe(
    Layer.provideMerge(runtimeInfoLayer),
    Layer.provideMerge(ttyLayer),
    Layer.provideMerge(Platform.layer),
  );
  const signalAwareProgram = (holdUntilExit: Effect.Effect<void>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const processControl = yield* ProcessControl;
        yield* holdUntilExit;
        const cliFiber = yield* cliProgram.pipe(Effect.forkScoped);
        const outcome = yield* Effect.raceFirst(
          Fiber.await(cliFiber).pipe(Effect.map((exit) => ({ _tag: "cli" as const, exit }))),
          processControl
            .awaitSignal()
            .pipe(Effect.map((signal) => ({ _tag: "signal" as const, signal }))),
        );

        if (Predicate.isTagged(outcome, "signal")) {
          // SIGHUP must also stay held once cleanup begins.
          yield* Effect.scoped(
            processControl.holdSignals(["SIGHUP"]).pipe(Effect.andThen(Fiber.interrupt(cliFiber))),
          );
          return yield* Effect.interrupt;
        }

        return yield* outcome.exit;
      }),
    ).pipe(Effect.provide(signalAwareLayer));

  const handledRuntimeLayer = Layer.mergeAll(processControlLayer, runtimeInfoLayer, ttyLayer);
  const runToExitCodeLayer = outputLayerFor(outputFormat).pipe(
    Layer.provideMerge(telemetryRuntimeLayer),
    Layer.provideMerge(cliProjectHomeLayerFor(handledRuntimeLayer)),
    Layer.provideMerge(cliSettingsLayerFor(handledRuntimeLayer)),
    Layer.provideMerge(cliProjectContextLayerFor(handledRuntimeLayer)),
    Layer.provideMerge(ttyLayer),
    Layer.provideMerge(successTrailerLayer),
  );
  const handledProgramLayer = processControlLayer.pipe(
    Layer.provideMerge(runtimeInfoLayer),
    Layer.provideMerge(Platform.layer),
    Layer.provideMerge(Platform.secureRandomLayer),
    Layer.provideMerge(cliConfigProviderLayer),
  );

  const runToExitCode = <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const processControl = yield* ProcessControl;
      const output = yield* Output;
      const successTrailer = yield* SuccessTrailer;
      const terminalResponse = yield* Ref.make<"pending" | "attempted" | "writer-defect">(
        "pending",
      );
      const failureToReport = (cause: Cause.Cause<unknown>) => {
        const failure = normalizeCause(cause, suggestionContext);
        const agentReadsText = agentMode && output.format === "text";
        return agentReadsText ? withUpgradeSuggestion(failure) : failure;
      };
      const reportFailure = (cause: Cause.Cause<unknown>) => {
        if (!shouldReportFailure(exitCodeForFailure(cause))) return Effect.void;
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        const hint =
          agentMode && isMissingLoginError(error) ? emitAgentSignupHint({ error }) : Effect.void;
        return ignoreStdoutClosed(hint.pipe(Effect.andThen(output.fail(failureToReport(cause)))));
      };
      const exit = yield* program.pipe(
        Effect.provideService(TerminalResponse, {
          reportFailure: (cause) => {
            const remaining = failureBesideClosedStdout(cause);
            return remaining !== undefined && shouldReportFailure(exitCodeForFailure(remaining))
              ? Ref.set(terminalResponse, "attempted").pipe(
                  Effect.andThen(() => reportFailure(remaining)),
                )
              : Effect.void;
          },
          markAttempt: Ref.set(terminalResponse, "attempted"),
          markWriterDefect: Ref.set(terminalResponse, "writer-defect"),
        }),
        Effect.exit,
      );
      const afterSuccessHook = options.afterSuccess;
      const afterSuccess = (code: number, cleanShowHelp: boolean) =>
        code === 0
          ? Effect.gen(function* () {
              const trailers = yield* successTrailer.takeAll;
              if (afterSuccessHook !== undefined || trailers.length > 0) {
                yield* Effect.scoped(
                  processControl.holdSignals(["SIGHUP"]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (afterSuccessHook !== undefined) {
                          const workingDirectory = yield* successTrailer.workingDirectory;
                          yield* afterSuccessHook(args, {
                            cleanShowHelp,
                            workingDirectory,
                            isValueTakingFlagToken: valueTakingFlagTokenPredicateForArgv(
                              rootCommand,
                              args,
                            ),
                          });
                        }

                        yield* Effect.forEach(trailers, (text) => output.raw(text, "stderr"), {
                          discard: true,
                        });
                      }),
                    ),
                  ),
                );
              }
            })
          : Effect.void;
      if (Exit.isFailure(exit)) {
        const cause = failureBesideClosedStdout(exit.cause);
        if (cause === undefined) {
          // The reader is gone, so there is nobody left for a report, a notice, or a trailer.
          return (yield* processControl.getExitCode) ?? 0;
        }
        const exitCode = exitCodeForFailure(cause);
        // See `shouldReportFailure` and `exitCodeForFailure` for the exit-code/reporting rules; a
        // literal `--help` never reaches this branch — it exits 0 via the success path below.
        const response = yield* Ref.get(terminalResponse);
        if (response === "pending") {
          yield* reportFailure(cause);
        } else if (response === "writer-defect" && shouldReportFailure(exitCode)) {
          yield* Effect.suspend(() =>
            output.raw("Failed to write command output.\n", "stderr"),
          ).pipe(Effect.withSpan("cli.reportWriterDefect"), Effect.ignoreCause);
        }
        yield* afterSuccess(exitCode, true);
        return exitCode;
      }
      const exitCode = yield* processControl.getExitCode;
      yield* afterSuccess(exitCode ?? 0, false);
      return exitCode ?? 0;
    }).pipe(Effect.provide(runToExitCodeLayer));

  // The exit code is resolved inside the traced scope so its flush completes before
  // `processControl.exit`, which skips finalizers. The program installs the SIGINT and SIGTERM hold
  // right before it starts listening for them, and the hold lasts until that exit: a terminal
  // Ctrl-C reaches the shim's group and is forwarded again, so repeats can land late.
  const handledProgram = <A, E, R>(
    program: (holdUntilExit: Effect.Effect<void>) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const processControl = yield* ProcessControl;
      const untilExit = yield* Scope.Scope;
      const heldProgram = program(
        processControl.holdSignals(["SIGINT", "SIGTERM"]).pipe(Scope.provide(untilExit)),
      );
      const exitCode = yield* resolveTraceSettings.pipe(
        Effect.flatMap((settings) =>
          withTraceExport(settings, { "process.boot_ms": bootMs })(
            runToExitCode(heldProgram).pipe(
              Effect.tap((code) => Effect.annotateCurrentSpan("process.exit_code", code)),
              Effect.filterOrFail(
                (code) => code === 0,
                (code) => new CliNonZeroExit(code),
              ),
            ),
          ),
        ),
        Effect.catchTag("CliNonZeroExit", (failure) => Effect.succeed(failure.code)),
      );
      return yield* processControl.exit(exitCode);
    }).pipe(
      Effect.scoped,
      Effect.withTracerEnabled(false),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(handledProgramLayer),
    );

  if (useGlobalSignalInterrupt) {
    return yield* handledProgram(signalAwareProgram);
  }
  return yield* handledProgram((holdUntilExit) =>
    holdUntilExit.pipe(Effect.andThen(Effect.scoped(cliProgram))),
  );
});
