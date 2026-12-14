import { parseBoolLiteral } from "../shared/config/config-bool.ts";
import { legacyProjectStatePaths } from "../shared/config/legacy-project-state.paths.ts";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
} from "effect";
import { SecureRandom } from "effect/crypto";
import type { ProjectStateMode } from "../shared/config/project-state-mode.ts";
import { readProjectLink } from "../shared/config/project-link.ts";
import { aiToolLayer } from "../shared/telemetry/ai-tool.layer.ts";
import { AiTool } from "../shared/telemetry/ai-tool.service.ts";
import {
  CurrentAnalyticsContext,
  type AnalyticsContext,
} from "../shared/telemetry/analytics-context.ts";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import {
  EnvSignalBooleanKeys,
  EnvSignalPresenceKeys,
  EnvSignalValueKeys,
  EventFeatureFlagCalled,
  GroupOrganization,
  GroupProject,
  MaxEnvSignalValueLength,
  PropAgentName,
  PropArch,
  PropCliVersion,
  PropDeviceId,
  PropEntryPoint,
  PropEnvSignals,
  PropFeatureFlag,
  PropFeatureFlagResponse,
  PropFlagSource,
  PropIsAgent,
  PropIsCi,
  PropIsEval,
  PropIsFirstRun,
  PropIsTty,
  PropLoginSessionId,
  PropOs,
  PropPlatform,
  PropRelayLoginArm,
  PropSchemaVersion,
  PropSessionId,
} from "../shared/telemetry/event-catalog.ts";
import { telemetrySendsThisRun } from "../shared/telemetry/identity.ts";
import { scopedPosthogClient } from "../shared/telemetry/posthog-client.ts";
import { RuntimeInfo } from "../shared/runtime/runtime-info.service.ts";
import { resolvePosthogConfig } from "../shared/telemetry/posthog-config.ts";
import {
  RelayLoginArm,
  type RelayLoginArmValue,
  type RelayLoginEntryPoint,
} from "../shared/telemetry/relay-login-arm.service.ts";
import { telemetryRuntimeLayer } from "../shared/telemetry/runtime.layer.ts";
import { TelemetryRuntime } from "../shared/telemetry/runtime.service.ts";
import {
  RELAY_LOGIN_FLAG_KEY,
  cachedRelayLoginArmFor,
  readRelayLoginArmFor,
} from "./relay-login-arm.ts";

interface LinkedProjectCacheValue {
  readonly ref: string;
  readonly name: string;
  readonly organization_id: string;
  readonly organization_slug: string;
}

const LinkedProjectCacheSchema = Schema.Struct({
  ref: Schema.String,
  name: Schema.optionalKey(Schema.Unknown),
  organization_id: Schema.optionalKey(Schema.Unknown),
  organization_slug: Schema.String,
});

function stripUndefined(properties: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(properties).filter(([, value]) => value !== undefined));
}

function contextProperties(context: AnalyticsContext): Record<string, unknown> {
  return stripUndefined({
    command_run_id: context.command_run_id,
    command: context.command,
    flags: context.flags,
  });
}

/**
 * Builds the PostHog `groups` map for a captured event, or `undefined` when no group attribution
 * applies. Keys the organization group by ID, not slug, so `cli_command_executed` attaches to
 * the same group `groupIdentify` published; omits the org group entirely when the ID is empty.
 */
export function resolveGroups(
  context: AnalyticsContext,
  linkedProject: Option.Option<LinkedProjectCacheValue>,
): Record<string, string> | undefined {
  const contextProject = context.groups?.project;
  const resolved =
    contextProject !== undefined
      ? {
          organization:
            context.groups?.organization ??
            Option.match(linkedProject, {
              onNone: () => "",
              onSome: (linked) => (linked.ref === contextProject ? linked.organization_id : ""),
            }),
          project: contextProject,
        }
      : Option.match(linkedProject, {
          onNone: () => undefined,
          onSome: (linked) => ({ organization: linked.organization_id, project: linked.ref }),
        });

  if (resolved === undefined) return undefined;

  return {
    ...(resolved.organization === "" ? {} : { [GroupOrganization]: resolved.organization }),
    [GroupProject]: resolved.project,
  };
}

export const collectEnvSignals = Effect.gen(function* () {
  const signals: Record<string, true | string> = {};

  for (const key of EnvSignalPresenceKeys) {
    const raw = yield* Config.option(Config.String(key));
    if (Option.isNone(raw)) continue;
    const value = raw.value;
    if (value.trim().length === 0) continue;
    signals[key] = true;
  }

  for (const key of EnvSignalValueKeys) {
    const raw = yield* Config.option(Config.String(key));
    if (Option.isNone(raw)) continue;
    const trimmed = raw.value.trim();
    if (trimmed.length === 0) continue;
    signals[key] =
      trimmed.length > MaxEnvSignalValueLength
        ? trimmed.slice(0, MaxEnvSignalValueLength)
        : trimmed;
  }

  for (const key of EnvSignalBooleanKeys) {
    const raw = yield* Config.option(Config.String(key));
    if (Option.isNone(raw) || raw.value === "") continue;
    const parsed = parseBoolLiteral(raw.value);
    signals[key] = parsed === undefined ? "invalid" : String(parsed);
  }

  return Object.keys(signals).length === 0
    ? Option.none<Record<string, true | string>>()
    : Option.some(signals);
});

/** Whether `SUPABASE_EVAL` (`1` or `true`) marks this run as an automated evaluation. */
export const detectEval = Effect.gen(function* () {
  const raw = yield* Config.option(Config.String("SUPABASE_EVAL"));
  if (Option.isNone(raw)) return false;
  const normalized = raw.value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
});

/** Off unless `SUPABASE_EXPERIMENTAL_RELAY_LOGIN` is true, so no build asks PostHog for the relay arm. */
const detectRelayLoginEnabled = Effect.gen(function* () {
  const raw = yield* Config.option(Config.String("SUPABASE_EXPERIMENTAL_RELAY_LOGIN"));
  return Option.isSome(raw) && parseBoolLiteral(raw.value) === true;
});

function makeLoadLinkedProject(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  runtimeInfo: { readonly cwd: string },
  mode: ProjectStateMode,
): Effect.Effect<Option.Option<LinkedProjectCacheValue>> {
  return Effect.gen(function* () {
    const configuredWorkdir = yield* Config.option(Config.String("SUPABASE_WORKDIR"));
    const workdir = Option.getOrElse(configuredWorkdir, () => runtimeInfo.cwd);
    if (mode === "stack") {
      const link = yield* readProjectLink(workdir).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.option,
        Effect.map(Option.flatten),
      );
      return Option.flatMap(link, ({ project }) =>
        project.organization_slug === undefined
          ? Option.none<LinkedProjectCacheValue>()
          : Option.some({
              ref: project.ref,
              name: project.name ?? "",
              organization_id: project.organization_id ?? "",
              organization_slug: project.organization_slug,
            }),
      );
    }
    const cachePath = legacyProjectStatePaths(path, workdir).linkedProjectCache;
    const exists = yield* fs.exists(cachePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return Option.none<LinkedProjectCacheValue>();

    const content = yield* fs.readFileString(cachePath).pipe(Effect.option);
    if (Option.isNone(content)) return Option.none<LinkedProjectCacheValue>();

    const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(LinkedProjectCacheSchema))(
      content.value,
    ).pipe(Effect.option);
    return Option.map(decoded, (parsed) => ({
      ref: parsed.ref,
      name: typeof parsed.name === "string" ? parsed.name : "",
      organization_id: typeof parsed.organization_id === "string" ? parsed.organization_id : "",
      organization_slug: parsed.organization_slug,
    }));
  }).pipe(Effect.orElseSucceed(() => Option.none<LinkedProjectCacheValue>()));
}

/** `mode` picks where the linked project's group identity is read from. */
export const analyticsLayerFor = (mode: ProjectStateMode) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const runtime = yield* TelemetryRuntime;
      const configProvider = yield* ConfigProvider.ConfigProvider;
      const aiTool = yield* AiTool;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runtimeInfo = yield* RuntimeInfo;
      const secureRandom = yield* SecureRandom.SecureRandom;
      const posthogConfig = yield* resolvePosthogConfig(configProvider);

      if (!telemetrySendsThisRun(runtime) || Option.isNone(posthogConfig.key)) {
        return Context.make(
          Analytics,
          Analytics.of({
            capture: () => Effect.void,
            identify: () => Effect.void,
            alias: () => Effect.void,
            groupIdentify: () => Effect.void,
          }),
        ).pipe(
          Context.add(RelayLoginArm, {
            read: () => Effect.undefined,
            reportSession: () => Effect.void,
          }),
        );
      }

      const client = yield* scopedPosthogClient(posthogConfig.key.value, posthogConfig.host);

      const loadLinkedProject = makeLoadLinkedProject(fs, path, runtimeInfo, mode);

      const isAgent = Option.isSome(aiTool.name);
      const envSignals = yield* collectEnvSignals;
      const isEval = yield* detectEval;

      const baseProperties = stripUndefined({
        [PropPlatform]: "cli",
        [PropSchemaVersion]: 1,
        [PropDeviceId]: runtime.deviceId,
        [PropSessionId]: runtime.sessionId,
        [PropIsFirstRun]: runtime.isFirstRun,
        [PropIsTty]: runtime.isTty,
        [PropIsCi]: runtime.isCi,
        [PropIsAgent]: isAgent,
        [PropAgentName]: Option.getOrUndefined(aiTool.name),
        [PropIsEval]: isEval,
        [PropOs]: runtime.os,
        [PropArch]: runtime.arch,
        [PropCliVersion]: runtime.cliVersion,
        [PropEnvSignals]: Option.isSome(envSignals) ? envSignals.value : undefined,
      });

      const armCache = { deviceId: runtime.deviceId, configDir: runtime.configDir };
      const withArmServices = Effect.provide(
        Context.make(FileSystem.FileSystem, fs).pipe(
          Context.add(Path.Path, path),
          Context.add(SecureRandom.SecureRandom, secureRandom),
        ),
      );
      const armReadThisRun = yield* Ref.make(Option.none<RelayLoginArmValue | "unassigned">());
      // The cache file only: reading the flag here would add a `/flags` request to every event.
      const cachedArm = yield* Effect.cached(
        cachedRelayLoginArmFor(armCache).pipe(withArmServices),
      );
      const relayLoginEnabled = yield* detectRelayLoginEnabled;
      const reportedArm = Effect.gen(function* () {
        if (!relayLoginEnabled) return undefined;
        const read = yield* Ref.get(armReadThisRun);
        return Option.isSome(read) ? read.value : yield* cachedArm;
      });

      const loginSessionId = yield* Ref.make<string | undefined>(undefined);

      const capture = (event: string, properties: Record<string, unknown> = {}) =>
        Effect.gen(function* () {
          const context = yield* CurrentAnalyticsContext;
          const linkedProject = yield* loadLinkedProject;
          const groups = resolveGroups(context, linkedProject);
          const relayLoginArm = yield* reportedArm;

          // Never set `sendFeatureFlags` here: it adds a `/flags` request to every event, and
          // this runs on every command.
          client.capture({
            event,
            distinctId: context.distinct_id ?? runtime.identity.current() ?? runtime.deviceId,
            ...(groups === undefined ? {} : { groups }),
            properties: {
              ...baseProperties,
              ...contextProperties(context),
              ...stripUndefined({
                [PropRelayLoginArm]: relayLoginArm,
                [PropLoginSessionId]: yield* Ref.get(loginSessionId),
                ...properties,
              }),
            },
          });
        });

      const identify = (distinctId: string, properties: Record<string, unknown> = {}) =>
        Effect.sync(() => {
          client.identify({
            distinctId,
            properties: stripUndefined({
              cli_version: runtime.cliVersion,
              os: runtime.os,
              arch: runtime.arch,
              ...properties,
            }),
          });
        });

      const alias = (distinctId: string, aliasValue: string) =>
        Effect.sync(() => {
          client.alias({ distinctId, alias: aliasValue });
        });

      const groupIdentify = (
        groupType: string,
        groupKey: string,
        properties: Record<string, unknown> = {},
      ) =>
        Effect.gen(function* () {
          const context = yield* CurrentAnalyticsContext;
          client.groupIdentify({
            groupType,
            groupKey,
            distinctId: context.distinct_id ?? runtime.identity.current() ?? runtime.deviceId,
            properties: stripUndefined(properties),
          });
        });

      const readArm =
        isAgent && !runtime.isCi && relayLoginEnabled
          ? yield* Effect.cached(
              readRelayLoginArmFor({ client, ...armCache }).pipe(
                withArmServices,
                Effect.tap(({ variant }) =>
                  Ref.set(armReadThisRun, Option.some(variant ?? "unassigned")),
                ),
              ),
            )
          : undefined;
      // The flag's only exposure event: the SDK's is off, and the SDK sends none on cached reads.
      const exposureSent = yield* Ref.make(false);
      const readRelayLoginArm = (options: { readonly entryPoint: RelayLoginEntryPoint }) =>
        readArm === undefined
          ? Effect.undefined
          : Effect.gen(function* () {
              const { variant, source } = yield* readArm;
              if (!(yield* Ref.getAndSet(exposureSent, true))) {
                yield* capture(EventFeatureFlagCalled, {
                  [PropFeatureFlag]: RELAY_LOGIN_FLAG_KEY,
                  [PropFeatureFlagResponse]: variant,
                  [`$feature/${RELAY_LOGIN_FLAG_KEY}`]: variant,
                  [PropFlagSource]: source,
                  [PropEntryPoint]: options.entryPoint,
                }).pipe(Effect.catchDefect(() => Effect.void));
              }
              return variant;
            });

      return Context.make(
        Analytics,
        Analytics.of({
          capture,
          identify,
          alias,
          groupIdentify,
        }),
      ).pipe(
        Context.add(RelayLoginArm, {
          read: readRelayLoginArm,
          reportSession: ({ sessionId }) =>
            relayLoginEnabled ? Ref.set(loginSessionId, sessionId) : Effect.void,
        }),
      );
    }),
  ).pipe(Layer.provide(telemetryRuntimeLayer), Layer.provide(aiToolLayer));

export const analyticsLayer = analyticsLayerFor("legacy");
