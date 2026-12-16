import { ChildProcessSpawner } from "effect/process";
import { Effect, FileSystem, Option } from "effect";

import { CommandSettings } from "../../config/command-settings.service.ts";
import { TelemetryState } from "../../telemetry/telemetry-state.service.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import { MachineErrorContext } from "../../shared/output/machine-error-context.service.ts";
import { Output } from "../../shared/output/output.service.ts";
import { aqua } from "../../command-internal/colors.ts";
import {
  cliProjectFilterValue,
  serviceContainerIds,
  localDbContainerId,
} from "../../command-internal/docker-ids.ts";
import { healthCheckExecUnavailableWarning } from "../../command-internal/db-bootstrap/health-check.ts";
import {
  formatNotReadyReason,
  healthCheckCannotExec,
  inspectContainerState,
  listContainersByLabel,
} from "../../command-internal/docker-lifecycle.ts";
import {
  encodeEnv,
  encodeSortedJson,
  encodeToml,
  encodeYaml,
} from "../../command-internal/output.encoders.ts";
import {
  formatLinkedStateBlock,
  linkedStateFields,
  linkedStateJsonField,
  resolveLinkedState,
} from "../../command-internal/linked-state.ts";
import { CliConfigValueError } from "../../config/cli-config.errors.ts";
import { loadResolvedConfigSurfacingValueErrors } from "../../command-internal/config-value-passthrough.ts";
import {
  loadLocalProjectContext,
  recordLocalProjectOrioleDbTelemetry,
} from "../../command-internal/local-project-context.ts";
import {
  StatusConfigLoadError,
  StatusDbInspectError,
  StatusDbNotReadyError,
  StatusDbNotRunningError,
  StatusInvalidConfigError,
  StatusListError,
  StatusOverrideParseError,
  StatusWorkdirError,
} from "../../command-internal/status-errors.ts";
import { renderStatusPretty } from "../../command-internal/status-pretty.ts";
import {
  STATUS_FIELDS,
  configEnabledServiceIds,
  gateStatusState,
  resolveStatusLocalState,
  statusContainerIds,
  statusValuesFromState,
} from "../../command-internal/status-values.ts";
import { validateWorkdirIsDirectory } from "../../command-internal/workdir-validation.ts";
import type { StatusFlags } from "./status.command.ts";

const REMOVED_OVERRIDE_KEYS: ReadonlyMap<string, string> = new Map([
  ["inbucket.url", "mailpit.url"],
]);

/**
 * Parses `--override-name api.url=NEXT_PUBLIC_SUPABASE_URL` entries into a `fieldKey -> outputName`
 * map. Each entry must be `KEY=VALUE`; a removed `KEY` fails naming its replacement and any other
 * unknown `KEY` is silently ignored.
 */
const parseOverrides = Effect.fnUntraced(function* (entries: ReadonlyArray<string>) {
  const knownKeys = new Set(STATUS_FIELDS.map((field) => field.fieldKey));
  const overrides = new Map<string, string>();
  for (const entry of entries) {
    const separatorIndex = entry.indexOf("=");
    if (separatorIndex <= 0) {
      return yield* new StatusOverrideParseError({
        message: `invalid override-name entry, expected KEY=VALUE: ${entry}`,
      });
    }
    const key = entry.slice(0, separatorIndex);
    const value = entry.slice(separatorIndex + 1);
    const replacement = REMOVED_OVERRIDE_KEYS.get(key);
    if (replacement !== undefined) {
      return yield* new StatusOverrideParseError({
        message: `--override-name entry "${entry}" refers to ${key}, which was removed; use ${replacement} instead.`,
      });
    }
    if (!knownKeys.has(key)) {
      continue;
    }
    overrides.set(key, value);
  }
  return overrides;
});

/** The established `"Stopped services:", stopped` slice format. */
function formatStringSlice(items: ReadonlyArray<string>): string {
  return `[${items.join(" ")}]`;
}

export const status = Effect.fn("status")(function* (flags: StatusFlags) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const cliSettings = yield* CommandSettings;
  const telemetryState = yield* TelemetryState;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;

  // `-o` (env|json|toml|yaml|pretty) is a complete format choice and takes priority over
  // `--output-format` — hoisted so the linked-state print gate below and the final render
  // branching share one computation.
  const outputFlagFormat = Option.getOrUndefined(outputFlag);

  yield* Effect.gen(function* () {
    // Resolves the current linked project/branch in every output mode (never fails) so agents
    // driving machine-readable output can discover it without a separate `link`/`branches` call.
    // Runs before any daemon/stack work so the printed line stays visible even if status later
    // fails to reach Docker, and inside the telemetry-ensured scope so an interrupted lookup
    // still flushes telemetry state.
    const linkedState = yield* resolveLinkedState();
    if (
      output.format === "text" &&
      (outputFlagFormat === undefined || outputFlagFormat === "pretty")
    ) {
      yield* output.raw(formatLinkedStateBlock(linkedState));
    }
    if (output.format === "json" || output.format === "stream-json") {
      // Mirrors the linked-project field onto the shared machine error envelope too
      // (`MachineErrorContext`, read by `output.fail`), not just the success payload below —
      // an agent probing a stopped stack needs this on the failure path too. Read optionally so a
      // runtime that doesn't provide the cell just skips the mirroring.
      const machineErrorContext = yield* Effect.serviceOption(MachineErrorContext);
      if (Option.isSome(machineErrorContext)) {
        yield* machineErrorContext.value.set({
          linked_project: linkedStateJsonField(linkedState),
        });
      }
    }

    // 0. A missing/non-directory `--workdir` must fail before any other validation or Docker work.
    yield* validateWorkdirIsDirectory(cliSettings.workdir, fs).pipe(
      Effect.mapError((error) => new StatusWorkdirError({ message: error.message })),
    );

    // 1. A malformed `--override-name` entry must fail before config load or any Docker work,
    // not be masked by a later config or health-check error. `overrides` is only consumed much
    // later, by `statusValuesFromState`.
    const overrides = yield* parseOverrides(flags.overrideName);

    // 2. An absent config.toml is not a hard failure — only a malformed one is; a missing file
    // proceeds with template defaults. `loadLocalProjectContext` also resolves the sanitized
    // project id used below; see its own doc comment for the full rationale.
    yield* loadResolvedConfigSurfacingValueErrors(
      cliSettings.workdir,
      (message) => new StatusConfigLoadError({ message }),
    );
    const context = yield* loadLocalProjectContext(
      cliSettings.workdir,
      (message) => new StatusConfigLoadError({ message }),
    );
    yield* recordLocalProjectOrioleDbTelemetry(context);

    // 3. Config validation runs entirely before the health check/container listing below, so a
    // config error (`InvalidJwtSecretError`, a malformed `SUPABASE_*_PORT`/`_ENABLED` override, a
    // signing-keys-file error) fails here rather than being masked by a Docker/DB error.
    const localState = yield* resolveStatusLocalState(
      context.config,
      context.hostname,
      cliSettings.workdir,
      context.projectEnvValues,
      context.resolvedConfig.loaded.document,
      context.resolvedConfig.hasConfigFile ? context.resolvedConfig.loaded.path : undefined,
    ).pipe(
      Effect.mapError((cause) =>
        cause instanceof CliConfigValueError
          ? cause
          : new StatusInvalidConfigError({ message: cause.message }),
      ),
    );

    // 4. `status` has no --project-id flag: resolution is env → toml → workdir basename, then
    // sanitized to match the same string the Docker label `start` writes (see
    // `cliProjectFilterValue`'s doc comment).
    const projectId = context.projectId;
    const dbContainerId = localDbContainerId(projectId);

    // 5. Skipped entirely with --ignore-health-check. An absent container fails the inspect call
    // itself (a generic inspect error), not the "not running" branch, which only applies to a
    // present-but-stopped container.
    if (!flags.ignoreHealthCheck) {
      const state = yield* inspectContainerState(spawner, dbContainerId).pipe(
        Effect.mapError((cause) => new StatusDbInspectError({ message: cause.message })),
        Effect.tap((inspected) =>
          Effect.annotateCurrentSpan({
            "db.status": inspected.status,
            "db.running": inspected.running,
            ...(inspected.health !== undefined && { "db.health": inspected.health }),
          }),
        ),
        Effect.withSpan("status.inspectDb"),
      );
      if (!state.running) {
        return yield* new StatusDbNotRunningError({
          message: `${dbContainerId} container is not running: ${state.status}`,
        });
      }
      if (state.health !== undefined && state.health !== "healthy") {
        if (!healthCheckCannotExec(state)) {
          return yield* new StatusDbNotReadyError({
            message: `${dbContainerId} ${formatNotReadyReason(state)}`,
          });
        }
        yield* Effect.annotateCurrentSpan("db.health_exec_unavailable", true);
        yield* output.raw(healthCheckExecUnavailableWarning([dbContainerId]), "stderr");
      }
    }

    // 6. List running containers, diff against the service ids config enables,
    // and report any that are stopped.
    const filterValue = cliProjectFilterValue(projectId);
    const runningNames = yield* listContainersByLabel(spawner, {
      projectIdFilter: filterValue,
      all: false,
      format: "names",
    }).pipe(
      Effect.mapError((cause) => new StatusListError({ message: cause.message })),
      Effect.withSpan("status.listContainers"),
    );
    const runningSet = new Set(runningNames);
    const serviceIds = configEnabledServiceIds(context.config, projectId);
    const stopped = serviceIds.filter((id) => !runningSet.has(id));
    yield* Effect.annotateCurrentSpan({
      "service.running_count": serviceContainerIds(projectId).filter((id) => runningSet.has(id))
        .length,
      "service.stopped_count": stopped.length,
      "status.ignore_health_check": flags.ignoreHealthCheck,
    });
    if (stopped.length > 0) {
      yield* output.raw(`Stopped services: ${formatStringSlice(stopped)}\n`, "stderr");
    }

    // 7. Merge health-derived exclusions with the user's --exclude flag.
    const excluded = [...stopped, ...flags.exclude];

    // 8. Applies exclude-based gating on top of the already-validated `localState`; pure and
    // non-throwing (see `gateStatusState`'s doc comment). Reused for both the real and
    // pretty-mode (empty-override) value maps below.
    const containerIds = statusContainerIds(projectId);
    const state = gateStatusState(localState, containerIds, excluded);
    const { values } = statusValuesFromState(state, overrides);

    // The pretty renderer always uses a fresh, empty override map — `--override-name` only
    // affects the env/json/toml/yaml path, never the pretty table — remapped from the
    // already-resolved `state` so it stays consistent without a second (fallible) resolution.
    const renderPretty = Effect.fnUntraced(function* () {
      yield* output.raw(`${aqua("supabase")} local development setup is running.\n\n`, "stderr");
      const pretty = statusValuesFromState(state, new Map());
      yield* output.raw(renderStatusPretty(pretty.values, pretty.names));
    });

    // 9. `-o` takes priority over `--output-format`; only an absent `-o` defers to
    // `--output-format` for json/stream-json. Every non-pretty branch folds in the linked-state
    // fields resolved above (absent entirely when not linked); the pretty table never sees them.
    // `values` spreads last so an `--override-name`-renamed field always wins a key collision
    // with the linked-state extension, never the other way round.
    const valuesWithLinkedState = { ...linkedStateFields(linkedState), ...values };

    if (outputFlagFormat === "env") {
      yield* output.raw(encodeEnv(valuesWithLinkedState) + "\n");
      return;
    }
    if (outputFlagFormat === "json") {
      yield* output.raw(encodeSortedJson(valuesWithLinkedState));
      return;
    }
    if (outputFlagFormat === "toml") {
      yield* output.raw(encodeToml(valuesWithLinkedState) + "\n");
      return;
    }
    if (outputFlagFormat === "yaml") {
      yield* output.raw(encodeYaml(valuesWithLinkedState));
      return;
    }
    if (outputFlagFormat === "pretty") {
      yield* renderPretty();
      return;
    }

    // outputFlagFormat is undefined: defer to --output-format for json/stream-json, otherwise render the
    // grouped rounded-table (the `-o pretty` default).
    if (output.format === "json" || output.format === "stream-json") {
      // `null` when not linked. `values` spreads last so an `--override-name`-renamed field
      // literally named `linked_project` still wins over this extension — same rule as
      // `valuesWithLinkedState` above.
      yield* output.success("", {
        linked_project: linkedStateJsonField(linkedState),
        ...values,
      });
      return;
    }

    yield* renderPretty();
  }).pipe(Effect.ensuring(telemetryState.flush));
});
