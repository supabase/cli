import * as Platform from "../../shared/runtime/platform.ts";
import { inferFunctionsManifest } from "@supabase/config/effect/io";
import { Effect, FileSystem, Option, Path, Predicate, Result } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { CLI_VERSION } from "../../shared/cli/version.ts";
import { rawFunctionConfigRecord } from "../../shared/functions/deploy.ts";
import {
  resolveFunctionBindMounts,
  toPlainEdgeRuntimeConfig,
  toPlainFunctionRecord,
  type StartedRuntime,
} from "../../shared/functions/serve.ts";
import {
  DebugFlag,
  NetworkIdFlag,
  resolveExperimentalWithProjectEnv,
} from "../../command-internal/global-flags.ts";
import { Output } from "../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import { Analytics } from "../../shared/telemetry/analytics.service.ts";
import { EventStackStarted } from "../../shared/telemetry/event-catalog.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { TelemetryState } from "../../telemetry/telemetry-state.service.ts";
import { resolveStudioApiUrl } from "../../command-internal/api-url.ts";
import { isBitbucketPipeline } from "../../command-internal/bitbucket-pipeline.ts";
import { aqua, yellow } from "../../command-internal/colors.ts";
import { containerLoopbackRejection } from "../../command-internal/stack-listen-address.ts";
import {
  apiTlsCertReadErrorMessage,
  apiTlsKeyReadErrorMessage,
  ConfigValidateError,
  emailContentPathReadErrorMessage,
  fsErrorCause,
  resolveApiTlsPath,
  resolveEmailTemplateContentPath,
} from "../../command-internal/config-validate.ts";
import {
  containerCliOutput,
  dockerSupportsHealthStartInterval,
  isContainerNotFoundMessage,
} from "../../command-internal/container-cli.ts";
import { checkDbConfig } from "../../command-internal/db-config.read.ts";
import { resolveEdgeRuntimeImage } from "../../command-internal/edge-runtime-image.ts";
import {
  resolveStorageCredentials,
  withStorageGatewayFetch,
} from "../../command-internal/storage-credentials.ts";
import { decryptSecretMap } from "../../shared/config/vault-decrypt.ts";
import { configureLoopbackProxyBypass } from "../../command-internal/hostname.ts";
import {
  cliProjectFilterValue,
  serviceContainerName,
  localDbContainerId,
} from "../../command-internal/docker-ids.ts";
import { resolveDockerNetworkMode } from "../../shared/functions/functions-docker.ts";
import { supabaseEnvStringWithProjectFallback } from "../../command-internal/supabase-env.ts";
import {
  formatNotReadyReason,
  healthCheckCannotExec,
  inspectContainerState,
  listContainersByLabel,
  type ContainerIdName,
} from "../../command-internal/docker-lifecycle.ts";
import { dockerRemoveAll } from "../../command-internal/docker-remove-all.ts";
import { holdProjectLifecycleLock } from "../../command-internal/project-lifecycle-lock.ts";
import {
  resolveAuthCaptcha,
  resolveAuthEmail,
  resolveAuthEmailSmtp,
  resolveAuthExternalProviders,
  resolveAuthHooks,
  resolveAuthMfa,
  resolveAuthSms,
  resolveConfiguredSigningKeys,
  resolveAuthExternalUrl,
  resolveDbSettingsEnvOverrides,
  resolveGotrueOAuthServer,
  resolveGotruePasskeyWebauthn,
  resolveGotrueRateLimit,
  resolveGotrueSessions,
  resolveGotrueWeb3,
  resolveLocalConfigValues,
  resolveStartAuthDurations,
  resolveLocalJwks,
  resolveThirdPartyProviders,
  type LocalConfigValues,
  type ResolvedAuthEmail,
} from "../../command-internal/local-config-values.ts";
import {
  configLoadFailureSuggestion,
  describeConfigLoadFailure,
  loadLocalResolvedConfigContext,
  type LocalResolvedConfigContext,
} from "../../command-internal/resolved-config-context.ts";
import { resolveConfigSubtree } from "../../config/cli-config-subtree.ts";
import { CliConfigValueError } from "../../config/cli-config.errors.ts";
import { configFileRefOf } from "../../command-internal/config-advice.ts";
import { seedBucketsRun } from "../../command-internal/seed-buckets.ts";
import {
  parseFileSizeLimit,
  resolveBucketProps,
} from "../../command-internal/storage-bucket-config.ts";
import { cleanupStartSecrets } from "../../command-internal/start-secrets-cleanup.ts";
import {
  dbNotRunningError,
  StatusDbInspectError,
  StatusDbNotReadyError,
  StatusInvalidConfigError,
  StatusListError,
} from "../../command-internal/status-errors.ts";
import { renderStatusPretty } from "../../command-internal/status-pretty.ts";
import { maybeShowStartStackNudge } from "../../command-internal/stack-nudge.ts";
import {
  configEnabledServiceIds,
  gateStatusState,
  resolveStatusLocalState,
  statusContainerIds,
  statusValuesFromState,
} from "../../command-internal/status-values.ts";
import { validateWorkdirIsDirectory } from "../../command-internal/workdir-validation.ts";
import type { StartFlags } from "./start.command.ts";
import {
  StartBucketFileSizeLimitError,
  StartConfigLoadError,
  StartInvalidConfigError,
  StartSnippetsDirectoryError,
  StartWorkdirError,
} from "./start.errors.ts";
import { partitionStartExcludeFlags } from "./start.exclude.ts";
import {
  startAlreadyRunningMessage,
  startCompletedMessage,
  startSecurityNotice,
  START_STARTING_CONTAINERS_MESSAGE,
  START_WAITING_FOR_HEALTH_CHECKS_MESSAGE,
} from "./start.format.ts";
import { resolveStartGates, resolveStartImagePlan } from "./start.gates.ts";
import { slimImagesEnabled } from "../../shared/services/slim-images.ts";
import {
  isUnhealthyStartError,
  rollbackStart,
} from "../../command-internal/db-bootstrap/rollback.ts";
import { resolveDbBootstrapConfig } from "../../command-internal/db-bootstrap/bootstrap-config.ts";
import { stoppedDbNetworkName } from "../../command-internal/db-bootstrap/local-db-running.ts";
import { startDatabase } from "../../command-internal/db-bootstrap/start-database.ts";
import { START_SERVICES } from "./start.services.ts";
import {
  createContainer,
  type ContainerOpts,
} from "../../command-internal/db-bootstrap/container-lifecycle.ts";
import { ensurePinnedImagesCached } from "../../command-internal/db-bootstrap/image-prepull.ts";
import {
  awaitDockerHealthSettled,
  HealthCheckTimeoutSeconds,
  healthCheckExecUnavailableWarning,
  waitForHealthyServices,
  type ExecFallbackProbe,
  type HealthCheckPostgrestGateway,
  type HealthCheckTimeoutError,
} from "../../command-internal/db-bootstrap/health-check.ts";
import {
  startInternalDbPassword,
  START_INTERNAL_DB_NAME,
  START_INTERNAL_DB_PORT,
} from "../../command-internal/db-bootstrap/internal-db-connection.ts";
import { KONG_LOCAL_TLS_CERT, KONG_LOCAL_TLS_KEY } from "./templates/kong-local-tls.ts";
import { buildLogflareContainerSpec } from "./services/logflare.service.ts";
import {
  buildVectorContainerSpec,
  resolveDockerDaemonHost,
  resolveVectorDockerSocketPlan,
} from "./services/vector.service.ts";
import {
  buildKongContainerSpec,
  resolveKongNginxWorkerProcesses,
  type KongEmailTemplateMount,
} from "./services/kong.service.ts";
import {
  startStackEdgeRuntimeContainer,
  type EdgeRuntimeBringUpInput,
} from "./services/edge-runtime.service.ts";
import { buildGotrueContainerSpec, type BuildGotrueEnvInput } from "./services/gotrue.service.ts";
import { buildMailpitContainerSpec } from "./services/mailpit.service.ts";
import { buildRealtimeContainerSpec } from "./services/realtime.service.ts";
import { REALTIME_TENANT_ID } from "../../command-internal/db-bootstrap/realtime-env.ts";
import { buildPostgrestContainerSpec } from "./services/postgrest.service.ts";
import { buildStorageContainerSpec } from "./services/storage.service.ts";
import { buildImgproxyContainerSpec } from "./services/imgproxy.service.ts";
import { buildPgMetaContainerSpec } from "./services/pg-meta.service.ts";
import { buildStudioContainerSpec } from "./services/studio.service.ts";
import { buildSupavisorContainerSpec } from "./services/supavisor.service.ts";

/** The analytics API key's only possible value; never configurable. */
const ANALYTICS_API_KEY = "api-key";

/**
 * Multiplies the service health budget when Logflare or Vector start: Logflare migrates its
 * database before serving `/health`, and Vector starts only after Logflare answers.
 */
const ANALYTICS_HEALTH_TIMEOUT_FACTOR = 2;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) ? value : undefined;
}

const startConfigError = (cause: unknown) =>
  new StartInvalidConfigError({
    message: cause instanceof Error ? cause.message : String(cause),
  });

function tryStartConfig<T>(thunk: () => T): Effect.Effect<T, StartInvalidConfigError> {
  return Effect.try({ try: thunk, catch: startConfigError });
}

const startConfigFailure = (cause: unknown) =>
  cause instanceof CliConfigValueError
    ? new StartInvalidConfigError({
        message: `invalid config for ${cause.path}: ${cause.message}`,
      })
    : new StartConfigLoadError({
        message: describeConfigLoadFailure(cause),
        suggestion: configLoadFailureSuggestion(cause),
      });

/**
 * Wraps a synchronous config resolver that throws on a malformed value into a typed
 * `StartInvalidConfigError`, so a bad value fails the command through the normal error path
 * instead of surfacing as an untyped Effect defect.
 */
function wrapConfigOverride<T>(
  dottedFieldPath: string,
  thunk: () => T,
): Effect.Effect<T, StartInvalidConfigError> {
  return Effect.try({
    try: thunk,
    catch: (cause) =>
      new StartInvalidConfigError({
        message: `invalid config for ${dottedFieldPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
}

/**
 * Every value {@link buildGotrueContainerSpec} needs from `config`/`values`, minus
 * `dbHost`/`dbPassword` (derived by that builder itself).
 *
 * A configured `auth.signing_keys_path` is honored for anon/service_role JWT signing, for the
 * stack-wide JWKS document, and here as `GOTRUE_JWT_KEYS` — all three resolve the same file via
 * {@link resolveConfiguredSigningKeys}, so GoTrue always signs with a key the published JWKS
 * advertises. `undefined` (the default ES256 key) only when no `signing_keys_path` is configured
 * or auth is disabled.
 */

const resolveGotrueEnvInput = Effect.fnUntraced(function* (params: {
  readonly context: LocalResolvedConfigContext;
  readonly values: LocalConfigValues;
  readonly workdir: string;
  readonly kongContainerName: string;
  readonly mailpitContainerName: string;
  readonly resolvedEmail: ResolvedAuthEmail;
}) {
  const { context, values, workdir, kongContainerName, mailpitContainerName, resolvedEmail } =
    params;
  const { config, document } = context;

  const inbucketEnabled = config.local_smtp.enabled;
  // Reading the schema-decoded `config.auth.email.smtp` here would always see `enabled: false`
  // when the key is merely absent from the TOML table, silently falling back to Mailpit even when
  // a real SMTP server is configured. `resolveAuthEmailSmtp` resolves this correctly off the raw
  // document.
  const resolvedSmtp = resolveAuthEmailSmtp(asRecord(document?.["auth"]));
  const smtp =
    resolvedSmtp?.enabled === true
      ? {
          host: resolvedSmtp.host,
          port: resolvedSmtp.port,
          user: resolvedSmtp.user,
          pass: resolvedSmtp.pass,
          adminEmail: resolvedSmtp.adminEmail,
          senderName: resolvedSmtp.senderName,
        }
      : undefined;
  const mailpitAdminEmail = config.local_smtp.admin_email;
  const mailpitSenderName = config.local_smtp.sender_name;
  const mailpit =
    smtp === undefined && inbucketEnabled
      ? {
          containerName: mailpitContainerName,
          adminEmail: mailpitAdminEmail,
          senderName: mailpitSenderName,
        }
      : undefined;

  const { passkeyEnabled, webauthn } = resolveGotruePasskeyWebauthn(document);
  const externalProviders = resolveAuthExternalProviders(
    asRecord(document?.["auth"]),
    config.auth.external,
  );
  const authExternalUrl = resolveAuthExternalUrl(document);

  return {
    apiUrl: values.apiUrl,
    authExternalUrl,
    jwtSecret: values.jwtSecret,
    jwtIssuer: values.authJwtIssuer,
    jwtExpiry: values.authJwtExpiry,
    siteUrl: values.authSiteUrl,
    additionalRedirectUrls: values.authAdditionalRedirectUrls,
    enableSignup: values.authEnableSignup,
    enableAnonymousSignIns: values.authEnableAnonymousSignIns,
    enableRefreshTokenRotation: values.authEnableRefreshTokenRotation,
    refreshTokenReuseInterval: values.authRefreshTokenReuseInterval,
    enableManualLinking: values.authEnableManualLinking,
    minimumPasswordLength: values.authMinimumPasswordLength,
    passwordRequirements: values.authPasswordRequirements,
    email: resolvedEmail,
    kongContainerName,
    smtp,
    mailpit,
    sms: resolveAuthSms(config.auth.sms),
    sessions: resolveGotrueSessions(config.auth.sessions),
    mfa: resolveAuthMfa(config.auth.mfa),
    rateLimit: resolveGotrueRateLimit(config.auth.rate_limit),
    web3: resolveGotrueWeb3(config.auth.web3),
    oauthServer: resolveGotrueOAuthServer(config.auth.oauth_server),
    hooks: resolveAuthHooks(config.auth.hook),
    captcha: resolveAuthCaptcha(config.auth.captcha),
    passkeyEnabled,
    webauthn,
    externalProviders,
    signingKeys: yield* resolveConfiguredSigningKeys(config, workdir),
  } satisfies Omit<BuildGotrueEnvInput, "dbHost" | "dbPassword">;
});

/**
 * Existence/readability check for one already-resolved `content_path`. Without it, a
 * resolved-but-never-read path (e.g. a missing file, only reachable when `auth.enabled = false`)
 * would reach Docker unverified — the root-privileged daemon silently creates a directory at a
 * bind-mounted host path that doesn't exist, instead of failing.
 */
const readKongEmailTemplateContent = Effect.fnUntraced(function* (
  section: "template" | "notification",
  name: string,
  resolvedPath: string,
  fs: FileSystem.FileSystem,
) {
  yield* fs.readFileString(resolvedPath).pipe(
    Effect.mapError(
      (error) =>
        new StartInvalidConfigError({
          message: emailContentPathReadErrorMessage(
            section,
            name,
            error.reason.cause ?? error.reason,
          ),
        }),
    ),
  );
});

/**
 * Kong's email template mounts: every configured template, then every enabled notification,
 * suffixed `_notification`. Resolves, containment-checks, and read-verifies each `content_path`
 * once, here, before any Docker work; the caller threads the resulting `resolvedPath` straight
 * into the Kong container spec instead of re-deriving it later, closing the TOCTOU window before
 * Kong's own `docker create` call.
 *
 * Skips (never throws for) an entry whose resolver returns `undefined`, defensively, even though
 * that should be unreachable since Kong's set is built from configured entries.
 */
const resolveKongEmailTemplateMounts = Effect.fn("start.resolveEmailTemplateMounts")(function* (
  email: ResolvedAuthEmail,
  workdir: string,
  fs: FileSystem.FileSystem,
) {
  const resolveContentPath = (
    section: "template" | "notification",
    name: string,
    contentPath: string,
  ) =>
    resolveEmailTemplateContentPath({
      section,
      name,
      contentPath,
      contentPresent: false,
      base: workdir,
    }).pipe(
      Effect.mapError((error) =>
        startConfigError(error instanceof ConfigValidateError ? error : fsErrorCause(error)),
      ),
    );
  const mounts: Array<KongEmailTemplateMount> = [];
  for (const [id, template] of Object.entries(email.template)) {
    const resolvedPath = yield* resolveContentPath("template", id, template.content_path);
    if (resolvedPath === undefined) continue;
    yield* readKongEmailTemplateContent("template", id, resolvedPath, fs);
    mounts.push({ id, resolvedPath });
  }
  for (const [id, notification] of Object.entries(email.notification)) {
    if (!notification.enabled) continue;
    const resolvedPath = yield* resolveContentPath("notification", id, notification.content_path);
    if (resolvedPath === undefined) continue;
    yield* readKongEmailTemplateContent("notification", id, resolvedPath, fs);
    mounts.push({ id: `${id}_notification`, resolvedPath, notification: true });
  }
  yield* Effect.annotateCurrentSpan({ "email_template.count": mounts.length });
  return mounts;
});

/**
 * What `--ignore-health-check` prints when it downgrades a health-check timeout to a warning.
 * Writes straight to stderr, bypassing the `Output.fail` renderer, so it appends the error's
 * `suggestion` itself.
 */
function healthWarningText(error: HealthCheckTimeoutError): string {
  return error.suggestion === undefined ? error.message : `${error.message}\n${error.suggestion}`;
}

export const start = Effect.fn("start")(function* (flags: StartFlags) {
  const output = yield* Output;
  const cliSettings = yield* CommandSettings;
  const telemetryState = yield* TelemetryState;
  const analytics = yield* Analytics;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
  const runtimeInfo = yield* RuntimeInfo;
  // Threaded into every `dockerRemoveAll` teardown below — `--debug`
  // gates that function's `Pruned …:` stderr reports.
  const debug = yield* DebugFlag;

  yield* Effect.gen(function* () {
    // 0. Change into the resolved workdir — unconditional, before `start`'s
    // own flag validation (see step 1).
    yield* validateWorkdirIsDirectory(cliSettings.workdir, fs).pipe(
      Effect.mapError((error) => new StartWorkdirError({ message: error.message })),
    );

    // 1. `--exclude` validation runs before config loads or the already-running check, so this
    // warning fires on every invocation with an invalid `--exclude` value. `excludedKeys` (the
    // valid subset) is what actually gates container bring-up later.
    const partition = partitionStartExcludeFlags(flags.exclude);
    if (partition.warning !== undefined && output.format === "text") {
      yield* output.raw(partition.warning, "stderr");
    }
    const excludedKeys = new Set(partition.valid);
    yield* Effect.annotateCurrentSpan({
      "start.excluded_count": excludedKeys.size,
      "start.ignore_health_check": flags.ignoreHealthCheck,
    });

    // 2. Config load + validate — same config-load/env/project-id
    // resolution sequence as `stop`/`status`.
    const context = yield* loadLocalResolvedConfigContext(cliSettings.workdir).pipe(
      Effect.mapError(startConfigFailure),
    );
    const values = yield* resolveLocalConfigValues(
      context.config,
      context.hostname,
      cliSettings.workdir,
      context.document,
      context.resolvedConfig.hasConfigFile ? context.resolvedConfig.loaded.path : undefined,
    ).pipe(Effect.mapError(startConfigError));
    const { config, projectId, projectEnvValues } = context;
    // Docker publishes every port on every interface, so a loopback-only request cannot be met.
    const loopback = containerLoopbackRejection(config.local?.listen_address);
    if (loopback !== undefined) return yield* new StartInvalidConfigError(loopback);
    const configFile = configFileRefOf(path, cliSettings.workdir, context.resolvedConfig);
    // Resolved here (project `.env` aware) so it can be threaded through to `startDatabase`'s
    // own `setup.experimental` below.
    const experimental = yield* resolveExperimentalWithProjectEnv(projectEnvValues);
    // Single source resolved once, fed to both Kong's template mounts and GoTrue's env builder —
    // see {@link resolveAuthEmail}'s doc comment.
    const resolvedEmail = yield* tryStartConfig(() =>
      resolveAuthEmail(config.auth.email, asRecord(context.document?.["auth"])),
    );
    // Kong mounts every configured template and every enabled notification's `content_path`,
    // regardless of `auth.enabled` — see {@link resolveKongEmailTemplateMounts} for why this
    // resolves and verifies each path once, here, rather than re-deriving it before Kong's
    // `docker create` call.
    const kongEmailTemplateMounts = yield* resolveKongEmailTemplateMounts(
      resolvedEmail,
      cliSettings.workdir,
      fs,
    );
    // Durations are otherwise only parsed inside GoTrue's env builder, which never runs when
    // auth is disabled or `gotrue` is excluded.
    yield* resolveStartAuthDurations(
      config,
      cliSettings.workdir,
      context.document,
      context.resolvedConfig.hasConfigFile ? context.resolvedConfig.loaded.path : undefined,
    ).pipe(Effect.mapError(startConfigError));
    // `resolveLocalConfigValues`'s own SMS validation only runs when auth is enabled, so this is
    // the only place a malformed `auth.sms.*` override is caught when auth is disabled.
    const smsForValidation = yield* tryStartConfig(() => resolveAuthSms(config.auth.sms));
    // `resolveAuthSms` already downgrades `enable_signup` when no provider is enabled; this only
    // detects whether that branch fired, to print the matching warning.
    if (
      !smsForValidation.twilio.enabled &&
      !smsForValidation.twilio_verify.enabled &&
      !smsForValidation.messagebird.enabled &&
      !smsForValidation.textlocal.enabled &&
      !smsForValidation.vonage.enabled &&
      config.auth.sms.enable_signup
    ) {
      yield* output.raw("WARN: no SMS provider is enabled. Disabling phone login\n", "stderr");
    }
    // These GoTrue overrides must validate unconditionally too, regardless of
    // `auth.enabled`/`--exclude gotrue`. The resolvers already throw internally on a bad
    // override, so calling each once here is simpler than re-deriving every field individually.
    yield* wrapConfigOverride("auth.rate_limit", () =>
      resolveGotrueRateLimit(config.auth.rate_limit),
    );
    yield* wrapConfigOverride("auth.web3", () => resolveGotrueWeb3(config.auth.web3));
    yield* wrapConfigOverride("auth.oauth_server", () =>
      resolveGotrueOAuthServer(config.auth.oauth_server),
    );
    // Same gap for the raw (unmodeled by `@supabase/config`) `auth.passkey`/`auth.webauthn`/
    // `auth.external.<name>` booleans, which are otherwise only reached once auth is enabled and
    // gotrue isn't excluded.
    yield* wrapConfigOverride("auth.passkey", () => resolveGotruePasskeyWebauthn(context.document));
    yield* wrapConfigOverride("auth.external", () =>
      resolveAuthExternalProviders(asRecord(context.document?.["auth"]), config.auth.external),
    );
    // Same gap for `auth.third_party.<provider>.*` — `resolveThirdPartyProviders` is otherwise
    // never called by this handler at all, so a malformed override would never fail the command.
    yield* wrapConfigOverride("auth.third_party", () =>
      resolveThirdPartyProviders(config.auth.third_party),
    );
    // `[functions.<slug>.env]` has no supported meaning for `start`, so any key here must be
    // rejected before any Docker work. `@supabase/config`'s schema still models this table for
    // other consumers, so the rejection is CLI-side, not a schema change.
    for (const [slug, func] of Object.entries(config.functions)) {
      if (Object.keys(func.env).length > 0) {
        return yield* new StartInvalidConfigError({
          message: `failed to parse config:\nfunctions[${slug}]: unknown keys: env`,
        });
      }
    }
    // Must run unconditionally, before any Docker work: without this, a malformed
    // `SUPABASE_DB_SEED_ENABLED` or an undecryptable `[db.vault]` secret would go unvalidated
    // whenever `start` reuses an existing volume instead of provisioning a fresh one.
    // `startSetupLocalDatabase` still resolves its own fresh-setup values independently when it runs.
    const dbTomlValues = yield* checkDbConfig(fs, path, cliSettings.workdir).pipe(
      Effect.withSpan("start.validateDbConfig"),
    );

    // Storage caps every upload at `storage.file_size_limit`, so a larger bucket limit can never
    // take effect, and Storage rejects creating such a bucket.
    const gates = resolveStartGates({ config, excludedKeys });
    if (gates.storage) {
      const storageFileSizeLimitBytes = yield* wrapConfigOverride("storage.file_size_limit", () =>
        parseFileSizeLimit(config.storage.file_size_limit),
      );
      const oversizedBuckets = yield* tryStartConfig(() =>
        Object.entries(config.storage.buckets ?? {}).filter(
          ([name, bucket]) =>
            resolveBucketProps({
              document: context.document,
              name,
              bucket,
              storageFileSizeLimitBytes,
            }).fileSizeLimit > storageFileSizeLimitBytes,
        ),
      );
      if (oversizedBuckets.length > 0) {
        return yield* new StartBucketFileSizeLimitError({
          message: `${oversizedBuckets
            .map(
              ([name, bucket]) =>
                `storage.buckets.${name}.file_size_limit (${bucket.file_size_limit}) exceeds storage.file_size_limit (${config.storage.file_size_limit}).`,
            )
            .join("\n")}\nRaise storage.file_size_limit or lower the bucket limit.`,
        });
      }
    }

    const dbContainerId = localDbContainerId(projectId);
    const filterValue = cliProjectFilterValue(projectId);
    const dbNotRunning = (status: string) => dbNotRunningError(dbContainerId, status);

    // Held until the handler scope closes, after recovery, bring-up, and any rollback have run.
    yield* holdProjectLifecycleLock(projectId);

    // Shared by the already-running branch (full status pipeline, re-health-checked) and the
    // success path (a direct pretty-print, no re-health-check).
    //
    // `precomputedLocal` is passed only by the success path, which must reuse the same `values`
    // already used to build every container spec instead of re-deriving them a second time — for
    // asymmetric JWTs, a second derivation would re-sign with a new `exp`. See
    // {@link resolveStatusLocalState}'s `precomputedLocal` param for why that's unsafe.
    const buildStatusValues = Effect.fnUntraced(function* (
      excluded: ReadonlyArray<string>,
      precomputedLocal?: LocalConfigValues,
    ) {
      const localState = yield* resolveStatusLocalState(
        context.config,
        context.hostname,
        cliSettings.workdir,
        context.projectEnvValues,
        context.document,
        context.resolvedConfig.hasConfigFile ? context.resolvedConfig.loaded.path : undefined,
        precomputedLocal,
      ).pipe(Effect.mapError((cause) => new StatusInvalidConfigError({ message: cause.message })));
      const containerIds = statusContainerIds(projectId);
      const state = gateStatusState(localState, containerIds, excluded);
      return statusValuesFromState(state, new Map());
    });

    const inBitbucketPipeline = yield* isBitbucketPipeline(projectEnvValues).pipe(
      Effect.mapError((error) => new StartConfigLoadError({ message: error.message })),
    );

    // 3. A missing container proceeds to startup; other inspect failures propagate. Stopped
    // stacks are recovered unless Bitbucket's lack of named volumes makes removal destructive.
    const inspectDbState = inspectContainerState(spawner, dbContainerId).pipe(
      Effect.catchIf(
        (error) => isContainerNotFoundMessage(error.message),
        () => Effect.void,
      ),
      Effect.tap((state) =>
        Effect.annotateCurrentSpan({
          "db.exists": state !== undefined,
          ...(state !== undefined && { "db.status": state.status, "db.running": state.running }),
        }),
      ),
      Effect.withSpan("start.inspectDb"),
    );
    const dbState = yield* inspectDbState;
    const isRecoverableStoppedState = (
      state: { readonly running: boolean; readonly status: string } | void,
    ) =>
      // Bring-up's data-directory probe decides whether a reused volume still needs setup.
      state?.running === false && state.status.length > 0;
    const shouldRecoverStoppedStack = isRecoverableStoppedState(dbState) && !inBitbucketPipeline;
    const networkIdFlag = yield* NetworkIdFlag;
    const envNetworkId = yield* supabaseEnvStringWithProjectFallback(
      "SUPABASE_NETWORK_ID",
      projectEnvValues,
    );
    /* Read right after the state inspect, and only when it can decide. Recovery prunes the
       project's networks, which can leave an id stale, so the network is kept by name. */
    const stoppedDbNetwork =
      shouldRecoverStoppedStack && Option.isNone(networkIdFlag) && envNetworkId.length === 0
        ? yield* containerCliOutput(spawner, ["container", "inspect", dbContainerId]).pipe(
            Effect.map(({ stdout }) => stoppedDbNetworkName(stdout)),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    yield* Effect.annotateCurrentSpan({
      "start.already_running": dbState?.running === true,
      "start.recover_stopped_stack": shouldRecoverStoppedStack,
    });

    const reportAlreadyRunningStatus = Effect.fn("start.reportAlreadyRunning")(function* () {
      // The full status pipeline for this branch: health-check plus "stopped services" diffing,
      // distinct from the success path's direct pretty-print call below.
      const state = flags.ignoreHealthCheck
        ? undefined
        : yield* inspectContainerState(spawner, dbContainerId).pipe(
            Effect.mapError((cause) => new StatusDbInspectError({ message: cause.message })),
          );
      if (state !== undefined && !state.running) {
        return yield* dbNotRunning(state.status);
      }

      // Gated on text mode for consistency with every other supplementary stderr line this
      // handler prints — json/stream-json callers get a clean structured payload with no noise.
      if (output.format === "text") {
        yield* output.raw(startAlreadyRunningMessage(), "stderr");
      }

      if (state?.health !== undefined && state.health !== "healthy") {
        if (!healthCheckCannotExec(state)) {
          return yield* new StatusDbNotReadyError({
            message: `${dbContainerId} ${formatNotReadyReason(state)}`,
          });
        }
        yield* Effect.annotateCurrentSpan("db.health_exec_unavailable", true);
        yield* output.raw(healthCheckExecUnavailableWarning([dbContainerId]), "stderr");
      }

      const runningNames = yield* listContainersByLabel(spawner, {
        projectIdFilter: filterValue,
        all: false,
        format: "names",
      }).pipe(Effect.mapError((cause) => new StatusListError({ message: cause.message })));
      const runningSet = new Set(runningNames);
      const serviceIds = configEnabledServiceIds(config, projectId);
      const stopped = serviceIds.filter((id) => !runningSet.has(id));
      yield* Effect.annotateCurrentSpan({ "service.stopped_count": stopped.length });
      // Unconditional here — stderr text, never corrupts a JSON stdout payload.
      if (stopped.length > 0) {
        yield* output.raw(`Stopped services: [${stopped.join(" ")}]\n`, "stderr");
      }
      const excluded = [...stopped, ...flags.exclude];

      if (output.format === "text") {
        // Distinct from, and stacks with, `startAlreadyRunningMessage()` above.
        yield* output.raw(`${aqua("supabase")} local development setup is running.\n\n`, "stderr");
        const { values: statusValues, names } = yield* buildStatusValues(excluded);
        yield* output.raw(renderStatusPretty(statusValues, names));
      } else {
        const { values: statusValues } = yield* buildStatusValues(excluded);
        yield* output.success("", statusValues);
      }
    });

    if (dbState !== undefined && !shouldRecoverStoppedStack) {
      if (!dbState.running) {
        return yield* dbNotRunning(dbState.status);
      }
      return yield* reportAlreadyRunningStatus();
    }

    // 4. No update-suggestion check: `start` has no Management API dependency by design.

    // 6. JWKS resolution runs unconditionally, before any image pull, regardless of which
    // services end up enabled.
    const jwks = yield* resolveLocalJwks(config, cliSettings.workdir, values.jwtSecret).pipe(
      Effect.mapError((cause) => new StartInvalidConfigError({ message: cause.message })),
    );

    // The `edge_runtime.deno_version` -> image switch is start-only (no `db start` equivalent),
    // so it's resolved here rather than inside the shared bootstrap-config derivation below.
    const denoVersion = config.edge_runtime.deno_version;

    // Every field the fresh-DB bootstrap needs, shared with `db start`'s own native bootstrap —
    // see `bootstrap-config.ts`'s header for why this is one shared derivation.
    const {
      majorVersion,
      orioledbVersion,
      s3Host,
      s3Region,
      s3AccessKey,
      s3SecretKey,
      realtimeEnabledForSetup,
      storageEnabledForSetup,
      authEnabledForSetup,
      realtimeIpVersion,
      realtimeMaxHeaderLength,
      storageFileSizeLimit,
      postgresImage,
      postgresConfigImage,
      postgresMajorVersion,
      serviceVersionOverrides,
      dbHealthTimeoutSeconds,
      storageTargetMigration,
    } = yield* resolveDbBootstrapConfig(
      fs,
      path,
      { config, projectEnvValues, workdir: cliSettings.workdir },
      (message) => new StartInvalidConfigError({ message }),
    ).pipe(Effect.withSpan("start.resolveBootstrapConfig"));

    // `config.functions.<slug>.env.<VAR>` is schema-marked deferred and only gets its literal
    // interpolated by `resolveConfigSubtree` — without this, a configured `env` entry reaches
    // Edge Runtime as the literal string `"env(API_KEY)"` instead of the real secret.
    const resolvedFunctions = yield* resolveConfigSubtree(
      context.resolvedConfig,
      config.functions,
      "functions",
    );
    const configDeclaredFunctions = toPlainFunctionRecord(resolvedFunctions);
    const configFunctions = yield* inferFunctionsManifest({
      cwd: cliSettings.workdir,
      config: { ...config, functions: configDeclaredFunctions },
      // `search: false`: `cliSettings.workdir` is already the fully-resolved chdir target.
      // Climbing ancestors again here could let an unrelated ancestor project's
      // `supabase/functions` win when `--workdir` points at a subdirectory with no config of its own.
      search: false,
    }).pipe(
      Effect.tap((functions) =>
        Effect.annotateCurrentSpan({ "function.count": Object.keys(functions).length }),
      ),
    );
    const rawConfigFunctions = rawFunctionConfigRecord(context.document);
    // Resolve before any image pull or container change so a missing function source or an
    // unsupported per-function import map fails fast. Studio consumes the binds during bring-up;
    // without Studio, Edge Runtime prints the resolution diagnostics itself.
    const preflightFunctionBinds =
      gates.studio || gates.edgeRuntime
        ? yield* resolveFunctionBindMounts(
            projectId,
            cliSettings.workdir,
            `${cliSettings.workdir}/supabase`,
            {
              configDeclaredFunctions,
              configFunctions,
              rawConfigFunctions,
              configPath: context.resolvedConfig.hasConfigFile
                ? context.resolvedConfig.loaded.path
                : undefined,
            },
            Option.none(),
            Option.none(),
            cliSettings.workdir,
            projectEnvValues,
            !gates.studio,
          )
        : new Set<string>();

    // 7. Resolve every image that will actually be pulled before any container is created.
    const slim = yield* slimImagesEnabled;
    const imagePlan = resolveStartImagePlan(gates, slim, serviceVersionOverrides);
    // Edge Runtime doesn't go through `resolveStartImagePlan` (see `start.gates.ts`'s header),
    // so its default image is resolved independently, pre-pulled when enabled and not excluded.
    const edgeRuntimeDefaultImage = gates.edgeRuntime
      ? yield* resolveEdgeRuntimeImage(fs, path, cliSettings.workdir, denoVersion)
      : undefined;
    // Pre-pull only touches non-excluded services; the one-shot setup-job images are resolved
    // lazily, only when the fresh-DB setup job actually runs.
    const { resolved: resolvedImages, fellBack } = yield* ensurePinnedImagesCached(
      spawner,
      [
        postgresImage,
        ...imagePlan.map((entry) => entry.image),
        ...(edgeRuntimeDefaultImage !== undefined ? [edgeRuntimeDefaultImage] : []),
      ],
      imagePlan.flatMap((entry) => entry.fallback ?? []),
      projectEnvValues,
    );
    // A service that fell back to its bundled image starts without its pin, so the one-shot
    // setup jobs below use the same image instead of pulling the unpublished pin again.
    const setupServiceVersionOverrides = Object.fromEntries(
      Object.entries(serviceVersionOverrides).filter(
        ([service]) => !fellBack.some((fallen) => fallen === service),
      ),
    );
    const resolveImage = (image: string) => resolvedImages.get(image) ?? image;
    /* Docker creates a missing bind source, but `podman create -v` rejects it. */
    if (gates.studio)
      yield* fs
        .makeDirectory(path.join(cliSettings.workdir, "supabase", "snippets"), { recursive: true })
        .pipe(
          Effect.mapError(
            (error) =>
              new StartSnippetsDirectoryError({
                message: `Unable to create the Studio snippets directory: ${error.message}`,
                cause: error,
              }),
          ),
        );

    // `--network-id`, then `SUPABASE_NETWORK_ID`, then a stopped stack's network, then the
    // generated `supabase_network_<project>`; see {@link resolveDockerNetworkMode}.
    const networkId = resolveDockerNetworkMode({
      explicit: Option.getOrUndefined(networkIdFlag),
      envNetworkId,
      projectId,
      existingDbNetworkId: stoppedDbNetwork,
    });
    yield* Effect.annotateCurrentSpan(
      "start.network.source",
      Option.isSome(networkIdFlag)
        ? "flag"
        : envNetworkId.length > 0
          ? "env"
          : stoppedDbNetwork === undefined
            ? "generated"
            : "stopped_db",
    );
    // Linux-only `host.docker.internal:host-gateway` extra host; empty on darwin/windows, where
    // Docker Desktop already resolves that hostname.
    const extraHosts =
      runtimeInfo.platform === "linux" ? ["host.docker.internal:host-gateway"] : [];
    const startOpts: ContainerOpts = {
      projectId,
      isBitbucketPipeline: inBitbucketPipeline,
      healthStartInterval: yield* dockerSupportsHealthStartInterval(spawner),
      workdir: cliSettings.workdir,
      extraHosts,
    };
    const dbHost = dbContainerId;
    const dbPassword = startInternalDbPassword(values.dbUrl);

    const kongContainerName = serviceContainerName("kong", projectId);
    const gotrueContainerName = serviceContainerName("auth", projectId);
    const restContainerName = serviceContainerName("rest", projectId);
    const realtimeContainerName = serviceContainerName("realtime", projectId);
    const storageContainerName = serviceContainerName("storage", projectId);
    const studioContainerName = serviceContainerName("studio", projectId);
    const pgMetaContainerName = serviceContainerName("pg_meta", projectId);
    const edgeRuntimeContainerName = serviceContainerName("edge_runtime", projectId);
    const logflareContainerName = serviceContainerName("analytics", projectId);
    const poolerContainerName = serviceContainerName("pooler", projectId);
    const vectorContainerName = serviceContainerName("vector", projectId);
    const mailpitContainerName = serviceContainerName("inbucket", projectId);

    // The TLS cert/key disk read is gated on `api.enabled` itself, not just `api.tls.enabled`.
    // Resolved separately from `gates.postgrest`'s own `apiEnabled`, which is additionally
    // combined with `--exclude postgrest`.
    const apiEnabled = config.api.enabled;
    const apiTlsEnabled = config.api.tls.enabled;
    const apiTlsCertPath = config.api.tls.cert_path;
    const apiTlsKeyPath = config.api.tls.key_path;
    // These seed from the embedded defaults, then get replaced from disk
    // (below) before any Docker mutation.
    let tlsCertContent = KONG_LOCAL_TLS_CERT;
    let tlsKeyContent = KONG_LOCAL_TLS_KEY;
    if (
      apiEnabled &&
      apiTlsEnabled &&
      apiTlsCertPath !== undefined &&
      apiTlsCertPath.length > 0 &&
      apiTlsKeyPath !== undefined &&
      apiTlsKeyPath.length > 0
    ) {
      tlsCertContent = yield* fs
        .readFileString(resolveApiTlsPath(path, cliSettings.workdir, apiTlsCertPath))
        .pipe(
          Effect.mapError(
            (cause) =>
              new StartInvalidConfigError({
                message: apiTlsCertReadErrorMessage(cause),
              }),
          ),
        );
      tlsKeyContent = yield* fs
        .readFileString(resolveApiTlsPath(path, cliSettings.workdir, apiTlsKeyPath))
        .pipe(
          Effect.mapError(
            (cause) =>
              new StartInvalidConfigError({
                message: apiTlsKeyReadErrorMessage(cause),
              }),
          ),
        );
    }

    const storageVectorEnabled = config.storage.vector.enabled;
    const storageS3ProtocolEnabled = config.storage.s3_protocol.enabled;

    const apiSchemas = config.api.schemas;
    const apiExtraSearchPath = config.api.extra_search_path;
    const apiMaxRows = config.api.max_rows;
    const apiDbPool = config.api.db_pool;

    // `smtp_port`/`pop3_port` have no TOML default, so `?? 0` preserves the "unconfigured" signal
    // `mailpit.service.ts`'s `!== 0` publish guard checks.
    const mailpitPort = config.local_smtp.port;
    const mailpitSmtpPort = config.local_smtp.smtp_port ?? 0;
    const mailpitPop3Port = config.local_smtp.pop3_port ?? 0;
    const analyticsPort = config.analytics.port;
    const poolerPort = config.db.pooler.port;
    const poolMode = config.db.pooler.pool_mode === "session" ? "session" : "transaction";
    const poolerDefaultPoolSize = config.db.pooler.default_pool_size;
    const poolerMaxClientConn = config.db.pooler.max_client_conn;
    const edgeRuntimePolicy = config.edge_runtime.policy;
    const edgeRuntimeInspectorPort = config.edge_runtime.inspector_port;

    /**
     * Every case returns `{ spec, excludeFromHealthWatch? }`. `excludeFromHealthWatch` is
     * returned explicitly rather than a captured mutable variable — only the "vector" case
     * (its `npipe`-scheme exception) ever sets it.
     */
    const buildSpecForService = Effect.fnUntraced(function* (service: string, image: string) {
      switch (service) {
        case "logflare":
          return {
            spec: buildLogflareContainerSpec(
              {
                image,
                slim,
                projectId,
                networkId,
                port: analyticsPort,
                backend: values.analyticsBackend,
                gcpProjectId: values.gcpProjectId,
                gcpProjectNumber: values.gcpProjectNumber,
                gcpJwtPath: values.gcpJwtPath,
                workdir: cliSettings.workdir,
                dbHost,
                dbPort: START_INTERNAL_DB_PORT,
                dbUser: "postgres",
                dbPassword,
              },
              path,
            ),
          };

        case "vector": {
          const daemonHost = yield* resolveDockerDaemonHost(spawner);
          const dockerSocketPlan = resolveVectorDockerSocketPlan(daemonHost);
          // A Windows-only warning — gated on text mode for the same reason
          // as every other supplementary line here.
          if (dockerSocketPlan.isNpipe && output.format === "text") {
            yield* output.raw(
              `${yellow("WARNING:")} Analytics on Windows requires Docker daemon exposed on tcp://localhost:2375.\n` +
                "See https://supabase.com/docs/guides/local-development/cli/getting-started?queryGroups=platform&platform=windows#running-supabase-locally for more details.\n",
              "stderr",
            );
          }
          return {
            spec: buildVectorContainerSpec({
              image,
              slim,
              containerName: vectorContainerName,
              networkId,
              apiKey: ANALYTICS_API_KEY,
              logflareId: logflareContainerName,
              kongId: kongContainerName,
              gotrueId: gotrueContainerName,
              restId: restContainerName,
              realtimeId: realtimeContainerName,
              storageId: storageContainerName,
              edgeRuntimeId: edgeRuntimeContainerName,
              dbId: dbContainerId,
              dockerSocketPlan,
            }),
            // Vector's `npipe`-scheme exception: still created/started, just
            // never added to the health-wait watch list.
            excludeFromHealthWatch: dockerSocketPlan.isNpipe,
          };
        }

        case "kong": {
          return {
            spec: buildKongContainerSpec(
              {
                image,
                containerName: kongContainerName,
                networkId,
                apiHost: context.hostname,
                apiPort: values.apiPort,
                apiTlsEnabled,
                tlsCertContent,
                tlsKeyContent,
                apiKeys: {
                  secretKey: values.secretKey,
                  serviceRoleKey: values.serviceRoleKey,
                  publishableKey: values.publishableKey,
                  anonKey: values.anonKey,
                },
                gotrueId: gotrueContainerName,
                restId: restContainerName,
                realtimeTenantId: REALTIME_TENANT_ID,
                storageId: storageContainerName,
                studioId: studioContainerName,
                pgmetaId: pgMetaContainerName,
                edgeRuntimeId: edgeRuntimeContainerName,
                logflareId: logflareContainerName,
                poolerId: poolerContainerName,
                nginxWorkerProcesses: resolveKongNginxWorkerProcesses(projectEnvValues),
                emailTemplateMounts: kongEmailTemplateMounts,
              },
              { path, posixPath },
            ),
          };
        }

        case "gotrue":
          return {
            spec: buildGotrueContainerSpec({
              image,
              slim,
              projectId,
              networkId,
              dbUrl: values.dbUrl,
              env: yield* resolveGotrueEnvInput({
                context,
                values,
                workdir: cliSettings.workdir,
                kongContainerName,
                mailpitContainerName,
                resolvedEmail,
              }).pipe(Effect.mapError(startConfigError)),
            }),
          };

        case "mailpit":
          return {
            spec: buildMailpitContainerSpec({
              image,
              projectId,
              networkId,
              port: mailpitPort,
              smtpPort: mailpitSmtpPort,
              pop3Port: mailpitPop3Port,
            }),
          };

        case "realtime":
          return {
            spec: buildRealtimeContainerSpec({
              projectId,
              networkId,
              image,
              slim,
              ipVersion: realtimeIpVersion,
              maxHeaderLength: realtimeMaxHeaderLength,
              dbUrl: values.dbUrl,
              jwtSecret: values.jwtSecret,
              jwks,
            }),
          };

        case "postgrest":
          return {
            spec: buildPostgrestContainerSpec({
              projectId,
              networkId,
              image,
              schemas: apiSchemas,
              extraSearchPath: apiExtraSearchPath,
              maxRows: apiMaxRows,
              dbPool: apiDbPool,
              dbUrl: values.dbUrl,
              jwks,
            }),
          };

        case "storage":
          return {
            spec: buildStorageContainerSpec({
              projectId,
              networkId,
              image,
              slim,
              targetMigration: storageTargetMigration,
              fileSizeLimit: storageFileSizeLimit,
              s3Region: values.storageS3Region,
              s3AccessKeyId: values.storageS3AccessKeyId,
              s3SecretAccessKey: values.storageS3SecretAccessKey,
              s3ProtocolEnabled: storageS3ProtocolEnabled,
              imageTransformationEnabled: gates.imgproxy,
              vectorBucketsEnabled: storageVectorEnabled,
              dbUrl: values.dbUrl,
              jwtSecret: values.jwtSecret,
              jwks,
              anonKey: values.anonKey,
              serviceRoleKey: values.serviceRoleKey,
              projectEnvValues,
            }),
          };

        case "imgproxy":
          return { spec: buildImgproxyContainerSpec({ projectId, networkId, image }) };

        case "pgMeta":
          return {
            spec: buildPgMetaContainerSpec({
              image,
              containerName: pgMetaContainerName,
              dbHost,
              dbPort: START_INTERNAL_DB_PORT,
              dbUser: "postgres",
              dbPassword,
              dbName: START_INTERNAL_DB_NAME,
              networkId,
            }),
          };

        case "studio": {
          return {
            spec: buildStudioContainerSpec(
              {
                image,
                containerName: studioContainerName,
                networkId,
                port: values.studioPort,
                // Computed whenever Studio is enabled, independently of Edge Runtime.
                // Resolved during preflight above so recovery teardown remains reversible.
                functionBinds: [...preflightFunctionBinds],
                env: {
                  dbPassword,
                  workdir: cliSettings.workdir,
                  cliVersion: CLI_VERSION,
                  pgMetaContainerName,
                  kongContainerName,
                  logflareContainerName,
                  studioApiUrl: resolveStudioApiUrl(
                    config.studio.api_url,
                    context.hostname,
                    values.apiUrl,
                  ),
                  jwtSecret: values.jwtSecret,
                  anonKey: values.anonKey,
                  serviceRoleKey: values.serviceRoleKey,
                  publishableKey: values.publishableKey,
                  secretKey: values.secretKey,
                  s3AccessKeyId: values.storageS3AccessKeyId,
                  s3SecretAccessKey: values.storageS3SecretAccessKey,
                  openaiApiKey: values.openaiApiKey,
                  apiSchemas: apiSchemas,
                  apiExtraSearchPath: apiExtraSearchPath,
                  apiMaxRows: apiMaxRows,
                  analyticsEnabled: gates.logflare,
                  analyticsBackend: values.analyticsBackend,
                },
              },
              path,
            ),
          };
        }

        case "supavisor":
          return {
            spec: buildSupavisorContainerSpec({
              image,
              slim,
              projectId,
              networkId,
              port: poolerPort,
              poolMode,
              defaultPoolSize: poolerDefaultPoolSize,
              maxClientConn: poolerMaxClientConn,
              jwtSecret: values.jwtSecret,
              dbHost,
              dbPort: START_INTERNAL_DB_PORT,
              dbUser: "postgres",
              dbPassword,
              dbDatabase: START_INTERNAL_DB_NAME,
            }),
          };

        default:
          return yield* Effect.die(`start: unrecognized service "${service}"`);
      }
    });

    // Set once, inside the pre-create volume-existence check, then read on a rollback. A plain
    // outer `let` is necessary here: `isFreshVolume` must still be readable from `bringUp`'s own
    // failure path (`Effect.onError` below, which runs on any failure including a defect or
    // interrupt), and there's no non-mutable way to thread a value computed mid-effect into a
    // sibling failure handler.
    let isFreshVolume = false;
    let healthFailureIgnored = false;

    // 8. Bring-up order: network -> Postgres (+ health wait, gated on `--ignore-health-check`
    // like every other service below) -> the fresh-volume-gated `SetupLocalDatabase` equivalent,
    // before any other service starts -> the remaining enabled, non-excluded services plus Edge
    // Runtime, in the real start order.
    //
    // Any failure other than an ignored Postgres timeout rolls back and fails the command. An
    // ignored Postgres timeout instead short-circuits to `{ kind: "postgresUnhealthyIgnored" }`
    // below, skipping the rest of this phase and the bulk health check/bucket seeding, but still
    // falling through to the same unconditional "Started..." tail rather than returning early.
    const bringUp = Effect.gen(function* () {
      // Threaded into `setup.debug` below so a failed fresh-volume migrate job tees its own
      // stderr (see `db-setup.ts`'s `runStartMigrateJob`).
      const bringUpDebug = yield* DebugFlag;

      // Runs the DB bootstrap sequence, shared with `db start`'s own native bootstrap — see
      // `startDatabase`'s header for the full call order. `startDatabase` has no knowledge of
      // `--ignore-health-check`; that decision belongs to this caller, immediately below.
      const dbBootstrapResult = yield* startDatabase(spawner, {
        fs,
        path,
        workdir: cliSettings.workdir,
        projectId,
        networkId,
        hostname: context.hostname,
        dbContainerId,
        dbPort: values.dbPort,
        containerOpts: startOpts,
        postgresSpec: {
          // `port`/`settings` bind straight from the already env-overridden
          // `config.db.port`/`config.db.settings`.
          db: {
            ...config.db,
            port: values.dbPort,
            major_version: majorVersion,
            // Matches the already env-overridden value used to select `postgresImage` above;
            // `postgresExtraEnv` reads this and its sibling S3 fields for its
            // `POSTGRES_INITDB_ARGS` branch.
            orioledb_version: orioledbVersion,
            settings: resolveDbSettingsEnvOverrides(config.db.settings),
          },
          experimental: {
            ...config.experimental,
            s3_host: s3Host,
            s3_region: s3Region,
            s3_access_key: s3AccessKey,
            s3_secret_key: s3SecretKey,
          },
          jwtSecret: values.jwtSecret,
          // Postgres's `JWT_EXP` and GoTrue's `GOTRUE_JWT_EXP` both read this same
          // already-overridden value; the raw config value would let them disagree.
          jwtExpiry: values.authJwtExpiry,
          projectId,
          networkId,
          configImage: postgresConfigImage,
          rootKey: values.rootKey,
          // `fromBackup` stays unset: `supabase start` always calls the DB
          // bootstrap with an empty `fromBackup` — only `db start` ever sets it.
        },
        // Already resolved as part of this run's batched pre-pull above — `start` has no
        // per-container lazy resolve of its own, unlike `db start`.
        resolvePostgresImage: Effect.succeed(resolveImage(postgresImage)),
        postgresMajorVersion,
        dbHealthTimeoutSeconds,
        webhooksEnabled: dbTomlValues.webhooksEnabled,
        setup: {
          majorVersion,
          experimental,
          // Reads the effective, env-overridden `{Realtime,Storage,Auth}.enabled` values, not
          // additionally filtered by `--exclude` the way `gates.*` is — these one-shot migration
          // jobs run regardless of `--exclude`, since the DB bootstrap finishes before this
          // handler's own excluded-services filtering begins.
          config: {
            ...config,
            realtime: {
              ...config.realtime,
              enabled: realtimeEnabledForSetup,
              ip_version: realtimeIpVersion,
              max_header_length: realtimeMaxHeaderLength,
            },
            storage: {
              ...config.storage,
              enabled: storageEnabledForSetup,
              file_size_limit: storageFileSizeLimit,
            },
            auth: {
              ...config.auth,
              enabled: authEnabledForSetup,
            },
          },
          dbUrl: values.dbUrl,
          jwtSecret: values.jwtSecret,
          // Already resolved unconditionally near the top of this handler (feeding the
          // long-running Realtime/GoTrue/PostgREST containers too), so it's reused, not re-resolved.
          jwks: Effect.succeed(jwks),
          apiUrl: values.apiUrl,
          authExternalUrl: resolveAuthExternalUrl(context.document),
          siteUrl: values.authSiteUrl,
          anonKey: values.anonKey,
          serviceRoleKey: values.serviceRoleKey,
          storageTargetMigration,
          realtimeEnabledForSetup,
          storageEnabledForSetup,
          authEnabledForSetup,
          serviceVersionOverrides: setupServiceVersionOverrides,
          projectEnvValues,
          debug: bringUpDebug,
        },
        onFreshVolumeResolved: (resolved) => {
          isFreshVolume = resolved;
        },
      }).pipe(Effect.result);

      if (Result.isFailure(dbBootstrapResult)) {
        const error = dbBootstrapResult.failure;
        if (flags.ignoreHealthCheck && isUnhealthyStartError(error)) {
          // Downgrades to a warning and short-circuits the rest of this phase, falling through
          // to the same unconditional tail every other path reaches.
          healthFailureIgnored = true;
          yield* output.raw(`${healthWarningText(error)}\n`, "stderr");
          return { kind: "postgresUnhealthyIgnored" as const };
        }
        return yield* error;
      }

      if (output.format === "text") {
        yield* output.raw(START_STARTING_CONTAINERS_MESSAGE, "stderr");
      }

      // An insertion-ordered container name -> resolved image map. Keyed by name (not the id
      // `docker create` returns) so an unhealthy container reports as `supabase_auth_demo`
      // rather than 64 hex characters, and the watch list stays in sync with its images.
      const started = new Map<string, string>();
      const execFallbacks = new Map<string, ExecFallbackProbe>();
      let postgrestGateway: HealthCheckPostgrestGateway | undefined;
      let edgeRuntimeGateway: HealthCheckPostgrestGateway | undefined;
      let storageContainerId: string | undefined;
      const imagePlanByService = new Map(imagePlan.map((entry) => [entry.service, entry.image]));
      for (const entry of START_SERVICES) {
        if (entry.service === "postgres") continue;

        // Edge Runtime doesn't go through `imagePlan`/`buildSpecForService` (see
        // `start.gates.ts`'s header), so it's special-cased here, between ImgProxy and pg-meta.
        if (entry.service === "edgeRuntime") {
          if (!gates.edgeRuntime || edgeRuntimeDefaultImage === undefined) continue;
          // `config.edge_runtime.secrets` is still schema-decoded plain strings here —
          // `toPlainEdgeRuntimeConfig` only emits entries whose values are `Redacted`, which a
          // value only becomes after `resolveConfigSubtree`'s env-interpolation and
          // secret-path-redaction pass. Without this step every configured secret is silently
          // dropped.
          const resolvedEdgeRuntime = yield* resolveConfigSubtree(
            context.resolvedConfig,
            config.edge_runtime,
            "edge_runtime",
          );
          // Every `config.Secret`-typed field must be decrypted unconditionally so the Edge
          // Runtime container receives plaintext. `toPlainEdgeRuntimeConfig` only interpolates
          // `env()` and unwraps `Redacted` — it never decrypts a dotenvx `encrypted:` value, so
          // without this step the literal ciphertext would reach the container's env file.
          // `checkDbConfig` already validates every secret is decryptable, but discards the
          // decrypted plaintext there.
          const decryptedEdgeRuntimeSecrets = decryptSecretMap(
            toPlainEdgeRuntimeConfig(resolvedEdgeRuntime).secrets,
            context.resolvedConfig.dotenvPrivateKeys,
          );
          if (!decryptedEdgeRuntimeSecrets.ok) {
            return yield* new StartInvalidConfigError({
              message: `failed to parse config: ${decryptedEdgeRuntimeSecrets.error}`,
            });
          }
          const edgeRuntimeSecrets = decryptedEdgeRuntimeSecrets.value;
          const edgeRuntimeInput: EdgeRuntimeBringUpInput = {
            projectId,
            networkId,
            projectEnvValues,
            image: resolveImage(edgeRuntimeDefaultImage),
            workdir: cliSettings.workdir,
            dbUrl: values.dbUrl,
            apiPort: values.apiPort,
            edgeRuntimePolicy,
            edgeRuntimeInspectorPort,
            edgeRuntimeSecrets,
            configDeclaredFunctions,
            configFunctions,
            rawConfigFunctions,
            configPath: context.resolvedConfig.hasConfigFile
              ? context.resolvedConfig.loaded.path
              : undefined,
            authArtifacts: {
              publishableKey: values.publishableKey,
              secretKey: values.secretKey,
              jwtSecret: values.jwtSecret,
              anonKey: values.anonKey,
              serviceRoleKey: values.serviceRoleKey,
              jwks,
            },
            debug,
            platform: runtimeInfo.platform,
          };
          const runtime: StartedRuntime = yield* startStackEdgeRuntimeContainer(edgeRuntimeInput);
          // Not calling `runtime.cleanup` here: `stop` or a failed-start rollback reclaims Edge
          // Runtime's staged env file, and `startStackEdgeRuntimeContainer` already runs cleanup
          // internally on a failed or interrupted bring-up.
          started.set(runtime.containerId, edgeRuntimeInput.image);
          edgeRuntimeGateway = {
            containerId: runtime.containerId,
            apiExternalUrl: values.apiUrl,
            secretKey: values.secretKey,
          };
          continue;
        }

        const image = imagePlanByService.get(entry.service);
        if (image === undefined) continue;

        // Defense-in-depth: some service builders do synchronous, throwing work over config
        // fields `@supabase/config`'s schema doesn't itself validate (most such fields are now
        // caught earlier, eagerly, above). A malformed value would otherwise surface as an
        // uncaught Effect defect — `Effect.onError` below still rolls back either way, but
        // `catchDefect` converts it into the same typed config error every other malformed-config
        // path produces, instead of an opaque defect.
        const resolvedServiceImage = resolveImage(image);
        const { spec, excludeFromHealthWatch } = yield* buildSpecForService(
          entry.service,
          resolvedServiceImage,
        ).pipe(
          Effect.catchDefect((defect) =>
            Effect.fail(
              new StartInvalidConfigError({
                message: `invalid config for ${entry.service}: ${defect instanceof Error ? defect.message : String(defect)}`,
              }),
            ),
          ),
        );
        yield* createContainer(spawner, spec, startOpts);
        if (excludeFromHealthWatch !== true) {
          started.set(spec.containerName, spec.image);
          // Routed services fall back to `running` when Kong is excluded.
          const gateway = { apiExternalUrl: values.apiUrl, secretKey: values.secretKey };
          execFallbacks.set(
            spec.containerName,
            entry.gatewayReachable === true
              ? { kind: "gateway-reachable", gateway }
              : entry.gatewayReadyPath !== undefined && gates.kong
                ? { kind: "gateway", gateway, path: entry.gatewayReadyPath }
                : { kind: "running" },
          );
        }
        if (entry.service === "postgrest") {
          postgrestGateway = {
            containerId: spec.containerName,
            apiExternalUrl: values.apiUrl,
            secretKey: values.secretKey,
          };
        }
        if (entry.service === "storage") {
          storageContainerId = spec.containerName;
        }
      }

      return {
        kind: "started" as const,
        started,
        postgrestGateway,
        edgeRuntimeGateway,
        storageContainerId,
        execFallbacks,
      };
    }).pipe(
      // The rollback's `NoBackupVolume` value is `true` only when this run's Postgres volume was
      // freshly created — a rollback prunes volumes on a first-ever `start`, but never touches a
      // pre-existing user's data on a failed restart.
      //
      // `Effect.onError`, not `Effect.tapError`: this must roll back on any failure from bring-up,
      // including a SIGINT interrupt. `tapError` is built on `Cause.findError`, which only
      // matches `Fail` reasons — a pure fiber interrupt never reaches it.
      Effect.onError(() =>
        rollbackStart(spawner, filterValue, isFreshVolume, cliSettings.workdir, debug),
      ),
    );

    if (shouldRecoverStoppedStack) {
      // Recheck after preflight in case Docker or another process restarted the stack.
      const recheckedState = yield* inspectDbState;
      if (recheckedState !== undefined && !isRecoverableStoppedState(recheckedState)) {
        if (!recheckedState.running) {
          return yield* dbNotRunning(recheckedState.status);
        }
        return yield* reportAlreadyRunningStatus();
      }
      // cliProjectFilterValue("") targets every CLI-managed project; never use it here.
      if (projectId.length === 0) {
        return yield* new StartInvalidConfigError({
          message: "Invalid config: project_id must contain at least one alphanumeric character.",
        });
      }
      let removedContainers: ReadonlyArray<ContainerIdName> = [];
      yield* dockerRemoveAll(
        spawner,
        filterValue,
        false,
        (containers) => {
          // Recovery only trusts its own workdir; empty labels use the existing fallback.
          removedContainers = containers.filter(
            (container) =>
              container.workdir.length === 0 || container.workdir === cliSettings.workdir,
          );
        },
        debug,
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() => cleanupStartSecrets(removedContainers, cliSettings.workdir)),
        ),
        Effect.tap(() =>
          Effect.annotateCurrentSpan({ "container.removed_count": removedContainers.length }),
        ),
        Effect.withSpan("start.recoverStoppedStack"),
      );
    }

    const bringUpResult = yield* bringUp;

    // Only reached when Postgres itself became healthy — the `postgresUnhealthyIgnored`
    // short-circuit above skips this entire block and falls through to the tail below instead.
    if (bringUpResult.kind === "started") {
      const { started, postgrestGateway, edgeRuntimeGateway, storageContainerId, execFallbacks } =
        bringUpResult;

      // Wraps steps 9-11 below in the same `Effect.onError` rollback `bringUp`'s own pipe uses
      // above, so a SIGINT/SIGTERM landing anywhere in this tail also rolls back. Per-step manual
      // `rollbackStart` calls would miss a pure fiber interrupt between steps (see the `bringUp`
      // pipe's comment for why `onError`, not `tapError`, is required).
      yield* Effect.gen(function* () {
        // 9. Bulk health check over every non-Postgres started container, at the service
        // timeout (doubled when Logflare or Vector start; see `ANALYTICS_HEALTH_TIMEOUT_FACTOR`).
        if (output.format === "text") {
          yield* output.raw(START_WAITING_FOR_HEALTH_CHECKS_MESSAGE, "stderr");
        }
        // PostgREST/Edge Runtime readiness probes go through Kong over HTTP(S); when
        // `api.tls.enabled`, Kong's cert is self-signed, so the default `HttpClient` would fail
        // TLS verification and the health check would time out even though the services are
        // healthy. Overrides only the underlying `FetchHttpClient` fetch and request options, so
        // it's a no-op against a mock `HttpClient` (this file's own tests).
        //
        // `effectiveLocalStorageConfig` folds the resolved storage values into `config`, reused by
        // both `seedBucketsRun` calls below so bucket seeding never reloads config and drops them.
        const effectiveLocalStorageConfig = {
          ...config,
          storage: {
            ...config.storage,
            file_size_limit: storageFileSizeLimit,
            vector: {
              ...config.storage.vector,
              enabled: storageVectorEnabled,
            },
          },
        };
        const localCredentials = yield* resolveStorageCredentials({ projectRef: "" });
        // The service-role key start derived (signing keys included) is the one the seeding client
        // must present, not a re-derivation from `auth.jwt_secret`.
        const storageCredentials = { ...localCredentials, apiKey: values.serviceRoleKey };
        const { localKongCa } = storageCredentials;
        // Shared by every gateway probe below (the bulk wait and the
        // storage-only recheck), so both trust the same local Kong CA.
        const withLocalKongCa = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          localKongCa === undefined ? effect : effect.pipe(withStorageGatewayFetch(localKongCa));
        // Keep the synthetic value out of project dotenv resolution and container environments.
        configureLoopbackProxyBypass();
        // Logflare runs its migrations before serving `/health`, and Vector waits on Logflare, so
        // their readiness needs a longer budget than the other services.
        const serviceTimeoutSeconds = yield* HealthCheckTimeoutSeconds;
        const healthTimeoutSeconds =
          started.has(logflareContainerName) || started.has(vectorContainerName)
            ? serviceTimeoutSeconds * ANALYTICS_HEALTH_TIMEOUT_FACTOR
            : serviceTimeoutSeconds;
        const healthResult = yield* withLocalKongCa(
          waitForHealthyServices(spawner, [...started.keys()], {
            timeoutSeconds: healthTimeoutSeconds,
            postgrest: postgrestGateway,
            edgeRuntime: edgeRuntimeGateway,
            images: started,
            execFallbacks,
          }),
        ).pipe(Effect.result);
        if (Result.isFailure(healthResult)) {
          const error = healthResult.failure;
          if (flags.ignoreHealthCheck && isUnhealthyStartError(error)) {
            // Gates only this wait, not Postgres's own earlier one. Additionally, when it's a
            // fresh volume and Storage was among the started containers, wait for Storage alone
            // and seed buckets if it becomes healthy. A seed failure there replaces this health
            // error and hard-fails (a plain seed error never satisfies `isUnhealthyStartError`,
            // so it skips this branch's own downgrade-to-warning). A seed success, or a storage
            // recheck that never turns healthy, falls through to the same downgrade-to-warning.
            if (isFreshVolume && storageContainerId !== undefined) {
              // `images` is the whole run's registry, not scoped to this one-container watch
              // list — the hint can only key off containers that appear in this call's own failures.
              const storageHealthResult = yield* withLocalKongCa(
                waitForHealthyServices(spawner, [storageContainerId], {
                  images: started,
                  execFallbacks,
                }),
              ).pipe(Effect.result);
              if (Result.isSuccess(storageHealthResult)) {
                const seedResult = yield* seedBucketsRun({
                  projectRef: "",
                  emitSummary: false,
                  interactive: false,
                  promptless: true,
                  resolvedConfig: {
                    config: effectiveLocalStorageConfig,
                    document: context.document,
                  },
                  credentials: storageCredentials,
                  projectEnvValues,
                  configFile,
                }).pipe(Effect.withSpan("start.seedBuckets"), Effect.result);
                if (Result.isFailure(seedResult)) {
                  // No manual `rollbackStart` here — the outer
                  // `Effect.onError` below rolls back on this failure too.
                  return yield* seedResult.failure;
                }
              }
            }
            // Downgrade to a warning and fall through to the success path, no rollback.
            healthFailureIgnored = true;
            yield* output.raw(`${healthWarningText(error)}\n`, "stderr");
            if (error.readinessAssumed !== undefined) {
              yield* output.raw(
                healthCheckExecUnavailableWarning(error.readinessAssumed),
                "stderr",
              );
            }
          } else {
            // No manual `rollbackStart` here — the outer `Effect.onError`
            // below rolls back on this failure too.
            return yield* error;
          }
        }

        if (Result.isSuccess(healthResult) && healthResult.success.execUnavailable.length > 0) {
          yield* output.raw(
            healthCheckExecUnavailableWarning(healthResult.success.readinessAssumed),
            "stderr",
          );
        }

        yield* awaitDockerHealthSettled(spawner, dbContainerId);

        // 10. Storage-bucket seeding, gated on a freshly created volume and Storage having
        // started. Reached only on a genuine health-check success — mutually exclusive with the
        // narrower storage-only recheck-and-seed path above, which only runs when this guard is
        // false.
        //
        // A seeding failure rolls back via the same outer `Effect.onError`: a plain seed error
        // never satisfies `isUnhealthyStartError`, so it always fails regardless of
        // `--ignore-health-check`.
        if (Result.isSuccess(healthResult) && isFreshVolume && storageContainerId !== undefined) {
          yield* seedBucketsRun({
            projectRef: "",
            emitSummary: false,
            interactive: false,
            promptless: true,
            resolvedConfig: {
              config: effectiveLocalStorageConfig,
              document: context.document,
            },
            credentials: storageCredentials,
            projectEnvValues,
            configFile,
          }).pipe(Effect.withSpan("start.seedBuckets"));
        }

        // 11. Fires `cli_stack_started` exactly once, only on success. Sits after the entire
        // bulk-health-check block, so a genuine failure never reaches it even when
        // `--ignore-health-check` downgrades it to a warning.
        if (Result.isSuccess(healthResult)) {
          yield* analytics.capture(EventStackStarted, {});
        }
      }).pipe(
        Effect.onError(() =>
          rollbackStart(spawner, filterValue, isFreshVolume, cliSettings.workdir, debug),
        ),
      );
    }

    // The final status render trusts "config-enabled and not --exclude'd" as a proxy for
    // "actually running", since a real failure would have already rolled back before reaching
    // here. The exception: an ignored Postgres health-check timeout reaches this same tail even
    // though every other container was never created — the status render shows them anyway,
    // purely from config, with no Docker query to contradict it.
    const statusExcluded = flags.exclude;

    if (output.format === "text") {
      yield* output.raw(startCompletedMessage(), "stderr");
      // Unlike the already-running branch, no re-health-check or "stopped services" diffing —
      // just the raw `--exclude` values against the config already resolved above. `values` is
      // passed as `precomputedLocal` so this reuses the exact keys already baked into the
      // containers `bringUp` just created.
      const { values: statusValues, names } = yield* buildStatusValues(statusExcluded, values);
      yield* output.raw(renderStatusPretty(statusValues, names));
      yield* output.raw(startSecurityNotice(), "stderr");
      if (!healthFailureIgnored) yield* maybeShowStartStackNudge(configFile);
    } else {
      const { values: statusValues } = yield* buildStatusValues(statusExcluded, values);
      if (!healthFailureIgnored) yield* maybeShowStartStackNudge(configFile);
      yield* output.success("", statusValues);
    }
  }).pipe(Effect.scoped, Effect.ensuring(telemetryState.flush));
});
