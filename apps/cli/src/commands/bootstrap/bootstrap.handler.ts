import { DateTime, Effect, Exit, FileSystem, Option, Path, Ref, Schedule, Schema } from "effect";
import type * as HttpClientError from "effect/http/HttpClientError";

import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { CliConfigKeys } from "../../config/cli-config-keys.ts";
import { CliConfigValues } from "../../config/cli-config-values.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { LinkedProjectCache } from "../../telemetry/linked-project-cache.service.ts";
import { Analytics } from "../../shared/telemetry/analytics.service.ts";
import { identifyProjectGroups } from "../../shared/telemetry/identify-project-groups.ts";
import { TelemetryState } from "../../telemetry/telemetry-state.service.ts";
import { DnsResolverFlag, WorkdirFlag, resolveYes } from "../../command-internal/global-flags.ts";
import {
  emitSuccessTrailer,
  setSuccessWorkingDirectory,
} from "../../shared/cli/success-trailer.ts";
import { promptYesNo } from "../../command-internal/prompt-yes-no.ts";
import { CONTEXT_CANCELED_MESSAGE } from "../../shared/output/errors.ts";
import { Output } from "../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import { Tty } from "../../shared/runtime/tty.service.ts";
import { aqua, bold } from "../../command-internal/colors.ts";
import { ensureLogin } from "../../command-internal/ensure-login.ts";
import { getProjectApiKeys } from "../../command-internal/get-api-keys.ts";
import { sanitizeErrorBody } from "../../command-internal/http-errors.ts";
import type { ConnectSuggestionContext } from "../../command-internal/connect-errors.ts";
import { resolveLinkedConn } from "../../command-internal/db-config.layer.ts";
import { pinSupabaseTls } from "../../command-internal/supabase-tls.ts";
import { checkDbConfig } from "../../command-internal/db-config.read.ts";
import { dbPushCore } from "../../command-internal/db-push-core.ts";
import {
  hostedMutationPreapproval,
  requireHostedMutationConsent,
} from "../../command-internal/hosted-consent/hosted-consent.ts";
import { planDbSeed } from "../../command-internal/seed-remote-consent.ts";
import { fetchPoolerUrl, linkServicesCore } from "../../command-internal/link-services-core.ts";
import { readLinkSnapshotSoft } from "../../shared/config/link-snapshot.ts";
import {
  type ProjectStateMode,
  ProjectStateModeContext,
  projectStateMode,
} from "../../shared/config/project-state-mode.ts";
import { ensureProjectDirectory, writeProjectLink } from "../../shared/config/project-link.ts";
import { withProjectLease } from "../../command-internal/stack-lock.ts";
import { projectCreateCore } from "../../command-internal/project-create-core.ts";
import { LegacyProjectState } from "../../shared/config/legacy-project-state.service.ts";
import { extractServiceKeys } from "../../command-internal/tenant-keys.ts";
import { parseDotEnv } from "../../shared/config/dotenv.ts";
import { resolveExperimentalFeature } from "../../shared/config/experimental-feature.ts";
import { initProject } from "../../shared/init/project-init.ts";
import { buildDotEnv, marshalDotEnv } from "./bootstrap.dotenv.ts";
import {
  BootstrapDotEnvParseError,
  BootstrapHealthError,
  BootstrapInvalidTemplateError,
  BootstrapOverwriteDeclinedError,
  BootstrapWorkdirReadError,
} from "./bootstrap.errors.ts";
import { deriveDbConfig } from "./bootstrap.pgconfig.ts";
import { suggestAppStart } from "./bootstrap.suggest.ts";
import {
  BOOTSTRAP_MAX_RETRIES,
  bootstrapBackoff,
  bootstrapRetryNotify,
} from "./bootstrap.retry.ts";
import {
  type StarterTemplate,
  TemplateService,
  HostedTemplateManifest,
} from "./bootstrap.templates.ts";
import { bootstrapHosted } from "./bootstrap.hosted.ts";
import type { BootstrapFlags } from "./bootstrap.command.ts";

const SCRATCH_TEMPLATE: StarterTemplate = {
  name: "scratch",
  description: "An empty project from scratch.",
  url: "",
  start: "supabase start",
};

export const bootstrap = Effect.fn("bootstrap")(function* (
  flags: BootstrapFlags,
  retrySchedule: Schedule.Schedule<unknown> = bootstrapBackoff,
) {
  const output = yield* Output;
  const templateService = yield* TemplateService;
  const telemetryState = yield* TelemetryState;
  return yield* Effect.gen(function* () {
    const samples = yield* templateService.listSamples;
    const allTemplates = [...samples, SCRATCH_TEMPLATE];
    let starter: StarterTemplate;
    if (Option.isSome(flags.template)) {
      const name = flags.template.value;
      const match = allTemplates.find((t) => t.name.toLowerCase() === name.toLowerCase());
      if (match === undefined) {
        return yield* new BootstrapInvalidTemplateError({
          message: `Invalid template: ${name}`,
        });
      }
      starter = match;
    } else {
      const choice = yield* output.promptSelect(
        "Which starter template do you want to use?",
        allTemplates.map((t) => ({ value: t.name, label: t.name, hint: t.description })),
      );
      starter = allTemplates.find((t) => t.name === choice) ?? SCRATCH_TEMPLATE;
    }
    yield* Effect.annotateCurrentSpan("template.name", starter.name);

    if (starter.hosted !== undefined) {
      const hosted = yield* Schema.decodeUnknownEffect(HostedTemplateManifest)(starter.hosted).pipe(
        Effect.mapError(
          (cause) =>
            new BootstrapInvalidTemplateError({
              message: `Invalid hosted template manifest: ${cause.message}`,
            }),
        ),
      );
      return yield* bootstrapHosted({ ...starter, hosted }, flags);
    }

    if (flags.newProject || Option.isSome(flags.remote) || Option.isSome(flags.projectRef)) {
      return yield* new BootstrapInvalidTemplateError({
        message: "Project selectors and --new-project apply only to hosted templates.",
      });
    }

    return yield* bootstrapLegacy(flags, starter, retrySchedule);
  }).pipe(Effect.ensuring(telemetryState.flush));
});

const bootstrapLegacy = Effect.fn("bootstrap.legacy")(function* (
  flags: BootstrapFlags,
  starter: StarterTemplate,
  retrySchedule: Schedule.Schedule<unknown> = bootstrapBackoff,
) {
  const output = yield* Output;
  const tty = yield* Tty;
  const runtimeInfo = yield* RuntimeInfo;
  const cliSettings = yield* CommandSettings;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const legacyState = yield* LegacyProjectState;
  const templateService = yield* TemplateService;
  const api = yield* CommandPlatformApi;
  const linkedProjectCache = yield* LinkedProjectCache;
  const analytics = yield* Analytics;
  const workdirFlag = yield* WorkdirFlag;
  const dnsResolver = yield* DnsResolverFlag;
  const yesFlag = yield* resolveYes;
  const configValues = yield* CliConfigValues;

  const isText = output.format === "text";
  const retry = { schedule: retrySchedule, times: BOOTSTRAP_MAX_RETRIES } as const;

  // Restores the original cwd once bootstrap returns, since `process.chdir` below is a global
  // process mutation; every step reads its own `workdir` var, never `process.cwd()`, so nothing
  // else depends on the chdir staying in effect.
  const originalCwd = process.cwd();
  const createdRef = yield* Ref.make<string | undefined>(undefined);
  // Hoisted so the linked-project-cache finalizer writes beside the other `supabase/.temp/`
  // files instead of `cliSettings.workdir`.
  const resolvedWorkdir = yield* Ref.make<string | undefined>(undefined);
  const linkModeRef = yield* Ref.make<ProjectStateMode | undefined>(undefined);

  yield* Effect.gen(function* () {
    // Reads the prefixed `SUPABASE_WORKDIR` only (never plain `WORKDIR`).
    const workdirRaw = Option.isSome(workdirFlag)
      ? workdirFlag.value
      : Option.getOrUndefined(cliSettings.workdirEnvValue);
    const prefill = path.join(runtimeInfo.cwd, path.sep);
    const workdirInput =
      workdirRaw ??
      (yield* output
        .promptText("Enter a directory to bootstrap your project: ", { initialValue: prefill })
        .pipe(
          Effect.map((answer) => (tty.stdinIsTty && answer === prefill ? runtimeInfo.cwd : answer)),
        ));
    const workdir = path.isAbsolute(workdirInput)
      ? workdirInput
      : path.join(runtimeInfo.cwd, workdirInput);
    yield* Ref.set(resolvedWorkdir, workdir);

    const experimentalStack =
      starter.url.length === 0
        ? yield* resolveExperimentalFeature({
            feature: "stack",
            configValue: Effect.succeed(false),
          })
        : false;

    const consent = yield* requireHostedMutationConsent({
      action: `Create a new Supabase project from the "${starter.name}" template`,
      details: ["Push the template's migrations, roles, seed data and vault secrets to it."],
    });

    yield* fs.makeDirectory(workdir, { recursive: true });
    const entries = yield* fs
      .readDirectory(workdir)
      .pipe(
        Effect.mapError(
          (cause) => new BootstrapWorkdirReadError({ message: `failed to read workdir: ${cause}` }),
        ),
      );
    if (entries.length > 0) {
      // `--yes`/`SUPABASE_YES` auto-confirms with a `<title> [Y/n] y` stderr echo; non-TTY
      // stdin scans one piped line (100ms): empty or EOF takes Yes, an unrecognised answer declines.
      const overwrite = yield* promptYesNo(
        output,
        yesFlag,
        `Do you want to overwrite existing files in ${bold(workdir)} directory?`,
        true,
      );
      if (!overwrite) {
        return yield* new BootstrapOverwriteDeclinedError({
          message: CONTEXT_CANCELED_MESSAGE,
        });
      }
    }

    yield* Effect.sync(() => process.chdir(workdir));
    if (workdir !== runtimeInfo.cwd) {
      yield* output.raw(`Using workdir ${bold(workdir)}\n`, "stderr");
    }

    if (starter.url.length > 0) {
      if (isText) yield* output.raw(`Downloading: ${starter.url}\n`, "stdout");
      yield* configValues.writeThrough(templateService.download(starter.url, workdir));
    } else {
      yield* configValues.writeThrough(
        initProject({
          cwd: workdir,
          force: true,
          interactive: false,
          yes: yesFlag,
          useOrioledb: false,
          withVscodeSettings: false,
          withIntellijSettings: false,
          experimentalStack,
        }).pipe(Effect.withSpan("bootstrap.initProject")),
      );
    }

    // The new project directory's own config can opt into stack mode, so the link target is
    // written and read per that directory rather than the directory bootstrap started in.
    const linkMode = yield* projectStateMode({ cwd: workdir });
    yield* Ref.set(linkModeRef, linkMode);

    yield* Effect.gen(function* () {
      yield* ensureLogin({ openBrowser: tty.stdinIsTty });

      const seededPassword = Option.getOrElse(
        (yield* (yield* configValues.load({ workdir, projectRef: Option.none() })).get(
          CliConfigKeys.linkedDb.password,
        )).value,
        () => "",
      );
      const created = yield* projectCreateCore({
        name: path.basename(workdir),
        orgId: "",
        dbPassword: seededPassword,
        region: undefined,
        size: undefined,
        highAvailability: undefined,
        releaseChannel: undefined,
        postgresEngine: undefined,
        templateUrl: starter.url.length > 0 ? starter.url : undefined,
        emitStructuredResult: false,
        consent,
      });
      const projectRef = created.ref;
      yield* Ref.set(createdRef, projectRef.length > 0 ? projectRef : undefined);
      yield* Effect.annotateCurrentSpan("project.ref", projectRef);

      // A fresh notifier per retry block keeps this step's "Retry (n/8)" counter independent of
      // the health-poll and push retries below.
      const apiKeysNotify = yield* bootstrapRetryNotify;
      const keys = yield* Effect.gen(function* () {
        if (isText) yield* output.raw("Linking project...\n", "stderr");
        return yield* getProjectApiKeys(projectRef);
      }).pipe(apiKeysNotify, Effect.retry(retry), Effect.withSpan("bootstrap.fetchApiKeys"));
      const { anon } = extractServiceKeys(keys);

      // Config load must run before link/health/`.env` steps: a malformed config.toml aborts here
      // rather than after side effects start.
      const toml = yield* checkDbConfig(fs, path, workdir, projectRef).pipe(
        Effect.withSpan("bootstrap.loadConfig"),
      );
      if (toml.appliedRemote !== undefined) {
        yield* output.raw(`Loading config override: [remotes.${toml.appliedRemote}]\n`, "stderr");
      }

      yield* configValues.writeThrough(
        Effect.gen(function* () {
          if (linkMode === "legacy") {
            yield* linkServicesCore({
              ref: projectRef,
              serviceKey: anon,
              skipPooler: false,
              workdir,
            });
            yield* legacyState.write(workdir, "projectRef", projectRef);
            return;
          }
          const poolerUrl = yield* fetchPoolerUrl(api, projectRef).pipe(
            Effect.option,
            Effect.map(Option.flatten),
          );
          yield* ensureProjectDirectory(workdir);
          yield* withProjectLease(
            workdir,
            writeProjectLink(workdir, {
              project: {
                ref: projectRef,
                name: created.name,
                organization_id: created.organizationId,
                organization_slug: created.organizationSlug,
              },
              active_branch: {
                ref: projectRef,
                ...(Option.isSome(poolerUrl) ? { pooler_url: poolerUrl.value } : {}),
              },
              fetchedAt: DateTime.formatIso(yield* DateTime.now),
            }),
          );
        }),
      );
      if (linkMode === "stack") {
        yield* identifyProjectGroups(analytics, {
          ref: projectRef,
          organization_id: created.organizationId,
          organization_slug: created.organizationSlug,
        });
      }

      const healthNotify = yield* bootstrapRetryNotify;
      yield* Effect.gen(function* () {
        if (isText) yield* output.raw("Checking project health...\n", "stderr");
        const services = yield* api.v1
          .getServicesHealth({ ref: projectRef, services: ["db"] })
          .pipe(
            Effect.catchTags({
              HttpClientError: mapHealthHttpError,
              SchemaError: (cause) =>
                Effect.fail(
                  new BootstrapHealthError({ message: `Error status 0: ${cause}`, decode: true }),
                ),
              HttpBodyError: healthTransportError,
              SupabaseApiInputError: healthTransportError,
            }),
          );
        for (const service of services) {
          if (!service.healthy) {
            return yield* new BootstrapHealthError({
              message: `Service not healthy: ${service.name} (${service.status})`,
            });
          }
        }
      }).pipe(
        Effect.withTracerEnabled(false),
        healthNotify,
        Effect.retry(retry),
        Effect.withSpan("bootstrap.waitHealthy"),
      );

      // Uses a naive direct-host db config with no IPv6/pooler fallback, since `.env` is written
      // for reference only and, unlike the push connection below, is never used to actually connect.
      const dbConfig = deriveDbConfig(projectRef, created.dbPassword, cliSettings.projectHost);
      const supabaseUrl = `https://${projectRef}.${cliSettings.projectHost}`;
      const envFilePath = path.join(workdir, ".env");
      const envFileWritten = yield* configValues.writeThrough(
        Effect.gen(function* () {
          const examplePath = path.join(workdir, ".env.example");
          const hasExample = yield* fs.exists(examplePath);
          let example: Record<string, string> | undefined;
          if (hasExample) {
            const content = yield* fs.readFileString(examplePath);
            example = yield* Effect.try({
              try: () => parseDotEnv(content),
              catch: (cause) =>
                new BootstrapDotEnvParseError({
                  message: cause instanceof Error ? cause.message : String(cause),
                }),
            });
          }
          const env = buildDotEnv(keys, dbConfig, supabaseUrl, example);
          yield* fs.writeFileString(envFilePath, marshalDotEnv(env));
        }).pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            output
              .raw(`Failed to create .env file: ${cause.message}\n`, "stderr")
              .pipe(Effect.as(false)),
          ),
          Effect.withSpan("bootstrap.writeDotEnv"),
        ),
      );

      // `resolveLinkedConn` doesn't attach a suggestionContext like the full resolver does; build
      // one manually so a connect failure inside the push below still gets the established hint.
      const suggestionContext: ConnectSuggestionContext = {
        dashboardUrl: cliSettings.dashboardUrl,
        profileName: cliSettings.profile,
      };
      // Falls back to the naive `dbConfig` on `DbConfigIpv6Error` instead of aborting, since a
      // freshly created project's pooler metadata may still be propagating.
      const linkSnapshot = yield* readLinkSnapshotSoft(fs, path, workdir);
      const resolvedConn = yield* resolveLinkedConn(
        projectRef,
        workdir,
        cliSettings.profile,
        cliSettings.projectHost,
        cliSettings.poolerHost,
        dnsResolver,
        Option.some(created.dbPassword),
        {
          networkBans: Option.isSome(yield* hostedMutationPreapproval) ? "remove" : "require-yes",
          poolerUrl: linkSnapshot.poolerUrl,
          dashboardUrl: cliSettings.dashboardUrl,
        },
      ).pipe(
        Effect.catchTag("DbConfigIpv6Error", (error) =>
          output
            .raw(`${error.message}\n`, "stderr")
            .pipe(Effect.as(pinSupabaseTls(dbConfig, cliSettings.profile))),
        ),
      );
      const conn = { ...resolvedConn, suggestionContext };
      // Passes workdir/projectRef/toml through directly rather than calling the full `dbPush`
      // command, since its CommandSettings-based resolvers would be stale after this handler's
      // own chdir above.
      const pushNotify = yield* bootstrapRetryNotify;
      const seed = yield* planDbSeed(
        yield* configValues.load({ workdir, projectRef: Option.some(projectRef) }),
        { workdir, ref: projectRef },
      );
      yield* dbPushCore({
        workdir,
        projectRef,
        conn,
        isLocal: false,
        repairTargetFlags: "--remote",
        dryRun: false,
        includeAll: false,
        includeRoles: true,
        includeSeed: true,
        seed,
        includeVault: true,
        dnsResolver,
        toml,
        preapproved: Option.some(consent),
        emitStructuredResult: false,
      }).pipe(pushNotify, Effect.retry(retry), Effect.withSpan("bootstrap.pushMigrations"));

      if (isText) {
        const suggestion = suggestAppStart(path, runtimeInfo.cwd, workdir, starter.start, aqua);
        yield* emitSuccessTrailer(`${suggestion}\n`);
      } else {
        yield* output.success("", {
          workdir,
          project_ref: projectRef,
          template: starter.name,
          start_command: starter.start,
          env_file: envFileWritten ? envFilePath : null,
        });
      }
      yield* setSuccessWorkingDirectory(workdir);
    }).pipe(Effect.provideService(ProjectStateModeContext, { mode: Exit.succeed(linkMode) }));
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        try {
          process.chdir(originalCwd);
        } catch {
          /* original cwd vanished — nothing to restore to */
        }
      }),
    ),
    Effect.ensuring(
      Effect.flatMap(
        Effect.all([Ref.get(createdRef), Ref.get(resolvedWorkdir), Ref.get(linkModeRef)]),
        ([ref, workdir, mode]) =>
          ref === undefined || mode === undefined
            ? Effect.void
            : linkedProjectCache
                .cache(ref, workdir)
                .pipe(Effect.provideService(ProjectStateModeContext, { mode: Exit.succeed(mode) })),
      ),
    ),
  );
});

const healthTransportError = (cause: unknown) =>
  Effect.fail(new BootstrapHealthError({ message: `Error status 0: ${cause}`, transport: true }));

// Non-200 branch: `Error status <status>: <body>`.
const mapHealthHttpError = (
  cause: HttpClientError.HttpClientError,
): Effect.Effect<never, BootstrapHealthError> => {
  if (cause.response === undefined) return healthTransportError(cause);
  const status = cause.response.status;
  return cause.response.text.pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map(sanitizeErrorBody),
    Effect.flatMap((body) =>
      Effect.fail(new BootstrapHealthError({ message: `Error status ${status}: ${body}`, status })),
    ),
  );
};
