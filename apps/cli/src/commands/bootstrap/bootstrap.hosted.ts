import { Effect, FileSystem, Option, Path, Schedule } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { AccessTokenRequiredError } from "../../auth/errors.ts";
import { resolveAccessToken } from "../../command-internal/resolve-token.ts";
import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { CliConfigKeys } from "../../config/cli-config-keys.ts";
import { CliConfigValues } from "../../config/cli-config-values.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { PROJECT_REF_PATTERN, ProjectRefResolver } from "../../config/project-ref.service.ts";
import { DnsResolverFlag } from "../../command-internal/global-flags.ts";
import { ensureLogin } from "../../command-internal/ensure-login.ts";
import { getProjectApiKeys } from "../../command-internal/get-api-keys.ts";
import { extractServiceKeys } from "../../command-internal/tenant-keys.ts";
import {
  announcedTarget,
  requireHostedMutationConsent,
} from "../../command-internal/hosted-consent/hosted-consent.ts";
import { resolveProjectTarget } from "../../command-internal/target/resolve-project-target.ts";
import { projectCreateCore } from "../../command-internal/project-create-core.ts";
import { makeStorageGateway } from "../../command-internal/storage-gateway.ts";
import { resolveLinkedConn } from "../../command-internal/db-config.layer.ts";
import {
  readExperimentalFeatureConfig,
  resolveExperimentalFeature,
} from "../../shared/config/experimental-feature.ts";
import { TargetPolicy } from "../../command-internal/target/target-policy.ts";
import { Output } from "../../shared/output/output.service.ts";
import { canPrompt } from "../../command-internal/hosted-consent/hosted-consent.prompt.ts";
import { ComputeUnavailableError } from "../../shared/compute/compute.errors.ts";
import { listCompute, type ComputeRecord } from "../../shared/compute/compute-api.ts";
import { computeUrl } from "../../shared/compute/compute-url.ts";
import { readComputeSection } from "../../shared/compute/compute-config.ts";
import { computeRootDir } from "../../shared/compute/compute-paths.ts";
import { validateComputeName } from "../../shared/compute/compute-project.ts";
import { deployOneCompute, prepareComputeDeployment } from "../../shared/compute/compute-deploy.ts";
import {
  emitComputeMachineOutput,
  rejectComputeEnvOutput,
} from "../../shared/compute/compute-output.ts";
import { BootstrapHealthError, BootstrapInvalidTemplateError } from "./bootstrap.errors.ts";
import {
  TemplateService,
  type StarterTemplate,
  HostedTemplateManifest,
} from "./bootstrap.templates.ts";
import { loadLiteralCliConfig } from "../../config/cli-config-literal.ts";
import { parseComputeSecretsScope } from "../../shared/compute/compute-runtimes.ts";
import { currentShellPlatform } from "../../command-internal/shell-quote.ts";
import { waitForProjectHealth } from "./bootstrap.health.ts";
import { applyHostedMigrations, prepareHostedMigrations } from "./bootstrap.migrations.ts";
import type { BootstrapFlags } from "./bootstrap.command.ts";

import { collectHostedInputs, applyHostedInputs } from "./bootstrap.inputs.ts";
const invalid = (message: string) => new BootstrapInvalidTemplateError({ message });
const rejectedCreate = (status: number) =>
  [400, 401, 402, 403, 404, 409, 413, 415, 422, 429].includes(status);
const projectRecovery = () =>
  invalid(
    "Project creation has an unknown outcome. Run `supabase projects list` with the original account and profile, verify the project, then continue with --remote=<verified-project-ref>. Do not repeat --new-project until the original request has been reconciled; bootstrap did not retry project creation.",
  );

export const bootstrapHosted = Effect.fn("bootstrap.hosted")(function* (
  starter: StarterTemplate & { readonly hosted: HostedTemplateManifest },
  flags: BootstrapFlags,
  options: {
    readonly readinessSchedule?: Schedule.Schedule<unknown>;
    readonly pollSchedule?: Schedule.Schedule<unknown>;
    readonly projectReadinessSchedule?: Schedule.Schedule<unknown>;
  } = {},
) {
  const settings = yield* CommandSettings;
  const configValues = yield* CliConfigValues;
  const templateShaSuffix = Option.match(flags.templateSha, {
    onNone: () => "",
    onSome: (sha) => ` --template-sha=${sha}`,
  });
  const enabled = yield* resolveExperimentalFeature({
    feature: "compute",
    configValue: readExperimentalFeatureConfig({
      feature: "compute",
      args: ["--workdir", settings.workdir],
      cwd: settings.workdir,
    }).pipe(Effect.map((value) => value ?? true)),
  });
  if (!enabled)
    return yield* invalid(
      "Hosted bootstrap requires Compute. Remove the explicit Compute disable to continue.",
    );
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const api = yield* CommandPlatformApi;
      const output = yield* Output;
      const interactive = yield* canPrompt;
      const resolver = yield* ProjectRefResolver;
      const templates = yield* TemplateService;
      const http = yield* HttpClient.HttpClient;
      const dnsResolver = yield* DnsResolverFlag;
      const manifest = starter.hosted;
      const computeOptIn =
        currentShellPlatform() === "windows"
          ? "$env:SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED='true';"
          : "SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=true";
      const statusCommand = (ref: string) =>
        `${computeOptIn} supabase compute status ${manifest.compute} --remote=${ref}`;
      yield* validateComputeName(manifest.compute);
      const readinessPath = manifest.readinessPath ?? "/";
      const launchPath = manifest.launchPath ?? "/";
      for (const [label, value] of [
        ["readinessPath", readinessPath],
        ["launchPath", launchPath],
      ] as const) {
        if (!isAppPath(value))
          return yield* invalid(
            `Hosted ${label} must be an absolute path without a host, query, fragment or traversal segments.`,
          );
      }
      const templateUrl = yield* Effect.try({
        try: () => new URL(starter.url),
        catch: () => invalid("Hosted templates require a valid GitHub source URL."),
      });
      if (!isGithubTemplateUrl(templateUrl)) {
        return yield* invalid(
          "Hosted templates require an HTTPS GitHub tree source URL pinned to a full 40-character commit SHA.",
        );
      }
      const [, , , , commit] = templateUrl.pathname.split("/");
      if (
        Option.isSome(flags.templateSha) &&
        (!/^[a-f0-9]{40}$/i.test(flags.templateSha.value) ||
          flags.templateSha.value.toLowerCase() !== commit?.toLowerCase())
      )
        return yield* invalid(
          "Hosted template source does not match the approved --template-sha commit.",
        );
      const sourceDescription = `Hosted source: ${templateUrl.href}`;
      const bucketNames = (manifest.storage ?? []).map((bucket) => bucket.name);
      if (
        new Set(bucketNames).size !== bucketNames.length ||
        bucketNames.some((name) => !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name))
      ) {
        return yield* invalid(
          "Hosted storage bucket names must be unique lowercase bucket identifiers.",
        );
      }
      yield* rejectComputeEnvOutput();
      const explicit = Option.isSome(flags.remote) || Option.isSome(flags.projectRef);
      if (flags.newProject && explicit) {
        return yield* invalid("--new-project conflicts with a project selector.");
      }
      if (flags.newProject && !interactive)
        return yield* invalid(
          `Hosted bootstrap cannot ask for new-project settings in this run. Create the project first with \`supabase projects create\` using explicit --org-id, --region, --db-password and --yes options, then review the template and run \`supabase bootstrap ${starter.name} --remote=<ref> --yes${templateShaSuffix}\`.`,
        );
      if (interactive) yield* ensureLogin({ openBrowser: true });
      else if (Option.isNone(yield* resolveAccessToken))
        return yield* new AccessTokenRequiredError({
          message:
            "Hosted bootstrap requires an access token when it cannot prompt. Run `supabase login` first or set SUPABASE_ACCESS_TOKEN.",
        });
      let projectRef: string | undefined;
      if (explicit) {
        const selected = yield* resolveProjectTarget(flags);
        projectRef = selected;
      }
      if (projectRef === undefined && !flags.newProject) {
        projectRef = Option.getOrUndefined(yield* resolver.resolveOptional(Option.none()));
        if (projectRef === undefined) {
          if (!interactive)
            return yield* invalid(
              `Select an existing hosted project with \`supabase bootstrap ${starter.name} --remote=<ref> --yes${templateShaSuffix}\` after reviewing the template and target. If you need a new project, create it first with \`supabase projects create\` using explicit --org-id, --region, --db-password and --yes options, then use its reference with the same bootstrap command.`,
            );
          const projects = yield* api.v1.listAllProjects();
          const selected = yield* output.promptSelect(
            "Select a project for this hosted template (Compute access required):",
            [
              ...projects.map((project) => ({
                value: project.id,
                label: project.name,
                hint: project.id,
              })),
              { value: "new", label: "Create a new project" },
            ],
          );
          if (selected !== "new")
            projectRef = yield* resolveProjectTarget({
              ...flags,
              remote: Option.some({ _tag: "Ref", ref: selected }),
            });
        } else {
          projectRef = yield* resolveProjectTarget(flags);
        }
      }
      const selectedConfig = yield* configValues.load({
        workdir: settings.workdir,
        projectRef: Option.fromUndefinedOr(projectRef),
      });
      const selectedCompute = yield* selectedConfig.get(CliConfigKeys.experimental.compute.enabled);
      if (
        selectedCompute.origin.tier !== "default" &&
        Option.contains(selectedCompute.value, false)
      )
        return yield* invalid("The selected project configuration explicitly disables Compute.");
      const finish = Effect.fn("bootstrap.hosted.finish")(function* (projectRef: string) {
        const baseUrl = computeUrl(projectRef, settings.projectHost, manifest.compute);
        const url = `${baseUrl}${launchPath}`;
        const readinessUrl = `${baseUrl}${readinessPath}`;
        yield* Effect.gen(function* () {
          const response = yield* http
            .execute(HttpClientRequest.get(readinessUrl))
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
              Effect.timeout("10 seconds"),
            );
          if (response.status < 200 || response.status >= 300)
            return yield* new BootstrapHealthError({
              message: `Hosted app is not ready (HTTP ${response.status}).`,
              status: response.status,
            });
        }).pipe(
          Effect.retry({
            schedule: options.readinessSchedule ?? Schedule.spaced("2 seconds"),
            times: 60,
          }),
          Effect.mapError(
            (error) =>
              new BootstrapHealthError({
                message: `Compute deployment completed, but HTTP readiness could not be confirmed. App URL: ${url}. Inspect \`${statusCommand(projectRef)}\` before retrying. ${error instanceof BootstrapHealthError ? error.message : "The readiness request failed without a usable HTTP response."}`,
                ...(error instanceof BootstrapHealthError
                  ? { status: error.status }
                  : { transport: true }),
              }),
          ),
          Effect.withSpan("bootstrap.hosted.awaitReady"),
        );
        const result = {
          template: starter.name,
          project_ref: projectRef,
          compute_name: manifest.compute,
          url,
          ready: true,
          readiness_scope: "service",
        };
        if (yield* emitComputeMachineOutput(result)) return;
        if (output.format === "text")
          yield* output.success(`Compute service ${manifest.compute} ready: ${url}`);
        else yield* output.success("", result);
      });
      const existing = projectRef === undefined ? [] : yield* listCompute(api, projectRef);
      const collision = existing.find((compute) => compute.name === manifest.compute);
      if (projectRef !== undefined && collision !== undefined) {
        const eligible =
          collision.deleting !== true &&
          collision.buildState === "active" &&
          collision.spec.exposure === "public" &&
          collision.spec.instances > 0;
        const url = eligible
          ? computeUrl(projectRef, settings.projectHost, manifest.compute)
          : undefined;
        const result = {
          template: starter.name,
          project_ref: projectRef,
          compute_name: manifest.compute,
          existing: true,
          build_state: collision.buildState,
          exposure: collision.spec.exposure,
          declared_instances: collision.spec.instances,
          deleting: collision.deleting ?? false,
          ...(collision.stateReason === undefined ? {} : { state_reason: collision.stateReason }),
          ...(url === undefined ? {} : { url }),
        };
        if (yield* emitComputeMachineOutput(result)) return;
        if (output.format === "text") {
          const state = collision.deleting === true ? "deleting" : collision.buildState;
          const details = [
            `state: ${state}`,
            `access: ${collision.spec.exposure}`,
            `declared instances: ${collision.spec.instances}${collision.spec.instances === 0 ? " (stopped)" : ""}`,
          ];
          const status = `Existing Compute ${manifest.compute} in project ${projectRef} (${details.join(", ")})`;
          const next = url === undefined ? `Inspect with \`${statusCommand(projectRef)}\`.` : url;
          yield* output.success(`${status}. ${next}`);
        } else yield* output.success("", result);
        return;
      }
      const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-bootstrap-" });
      yield* templates.download(starter.url, workdir);
      const resolved = yield* loadLiteralCliConfig(workdir).pipe(
        Effect.catchTag("CliConfigLoadError", (error) => invalid(error.message)),
      );
      const section = readComputeSection(resolved.config.compute);
      const entry = section.compute[manifest.compute];
      if (entry === undefined || entry.exposure !== "public" || entry.instances === 0) {
        return yield* invalid(
          `Hosted template must configure public compute ${manifest.compute} with at least one instance.`,
        );
      }
      if (entry.secrets_scope === undefined)
        return yield* invalid("Hosted compute must explicitly configure secrets_scope.");
      const secretsScope = parseComputeSecretsScope(
        typeof entry.secrets_scope === "string" ? entry.secrets_scope : [...entry.secrets_scope],
      );
      if (secretsScope === undefined)
        return yield* invalid("Hosted compute must configure a valid secrets_scope.");
      if (secretsScope === "all" || secretsScope === "supabase")
        return yield* invalid(
          'Hosted compute secrets_scope must be "none" or an explicit list of names.',
        );
      const project = {
        projectRoot: workdir,
        supabaseDir: path.join(workdir, "supabase"),
        configPath: resolved.path,
        section,
        computeDir: computeRootDir(path, workdir),
      };
      const prepared = yield* prepareComputeDeployment({
        project,
        name: manifest.compute,
        instances: Option.none(),
        exposure: Option.none(),
        secretsScope: Option.none(),
      });
      const migrations =
        manifest.migrations === true ? yield* prepareHostedMigrations(workdir) : [];
      yield* output.raw(
        `${sourceDescription}\nHosted secrets scope: ${JSON.stringify(secretsScope)}\n`,
        "stderr",
      );
      const pendingInputs = yield* collectHostedInputs({
        projectRef,
        templateShaSuffix,
        secretsScope: entry.secrets_scope,
      });
      if (projectRef === undefined)
        yield* output.raw(
          "Deploying this template requires Compute access for the new project's organization. If Compute is unavailable, the created project will remain and bootstrap will stop.\n",
          "stderr",
        );
      const policy = yield* TargetPolicy;
      let action = `Deploy hosted template ${starter.name}`;
      if (projectRef === undefined) action += " in a new project";
      else if (Option.isNone(yield* announcedTarget)) action += ` on project ${projectRef}`;
      const consent = yield* requireHostedMutationConsent({
        action,
        details: [
          `Deploy public compute ${manifest.compute} with secrets scope ${JSON.stringify(entry.secrets_scope)}`,
          ...pendingInputs.map(({ name }) => `Store missing project secret ${name}`),
          ...bucketNames.map(
            (name) =>
              `Create or reuse compatible ${manifest.storage?.find((bucket) => bucket.name === name)?.public === true ? "public" : "private"} storage bucket ${name}`,
          ),
          ...(manifest.migrations === true
            ? [
                "Run pending template migration SQL with the connected database role's privileges",
                "Skip separate roles.sql and seed files and Vault setup",
              ]
            : []),
        ],
      }).pipe(
        Effect.provideService(TargetPolicy, {
          ...policy,
          consent:
            projectRef !== undefined ||
            bucketNames.length > 0 ||
            manifest.migrations === true ||
            pendingInputs.length > 0
              ? "no"
              : policy.consent,
        }),
      );
      let createdPassword: string | undefined;
      if (projectRef === undefined) {
        const password = yield* selectedConfig.get(CliConfigKeys.linkedDb.password);
        const created = yield* projectCreateCore({
          name: starter.name,
          orgId: "",
          dbPassword: Option.getOrElse(password.value, () => ""),
          region: undefined,
          size: undefined,
          highAvailability: undefined,
          releaseChannel: undefined,
          postgresEngine: undefined,
          templateUrl: undefined,
          consent,
        }).pipe(
          Effect.catchTags({
            ProjectsCreateNetworkError: () => projectRecovery(),
            ProjectsCreateUnexpectedStatusError: (error) =>
              rejectedCreate(error.status) ? Effect.fail(error) : projectRecovery(),
          }),
        );
        if (!PROJECT_REF_PATTERN.test(created.ref)) return yield* projectRecovery();
        projectRef = created.ref;
        createdPassword = created.dbPassword;
        yield* output.raw(
          `Created project ${projectRef}: ${created.projectUrl}. Use --remote=${projectRef} for subsequent commands.\n`,
          "stderr",
        );
        yield* waitForProjectHealth(
          projectRef,
          options.projectReadinessSchedule,
          bucketNames.length > 0 ? ["db", "storage"] : ["db"],
        );
        const existing = yield* listCompute(api, projectRef).pipe(
          Effect.catchTag("ComputeUnavailableError", (error) =>
            Effect.fail(
              new ComputeUnavailableError({
                detail: `Project ${projectRef} was created, but Compute is unavailable.`,
                suggestion: `${error.suggestion} Once access is available, retry with --remote=${projectRef}.`,
              }),
            ),
          ),
        );
        if (existing.some((compute) => compute.name === manifest.compute))
          return yield* invalid(
            "The newly created project already contains the template's compute name. Inspect it before continuing.",
          );
      }
      if (manifest.storage !== undefined && manifest.storage.length > 0) {
        const { serviceRole } = extractServiceKeys(yield* getProjectApiKeys(projectRef));
        if (serviceRole.length === 0)
          return yield* invalid(
            "The project did not return a service role key required to provision storage.",
          );
        const gateway = yield* makeStorageGateway({
          baseUrl: `https://${projectRef}.${settings.projectHost}`,
          apiKey: serviceRole,
          userAgent: settings.userAgent,
        });
        const buckets = yield* gateway.listBuckets;
        const bucketsByName = new Map(buckets.map((bucket) => [bucket.name, bucket]));
        for (const bucket of manifest.storage) {
          const existingBucket = bucketsByName.get(bucket.name);
          if (existingBucket !== undefined) {
            if (existingBucket.public !== (bucket.public ?? false))
              return yield* invalid(
                `Storage bucket ${bucket.name} visibility differs from this template. Choose a different project or reconcile the bucket before retrying.`,
              );
          }
        }
        for (const bucket of manifest.storage) {
          if (bucketsByName.has(bucket.name)) continue;
          yield* gateway
            .createBucket(bucket.name, {
              public: bucket.public ?? false,
              fileSizeLimit: 0,
              allowedMimeTypes: [],
            })
            .pipe(
              Effect.catchTags({
                StorageGatewayStatusError: (error) =>
                  rejectedCreate(error.status)
                    ? Effect.fail(error)
                    : invalid(
                        `Storage bucket creation has an unknown outcome. Inspect storage in project ${projectRef} before retrying with --remote=${projectRef}; bootstrap did not retry the write.`,
                      ),
                StorageGatewayNetworkError: () =>
                  invalid(
                    `Storage bucket creation has an unknown outcome. Inspect storage in project ${projectRef} before retrying with --remote=${projectRef}; bootstrap did not retry the write.`,
                  ),
              }),
            );
        }
      }
      if (manifest.migrations === true) {
        const password =
          createdPassword === undefined
            ? (yield* selectedConfig.get(CliConfigKeys.linkedDb.password)).value
            : Option.some(createdPassword);
        const conn = yield* resolveLinkedConn(
          projectRef,
          settings.workdir,
          settings.profile,
          settings.projectHost,
          settings.poolerHost,
          dnsResolver,
          password,
          {
            networkBans: "require-yes",
            poolerUrl: Option.none(),
            fetchPoolerFromApi: true,
            resolveVaultSecrets: false,
            dashboardUrl: settings.dashboardUrl,
          },
        );
        yield* applyHostedMigrations({
          migrations,
          conn,
          dnsResolver,
        });
      }
      yield* applyHostedInputs(projectRef, pendingInputs, templateShaSuffix);
      let submitting = false;
      let acceptedRecord: ComputeRecord | undefined;
      yield* deployOneCompute({
        project,
        prepared,
        name: manifest.compute,
        projectRef,
        refSuffix: ` --remote=${projectRef}`,
        statusCommand: statusCommand(projectRef),
        instances: Option.none(),
        exposure: Option.none(),
        secretsScope: Option.none(),
        noWait: false,
        machineOutput: true,
        recoverySuggestion: `Inspect the deployment with \`${statusCommand(projectRef)}\` before taking further action. Bootstrap does not retry deployment writes.`,
        beforeDeploy: () =>
          Effect.gen(function* () {
            const current = yield* listCompute(api, projectRef);
            if (current.some((compute) => compute.name === manifest.compute))
              return yield* invalid(
                `Compute ${manifest.compute} appeared during upload. Bootstrap stopped before deployment. Inspect it with \`${statusCommand(projectRef)}\`.`,
              );
            submitting = true;
          }),
        onAccepted: (record) => {
          submitting = false;
          acceptedRecord = record;
          return record.deleting === true || record.name !== manifest.compute
            ? invalid(
                "The accepted Compute deployment is deleting or has an unexpected name. Inspect the deployment before continuing.",
              )
            : Effect.void;
        },
        onSettled: (record) => {
          if (
            record.name !== manifest.compute ||
            record.deleting === true ||
            record.buildState !== "active" ||
            record.spec.exposure !== "public" ||
            record.spec.instances < 1 ||
            acceptedRecord === undefined ||
            computeSpecIdentity(record) !== computeSpecIdentity(acceptedRecord) ||
            (acceptedRecord.imageVersion !== undefined &&
              acceptedRecord.imageVersion !== record.imageVersion)
          )
            return invalid(
              `The active Compute deployment does not match the accepted deployment. Inspect \`${statusCommand(projectRef)}\` before continuing.`,
            );
          return Effect.void;
        },
        ...(options.pollSchedule === undefined ? {} : { pollSchedule: options.pollSchedule }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            submitting &&
            (error._tag === "ComputeApiNetworkError" ||
              (error._tag === "ComputeApiUnexpectedStatusError" && !rejectedCreate(error.status))),
          () =>
            invalid(
              `Compute deployment has an unknown outcome. Inspect \`${statusCommand(projectRef)}\` before retrying. Bootstrap did not retry the deployment write.`,
            ),
        ),
      );
      yield* finish(projectRef);
    }),
  );
});

const computeSpecIdentity = (record: ComputeRecord): string =>
  JSON.stringify([
    record.spec.runtime ?? "",
    record.spec.size,
    record.spec.exposure,
    record.spec.instances,
    record.spec.secrets_scope ?? "",
  ]);

const isAppPath = (value: string): boolean => {
  const absolutePath = value.startsWith("/") && !value.startsWith("//");
  const onlyPath = !/[\\?#]/.test(value);
  return absolutePath && onlyPath && new URL(value, "https://bootstrap.invalid").pathname === value;
};

const isGithubTemplateUrl = (url: URL): boolean => {
  const trustedHost = url.protocol === "https:" && url.hostname === "github.com";
  const treePath = /^\/[^/]+\/[^/]+\/tree\/[a-f0-9]{40}\/[^/]+(?:\/[^/]+)*\/?$/i.test(url.pathname);
  const anonymousUrl = url.username.length === 0 && url.password.length === 0;
  return trustedHost && treePath && anonymousUrl && url.search === "" && url.hash === "";
};
