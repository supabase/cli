import { Cause, Clock, Context, Effect, Exit, Option, Ref, Result, Stdio } from "effect";
import { Param } from "effect/cli";
import type { Command } from "effect/cli/Command";
import {
  CommandRuntime,
  getCommandRuntimeCommand,
  getCommandRuntimeSpanName,
} from "../shared/runtime/command-runtime.service.ts";
import { failureBesideClosedStdout } from "../shared/output/errors.ts";
import {
  addonProjectRefFromUpgradeUrl,
  fixKindFromUpgradeUrl,
  normalizeCause,
} from "../shared/output/normalize-error.ts";
import { Output } from "../shared/output/output.service.ts";
import {
  CreateTicketFlag,
  GLOBAL_FLAGS,
  OutputFlag,
  globalFlagValues,
} from "../command-internal/global-flags.ts";
import { agentDetected } from "../command-internal/agent-mode.ts";
import {
  isMissingLoginError,
  resolveRelayArmForHint,
} from "../command-internal/agent-signup-hint.ts";
import { removedFlag, type RemovedSurfaceError } from "../command-internal/removed-command.ts";
import { ProcessControl } from "../shared/runtime/process-control.service.ts";
import {
  type AnalyticsContext,
  withAnalyticsContext,
} from "../shared/telemetry/analytics-context.ts";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import { TelemetryRuntime } from "../shared/telemetry/runtime.service.ts";
import {
  CliErrorCategory,
  type CliErrorActionability,
  classifyCliErrorActionability,
  unknownProcessControlledFailureActionability,
} from "../shared/telemetry/error-actionability.ts";
import { ConfigValidateProblemsError } from "../commands/config/validate/validate.errors.ts";
import { DbAdvisorsFailOnError } from "../command-internal/advisors/advisors.errors.ts";
import { DbLintFailOnError } from "../commands/db/lint/lint.errors.ts";
import {
  EventCommandExecuted,
  EventUpgradeSuggested,
  PropConfigKey,
  PropDurationMs,
  PropErrorCategory,
  PropExitCode,
  PropFeatureKey,
  PropFixKind,
  PropOrgSlug,
  PropOutputFormat,
  PropStackBackend,
} from "../shared/telemetry/event-catalog.ts";
import {
  failureTelemetryPropertiesForCause,
  toFailureTelemetryProperties,
} from "../shared/telemetry/failure-metadata.ts";
import {
  RESOURCE_OUTPUT_FORMATS,
  InvalidOutputFormatError,
  invalidOutputFormatMessage,
} from "../command-internal/output-formats.ts";
import { OutputFlagPolicy } from "../command-internal/output-flag-policy.ts";
import { TelemetryOutputFormat } from "./telemetry-output-format.service.ts";
import { IdentityStitch } from "../command-internal/identity-stitch.ts";
import { BOOLEAN_FLAG_VALUES } from "../shared/cli/agent-output.ts";
import {
  VALUE_CONSUMING_LONG_FLAGS,
  VALUE_CONSUMING_SHORT_FLAGS,
} from "../shared/cli/value-consuming-flags.ts";
import { unwrapToSingleParam } from "../command-internal/param-introspection.ts";
import { StackBackendContext } from "../command-internal/stack-backend.ts";
import { parseRemoteValue } from "../command-internal/target/remote-value.ts";
import { REMOTE_FLAG_NAME } from "../command-internal/target/remote-vocabulary.ts";
import { TargetPolicy } from "../command-internal/target/target-policy.ts";
import { PROJECT_REF_PATTERN } from "../config/project-ref.service.ts";
import {
  CommandTelemetryAttributes,
  type CommandTelemetryAttributeValues,
} from "./command-telemetry-attributes.ts";

/** Classifies a command that records a nonzero exit code through ProcessControl instead of failing: `db lint`/`db advisors` after a machine-mode `--fail-on` trigger, and `config validate` when it reports problems. */
function processControlledFailureActionability(command: string): CliErrorActionability {
  if (command === "config validate") {
    return classifyCliErrorActionability(new ConfigValidateProblemsError({ message: "" }));
  }
  if (command === "db lint") {
    return classifyCliErrorActionability(new DbLintFailOnError({ message: "" }));
  }
  if (command === "db advisors") {
    return classifyCliErrorActionability(new DbAdvisorsFailOnError({ message: "" }));
  }
  return unknownProcessControlledFailureActionability;
}

interface CommandTelemetryOptions<Flags extends Record<string, unknown> = never> {
  readonly analytics?: boolean;
  /** Managed machine failures finish before the CLI waits for stdout. */
  readonly failureAtMillis?: number;
  readonly flags?: Flags;
  // Declarations supply canonical names, aliases, and choice disclosure. Arguments and values
  // outside this config do not supply flag values.
  // Telemetry records parsed choice values verbatim. Only use choices whose mapped values are safe to disclose.
  readonly config?: Readonly<Record<string, Param.Any>>;
  // Parser config for alias recognition only. Does not change how parsed values are disclosed.
  readonly aliasConfig?: Command.Config;
  // Compatibility override for commands without a registered legacy output policy.
  readonly outputFormats?: ReadonlyArray<string>;
  /* Set by `--exit-code` commands: a process exit 2 on success means differences were found. */
  readonly exitCodeTwoIsResult?: boolean;
  /** Read after execution, only populated for a delivered managed report. */
  readonly resultExitCode?: Effect.Effect<1 | 2 | undefined>;
}

function orgSlugFromUpgradeUrl(upgradeUrl: string | undefined): string {
  const match = /^[^?#]*?\/org\/([^/?#]+)/.exec(upgradeUrl ?? "");
  return match?.[1] ?? "";
}

/**
 * Rejects an out-of-enum `-o`/`--output` value before the command runs, so no
 * `cli_command_executed` event fires for a rejected flag. `OutputFlag` is read optionally, since
 * it's a root global in production but absent from focused wrapper tests. Exported so
 * experimental-gated commands can call it explicitly before `requireExperimental` — an invalid
 * `-o` must be reported ahead of a missing `--experimental` flag, not the other way around.
 */
export const validateOutputFormat = (allowed: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const flag = yield* Effect.serviceOption(OutputFlag);
    if (Option.isNone(flag) || Option.isNone(flag.value)) return;
    const value = flag.value.value;
    if (allowed.includes(value)) return;
    return yield* new InvalidOutputFormatError({
      message: invalidOutputFormatMessage(value, allowed),
    });
  });

const REDACTED_VALUE = "<redacted>";
// Fallback `-o` → telemetry derivation for commands that don't record a resolved format in
// `TelemetryOutputFormat` (`db query` does, so its `json|table|csv` reports correctly there
// instead); this set only governs the fallback, where a non-machine `-o` (`table`/`pretty`)
// collapses to the resolved text format.
const MACHINE_OUTPUT_FLAG_FORMATS = new Set(["env", "json", "toml", "yaml", "csv"]);
const OUTPUT_FLAG_FORMATS = new Set([...MACHINE_OUTPUT_FLAG_FORMATS, "pretty"]);

const TARGET_FLAG_NAMES: ReadonlySet<string> = new Set([
  REMOTE_FLAG_NAME,
  "linked",
  "local",
  "db-url",
  "project-ref",
  "project-id",
]);

const TRUE_FLAG_LITERALS: ReadonlySet<string> = new Set(["true", "yes", "on", "1", "y"]);

// A project ref is telemetry-safe; a branch name or database URL is user data.
function remoteTelemetryValue(raw: string): string | boolean {
  const remote = Result.getOrUndefined(parseRemoteValue(raw));
  switch (remote?._tag) {
    case "Linked":
      return true;
    case "Ref":
      return remote.ref;
    default:
      return REDACTED_VALUE;
  }
}

function toCliFlagName(key: string): string {
  return key.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
}

function extractOutputFlagFormat(args: ReadonlyArray<string>): string | undefined {
  let format: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;

    if (arg === "--output" || arg === "-o") {
      const value = args[index + 1];
      if (value !== undefined && OUTPUT_FLAG_FORMATS.has(value)) {
        format = value;
      }
      index++;
      continue;
    }

    if (arg.startsWith("--output=") || arg.startsWith("-o=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (OUTPUT_FLAG_FORMATS.has(value)) {
        format = value;
      }
    }
  }

  return format;
}

function resolveOutputFormatForTelemetry(args: ReadonlyArray<string>, outputFormat: string) {
  const outputFlagFormat = extractOutputFlagFormat(args);
  if (outputFlagFormat !== undefined && MACHINE_OUTPUT_FLAG_FORMATS.has(outputFlagFormat)) {
    return outputFlagFormat;
  }
  return outputFormat;
}

interface FlagOccurrence {
  readonly name: string;
  readonly inline?: string | undefined;
  // The token after a bare `--name`: the value of a value-consuming flag or an explicit boolean.
  readonly next?: string | undefined;
}

interface FlagAlias {
  readonly name: string;
  readonly takesValue: boolean;
}

function scanFlags(
  args: ReadonlyArray<string>,
  aliases?: ReadonlyMap<string, FlagAlias>,
): ReadonlyArray<FlagOccurrence> {
  const occurrences: Array<FlagOccurrence> = [];
  let skipNext = false;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;

    // Skip a token that was consumed as the value of the previous flag — even
    // when that token is `--` (a value-taking flag consumes `--`).
    if (skipNext) {
      skipNext = false;
      continue;
    }

    // End-of-options sentinel: parsing stops at a bare `--`, so everything after it
    // is positional (e.g. `test db -- --linked` makes `--linked` a path arg, not a flag).
    if (arg === "--") break;

    if (arg.startsWith("--")) {
      const raw = arg.slice(2);
      const eqIdx = raw.indexOf("=");
      const flagName = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
      const isBare = eqIdx === -1;
      if (flagName.length === 0) continue;
      const alias = aliases?.get(flagName);
      occurrences.push({
        name: alias?.name ?? flagName,
        inline: isBare ? undefined : raw.slice(eqIdx + 1),
        next: isBare ? args[index + 1] : undefined,
      });
      // A bare value-consuming flag's next token is its value (space-separated form).
      if (isBare && (alias?.takesValue ?? VALUE_CONSUMING_LONG_FLAGS.has(flagName))) {
        skipNext = true;
      }
      continue;
    }

    if (!arg.startsWith("-") || arg.length < 2) continue;
    if (aliases === undefined) {
      // Keep the legacy scan used for removed globals and target values unchanged.
      const short = arg.charAt(1);
      skipNext = arg.length === 2 && VALUE_CONSUMING_SHORT_FLAGS.has(short);
      continue;
    }

    // Effect lexes `-ab=value` as `-a` followed by `-b=value`.
    const eqIdx = arg.indexOf("=");
    const shorts = arg.slice(1, eqIdx === -1 ? undefined : eqIdx);
    for (const short of shorts) {
      const alias = aliases.get(short);
      if (alias !== undefined) occurrences.push({ name: alias.name });
    }
    if (eqIdx === -1) {
      const last = shorts.charAt(shorts.length - 1);
      skipNext =
        aliases.get(last)?.takesValue ??
        (shorts.length === 1 && VALUE_CONSUMING_SHORT_FLAGS.has(last));
    }
  }

  return occurrences;
}

function extractChangedFlagNames(
  args: ReadonlyArray<string>,
  aliases?: ReadonlyMap<string, FlagAlias>,
): ReadonlyArray<string> {
  const names = new Set(scanFlags(args, aliases).map(({ name }) => name));
  return [...names].sort((left, right) => left.localeCompare(right));
}

function targetFlagValue(
  name: string,
  inline: string | undefined,
  next: string | undefined,
): string | boolean {
  switch (name) {
    case REMOTE_FLAG_NAME:
      return inline === undefined ? true : remoteTelemetryValue(inline);
    case "linked":
    case "local": {
      const explicit = inline ?? (BOOLEAN_FLAG_VALUES.has(next ?? "") ? next : undefined);
      return explicit === undefined || TRUE_FLAG_LITERALS.has(explicit);
    }
    case "db-url":
      return REDACTED_VALUE;
    default: {
      const value = inline ?? next;
      return value !== undefined && PROJECT_REF_PATTERN.test(value) ? value : REDACTED_VALUE;
    }
  }
}

// A repeated flag takes its first occurrence, as the flag parser does.
function extractTargetFlagValues(
  args: ReadonlyArray<string>,
): ReadonlyMap<string, string | boolean> {
  const values = new Map<string, string | boolean>();
  for (const { name, inline, next } of scanFlags(args)) {
    if (TARGET_FLAG_NAMES.has(name) && !values.has(name)) {
      values.set(name, targetFlagValue(name, inline, next));
    }
  }
  return values;
}

/**
 * Fails when argv carries the removed global `--create-ticket` (with any value). Runs inside the
 * recorded region, so the rejection still emits `cli_command_executed`.
 */
const rejectRemovedGlobalFlags = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const args = yield* stdio.args;
  if (!extractChangedFlagNames(args).includes(CreateTicketFlag.id)) return;
  return yield* removedFlag("--create-ticket", "Report CLI problems with `supabase issue bug`.");
});

function normalizeFlagValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (!Option.isOption(value)) return value;
  if (Option.isNone(value)) return undefined;
  return normalizeFlagValue(value.value);
}

function flagDeclarations(config: Readonly<Record<string, Param.Any>>) {
  const declarations = new Map<string, Param.Single<Param.ParamKind, unknown>>();
  for (const [key, param] of Object.entries(config)) {
    const single = unwrapToSingleParam(param);
    if (single?.kind === Param.flagKind) declarations.set(key, single);
  }
  return declarations;
}

export const RecordTelemetryValue = Context.Service<never, boolean>(
  "supabase/RecordTelemetryValue",
);

function* parserFlags(config: unknown): Generator<Param.Single<Param.ParamKind, unknown>> {
  if (Param.isParam(config)) {
    const single = unwrapToSingleParam(config);
    if (single?.kind === Param.flagKind) yield single;
  } else if (typeof config === "object" && config !== null) {
    for (const entry of Object.values(config)) yield* parserFlags(entry);
  }
}

function flagAliases(config: Command.Config): Map<string, FlagAlias> {
  const aliases = new Map<string, FlagAlias>();
  for (const flag of parserFlags(config)) {
    for (const alias of flag.aliases) {
      aliases.set(alias, {
        name: flag.name,
        takesValue: flag.primitiveType._tag !== "Boolean" && flag.optionalValue === undefined,
      });
    }
  }
  return aliases;
}

const globalDeclarations = flagDeclarations(
  Object.fromEntries(GLOBAL_FLAGS.map(({ id, flag }) => [id, flag])),
);
const GLOBAL_FLAG_ALIASES = flagAliases(
  Object.fromEntries(GLOBAL_FLAGS.map(({ id, flag }) => [id, flag])),
);
const GLOBAL_CHOICE_FLAG_NAMES = new Set(
  [...globalDeclarations.values()]
    .filter((flag) => flag.primitiveType._tag === "Choice")
    .map((flag) => flag.name),
);

function localFlagValues(
  flags: Readonly<Record<string, unknown>> | undefined,
  declarations: ReturnType<typeof flagDeclarations> | undefined,
) {
  const values = new Map<string, { value: unknown; choice: boolean }>();
  if (declarations === undefined) {
    // Callers without declarations still pass values keyed by their handler names.
    for (const [key, value] of Object.entries(flags ?? {})) {
      values.set(toCliFlagName(key), { value, choice: false });
    }
  } else {
    for (const [key, flag] of declarations) {
      values.set(flag.name, { value: flags?.[key], choice: flag.primitiveType._tag === "Choice" });
    }
  }
  return values;
}

function buildFlagsMap(options: {
  readonly flags: Readonly<Record<string, unknown>> | undefined;
  // Live global/persistent flag values, keyed by CLI flag name — the fallback source for a
  // changed flag the handler never declared locally (e.g. `debug`).
  readonly globalFlagValues: Record<string, unknown>;
  readonly safeFlagSet: ReadonlySet<string>;
  readonly changedFlagNames: ReadonlyArray<string>;
  readonly declarations: ReturnType<typeof flagDeclarations> | undefined;
  // The target flags' recorded values, read from argv for a command that acts on a project.
  readonly targetFlagValues: ReadonlyMap<string, string | boolean>;
}): Record<string, unknown> | undefined {
  const {
    flags,
    globalFlagValues: globalFlags,
    safeFlagSet,
    changedFlagNames,
    declarations,
    targetFlagValues,
  } = options;
  if (changedFlagNames.length === 0) return undefined;

  const result: Record<string, unknown> = {};
  const localFlags = localFlagValues(flags, declarations);

  for (const cliName of changedFlagNames) {
    const target = targetFlagValues.get(cliName);
    if (target !== undefined) {
      result[cliName] = target;
      continue;
    }

    // A command's own flag always wins over a global/persistent flag sharing the same CLI name
    // (e.g. `db diff`'s local `--output` file-path flag shadows the global `--output` enum) —
    // only fall back to the live global-flag value when the handler never declared this name.
    const local = localFlags.get(cliName);
    const value = normalizeFlagValue(local === undefined ? globalFlags[cliName] : local.value);
    const isSafe =
      local === undefined
        ? typeof value === "boolean" || GLOBAL_CHOICE_FLAG_NAMES.has(cliName)
        : typeof value === "boolean" || local.choice || safeFlagSet.has(cliName);

    result[cliName] = isSafe ? (value ?? REDACTED_VALUE) : REDACTED_VALUE;
  }

  return result;
}

const annotateCommandSpan = Effect.fnUntraced(function* (commandRunId: string, command: string) {
  const telemetryRuntime = yield* Effect.serviceOption(TelemetryRuntime);
  // Trace export needs no consent, so persistent identifiers are recorded only when it is granted.
  yield* Effect.annotateCurrentSpan({
    command_run_id: commandRunId,
    command,
    ...(Option.isSome(telemetryRuntime) &&
      telemetryRuntime.value.consent === "granted" && {
        device_id: telemetryRuntime.value.deviceId,
        session_id: telemetryRuntime.value.sessionId,
        is_first_run: telemetryRuntime.value.isFirstRun,
      }),
  });
});

function withCommandTracingImplementation() {
  return <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const commandRuntime = yield* CommandRuntime;
      const command = getCommandRuntimeCommand(commandRuntime);

      return yield* annotateCommandSpan(commandRuntime.commandRunId, command).pipe(
        Effect.andThen(self),
        Effect.withSpan(getCommandRuntimeSpanName(commandRuntime)),
      );
    });
}

function withCommandAnalyticsImplementation<Flags extends Record<string, unknown>>(
  options?: CommandTelemetryOptions<Flags>,
) {
  const safeFlagSet = new Set<string>();
  const declarations = options?.config === undefined ? undefined : flagDeclarations(options.config);
  for (const flag of declarations?.values() ?? []) {
    if (Context.getOption(flag.annotations, RecordTelemetryValue).pipe(Option.contains(true)))
      safeFlagSet.add(flag.name);
  }
  const aliases = new Map([
    ...GLOBAL_FLAG_ALIASES,
    ...flagAliases(options?.aliasConfig ?? options?.config ?? {}),
  ]);
  return <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const commandRuntime = yield* CommandRuntime;
      const command = getCommandRuntimeCommand(commandRuntime);

      return yield* Effect.gen(function* () {
        yield* annotateCommandSpan(commandRuntime.commandRunId, command);

        const analytics = yield* Analytics;
        const output = yield* Output;
        const processControl = yield* ProcessControl;
        const stdio = yield* Stdio.Stdio;
        const args = yield* stdio.args;
        const startedAt = yield* Clock.currentTimeMillis;
        const changedFlagNames = extractChangedFlagNames(args, aliases);
        const globalFlags = yield* globalFlagValues;
        const targetPolicy = yield* Effect.serviceOption(TargetPolicy);
        const actsOnTarget = Option.exists(
          targetPolicy,
          ({ group }) => group === "hosted" || group === "selectable",
        );
        const flags = buildFlagsMap({
          flags: options?.flags,
          globalFlagValues: globalFlags,
          safeFlagSet,
          changedFlagNames,
          declarations,
          targetFlagValues: actsOnTarget ? extractTargetFlagValues(args) : new Map(),
        });
        const analyticsContext = {
          command_run_id: commandRuntime.commandRunId,
          command,
          flags,
        } as const;

        const stackBackend = yield* Effect.serviceOption(StackBackendContext);
        const attributes = yield* Ref.make<CommandTelemetryAttributeValues>({});
        const successAttributes = yield* Ref.make<CommandTelemetryAttributeValues>({});

        const exit = yield* self.pipe(
          Effect.provideService(CommandTelemetryAttributes, {
            record: (...[values, timing]) =>
              Ref.update(
                timing?.when === "success" ? successAttributes : attributes,
                (current) => ({
                  ...current,
                  ...values,
                }),
              ),
          }),
          withAnalyticsContext(analyticsContext),
          Effect.exit,
        );
        const finishedAt = options?.failureAtMillis ?? (yield* Clock.currentTimeMillis);
        // A config failure the command swallowed must not label a success or an unrelated failure.
        const {
          [PropConfigKey]: configKey,
          processControlledFailure,
          targetGroups,
          ...recordedAttributes
        } = yield* Ref.get(attributes);
        const onSuccess = Exit.isSuccess(exit) ? yield* Ref.get(successAttributes) : undefined;

        // A command that resolves its own `--output` (e.g. `db query`, defaulting `table`/`json`
        // by agent mode) records it here; read optionally so commands that don't provide the
        // cell keep the default derivation.
        const outputFormatCell = yield* Effect.serviceOption(TelemetryOutputFormat);
        const resolvedOutputFormat = Option.isSome(outputFormatCell)
          ? yield* outputFormatCell.value.get
          : Option.none<string>();
        // A handler can signal a non-zero exit without failing the Effect — `db lint`/`db
        // advisors` set `ProcessControl`'s exit code in json/stream-json mode after a `--fail-on`
        // trigger so the machine payload on stdout stays intact. Treat a non-zero process exit
        // code as 1 even when the Effect succeeded; otherwise fall back to the Effect's own exit.
        //
        // Only a delivered drift report or a legacy opt-in makes status 2 a result.
        const processExitCode = yield* processControl.getExitCode;
        const isDriftSignal =
          Exit.isSuccess(exit) &&
          processExitCode === 2 &&
          (options?.exitCodeTwoIsResult === true ||
            (options?.resultExitCode !== undefined && (yield* options.resultExitCode) === 2));
        // A closed stdout alone ends the command with exit 0, as `runCli` reports it.
        const failureCause = Exit.isFailure(exit)
          ? failureBesideClosedStdout(exit.cause)
          : undefined;
        const recordedExitCode = isDriftSignal
          ? 2
          : failureCause !== undefined || (processExitCode !== undefined && processExitCode !== 0)
            ? 1
            : 0;

        // Reads the stitched distinct ID (if `StitchLogin` mutated it during the command) and
        // overrides `distinct_id` only for this post-run capture — the `analyticsContext`
        // wrapping the handler's in-flight events stays unchanged. `serviceOption` adds no `R`
        // requirement.
        const stitchService = yield* Effect.serviceOption(IdentityStitch);
        const stitchedDistinctId: Option.Option<string> = Option.flatMap(stitchService, (svc) => {
          const id = svc.stitchedDistinctId();
          return id === undefined ? Option.none() : Option.some(id);
        });
        const entitlement =
          failureCause !== undefined ? normalizeCause(failureCause).entitlement : undefined;
        const failedProjectRef =
          failureCause === undefined
            ? undefined
            : (failureProjectRef(failureCause) ??
              (entitlement && addonProjectRefFromUpgradeUrl(entitlement.upgrade_url)));
        const failedGroups =
          failedProjectRef === undefined || failedProjectRef === targetGroups?.project
            ? undefined
            : { project: failedProjectRef };
        const groups = failedGroups ?? targetGroups;
        const contextWithProject: AnalyticsContext =
          groups === undefined ? analyticsContext : { ...analyticsContext, groups };
        const captureContext = Option.match(stitchedDistinctId, {
          onNone: () => contextWithProject,
          onSome: (distinct_id) => ({ ...contextWithProject, distinct_id }),
        });
        const failureMetadata =
          failureCause !== undefined
            ? failureTelemetryPropertiesForCause(failureCause)
            : recordedExitCode === 1
              ? toFailureTelemetryProperties(
                  processControlledFailure ?? processControlledFailureActionability(command),
                )
              : {};

        // Must run before the events below, so they carry the arm and the exposure event names
        // this command.
        const failedError =
          failureCause === undefined
            ? undefined
            : Option.getOrUndefined(Cause.findErrorOption(failureCause));
        if (isMissingLoginError(failedError) && (yield* agentDetected)) {
          yield* resolveRelayArmForHint({ error: failedError }).pipe(
            withAnalyticsContext(captureContext),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              () => Effect.void,
            ),
          );
        }

        if (entitlement !== undefined) {
          yield* analytics
            .capture(EventUpgradeSuggested, {
              [PropFeatureKey]: entitlement.feature,
              [PropOrgSlug]: orgSlugFromUpgradeUrl(entitlement.upgrade_url),
              [PropFixKind]: fixKindFromUpgradeUrl(entitlement.upgrade_url),
            })
            .pipe(
              withAnalyticsContext(captureContext),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.void,
              ),
            );
        }

        yield* analytics
          .capture(EventCommandExecuted, {
            [PropExitCode]: recordedExitCode,
            [PropDurationMs]: finishedAt - startedAt,
            [PropOutputFormat]: Option.isSome(resolvedOutputFormat)
              ? resolvedOutputFormat.value
              : resolveOutputFormatForTelemetry(args, output.format),
            ...(Option.isSome(stackBackend) ? { [PropStackBackend]: stackBackend.value.kind } : {}),
            ...recordedAttributes,
            ...onSuccess,
            ...failureMetadata,
            ...(configKey !== undefined &&
            failureMetadata[PropErrorCategory] === CliErrorCategory.InvalidConfig
              ? { [PropConfigKey]: configKey }
              : {}),
          })
          .pipe(
            withAnalyticsContext(captureContext),
            // Best-effort: a capture failure or defect must never replace the command's own
            // result, but a fiber interruption (e.g. Ctrl+C during this trailing capture) must
            // still propagate.
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              () => Effect.void,
            ),
          );

        if (Exit.isFailure(exit)) {
          return yield* Effect.failCause(exit.cause);
        }
        return exit.value;
      }).pipe(Effect.withSpan(getCommandRuntimeSpanName(commandRuntime)));
    });
}

/** The project a typed failure names in its `projectRef` field, for the event's project group. */
function failureProjectRef(cause: Cause.Cause<unknown>): string | undefined {
  const error = Cause.findErrorOption(cause);
  if (Option.isNone(error) || typeof error.value !== "object" || error.value === null) {
    return undefined;
  }
  const ref: unknown = Reflect.get(error.value, "projectRef");
  return typeof ref === "string" && PROJECT_REF_PATTERN.test(ref) ? ref : undefined;
}

export function withCommandTelemetry(): <A, E, R>(
  self: Effect.Effect<A, E, R>,
) => Effect.Effect<
  A,
  E | InvalidOutputFormatError | RemovedSurfaceError,
  R | Analytics | CommandRuntime | Stdio.Stdio | Output | ProcessControl
>;
export function withCommandTelemetry<Flags extends Record<string, unknown>>(
  options: CommandTelemetryOptions<Flags>,
): <A, E, R>(
  self: Effect.Effect<A, E, R>,
) => Effect.Effect<
  A,
  E | InvalidOutputFormatError | RemovedSurfaceError,
  R | Analytics | CommandRuntime | Stdio.Stdio | Output | ProcessControl
>;
export function withCommandTelemetry<Flags extends Record<string, unknown>>(
  options?: CommandTelemetryOptions<Flags>,
) {
  const validate = Effect.gen(function* () {
    const policy = yield* Effect.serviceOption(OutputFlagPolicy);
    if (Option.isSome(policy)) {
      // Unsupported output is delivered and recorded as a command failure by the executor.
      if ("accepts" in policy.value) yield* validateOutputFormat(policy.value.accepts);
    } else {
      yield* validateOutputFormat(options?.outputFormats ?? RESOURCE_OUTPUT_FORMATS);
    }
  });
  const instrument =
    options?.analytics === false
      ? withCommandTracingImplementation()
      : withCommandAnalyticsImplementation(options);
  return <A, E, R>(self: Effect.Effect<A, E, R>) =>
    // Validate the `-o` enum before instrumentation runs the handler, so a rejected flag fails
    // without emitting a `cli_command_executed` event.
    Effect.andThen(validate, instrument(Effect.andThen(rejectRemovedGlobalFlags, self)));
}

/**
 * Records a failure from before the handler ran, outside `withCommandTelemetry`, as the command's
 * `cli_command_executed`. It never fails. Flag rejections are skipped: the event records `cause`.
 * Sends nothing for `analytics: false`, as `withCommandTelemetry` does.
 */
export const recordFailureBeforeHandler = <E, Flags extends Record<string, unknown> = never>(
  cause: Cause.Cause<E>,
  options?: CommandTelemetryOptions<Flags>,
) =>
  options?.analytics === false
    ? Effect.void
    : Effect.failCause(cause).pipe(
        withCommandAnalyticsImplementation(options),
        Effect.exit,
        Effect.asVoid,
      );
