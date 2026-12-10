import {
  defaultRuntime,
  isOrioledbVersion,
  orioledbConfigVersion,
  orioledbVersions,
} from "@supabase/stack/internal/artifacts";
import {
  connectionEnv,
  renderStackSummary,
  stackConnections,
  stackEndpoints,
  summaryCredentials,
  type StackServiceView,
} from "../stack-summary.ts";
import { gray } from "../../../../command-internal/colors.ts";
import { currentShellPlatform } from "../../../../command-internal/shell-quote.ts";
import { withProjectFunctionsConfig } from "../../../../command-internal/stack-functions-env.ts";
import { statusEnvPointer } from "./start-summary.format.ts";
import { wideListenAddressWarning } from "../../../../command-internal/stack-listen-address.ts";
import {
  automaticRuntimeNotice,
  containerEngineName,
  selectStackRuntime,
  type StackRuntime,
} from "../../../../command-internal/stack-runtime.ts";
import { RuntimeInfo } from "../../../../shared/runtime/runtime-info.service.ts";
import type { ConfigFormat } from "@supabase/config/effect";
import { Effect, FileSystem, Fiber, Match, Option, Path, Redacted, Ref, Schema } from "effect";
import {
  apiRoute,
  resolveNativePostgresUser,
  type EndpointPortChange,
  type ListenAddress,
  type Observation,
  type PlannedInstance,
  type ServiceCreation,
  type ServiceCreationInput,
  type Stack,
  type StackError,
} from "@supabase/stack/effect";
import { Output } from "../../../../shared/output/output.service.ts";
import { MachineErrorContext } from "../../../../shared/output/machine-error-context.service.ts";
import {
  DebugFlag,
  OutputFlag,
  resolveExperimentalWithProjectEnv,
} from "../../../../command-internal/global-flags.ts";
import { CommandSettings } from "../../../../config/command-settings.service.ts";
import { TelemetryState } from "../../../../telemetry/telemetry-state.service.ts";
import {
  type ConfigFileRef,
  DEFAULT_CONFIG_FILE,
} from "../../../../command-internal/config-advice.ts";
import { loadConfigFileRef } from "../../../../command-internal/config-file-ref.ts";
import { readDbConfig } from "../../../../command-internal/db-config.read.ts";
import { catalogDatabaseServices } from "../../../../command-internal/stack-catalog-setup.ts";
import {
  applyStackWebhooksOnly,
  initializeStackDatabase,
  projectCatalogOverlay,
} from "../../../../command-internal/stack-bootstrap.ts";
import { checkBucketFileSizeLimits } from "../../../../command-internal/storage-bucket-limits.ts";
import { stackStorageCredentialsFor } from "../../../../command-internal/stack-storage.ts";
import {
  hasConfiguredBuckets,
  SeedConfigLoadError,
  seedBucketsRun,
} from "../../../../command-internal/seed-buckets.ts";
import {
  describeConfigLoadFailure,
  loadResolvedConfigContext,
} from "../../../../command-internal/resolved-config-context.ts";
import { CliConfigKeys } from "../../../../config/cli-config-keys.ts";
import type { CliConfigMaterialized } from "../../../../config/cli-config-values.service.ts";
import {
  loadStackConfig,
  stackConfigSuggestion,
  stackEndpointKey,
  stackMajorVersionKey,
  stackUploadsDir,
  type StackEndpointKey,
} from "../../../../command-internal/stack-config.ts";
import type { CliConfig } from "@supabase/config/effect";
import {
  LockResolutionError,
  lockedSelection,
  parseSpecifier,
} from "../../../../command-internal/stack-lock.ts";
import {
  describeStackSelector,
  failedOutcomesDetail,
  mapTargetError,
  otherBranchStacks,
  rejectStackOutput,
  selectStack,
  sharedMemorySuggestion,
  StackApi,
  stackCapabilityForService,
  StackTargetResolver,
} from "../../../../command-internal/stack-target.ts";
import type { StackStartFlags } from "./start.command.ts";
import { StackCommandStartError } from "./start.errors.ts";
import { STACK_START_EXCLUDABLE_CAPABILITIES } from "./start.options.ts";

const validateExclusions = (exclusions: ReadonlyArray<string>) => {
  const supported = new Set<string>(STACK_START_EXCLUDABLE_CAPABILITIES);
  const unknown = exclusions.filter((name) => name !== "database" && !supported.has(name));
  if (unknown.length > 0)
    return Effect.fail(
      new StackCommandStartError({
        reason: "flags",
        message: `Unknown stack capabilities in --exclude: ${unknown.map((name) => JSON.stringify(name)).join(", ")}`,
        suggestion: `Choose from ${STACK_START_EXCLUDABLE_CAPABILITIES.join(", ")}.`,
      }),
    );
  if (exclusions.includes("database"))
    return Effect.fail(
      new StackCommandStartError({
        reason: "flags",
        message: "The database capability cannot be excluded from a stack.",
        suggestion: "Remove database from --exclude.",
      }),
    );
  return Effect.succeed(
    STACK_START_EXCLUDABLE_CAPABILITIES.filter((name) => exclusions.includes(name)),
  );
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/**
 * Names the config setting behind a contested public port: the one configured endpoint pinned to
 * that port number. An automatic port, or a port shared by several settings, gets no suggestion.
 */
const portConflictSuggestion = (
  conflict: StackError["conflict"],
  requested: ReadonlyArray<{ readonly service: string; readonly endpoints?: unknown }>,
  portSaved: boolean,
  configFile: ConfigFileRef,
): string | undefined => {
  if (conflict === undefined) return undefined;
  const settings = new Map<string, StackEndpointKey>();
  for (const { service, endpoints } of requested) {
    if (!isRecord(endpoints)) continue;
    for (const [name, intent] of Object.entries(endpoints)) {
      const setting = stackEndpointKey(service, name);
      if (setting !== undefined && isRecord(intent) && intent.port === conflict.port)
        settings.set(setting.path, setting);
    }
  }
  const [setting, ...rest] = settings.values();
  if (setting === undefined || rest.length > 0) return undefined;
  const choice = `Set \`${setting.path}\` in ${configFile.path} (or ${setting.env[0]}) to a free port.`;
  return portSaved
    ? `${choice} The stack already saved this port (any previous automatic port is released), so the next start uses it once it is free.`
    : choice;
};

interface StackErrorOptions {
  readonly portSaved?: boolean;
  readonly configFile?: ConfigFileRef;
}

const stackError = (
  cause: { readonly message: string } & Partial<Pick<StackError, "outcomes" | "conflict">>,
  members: ReadonlyArray<{ readonly id?: string; readonly service: string }> = [],
  requested: ReadonlyArray<{ readonly service: string; readonly endpoints?: unknown }> = [],
  { portSaved = false, configFile = DEFAULT_CONFIG_FILE }: StackErrorOptions = {},
) => {
  const detail = failedOutcomesDetail(cause, (id) => {
    const service = members.find((member) => member.id === id)?.service;
    return service === undefined ? id : `${service} (${id})`;
  });
  const suggestion =
    portConflictSuggestion(cause.conflict, requested, portSaved, configFile) ??
    sharedMemorySuggestion(`${cause.message}\n${detail ?? ""}`);
  return new StackCommandStartError({
    reason: "stack",
    message: cause.message,
    ...(detail === undefined ? {} : { detail }),
    ...(suggestion === undefined ? {} : { suggestion }),
    cause,
  });
};

// A saved stack keeps its runtime, so only a new stack can switch to native.
const engineUnavailableSuggestion = (
  engine: Exclude<StackRuntime, "native">,
  runtimeInfo: { readonly platform: string; readonly arch: string },
  creating: boolean,
) => {
  const name = containerEngineName(engine);
  const base = `${name} CLI or daemon isn't reachable. Install or start ${name}`;
  return creating &&
    defaultRuntime({ os: runtimeInfo.platform, arch: runtimeInfo.arch }) === "native"
    ? `${base}, or run with --runtime native.`
    : `${base}.`;
};

const stackAcquireError = (
  cause: StackError,
  runtimeContext: {
    readonly selectedRuntime: StackRuntime;
    readonly runtime: { readonly platform: string; readonly arch: string };
    readonly creating: boolean;
    /** The creations the owner's startup re-plans, already saved when its claim fails. */
    readonly replanned?: ReadonlyArray<ServiceCreationInput>;
    readonly configFile: ConfigFileRef;
    /** The listen address this start asked the stack for. */
    readonly listenAddress?: ListenAddress;
  },
) => {
  const base = stackError(cause, [], runtimeContext.replanned, {
    portSaved: runtimeContext.replanned !== undefined,
    configFile: runtimeContext.configFile,
  });
  const { selectedRuntime } = runtimeContext;
  // Docker and Podman stacks reject the loopback-only request, so name the setting that carries it.
  if (
    cause.kind === "configuration" &&
    selectedRuntime !== "native" &&
    runtimeContext.listenAddress === "127.0.0.1"
  )
    return new StackCommandStartError({
      reason: "invalid-config",
      configIssue: "project-config",
      message: base.message,
      suggestion:
        "Remove `[local] listen_address` (or SUPABASE_LOCAL_LISTEN_ADDRESS), or set it to 0.0.0.0. Only the native runtime can listen on 127.0.0.1 alone.",
      cause,
    });
  if (cause.reason !== "runtime-unavailable" || selectedRuntime === "native") return base;
  return new StackCommandStartError({
    reason: "runtime",
    message: base.message,
    ...(base.detail === undefined ? {} : { detail: base.detail }),
    suggestion: engineUnavailableSuggestion(
      selectedRuntime,
      runtimeContext.runtime,
      runtimeContext.creating,
    ),
    cause: base.cause,
  });
};

const loadStartConfig = Effect.fn("experimental.stack.start.loadConfig")(
  function* (
    projectRoot: string,
    fs: FileSystem.FileSystem,
    path: Path.Path,
    selection: ReturnType<typeof lockedSelection>,
    frozen: boolean,
  ) {
    const config = yield* loadStackConfig(projectRoot, {
      selection,
      frozen,
      publishesLock: true,
    });
    const keys = yield* config.keys;
    const toml = yield* readDbConfig(fs, path, projectRoot);
    /* The pair is read and checked here, before a stack or owner exists. */
    const apiTls = yield* config.apiTls;
    return { config, keys, toml, apiTls };
  },
  Effect.mapError(
    (error) =>
      new StackCommandStartError({
        ...(Schema.is(LockResolutionError)(error)
          ? { reason: "lock" as const }
          : { reason: "invalid-config" as const, configIssue: "project-config" as const }),
        message: error.message,
        suggestion: stackConfigSuggestion(error),
        cause: error,
      }),
  ),
);

const sameKinds = (
  left: ReadonlyArray<{ readonly service: string }>,
  right: ReadonlyArray<{ readonly service: string }>,
): boolean => {
  const leftKinds = new Set(left.map(({ service }) => service));
  const rightKinds = new Set(right.map(({ service }) => service));
  return leftKinds.size === rightKinds.size && [...leftKinds].every((kind) => rightKinds.has(kind));
};

/**
 * Whether this set of requested services would run Studio without the REST API it depends on.
 * The single source of truth for that dependency: the real `--exclude` guard validates against
 * it to reject a request that would otherwise leave Studio stranded.
 */
const studioNeedsRest = (requestedServices: ReadonlyArray<{ readonly service: string }>): boolean =>
  requestedServices.some(({ service }) => service === "studio") &&
  !requestedServices.some(({ service }) => service === "rest");

const endpointPortLabel = (endpoints: unknown, name: string): string => {
  const intent = isRecord(endpoints) ? endpoints[name] : undefined;
  const port = isRecord(intent) ? intent.port : undefined;
  return port === "auto" ? "automatic" : typeof port === "number" ? String(port) : "unset";
};

const databaseVersionOf = (creation: ServiceCreation | ServiceCreationInput | undefined): string =>
  creation?.service === "database" ? creation.pin.upstreamVersion : "unknown";

const databaseReleaseOf = (creation: ServiceCreation | ServiceCreationInput | undefined): string =>
  creation?.service === "database"
    ? `${creation.pin.upstreamVersion}-r${creation.pin.revision}`
    : "unknown";

const majorVersionOf = (version: string): string => version.split(".")[0] ?? version;

/** The `db.orioledb_version` value behind a database artifact version, or `unset` for stock. */
const orioledbVersionOf = (version: string): string =>
  isOrioledbVersion(version) ? orioledbConfigVersion(version) : "unset";

/** Renders a dotted config key as its TOML section/key pair, e.g. `[db] major_version`; JSON keeps the dotted path. */
const formatConfigPath = (path: string, format: ConfigFormat): string => {
  if (format === "json") return path;
  const segments = path.split(".");
  const key = segments.pop();
  return `[${segments.join(".")}] ${key}`;
};

/** The display key for a setting: its env var when that's what overrides it, else its config key. */
const settingKeyLabel = (
  setting: StackEndpointKey,
  originAt: CliConfigMaterialized["originAt"],
  format: ConfigFormat,
): string => {
  const { tier } = originAt(setting.path);
  return tier === "shell" || tier === "projectEnv"
    ? (setting.env[0] ?? formatConfigPath(setting.path, format))
    : formatConfigPath(setting.path, format);
};

/**
 * One setting behind an incompatible path, reported as the JSON/stream-json error envelope's
 * `stack_changes` entries. `editable` marks whether `key` is a
 * config key or env var the user can revert, or plain wording otherwise.
 */
interface StructuredSettingChange {
  readonly service: string;
  readonly path: string;
  readonly key: string;
  readonly saved: string;
  readonly requested: string;
  readonly editable: boolean;
}

const describeSettingChange = (
  service: PlannedInstance["service"],
  path: string,
  savedCreation: ServiceCreation | undefined,
  requestedCreation: ServiceCreationInput | undefined,
  originAt: CliConfigMaterialized["originAt"],
  databaseFromServices: boolean,
  format: ConfigFormat,
): StructuredSettingChange | ReadonlyArray<StructuredSettingChange> => {
  if (service === "database" && path === "pin") {
    const savedVersion = databaseVersionOf(savedCreation);
    const requestedVersion = databaseVersionOf(requestedCreation);
    const savedMajor = majorVersionOf(savedVersion);
    const requestedMajor = majorVersionOf(requestedVersion);
    const savedOrioledb = orioledbVersionOf(savedVersion);
    const requestedOrioledb = orioledbVersionOf(requestedVersion);
    if (databaseFromServices)
      return [
        {
          service,
          path,
          key: formatConfigPath("local.services.database.version", format),
          saved: databaseReleaseOf(savedCreation),
          requested: databaseReleaseOf(requestedCreation),
          editable: true,
        },
      ];
    const changes: Array<StructuredSettingChange> = [];
    if (savedMajor !== requestedMajor)
      changes.push({
        service,
        path,
        key: settingKeyLabel(stackMajorVersionKey, originAt, format),
        saved: savedMajor,
        requested: requestedMajor,
        editable: true,
      });
    if (savedOrioledb !== requestedOrioledb)
      changes.push({
        service,
        path,
        key: settingKeyLabel(CliConfigKeys.db.orioledbVersion, originAt, format),
        saved: savedOrioledb,
        requested: requestedOrioledb,
        // A catalog upgrade can retire the saved build, which the config then rejects.
        editable: savedOrioledb === "unset" || orioledbVersions().includes(savedOrioledb),
      });
    return changes;
  }
  const endpointName = path.startsWith("endpoints.") ? path.split(".")[1] : undefined;
  const setting = endpointName === undefined ? undefined : stackEndpointKey(service, endpointName);
  if (endpointName !== undefined && setting !== undefined)
    return {
      service,
      path,
      key: settingKeyLabel(setting, originAt, format),
      saved: endpointPortLabel(savedCreation?.endpoints, endpointName),
      requested: endpointPortLabel(requestedCreation?.endpoints, endpointName),
      editable: true,
    };
  // No config key or env var covers this path: name it plainly instead of implying a
  // setting the user could edit.
  return {
    service,
    path,
    key: `${service} ${path}`,
    saved: "changed",
    requested: "changed",
    editable: false,
  };
};

/** Whether `[local.services]` names a published database release, which `[db]` settings no longer select. */
const databasePublishedBy = (source: CliConfig): boolean => {
  const services = source.local?.services;
  const version = services?.database?.version ?? services?.default?.version;
  return version !== undefined && parseSpecifier(version).kind === "release";
};

/** Every incompatible path across every rejected saved member, as one structured list. */
const incompatibleSettingChanges = (
  planned: ReadonlyArray<PlannedInstance>,
  savedConfigById: ReadonlyMap<string, ServiceCreation>,
  requested: ReadonlyArray<ServiceCreationInput>,
  originAt: CliConfigMaterialized["originAt"],
  databaseFromServices: boolean,
  format: ConfigFormat,
): ReadonlyArray<StructuredSettingChange> =>
  planned
    .filter((entry) => entry.member && entry.change === "incompatible")
    .flatMap((entry) =>
      // Narrowed by the filter above; `Extract` isn't inferred through `.filter`.
      entry.change === "incompatible"
        ? entry.paths.flatMap((path) =>
            describeSettingChange(
              entry.service,
              path,
              savedConfigById.get(entry.id),
              requested.find((creation) => creation.service === entry.service),
              originAt,
              databaseFromServices,
              format,
            ),
          )
        : [],
    );

/** One deduplicated text line per distinct setting change (shared API port lines collapse to one). */
const settingChangeLines = (
  changes: ReadonlyArray<StructuredSettingChange>,
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const lines: Array<string> = [];
  for (const change of changes) {
    const line = `${change.key}: saved ${change.saved}, requested ${change.requested}`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
};

const dedupe = (values: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(values)];

/**
 * The exact `supabase stack destroy` invocation that recreates this stack. Always targets the
 * full ID: a name re-resolves against the caller's current `--workdir`, which can point at a
 * different project's stack of the same name. Omits `--yes` on purpose, since destroying deletes
 * local database data.
 */
const destroyCommandFor = (id: string): string => `supabase stack destroy --stack ${id}`;

/** The revert clause for the editable keys among a rejection's changes, or `undefined` for none. */
const revertAdvice = (editableKeys: ReadonlyArray<string>): string | undefined =>
  editableKeys.length === 0
    ? undefined
    : editableKeys.length === 1
      ? `Revert ${editableKeys[0]} to its saved value`
      : "Revert the settings listed to their saved values";

/** Rejects every saved member whose endpoints or database line or major the request would change. */
const incompatibleChange = (
  planned: ReadonlyArray<PlannedInstance>,
  savedConfigById: ReadonlyMap<string, ServiceCreation>,
  requested: ReadonlyArray<ServiceCreationInput>,
  originAt: CliConfigMaterialized["originAt"],
  databaseFromServices: boolean,
  format: ConfigFormat,
  stackIdentity: { readonly id: string; readonly name?: string },
  ownerLive: boolean,
):
  | {
      readonly error: StackCommandStartError;
      readonly changes: ReadonlyArray<StructuredSettingChange>;
      /** The destroy invocation, when recreating the stack is among the remedies. */
      readonly command: string | undefined;
    }
  | undefined => {
  const changes = incompatibleSettingChanges(
    planned,
    savedConfigById,
    requested,
    originAt,
    databaseFromServices,
    format,
  );
  if (changes.length === 0) return undefined;
  const lines = settingChangeLines(changes);
  const command = destroyCommandFor(stackIdentity.id);
  const nameNote = stackIdentity.name === undefined ? "" : ` (stack ${stackIdentity.name})`;
  const revert = revertAdvice(
    dedupe(changes.filter((change) => change.editable).map(({ key }) => key)),
  );
  const nonEditable = dedupe(changes.filter((change) => !change.editable).map(({ key }) => key));
  const destroyClause = `\`${command}\`${nameNote} to recreate the stack — this permanently deletes its local database data.`;
  // A live idle owner never re-plans, but a fresh owner's start re-plans the members the planner
  // marks endpoints-only, so a stop and start resolves them without deleting data.
  const replannable =
    ownerLive &&
    planned.every(
      (entry) => !entry.member || entry.change !== "incompatible" || entry.endpointsOnly,
    );
  // A non-editable change blocks start whatever else changed, so destroy is the only way out.
  const suggestion = replannable
    ? `Run \`supabase stack stop --stack ${stackIdentity.id}\`, then \`supabase stack start --stack ${stackIdentity.id}\` to apply the new ports.`
    : nonEditable.length > 0 || revert === undefined
      ? `This CLI release starts a different ${nonEditable.join(" and ")} than the saved stack. Run ${destroyClause}`
      : `${revert} to keep the stack and its data, or run ${destroyClause}`;
  return {
    changes,
    command: replannable ? undefined : command,
    error: new StackCommandStartError({
      reason: "invalid-config",
      configIssue: "saved-stack-changes",
      message: `The saved stack cannot adopt these changes: ${lines.join("; ")}`,
      suggestion,
    }),
  };
};

const selectedCreations = (
  creations: ReadonlyArray<ServiceCreationInput>,
  exclusions: ReadonlyArray<string>,
) =>
  creations.filter((creation) => {
    const capability = stackCapabilityForService(creation.service);
    return !exclusions.includes(capability);
  });

/** Names a changed endpoint the way the connection summary does: `api`, or `service.endpoint`. */
const endpointLabel = (change: EndpointPortChange) =>
  change.endpoint === "http" && apiRoute(change.service) !== undefined
    ? "api"
    : `${change.service}.${change.endpoint}`;

/** The JSON `endpoints` keys a change moves: every HTTP key on the shared API listener, else its own. */
const endpointKeys = (change: EndpointPortChange, reported: ReadonlyArray<string>) =>
  endpointLabel(change) !== "api"
    ? [`${change.service}.${change.endpoint}`]
    : reported.filter((key) => {
        const [service, endpoint] = key.split(".");
        return endpoint === "http" && service !== undefined && apiRoute(service) !== undefined;
      });

const isServing = (status: Pick<Observation, "lifecycle" | "health">) =>
  status.lifecycle === "running" && status.health === "healthy";

const startReport = Effect.fn("experimental.stack.start.report")(function* (
  stack: Pick<Stack, "composition">,
  instances: ReadonlyArray<{
    readonly id: string;
    readonly service: ServiceCreation["service"];
    readonly status: Effect.Effect<Observation, StackError>;
  }>,
) {
  const { members } = yield* stack.composition.describe;
  const activation = new Map(members.map((member) => [member.id, member.activation]));
  const views = yield* Effect.forEach(instances, (instance) =>
    instance.status.pipe(
      Effect.map((observation): StackServiceView => ({
        service: instance.service,
        observation,
        activation: activation.get(instance.id),
      })),
    ),
  );
  return { views, endpoints: stackEndpoints(views) };
}, Effect.mapError(stackError));

/** Starts the selected managed stack and applies the local database overlays. */
export const stackStart = Effect.fn("experimental.stack.start")(function* (flags: StackStartFlags) {
  const telemetryState = yield* TelemetryState;
  const body = Effect.gen(function* () {
    const output = yield* Output;
    const settings = yield* CommandSettings;
    const resolver = yield* StackTargetResolver;
    const stackApi = yield* StackApi;
    const outputFlag = yield* Effect.serviceOption(OutputFlag);
    const debug = yield* DebugFlag;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* rejectStackOutput(outputFlag).pipe(
      Effect.mapError(mapTargetError((props) => new StackCommandStartError(props))),
    );
    const exclusions = yield* validateExclusions(flags.exclude);
    const selected = yield* selectStack(flags.stack);
    const target = yield* resolver
      .resolve({ projectRoot: settings.workdir, ...selected, runtime: flags.runtime })
      .pipe(Effect.mapError(mapTargetError((props) => new StackCommandStartError(props))));
    const configFile = yield* loadConfigFileRef(target.projectRoot);
    const runtime = yield* RuntimeInfo;
    const selectedRuntime = yield* selectStackRuntime(target.runtime).pipe(
      Effect.mapError(
        (error) =>
          new StackCommandStartError({
            reason: error.reason === "native-unsupported" ? "flags" : "runtime",
            message: error.message,
            suggestion: error.suggestion,
            cause: error,
          }),
      ),
    );
    const postgresUser = yield* resolveNativePostgresUser(selectedRuntime);
    const ensurePostgresUser = Match.valueTags(postgresUser, {
      Unavailable: (unavailable) =>
        new StackCommandStartError({
          reason: "lifecycle",
          message: unavailable.message,
          suggestion: unavailable.suggestion,
        }),
      StepDown: (stepDown) => output.info(stepDown.message),
      NotNeeded: () => Effect.void,
    });
    // Resolving the lock may rewrite it, so the start config loads at most once.
    const startConfig = yield* Effect.cached(
      loadStartConfig(
        target.projectRoot,
        fs,
        path,
        lockedSelection({ frozen: flags.frozen, output }),
        flags.frozen,
      ),
    );
    if (target.id === undefined || !target.hostRunning) yield* startConfig;
    // Buckets are seeded only into an empty composition, so only such a start checks their limits.
    const checkSeededBucketLimits = (
      config: Effect.Success<ReturnType<typeof loadStartConfig>>["config"],
    ) =>
      config.source.storage.enabled && !exclusions.includes("storage")
        ? checkBucketFileSizeLimits({ config: config.source, document: config.document }).pipe(
            Effect.mapError(
              (error) =>
                new StackCommandStartError({
                  reason: "invalid-config",
                  configIssue: "project-config",
                  message: error.message,
                  cause: error,
                }),
            ),
          )
        : Effect.void;
    if (target.id === undefined) {
      yield* checkSeededBucketLimits((yield* startConfig).config);
      yield* ensurePostgresUser;
      const others = yield* otherBranchStacks(target.projectRoot, target.name);
      if (others !== undefined)
        yield* output.info(
          `Creating a new stack for this branch. This project has stacks on other branches: ${others}.`,
        );
    }
    const stateRoot = path.join(settings.supabaseHome, "stacks");
    const cacheRoot = path.join(settings.supabaseHome, "cache", "stack");
    const resolveRequested = (
      stackId: string,
      config: Effect.Success<ReturnType<typeof loadStartConfig>>["config"],
      warn = true,
    ) =>
      Effect.gen(function* () {
        const creations = yield* config.creations(stackId).pipe(
          Effect.mapError(
            (error) =>
              new StackCommandStartError({
                reason: "invalid-config",
                configIssue: "service-config",
                message: error.message,
                cause: error,
              }),
          ),
        );
        return yield* Effect.forEach(selectedCreations(creations, exclusions), (creation) =>
          withProjectFunctionsConfig(creation, { warn, debug }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new StackCommandStartError({
                reason: "invalid-config",
                configIssue: "functions-env",
                message: cause.message,
                cause,
              }),
          ),
        );
      });
    // The requested creations travel into the owner's own startup: a freshly spawned owner
    // re-plans and commits a changed endpoint's port while it alone holds the stack's lease,
    // before it registers endpoint namespaces from the saved state. An owner that is already live
    // ignores them and keeps applying endpoint changes only after stop and start, so the liveness
    // observed above never decides whether a replacement owner that wins a stop race re-plans. A
    // configuration that cannot resolve only fails a start whose owner was not running; a lock
    // failure fails either way.
    const resolveForReplan = (stackId: string) =>
      Effect.gen(function* () {
        const loaded = yield* startConfig;
        /* A running owner ignores these creations, so this resolve stays silent. A start that
           applies the env under that owner resolves it again below and warns there. */
        return yield* resolveRequested(stackId, loaded.config, !target.hostRunning);
      });
    const requestedForReplan =
      target.id === undefined
        ? undefined
        : target.hostRunning
          ? yield* resolveForReplan(target.id).pipe(
              Effect.catchIf(
                (error) => error.reason !== "lock",
                () => Effect.void,
              ),
            )
          : yield* resolveForReplan(target.id);
    // A running owner whose config no longer loads keeps its saved address, as `requestedForReplan`
    // keeps its creations. A native start without the setting asks for loopback, so it also
    // reverts a stack that was widened; a container engine always listens on every interface and
    // rejects a loopback request, so it carries the configured value as is.
    const loadedForOpen =
      target.id !== undefined && target.hostRunning
        ? yield* startConfig.pipe(
            Effect.catchIf(
              (error) => error.reason !== "lock",
              () => Effect.void,
            ),
          )
        : yield* startConfig;
    const configuredListenAddress = loadedForOpen?.config.listenAddress;
    const listenAddress =
      loadedForOpen !== undefined && selectedRuntime === "native"
        ? (configuredListenAddress ?? "127.0.0.1")
        : configuredListenAddress;
    const startupComplete = yield* Ref.make(false);
    const stack = yield* Effect.acquireRelease(
      target.id === undefined
        ? stackApi.create({
            projectRoot: target.projectRoot,
            stateRoot,
            cacheRoot,
            runtime: selectedRuntime,
            startOwner: true,
            ...(listenAddress === undefined ? {} : { listenAddress }),
            ...(target.name === undefined ? {} : { name: target.name }),
          })
        : stackApi.open({
            id: target.id,
            stateRoot,
            cacheRoot,
            startOwner: true,
            ...(listenAddress === undefined ? {} : { listenAddress }),
            ...(requestedForReplan === undefined ? {} : { requestedCreations: requestedForReplan }),
          }),
      (stack) =>
        Ref.get(startupComplete).pipe(
          Effect.flatMap((complete) =>
            complete || target.hostRunning
              ? Effect.void
              : stack.stop.pipe(
                  Effect.catch((error) =>
                    output.raw(
                      `Failed to stop stack host ${stack.id}: ${error.message}. Run supabase stack stop --stack ${stack.id} to stop it.\n`,
                      "stderr",
                    ),
                  ),
                ),
          ),
        ),
    ).pipe(
      Effect.mapError((cause) =>
        stackAcquireError(cause, {
          selectedRuntime,
          runtime,
          creating: target.id === undefined,
          configFile,
          ...(listenAddress === undefined ? {} : { listenAddress }),
          ...(requestedForReplan === undefined ? {} : { replanned: requestedForReplan }),
        }),
      ),
    );
    const statusPointer = statusEnvPointer(
      {
        explicitWorkdir: settings.explicitWorkdir,
        projectRoot: target.projectRoot,
        /* A stack selected by ID keeps its full ID, which stays unique as more stacks are added. */
        ...(target.name !== undefined
          ? { stack: target.name }
          : selected.stack === undefined
            ? {}
            : { stack: stack.id }),
      },
      currentShellPlatform(),
    );
    // Set once a fully stopped stack's owner reports the endpoint changes it applied at its own
    // startup; a stack that was already running never re-plans, so this stays empty for it.
    let endpointChanges: ReadonlyArray<EndpointPortChange> = [];
    const printReady = (report: Effect.Success<ReturnType<typeof startReport>>, message: string) =>
      Effect.gen(function* () {
        const credentials = yield* summaryCredentials(stack.credentials.get, output.warn);
        const connections = stackConnections(
          report.views.filter(({ activation }) => activation !== undefined),
        );
        const env = connectionEnv(connections, credentials);
        if (output.format !== "text")
          return yield* output.success(message, {
            id: stack.id,
            runtime: selectedRuntime,
            endpoints: report.endpoints,
            lazy_services: report.views
              .filter(({ activation }) => activation === "lazy")
              .map(({ service }) => service),
            env,
            ...(endpointChanges.length === 0
              ? {}
              : {
                  endpoint_changes: endpointChanges.map((change) => ({
                    endpoint: endpointLabel(change),
                    keys: endpointKeys(change, Object.keys(report.endpoints)),
                    from: change.from,
                    to: change.to,
                  })),
                }),
          });
        if (message.length > 0) yield* output.success(message);
        yield* output.raw(
          `\n${renderStackSummary(report.views, credentials)}\n${gray(`Runtime: ${selectedRuntime}`, process.stdout)}\nRun ${statusPointer} to export these values as environment variables.\n`,
        );
      });
    const reportReady = (report: Effect.Success<ReturnType<typeof startReport>>, message: string) =>
      Effect.gen(function* () {
        const warning = yield* wideListenAddressWarning(stack, selectedRuntime).pipe(
          Effect.mapError(stackError),
        );
        yield* printReady(report, message);
        if (warning !== undefined) yield* output.warn(warning);
      });
    const named = describeStackSelector(selected);
    const selectedFlags = named === undefined ? "" : ` ${named.flags}`;
    const runtimeNotice =
      target.id === undefined
        ? automaticRuntimeNotice(target.runtime, selectedRuntime, selectedFlags)
        : undefined;
    if (runtimeNotice !== undefined) yield* output.info(runtimeNotice);
    const existingServices = yield* stack.services.list.pipe(Effect.mapError(stackError));
    const composition = yield* stack.composition.describe.pipe(Effect.mapError(stackError));
    const currentInstances = yield* Effect.forEach(composition.members, ({ id }) =>
      stack.services.get(id).pipe(Effect.mapError(stackError)),
    );
    const currentStatuses = yield* Effect.forEach(currentInstances, (instance) =>
      instance.status.pipe(Effect.mapError(stackError)),
    );
    const primaryDatabase = currentInstances.find((instance) => instance.service === "database");
    const databaseStatus = currentStatuses.find(({ id }) => id === primaryDatabase?.id);
    const fullyStarted =
      databaseStatus !== undefined &&
      isServing(databaseStatus) &&
      currentStatuses.every((status) =>
        status.lifecycle === "running"
          ? isServing(status)
          : status.lifecycle !== "starting" && status.wakeEnabled,
      );
    if (fullyStarted) {
      yield* Effect.annotateCurrentSpan({ "stack.path": "already-running" });
      yield* Ref.set(startupComplete, true);
      yield* reportReady(
        yield* startReport(stack, currentInstances),
        "Stack is already running with its current services. Run `supabase stack stop`, then `supabase stack start` to apply configuration or service-selection changes.",
      );
      return stack.id;
    }
    const resumable =
      primaryDatabase !== undefined &&
      databaseStatus?.lifecycle === "running" &&
      currentStatuses.every(
        ({ lifecycle, wakeEnabled }) =>
          lifecycle === "running" || lifecycle === "starting" || wakeEnabled,
      );
    if (resumable) {
      yield* Effect.annotateCurrentSpan({
        "stack.path": "resume",
        "stack.service_count": currentInstances.length,
      });
      yield* output.info(
        "Resuming the saved stack services. Run `supabase stack stop`, then `supabase stack start` to apply configuration or service-selection changes.",
      );
      const starting = yield* output.task("Starting local Supabase stack...");
      yield* primaryDatabase.ready.pipe(
        Effect.tapError((error) => starting.fail(error.message)),
        Effect.mapError(stackError),
      );
      yield* stack.composition.start.pipe(
        Effect.tapError((error) => starting.fail(error.message)),
        Effect.mapError((error) => stackError(error, currentInstances)),
      );
      // Composition start awaits only eager members; lazy members that are up must be ready too.
      const active = new Set(
        currentStatuses
          .filter(({ lifecycle }) => lifecycle === "running" || lifecycle === "starting")
          .map(({ id }) => id),
      );
      yield* Effect.forEach(
        currentInstances.filter(({ id }) => active.has(id)),
        (instance) => instance.ready,
        { concurrency: "unbounded", discard: true },
      ).pipe(
        Effect.tapError((error) => starting.fail(error.message)),
        Effect.mapError(stackError),
      );
      yield* Ref.set(startupComplete, true);
      const report = yield* startReport(stack, currentInstances).pipe(
        Effect.tapError((error) => starting.fail(error.message)),
      );
      yield* starting.succeed("Stack is ready.");
      yield* reportReady(report, "");
      return stack.id;
    }
    const fullyStopped = currentStatuses.every(
      ({ lifecycle, wakeEnabled }) => lifecycle === "stopped" && !wakeEnabled,
    );
    if (!fullyStopped)
      return yield* new StackCommandStartError({
        reason: "lifecycle",
        message: "The stack is in a partial lifecycle state",
        suggestion: "Run supabase stack stop, then supabase stack start to recover the stack.",
      });
    endpointChanges = yield* stack.startupEndpointChanges.pipe(Effect.mapError(stackError));
    for (const change of endpointChanges)
      yield* output.info(`${endpointLabel(change)}: ${change.from} → ${change.to}`);
    if (target.id !== undefined) yield* ensurePostgresUser;
    const shadowDatabase =
      composition.members.length === 0
        ? existingServices.find((instance) => instance.service === "database")
        : undefined;
    if (shadowDatabase !== undefined)
      return yield* new StackCommandStartError({
        reason: "lifecycle",
        message: "A standalone database exists outside the saved stack composition",
        suggestion: "Destroy the standalone database before starting this stack.",
      });
    const { config, keys, toml, apiTls } = yield* startConfig;
    if (target.id !== undefined && composition.members.length === 0)
      yield* checkSeededBucketLimits(config);
    // Reuses the creations resolved for a fresh owner's re-plan above instead of reading the
    // Functions dotenv a second time. A new stack has none yet, and a live owner's were resolved
    // silently, so both resolve here with warnings.
    const requested =
      requestedForReplan === undefined || target.hostRunning
        ? yield* resolveRequested(stack.id, config)
        : requestedForReplan;
    if (studioNeedsRest(requested))
      return yield* new StackCommandStartError({
        reason: "flags",
        message: "Studio cannot be started without the REST API capability",
        suggestion: "Remove --exclude rest or also exclude studio.",
      });
    const requestedDatabase = requested.find((creation) => creation.service === "database");
    const savedCredentials = yield* stack.credentials.get.pipe(Effect.mapError(stackError));
    if (requestedDatabase?.service === "database" && savedCredentials !== undefined) {
      const rootKey = requestedDatabase.config.rootKey;
      if (rootKey !== undefined && Redacted.value(rootKey) !== savedCredentials.postgresRootKey)
        return yield* new StackCommandStartError({
          reason: "invalid-config",
          configIssue: "credentials-conflict",
          message: "The configured Postgres root key conflicts with the saved stack credentials",
        });
    }
    if (requested.some(({ service }) => service === "storage"))
      yield* fs
        .makeDirectory(stackUploadsDir(path, settings.supabaseHome, stack.id), {
          recursive: true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new StackCommandStartError({
                reason: "filesystem",
                message: `Unable to create the Storage uploads directory: ${cause.message}`,
                cause,
              }),
          ),
        );
    if (requested.some(({ service }) => service === "functions"))
      yield* fs
        .makeDirectory(path.join(target.projectRoot, "supabase", "functions"), { recursive: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new StackCommandStartError({
                reason: "filesystem",
                message: `Unable to create the Functions directory: ${cause.message}`,
                cause,
              }),
          ),
        );
    if (requested.some(({ service }) => service === "studio"))
      yield* fs
        .makeDirectory(path.join(target.projectRoot, "supabase", "snippets"), { recursive: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new StackCommandStartError({
                reason: "filesystem",
                message: `Unable to create the Studio snippets directory: ${cause.message}`,
                cause,
              }),
          ),
        );
    const initialComposition = composition.members.length === 0;
    const serviceKindsChanged = !sameKinds(currentInstances, requested);
    // `requested` is the whole desired composition (exclusions already applied), not a partial
    // comparison, so an excluded sibling's saved port must not anchor a shared endpoint's port.
    const planned = yield* stack.composition
      .plan(requested, { requestKind: "complete" })
      .pipe(Effect.mapError(stackError));
    const stackIdentity = {
      id: stack.id,
      ...(target.name === undefined ? {} : { name: target.name }),
    };
    const savedConfigById = new Map(currentStatuses.map(({ id, config: saved }) => [id, saved]));
    const rejected = incompatibleChange(
      planned,
      savedConfigById,
      requested,
      config.originAt,
      databasePublishedBy(config.source),
      configFile.format,
      stackIdentity,
      target.hostRunning,
    );
    if (rejected !== undefined) {
      const machineErrorContext = yield* Effect.serviceOption(MachineErrorContext);
      if (Option.isSome(machineErrorContext))
        yield* machineErrorContext.value.set({
          stack_changes: rejected.changes,
          ...(rejected.command === undefined ? {} : { recreate_command: rejected.command }),
        });
      return yield* rejected.error;
    }
    const reuseIds: Array<string> = planned.filter(({ member }) => member).map(({ id }) => id);
    for (const creation of requested) {
      if (currentInstances.some(({ service }) => service === creation.service)) continue;
      const candidates = [];
      for (const candidate of planned) {
        if (
          candidate.member ||
          candidate.service !== creation.service ||
          candidate.change === "incompatible"
        )
          continue;
        const status = yield* stack.services.get(candidate.id).pipe(
          Effect.flatMap((instance) => instance.status),
          Effect.asSome,
          Effect.catchTag("StackError", () => Effect.succeedNone),
        );
        if (
          Option.isSome(status) &&
          status.value.lifecycle === "stopped" &&
          !status.value.wakeEnabled
        )
          candidates.push(candidate);
      }
      if (candidates.length > 1)
        return yield* new StackCommandStartError({
          reason: "lifecycle",
          message: `Multiple stopped ${creation.service} instances match this stack configuration`,
          suggestion: "Remove the unused stack service, then retry.",
        });
      const candidate = candidates[0];
      if (candidate !== undefined) reuseIds.push(candidate.id);
    }
    yield* Effect.annotateCurrentSpan({
      "stack.path": "start",
      "stack.service_count": requested.length,
      "stack.initial_composition": initialComposition,
      "stack.service_kinds_changed": serviceKindsChanged,
    });
    const starting = yield* output.task("Starting local Supabase stack...");
    const members = yield* stack.composition
      .supabase(requested, {
        keys,
        eager: flags.eager,
        ...(apiTls === undefined ? {} : { apiTls }),
        ...(reuseIds.length === 0 ? {} : { reuseIds }),
      })
      .pipe(
        Effect.tapError((error) => starting.fail(error.message)),
        Effect.mapError((error) => stackError(error, requested, requested, { configFile })),
      );
    if (initialComposition) {
      const existingIds = new Set(existingServices.map(({ id }) => id));
      const owned = members.filter(({ id }) => !existingIds.has(id));
      const cleanupInitialSafe = Effect.gen(function* () {
        yield* stack.composition.stop;
        yield* stack.composition.configure({ members: [], dependencies: [] });
        yield* Effect.forEach(
          owned,
          (instance) =>
            instance.destroy.pipe(
              Effect.catch((error) =>
                output.raw(
                  `Failed to remove initial ${instance.service} instance ${instance.id}: ${error.message}. Run supabase stack destroy --stack ${stack.id} before retrying.\n`,
                  "stderr",
                ),
              ),
            ),
          { discard: true },
        );
      }).pipe(
        Effect.catch((error) =>
          output.raw(
            `Failed to clean up initial stack ${stack.id}: ${error.message}. Run supabase stack destroy --stack ${stack.id} before retrying.\n`,
            "stderr",
          ),
        ),
      );
      yield* Effect.addFinalizer(() =>
        Ref.get(startupComplete).pipe(
          Effect.flatMap((complete) => (complete ? Effect.void : cleanupInitialSafe)),
        ),
      );
    }
    const database = members.find((instance) => instance.service === "database");
    if (database === undefined)
      return yield* new StackCommandStartError({
        reason: "invalid-config",
        configIssue: "missing-database",
        message: "The stack composition has no database service",
      });
    const preparation =
      flags.preparation === "background"
        ? yield* Effect.forEach(
            members,
            (member) => member.prepare.pipe(Effect.mapError(stackError), Effect.forkScoped),
            { concurrency: "unbounded" },
          )
        : [];
    yield* database.start.pipe(
      Effect.tapError((error) => starting.fail(error.message)),
      Effect.mapError(stackError),
    );
    yield* database.ready.pipe(
      Effect.tapError((error) => starting.fail(error.message)),
      Effect.mapError(stackError),
    );
    const stackCredentials = yield* stack.credentials.get.pipe(Effect.mapError(stackError));
    if (stackCredentials === undefined)
      return yield* new StackCommandStartError({
        reason: "invalid-config",
        configIssue: "missing-credentials",
        message: "The stack has no saved credentials",
      });
    if (initialComposition || serviceKindsChanged) {
      yield* Effect.annotateCurrentSpan({ "stack.migrations_applied": true });
      const migrations = initialComposition
        ? {
            workdir: target.projectRoot,
            toml,
            experimental: yield* resolveExperimentalWithProjectEnv({ ...toml.projectEnv }),
          }
        : undefined;
      yield* initializeStackDatabase({
        target: {
          stack,
          database,
          databaseServices: catalogDatabaseServices(requested),
          selection: config.selection,
        },
        ...(migrations === undefined
          ? {}
          : { overlay: projectCatalogOverlay(toml, target.projectRoot), migrations }),
      }).pipe(
        Effect.tapError((error) => starting.fail(error.message)),
        Effect.mapError(stackError),
      );
    }
    if (!initialComposition)
      yield* applyStackWebhooksOnly(database, toml.webhooksEnabled).pipe(
        Effect.tapError((error) => starting.fail(error.message)),
        Effect.mapError(stackError),
      );
    if (initialComposition) {
      const storage = members.find((instance) => instance.service === "storage");
      if (storage !== undefined) {
        const context = yield* loadResolvedConfigContext(target.projectRoot).pipe(
          Effect.mapError(
            (cause) => new SeedConfigLoadError({ message: describeConfigLoadFailure(cause) }),
          ),
        );
        if (hasConfiguredBuckets(context.config)) {
          yield* Effect.annotateCurrentSpan({ "stack.storage_seeded": true });
          yield* storage.start.pipe(
            Effect.tapError((error) => starting.fail(error.message)),
            Effect.mapError(stackError),
          );
          yield* storage.ready.pipe(
            Effect.tapError((error) => starting.fail(error.message)),
            Effect.mapError(stackError),
          );
          const apiTls = yield* stack.apiTls.get.pipe(Effect.mapError(stackError));
          const credentials = yield* stackStorageCredentialsFor(
            storage,
            stackCredentials.serviceRoleKey,
            apiTls?.cert,
          ).pipe(Effect.mapError(stackError));
          yield* seedBucketsRun({
            projectRef: "",
            emitSummary: false,
            interactive: false,
            yes: true,
            // Non-interactive prompts here would fake a `[Y/n]` question nobody answers.
            promptless: true,
            credentials,
            resolvedConfig: { config: context.config, document: context.document },
            projectEnvValues: toml.projectEnv,
            workdir: target.projectRoot,
            configFile,
          }).pipe(Effect.mapError(stackError));
        }
      }
    }
    yield* stack.composition.start.pipe(
      Effect.tapError((error) => starting.fail(error.message)),
      Effect.mapError((error) => stackError(error, members, requested, { configFile })),
    );
    yield* Effect.forEach(preparation, (fiber) => Fiber.join(fiber));
    yield* Ref.set(startupComplete, true);
    const report = yield* startReport(stack, members).pipe(
      Effect.tapError((error) => starting.fail(error.message)),
    );
    yield* starting.succeed("Stack is ready.");
    yield* reportReady(report, "");
    return stack.id;
  });
  return yield* body.pipe(Effect.ensuring(telemetryState.flush));
});
