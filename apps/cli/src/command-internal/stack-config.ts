import { CommandSettings } from "../config/command-settings.service.ts";
import { getDefaultCliConfig, type CliConfig } from "@supabase/config";
import {
  DEFAULT_LOCAL_S3_ACCESS_KEY_ID,
  DEFAULT_LOCAL_S3_REGION,
  DEFAULT_LOCAL_S3_SECRET_ACCESS_KEY,
  DEFAULT_SIGNING_KEY,
} from "@supabase/stack/defaults";
import {
  apiTlsContext,
  type ListenAddress,
  type ServiceCreationInput as ServiceCreationType,
} from "@supabase/stack/effect";
import { type ArtifactSelection } from "@supabase/stack/internal/artifacts";
import { Effect, Data, FileSystem, Option, Path, Redacted, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient, type HttpClient } from "effect/http";

import { CliConfigKeys, type AnyCliConfigKey } from "../config/cli-config-keys.ts";
import { resolveConfigSubtree } from "../config/cli-config-subtree.ts";
import type {
  CliConfigMaterialized,
  CliConfigValues,
} from "../config/cli-config-values.service.ts";
import { RuntimeInfo } from "../shared/runtime/runtime-info.service.ts";
import { CLI_VERSION } from "../shared/cli/version.ts";
import { decryptSecretMap } from "../shared/config/vault-decrypt.ts";
import { toEdgeRuntimeSecretsEnv } from "../shared/functions/functions-config.ts";
import {
  configLoadFailureSuggestion,
  describeConfigLoadFailure,
  loadResolvedConfigContext,
  resolvePasskeyWebauthn,
} from "./resolved-config-context.ts";
import { resolveAuthConfig } from "./stack-auth-config.ts";
import { smtpOn } from "./local-config-helpers.ts";
import { parseDuration } from "./duration.ts";
import { parseFileSizeLimit } from "./storage-bucket-config.ts";
import { ramInBytes } from "./size-units.ts";
import { stackArtifactSelection } from "./stack-artifact-selection.ts";
import {
  type LockRequest,
  type LockResolutionError,
  rejectFrozenWithoutConfig,
} from "./stack-lock.ts";

import {
  resolveConfiguredSigningKeys,
  resolveAuthExternalProviders,
} from "./local-config-values.ts";
import { generateAsymmetricLocalJwt } from "./local-jwt.ts";
import {
  apiTlsCertReadErrorMessage,
  apiTlsKeyReadErrorMessage,
  apiTlsPairErrorMessage,
  resolveApiTlsPath,
  resolveEmailTemplatePaths,
  resolveJwtSecret,
  validateApiTlsPresence,
} from "./config-validate.ts";
import {
  KONG_LOCAL_TLS_CERT,
  KONG_LOCAL_TLS_KEY,
} from "../commands/start/templates/kong-local-tls.ts";
import { recordOrioleDbTelemetry } from "./db-image.ts";
import { containerLoopbackRejection } from "./stack-listen-address.ts";
import type { StackRuntime } from "./stack-runtime.ts";
import {
  resolveRemoteJwksSources,
  resolveThirdPartyIssuers,
  skippedRemoteJwksWarning,
  thirdPartyIssuersUnchecked,
  toPublicJwk,
} from "../shared/auth/jwks.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";

/** A config error suitable for a stack command's user-facing boundary. */
export class StackConfigError extends Data.TaggedError("StackConfigError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

/** The remediation a stack config failure carries, for the command error that reports it. */
export const stackConfigSuggestion = (error: unknown): string | undefined =>
  error instanceof StackConfigError ? error.suggestion : undefined;

interface StackStartConfig {
  /** The artifact pins every creation of this command carries. */
  readonly selection: ArtifactSelection;
  readonly creations: (
    stackId: string,
  ) => Effect.Effect<ReadonlyArray<ServiceCreationType>, StackConfigError>;
  readonly source: CliConfig;
  /** The raw (post-`env()`) config document, for keys the decoded config cannot show as set. */
  readonly document: Record<string, unknown> | undefined;
  /** Reads the PEM pair the API listener serves HTTPS with, when `[api.tls]` is enabled. */
  readonly apiTls: Effect.Effect<
    { readonly cert: string; readonly key: string } | undefined,
    StackConfigError
  >;
  /** `[local] listen_address` (or its env override); `undefined` when neither sets it. */
  readonly listenAddress: ListenAddress | undefined;
  readonly projectEnvValues: Readonly<Record<string, string>>;
  readonly originAt: CliConfigMaterialized["originAt"];
  /** Re-fetches remote JWKS for `functions serve`, warning about and skipping each issuer that fails. */
  readonly remoteJwks: (
    warn: (line: string) => Effect.Effect<void>,
  ) => Effect.Effect<string | undefined, StackConfigError>;
  readonly keys: Effect.Effect<
    {
      readonly publishableKey?: string;
      readonly secretKey?: string;
      readonly anonKey?: string;
      readonly serviceRoleKey?: string;
      readonly anonKeyIsOverride: boolean;
      readonly serviceRoleKeyIsOverride: boolean;
      readonly gotrueJwtKeys?: string;
      readonly publicSigningKeys?: string;
      readonly remoteJwks?: string;
    },
    StackConfigError
  >;
}

type StackConfigEffect<E, R> = Effect.Effect<
  StackStartConfig,
  StackConfigError | LockResolutionError | E,
  | FileSystem.FileSystem
  | Path.Path
  | RuntimeInfo
  | SecureRandom.SecureRandom
  | CommandSettings
  | CliConfigValues
  | R
>;

/** Host directory holding a stack's Storage objects, beside its runtime state. */
export const stackUploadsDir = (
  path: Pick<Path.Path, "join">,
  supabaseHome: string,
  stackId: string,
): string => path.join(supabaseHome, "stacks", stackId, "uploads");

interface StackConfigOptions<E, R> {
  /** The hosted project whose `[remotes.*]` block applies. */
  readonly projectRef?: string;
  /** Chooses the artifact pins instead of the bundled ones; without a `supabase/config.toml` the bundled pins apply, or a frozen run fails. */
  readonly selection?: (
    request: LockRequest,
  ) => Effect.Effect<
    ArtifactSelection,
    StackConfigError | LockResolutionError | E,
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom | R
  >;
  /** Fails with `frozen-missing` when there is no `supabase/config.toml` to lock. */
  readonly frozen?: boolean;
  /** Marks `selection` as publishing the lock, so the local auth keys must validate before it runs. */
  readonly publishesLock?: boolean;
  /** The runtime the command starts a stack on; Docker and Podman reject `listen_address = "127.0.0.1"` before `selection` runs. */
  readonly runtime?: StackRuntime;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const encodeJwkArray = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

const section = (document: Readonly<Record<string, unknown>> | undefined, name: string) => {
  const value = document?.[name];
  return isRecord(value) ? value : undefined;
};

/** The config key behind a saved stack endpoint; its `path` and `env[0]` name the setting. */
export type StackEndpointKey = Pick<AnyCliConfigKey, "path" | "env">;

/**
 * Maps a saved stack endpoint (service + endpoint name) to the config key that controls it.
 * An endpoint missing here (e.g. `pooler.http`, `realtime.rpc`) is always automatic.
 */
const endpointKeysByServiceEndpoint: Readonly<Record<string, StackEndpointKey>> = {
  "database.sql": CliConfigKeys.db.port,
  "pooler.sql": CliConfigKeys.db.pooler.port,
  "analytics.http": CliConfigKeys.analytics.port,
  "studio.http": CliConfigKeys.studio.port,
  "mail.http": CliConfigKeys.localSmtp.port,
  "mail.smtp": CliConfigKeys.localSmtp.smtpPort,
  "mail.pop3": CliConfigKeys.localSmtp.pop3Port,
  "functions.inspector": CliConfigKeys.edgeRuntime.inspectorPort,
  "rest.http": CliConfigKeys.api.port,
  "auth.http": CliConfigKeys.api.port,
  "realtime.http": CliConfigKeys.api.port,
  "storage.http": CliConfigKeys.api.port,
  "functions.http": CliConfigKeys.api.port,
};

/** The config key that sets a service endpoint's port, when the CLI exposes one. */
export const stackEndpointKey = (service: string, endpoint: string): StackEndpointKey | undefined =>
  endpointKeysByServiceEndpoint[`${service}.${endpoint}`];

/**
 * The non-default `[local.services.database]` preload options for the database creation and the
 * shadow cache key. Defaults are omitted so existing stacks keep their saved creation and cache key.
 * The exclusions are deduplicated and sorted so a reordered list does not restart the database.
 */
export const stackPreloadOptions = (
  config: Pick<CliConfig, "local"> | undefined,
): {
  readonly excludedPreloadLibraries?: ReadonlyArray<string>;
  readonly plpgsqlCheckPreload?: "session";
} => {
  const database = config?.local?.services?.database;
  const excluded = [...new Set(database?.exclude_preload_libraries)].sort();
  return {
    ...(excluded.length === 0 ? {} : { excludedPreloadLibraries: excluded }),
    ...(database?.plpgsql_check_preload === "session" ? { plpgsqlCheckPreload: "session" } : {}),
  };
};

/** Shared by the local database and every shadow, whose webhook setting can also come from flags. */
export const stackPreloadConflict = (
  excluded: ReadonlyArray<string> | undefined,
  webhooksEnabled: boolean,
): string | undefined =>
  webhooksEnabled && excluded?.includes("pg_net") === true
    ? "Database webhooks need pg_net; remove pg_net from local.services.database.exclude_preload_libraries or disable experimental.webhooks"
    : undefined;

export const stackMajorVersionKey: StackEndpointKey = CliConfigKeys.db.majorVersion;

const unsupportedConfigPaths = [
  { path: "analytics.gcp_project_id", active: (config: CliConfig) => config.analytics.enabled },
  {
    path: "analytics.gcp_project_number",
    active: (config: CliConfig) => config.analytics.enabled,
  },
  { path: "analytics.gcp_jwt_path", active: (config: CliConfig) => config.analytics.enabled },
  { path: "edge_runtime.deno_version", active: (config: CliConfig) => config.edge_runtime.enabled },
  ...(["s3_host", "s3_region", "s3_access_key", "s3_secret_key"] as const).map((key) => ({
    path: `experimental.${key}`,
    // Legacy Compose forwards these to OrioleDB; the stack does not, so fail rather than drop them.
    active: (config: CliConfig) => (config.db.orioledb_version ?? "") !== "",
  })),
] as const;

const pathValue = (value: unknown, path: string): unknown => {
  let current = value;
  for (const segment of path.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
};

const valuesEqual = (left: unknown, right: unknown): boolean => {
  if ((left === undefined && right === "") || (left === "" && right === undefined)) return true;
  if (Redacted.isRedacted(left) || Redacted.isRedacted(right)) {
    return (
      Redacted.isRedacted(left) &&
      Redacted.isRedacted(right) &&
      Redacted.value(left) === Redacted.value(right)
    );
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => valuesEqual(value, right[index]))
    );
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].every((key) => valuesEqual(left[key], right[key]));
  }
  return Object.is(left, right);
};

const firstDifference = (left: unknown, right: unknown, path: string): string | undefined => {
  if (valuesEqual(left, right)) return undefined;
  if (isRecord(left) && isRecord(right)) {
    if (left.enabled === false && right.enabled === false) return undefined;
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const difference = firstDifference(left[key], right[key], `${path}.${key}`);
      if (difference !== undefined) return difference;
    }
    return undefined;
  }
  return path;
};

const configValidationError = (config: CliConfig): string | undefined => {
  const defaults = getDefaultCliConfig();
  for (const { path, active } of unsupportedConfigPaths) {
    if (!active(config)) continue;
    const value = pathValue(config, path);
    const baseline = pathValue(defaults, path);
    const difference = firstDifference(value, baseline, path);
    if (difference !== undefined) return `${difference} is unsupported by the experimental stack`;
  }
  if (config.analytics.enabled && config.analytics.backend !== "postgres")
    return "analytics.backend must be postgres for the experimental stack";
  if (config.db.major_version !== 15 && config.db.major_version !== 17)
    return "db.major_version must be 15 or 17 for the experimental stack";
  const preloadConflict = stackPreloadConflict(
    stackPreloadOptions(config).excludedPreloadLibraries,
    config.experimental.webhooks?.enabled === true,
  );
  if (preloadConflict !== undefined) return preloadConflict;

  return undefined;
};

const toStackConfigError = (cause: { readonly message: string }) =>
  new StackConfigError({ message: cause.message });

const endpoint = (port: number | undefined): { readonly port: number | "auto" } => ({
  port: port === undefined ? "auto" : port,
});

/** Loads and translates the effective project config for all stack commands. */
export const loadStackConfig = Effect.fn("StackConfig.load")(
  <E = never, R = never>(
    projectRoot: string,
    opts?: StackConfigOptions<E, R>,
  ): StackConfigEffect<E, R> =>
    Effect.gen(function* () {
      const {
        resolvedConfig,
        config: validatedConfig,
        projectEnvValues,
        document,
      } = yield* loadResolvedConfigContext(
        projectRoot,
        Option.fromNullishOr(opts?.projectRef),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new StackConfigError({
              message: describeConfigLoadFailure(cause),
              suggestion: configLoadFailureSuggestion(cause),
            }),
        ),
      );
      const { originAt } = resolvedConfig.materialized;
      yield* recordOrioleDbTelemetry(
        validatedConfig.db.orioledb_version,
        validatedConfig.db.major_version,
      );
      const validationError = configValidationError(validatedConfig);
      if (validationError !== undefined)
        return yield* new StackConfigError({ message: validationError });
      const loopback =
        opts?.runtime === undefined || opts.runtime === "native"
          ? undefined
          : containerLoopbackRejection(validatedConfig.local?.listen_address);
      if (loopback !== undefined) return yield* new StackConfigError(loopback);
      if (!resolvedConfig.hasConfigFile)
        yield* rejectFrozenWithoutConfig(projectRoot, opts?.frozen === true);
      const externalProviders = yield* Effect.try({
        try: () =>
          resolveAuthExternalProviders(section(document, "auth"), validatedConfig.auth.external),
        catch: (cause) =>
          new StackConfigError({
            message: cause instanceof Error ? cause.message : "invalid auth provider config",
          }),
      });
      const authExternalUrl = Option.getOrUndefined(
        (yield* resolvedConfig
          .get(CliConfigKeys.auth.externalUrl)
          .pipe(Effect.mapError(toStackConfigError))).value,
      );
      const authConfig = yield* resolveAuthConfig(
        validatedConfig.auth,
        validatedConfig.local_smtp,
        {
          smtpEnabled: smtpOn(
            resolvedConfig.materialized.config,
            resolvedConfig.loaded.document ?? {},
          ),
          authExternalUrl,
          apiExternalUrl: validatedConfig.api.external_url,
          externalProviders,
          ...(yield* resolvePasskeyWebauthn(resolvedConfig).pipe(
            Effect.mapError(toStackConfigError),
          )),
        },
      );
      const path = yield* Path.Path;
      const { supabaseHome } = yield* CommandSettings;
      /* Like legacy: both configured paths, joined to `supabase/`, else the embedded local pair. */
      const tls = validatedConfig.api.tls;
      const certPath = tls.cert_path ?? "";
      const keyPath = tls.key_path ?? "";
      const fs = yield* FileSystem.FileSystem;
      const readTls = (file: string, message: (cause: unknown) => string) =>
        fs
          .readFileString(resolveApiTlsPath(path, projectRoot, file))
          .pipe(
            Effect.mapError(
              (cause) => new StackConfigError({ message: message(cause.reason.cause ?? cause) }),
            ),
          );
      /* Read only by the start that applies TLS; other commands use the pair saved at start. */
      const apiTls = Effect.gen(function* () {
        if (!tls.enabled) return undefined;
        /* Like legacy, a disabled `[api]` still serves https, on the embedded pair. */
        if (!validatedConfig.api.enabled)
          return { cert: KONG_LOCAL_TLS_CERT, key: KONG_LOCAL_TLS_KEY };
        yield* Effect.try({
          try: () => validateApiTlsPresence(tls.cert_path, tls.key_path),
          catch: (cause) =>
            new StackConfigError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
        if (certPath === "") return { cert: KONG_LOCAL_TLS_CERT, key: KONG_LOCAL_TLS_KEY };
        const pair = {
          cert: yield* readTls(certPath, apiTlsCertReadErrorMessage),
          key: yield* readTls(keyPath, apiTlsKeyReadErrorMessage),
        };
        /* Proven usable here, so start never fails on it after binding. */
        yield* apiTlsContext(pair).pipe(
          Effect.mapError(
            (error) =>
              new StackConfigError({
                message: apiTlsPairErrorMessage(
                  resolveApiTlsPath(path, projectRoot, certPath),
                  resolveApiTlsPath(path, projectRoot, keyPath),
                  error.cause,
                ),
              }),
          ),
        );
        return pair;
      });
      const auth = validatedConfig.auth;
      const issuers = yield* Effect.try({
        try: () =>
          auth.enabled
            ? resolveThirdPartyIssuers(auth.third_party)
            : thirdPartyIssuersUnchecked(auth.third_party),
        catch: (cause) =>
          new StackConfigError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      const stackKeyError = (cause: unknown) =>
        cause instanceof StackConfigError
          ? cause
          : new StackConfigError({
              message: cause instanceof Error ? cause.message : String(cause),
            });
      const localKeys = yield* Effect.cached(
        Effect.gen(function* () {
          const configured = (value: string | undefined) =>
            value === undefined || value === "" ? undefined : value;
          const publishableKey = configured(auth.publishable_key);
          const secretKey = configured(auth.secret_key);
          const configuredAnonKey = configured(auth.anon_key);
          const configuredServiceRoleKey = configured(auth.service_role_key);
          const configuredSigningKeys = yield* resolveConfiguredSigningKeys(
            validatedConfig,
            projectRoot,
          );
          const signingKeys =
            configuredSigningKeys ??
            (auth.signing_keys_path === undefined || auth.signing_keys_path.length === 0
              ? undefined
              : [DEFAULT_SIGNING_KEY]);
          const signingKey = signingKeys?.[0];
          return yield* Effect.try({
            try: () => ({
              ...(publishableKey === undefined ? {} : { publishableKey }),
              ...(secretKey === undefined ? {} : { secretKey }),
              ...(configuredAnonKey === undefined
                ? signingKey === undefined
                  ? {}
                  : { anonKey: generateAsymmetricLocalJwt(signingKey, "anon") }
                : { anonKey: configuredAnonKey }),
              ...(configuredServiceRoleKey === undefined
                ? signingKey === undefined
                  ? {}
                  : { serviceRoleKey: generateAsymmetricLocalJwt(signingKey, "service_role") }
                : { serviceRoleKey: configuredServiceRoleKey }),
              anonKeyIsOverride: configuredAnonKey !== undefined,
              serviceRoleKeyIsOverride: configuredServiceRoleKey !== undefined,
              ...(signingKeys === undefined
                ? {}
                : {
                    gotrueJwtKeys: encodeJwkArray(signingKeys),
                    publicSigningKeys: encodeJwkArray(signingKeys.map(toPublicJwk)),
                  }),
            }),
            catch: stackKeyError,
          });
        }).pipe(
          Effect.mapError(stackKeyError),
          Effect.provideService(FileSystem.FileSystem, yield* FileSystem.FileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
      const fetchRemoteJwks = <E extends { readonly message: string }>(
        fetched: Effect.Effect<ReadonlyArray<unknown>, E, HttpClient.HttpClient>,
      ) =>
        Effect.gen(function* () {
          return issuers.length === 0
            ? undefined
            : encodeJwkArray(
                yield* fetched.pipe(
                  Effect.provide(FetchHttpClient.layer),
                  Effect.mapError((cause) => new StackConfigError({ message: cause.message })),
                  Effect.withSpan("StackConfig.fetchRemoteJwks"),
                ),
              );
        });
      const remoteJwks = (warn: (line: string) => Effect.Effect<void>) =>
        fetchRemoteJwks(
          resolveRemoteJwksSources(issuers, (error, source) =>
            warn(skippedRemoteJwksWarning(error, source)),
          ),
        );
      const keys = Effect.gen(function* () {
        const configuredKeys = yield* localKeys;
        const refreshedRemoteJwks = yield* fetchRemoteJwks(resolveRemoteJwksSources(issuers));
        return {
          ...configuredKeys,
          ...(refreshedRemoteJwks === undefined ? {} : { remoteJwks: refreshedRemoteJwks }),
        };
      });
      const functionEnvironments = Object.fromEntries(
        yield* Effect.forEach(Object.entries(validatedConfig.functions), ([name, config]) =>
          resolveConfigSubtree(resolvedConfig, config.env, `functions.${name}.env`).pipe(
            Effect.mapError((error) => new StackConfigError({ message: error.message })),
            Effect.map(
              (env) =>
                [
                  name,
                  Object.fromEntries(
                    Object.entries(env).map(([key, value]) => [
                      key,
                      Redacted.isRedacted(value) ? Redacted.value(value) : value,
                    ]),
                  ),
                ] as const,
            ),
          ),
        ),
      );
      const functions = yield* Effect.try({
        try: () =>
          Object.fromEntries(
            Object.entries(validatedConfig.functions).map(([name, config]) => {
              const resolveFile = (value: string) => {
                const resolved = path.resolve(projectRoot, "supabase", value);
                const relative = path.relative(projectRoot, resolved);
                if (
                  relative === ".." ||
                  relative.startsWith(`..${path.sep}`) ||
                  path.isAbsolute(relative)
                )
                  throw new Error(
                    `functions.${name} paths must remain within the project directory`,
                  );
                return resolved;
              };
              return [
                name,
                {
                  enabled: config.enabled,
                  verifyJWT: config.verify_jwt,
                  ...(config.entrypoint === ""
                    ? {}
                    : { entrypoint: resolveFile(config.entrypoint) }),
                  ...(config.import_map === ""
                    ? {}
                    : { import_map: resolveFile(config.import_map) }),
                  static_files: config.static_files.map(resolveFile),
                  env: functionEnvironments[name],
                },
              ];
            }),
          ),
        catch: (cause) => new StackConfigError({ message: String(cause) }),
      });
      const resolvedSecrets = yield* resolveConfigSubtree(
        resolvedConfig,
        validatedConfig.edge_runtime.secrets ?? {},
        "edge_runtime.secrets",
      ).pipe(Effect.mapError(toStackConfigError));
      const functionsEnvResult = decryptSecretMap(
        toEdgeRuntimeSecretsEnv(resolvedSecrets),
        resolvedConfig.dotenvPrivateKeys,
      );
      if (!functionsEnvResult.ok)
        return yield* new StackConfigError({
          message: `failed to parse config: ${functionsEnvResult.error}`,
        });
      const functionsEnv = functionsEnvResult.value;
      const storageFileSizeLimit = yield* Effect.try({
        try: () => String(parseFileSizeLimit(validatedConfig.storage.file_size_limit)),
        catch: (cause) =>
          new StackConfigError({ message: `Invalid storage.file_size_limit: ${String(cause)}` }),
      });
      const healthTimeoutMs = yield* Effect.try({
        try: () => parseDuration(validatedConfig.db.health_timeout) / 1_000_000,
        catch: (cause) =>
          new StackConfigError({ message: `Invalid db.health_timeout: ${String(cause)}` }),
      });
      const configuredJwtSecret = yield* Effect.try({
        try: () =>
          validatedConfig.auth.jwt_secret === undefined || validatedConfig.auth.jwt_secret === ""
            ? undefined
            : resolveJwtSecret(validatedConfig.auth.jwt_secret),
        catch: (cause) => new StackConfigError({ message: String(cause) }),
      });
      const jwtSecret =
        configuredJwtSecret === undefined ? undefined : Redacted.make(configuredJwtSecret);
      const rootKey = yield* resolvedConfig.get(CliConfigKeys.db.rootKey).pipe(
        Effect.map(({ value, origin }) =>
          origin.tier === "default" || value === "" ? undefined : value,
        ),
        Effect.mapError(toStackConfigError),
      );
      const configuredPort = (path: string, port: number) =>
        originAt(path).tier === "default" ? undefined : port;
      const dbPort = configuredPort("db.port", validatedConfig.db.port);
      const apiPort = configuredPort("api.port", validatedConfig.api.port);
      const studioPort = configuredPort("studio.port", validatedConfig.studio.port);
      const poolerPort = configuredPort("db.pooler.port", validatedConfig.db.pooler.port);
      const mailPort = configuredPort("local_smtp.port", validatedConfig.local_smtp.port);
      const mailSmtpPort = configuredPort(
        "local_smtp.smtp_port",
        validatedConfig.local_smtp.smtp_port ?? 0,
      );
      const mailPop3Port = configuredPort(
        "local_smtp.pop3_port",
        validatedConfig.local_smtp.pop3_port ?? 0,
      );
      const analyticsPort = configuredPort("analytics.port", validatedConfig.analytics.port);
      const poolMode =
        validatedConfig.db.pooler.pool_mode === "session" ? ("session" as const) : "transaction";
      const selection = yield* resolvedConfig.hasConfigFile && opts?.selection !== undefined
        ? (opts.publishesLock === true ? localKeys : Effect.void).pipe(
            Effect.andThen(
              opts.selection({
                projectRoot,
                majorVersion: validatedConfig.db.major_version,
                orioledbVersion: validatedConfig.db.orioledb_version,
                services: validatedConfig.local?.services,
              }),
            ),
          )
        : stackArtifactSelection(validatedConfig.db).pipe(
            Effect.mapError((error) => new StackConfigError({ message: error.message })),
          );
      const stackOptions = validatedConfig.experimental.stack;
      const heapConfig = (heapMb: number | undefined) => (heapMb === undefined ? {} : { heapMb });
      const pgmetaCreation: ServiceCreationType = {
        service: "pgmeta",
        pin: selection.pgmeta,
        config: heapConfig(stackOptions?.pgmeta?.heap_mb),
        endpoints: { http: endpoint(undefined) },
      };
      const { template, notification } = validatedConfig.auth.email;
      const emailTemplates = Effect.forEach(
        !validatedConfig.auth.enabled
          ? []
          : [
              ...Object.entries(template).map(([name, entry]) => ({
                section: "template" as const,
                name,
                id: name,
                contentPath: entry.content_path,
              })),
              ...Object.entries(notification)
                .filter(([, entry]) => entry.enabled)
                .map(([name, entry]) => ({
                  section: "notification" as const,
                  name,
                  id: `${name}_notification`,
                  contentPath: entry.content_path,
                })),
            ],
        ({ section, name, id, contentPath }) =>
          resolveEmailTemplatePaths({
            section,
            name,
            contentPath,
            contentPresent: false,
            base: projectRoot,
          }).pipe(
            Effect.map((paths) =>
              paths === undefined ? [] : [{ id, path: paths.candidate, root: projectRoot }],
            ),
          ),
      ).pipe(
        Effect.map((templates) => templates.flat()),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError(toStackConfigError),
      );
      // The memory string is schema-validated, so `ramInBytes` cannot throw here.
      const withContainerLimits = (creation: ServiceCreationType): ServiceCreationType => {
        const container = validatedConfig.local?.services?.[creation.service]?.container;
        return container?.memory === undefined && container?.cpus === undefined
          ? creation
          : {
              ...creation,
              container: {
                ...(container.memory === undefined
                  ? {}
                  : { memoryBytes: ramInBytes(container.memory) }),
                ...(container.cpus === undefined ? {} : { cpus: container.cpus }),
              },
            };
      };
      const createCreations = (
        stackId: string,
      ): Effect.Effect<ReadonlyArray<ServiceCreationType>, StackConfigError> =>
        Effect.map(emailTemplates, (templates) => {
          const creations: ReadonlyArray<ServiceCreationType> = [
            {
              service: "database",
              pin: selection.database,
              config: {
                ...(jwtSecret === undefined ? {} : { jwtSecret }),
                jwtExpiry: validatedConfig.auth.jwt_expiry,
                settings: validatedConfig.db.settings,
                ...stackPreloadOptions(validatedConfig),
                healthTimeoutMs,
                ...(rootKey === undefined ? {} : { rootKey: Redacted.make(rootKey) }),
              },
              endpoints: { sql: endpoint(dbPort) },
            },
            ...(validatedConfig.analytics.enabled
              ? [
                  {
                    service: "analytics" as const,
                    pin: selection.analytics,
                    config: {
                      backend: "postgres" as const,
                      apiKey: "api-key",
                    },
                    endpoints: { http: endpoint(analyticsPort) },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.db.pooler.enabled
              ? [
                  {
                    service: "pooler" as const,
                    pin: selection.pooler,
                    config: {
                      ...(jwtSecret === undefined ? {} : { jwtSecret: Redacted.value(jwtSecret) }),
                      poolMode,
                      tenant: "pooler-dev",
                      defaultPoolSize: validatedConfig.db.pooler.default_pool_size,
                      maxClientConnections: validatedConfig.db.pooler.max_client_conn,
                    },
                    endpoints: { http: endpoint(undefined), sql: endpoint(poolerPort) },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.studio.enabled ? [pgmetaCreation] : []),
            ...(validatedConfig.api.enabled
              ? [
                  {
                    service: "rest" as const,
                    pin: selection.rest,
                    config: {
                      schemas: validatedConfig.api.schemas.join(","),
                      extraSearchPath: validatedConfig.api.extra_search_path.join(","),
                      maxRows: validatedConfig.api.max_rows,
                      ...(validatedConfig.api.db_pool === undefined
                        ? {}
                        : { dbPool: validatedConfig.api.db_pool }),
                      ...(validatedConfig.api.external_url === undefined
                        ? {}
                        : { externalApiUrl: validatedConfig.api.external_url }),
                      ...(jwtSecret === undefined ? {} : { jwtSecret: Redacted.value(jwtSecret) }),
                    },
                    endpoints: { http: endpoint(apiPort) },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.auth.enabled
              ? [
                  {
                    service: "auth" as const,
                    pin: selection.auth,
                    config: {
                      ...authConfig,
                      ...(jwtSecret === undefined ? {} : { jwtSecret: Redacted.value(jwtSecret) }),
                      ...(templates.length === 0 ? {} : { templates }),
                    },
                    endpoints: { http: endpoint(apiPort) },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.realtime.enabled
              ? [
                  {
                    service: "realtime" as const,
                    pin: selection.realtime,
                    config: {
                      ...(jwtSecret === undefined ? {} : { jwtSecret: Redacted.value(jwtSecret) }),
                      ipVersion:
                        validatedConfig.realtime.ip_version === "IPv6"
                          ? ("IPv6" as const)
                          : ("IPv4" as const),
                      maxHeaderLength: validatedConfig.realtime.max_header_length,
                    },
                    endpoints: {
                      http: endpoint(apiPort),
                      rpc: endpoint(undefined),
                    },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.storage.enabled
              ? [
                  {
                    service: "storage" as const,
                    pin: selection.storage,
                    config: {
                      ...(jwtSecret === undefined ? {} : { jwtSecret: Redacted.value(jwtSecret) }),
                      filePath: stackUploadsDir(path, supabaseHome, stackId),
                      fileSizeLimit: storageFileSizeLimit,
                      s3ProtocolEnabled: validatedConfig.storage.s3_protocol.enabled,
                      s3AccessKeyId: DEFAULT_LOCAL_S3_ACCESS_KEY_ID,
                      s3SecretAccessKey: DEFAULT_LOCAL_S3_SECRET_ACCESS_KEY,
                      s3Region: DEFAULT_LOCAL_S3_REGION,
                      vectorEnabled: validatedConfig.storage.vector.enabled,
                      vectorMaxBuckets: validatedConfig.storage.vector.max_buckets,
                      vectorMaxIndexes: validatedConfig.storage.vector.max_indexes,
                      ...heapConfig(stackOptions?.storage?.heap_mb),
                    },
                    endpoints: { http: endpoint(apiPort) },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.storage.image_transformation?.enabled === true
              ? [
                  {
                    service: "imgproxy" as const,
                    pin: selection.imgproxy,
                    config: { filePath: stackUploadsDir(path, supabaseHome, stackId) },
                    endpoints: { http: endpoint(undefined) },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.edge_runtime.enabled
              ? [
                  {
                    service: "functions" as const,
                    pin: selection.functions,
                    config: {
                      functionsRoot: `${projectRoot}/supabase/functions`,
                      filesRoot: projectRoot,
                      functions,
                      env: functionsEnv,
                      policy: validatedConfig.edge_runtime.policy,
                      verifyJwt: true,
                      ...(jwtSecret === undefined ? {} : { jwtSecret: Redacted.value(jwtSecret) }),
                    },
                    endpoints: {
                      http: endpoint(apiPort),
                      inspector: endpoint(
                        configuredPort(
                          "edge_runtime.inspector_port",
                          validatedConfig.edge_runtime.inspector_port,
                        ),
                      ),
                    },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.studio.enabled
              ? [
                  {
                    service: "studio" as const,
                    pin: selection.studio,
                    config: {
                      snippetsRoot: `${projectRoot}/supabase/snippets`,
                      apiSchemas: validatedConfig.api.schemas.join(","),
                      apiExtraSearchPath: validatedConfig.api.extra_search_path.join(","),
                      apiMaxRows: validatedConfig.api.max_rows,
                      cliVersion: CLI_VERSION,
                      ...heapConfig(stackOptions?.studio?.heap_mb),
                      ...(jwtSecret === undefined ? {} : { jwtSecret: Redacted.value(jwtSecret) }),
                      ...(validatedConfig.studio.openai_api_key === undefined
                        ? {}
                        : { openaiApiKey: validatedConfig.studio.openai_api_key }),
                      ...(validatedConfig.studio.api_url === getDefaultCliConfig().studio.api_url
                        ? {}
                        : { publicApiUrl: validatedConfig.studio.api_url }),
                    },
                    endpoints: { http: endpoint(studioPort) },
                  } satisfies ServiceCreationType,
                ]
              : []),
            ...(validatedConfig.local_smtp.enabled
              ? [
                  {
                    service: "mail" as const,
                    pin: selection.mail,
                    config: {},
                    endpoints: {
                      http: endpoint(mailPort),
                      smtp: endpoint(mailSmtpPort),
                      pop3: endpoint(mailPop3Port),
                    },
                  } satisfies ServiceCreationType,
                ]
              : []),
          ];
          return creations.map(withContainerLimits);
        });
      return {
        selection,
        creations: createCreations,
        source: validatedConfig,
        document,
        apiTls,
        listenAddress: validatedConfig.local?.listen_address,
        projectEnvValues,
        originAt,
        remoteJwks,
        keys,
      };
    }),
);
