import { createHash } from "node:crypto";
import { holdLock, isLockBusy } from "@supabase/stack/effect";
import { Effect, FileSystem, Option, Path, Schedule, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { CliConfigKeys } from "../../config/cli-config-keys.ts";
import { CliConfigValues } from "../../config/cli-config-values.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { PROJECT_REF_PATTERN, ProjectRefResolver } from "../../config/project-ref.service.ts";
import { DnsResolverFlag } from "../../command-internal/global-flags.ts";
import { ensureLogin } from "../../command-internal/ensure-login.ts";
import { getProjectApiKeys } from "../../command-internal/get-api-keys.ts";
import { extractServiceKeys } from "../../command-internal/tenant-keys.ts";
import { requireHostedMutationConsent } from "../../command-internal/hosted-consent/hosted-consent.ts";
import { resolveProjectTarget } from "../../command-internal/target/resolve-project-target.ts";
import { projectCreateCore } from "../../command-internal/project-create-core.ts";
import { makeStorageGateway } from "../../command-internal/storage-gateway.ts";
import { resolveLinkedConn } from "../../command-internal/db-config.layer.ts";
import { resolveExperimentalFeature } from "../../shared/config/experimental-feature.ts";
import { TargetPolicy } from "../../command-internal/target/target-policy.ts";
import { Output } from "../../shared/output/output.service.ts";
import { Browser } from "../../shared/runtime/browser.service.ts";
import { Tty } from "../../shared/runtime/tty.service.ts";
import {
  isComputeTargetUnavailable,
  listCompute,
  type ComputeRecord,
} from "../../shared/compute/compute-api.ts";
import { computeUrl } from "../../shared/compute/compute-url.ts";
import { readComputeSection } from "../../shared/compute/compute-config.ts";
import { computeRootDir } from "../../shared/compute/compute-paths.ts";
import { validateComputeName } from "../../shared/compute/compute-project.ts";
import { deployOneCompute, prepareComputeDeployment } from "../../shared/compute/compute-deploy.ts";
import {
  emitComputeMachineOutput,
  computeMachineOutputRequested,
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
import { waitForProjectHealth } from "./bootstrap.health.ts";
import { applyHostedMigrations } from "./bootstrap.migrations.ts";
import type { BootstrapFlags } from "./bootstrap.command.ts";

const Receipt = Schema.Struct({
  identity: Schema.String,
  projectRef: Schema.String.check(Schema.isPattern(PROJECT_REF_PATTERN)),
  buckets: Schema.Array(Schema.String),
  deployed: Schema.Boolean,
  sourceHash: Schema.String,
  templateName: Schema.optionalKey(Schema.String),
  createdProject: Schema.optionalKey(Schema.Boolean),
  computeUploadId: Schema.optionalKey(Schema.String),
  acceptedSpec: Schema.optionalKey(Schema.String),
  imageVersion: Schema.optionalKey(Schema.String),
});
type Receipt = typeof Receipt.Type;
const invalid = (message: string) => new BootstrapInvalidTemplateError({ message });
const rejectedCreate = (status: number) =>
  [400, 401, 402, 403, 404, 409, 413, 415, 422, 429].includes(status);

const SavedIdentity = Schema.Struct({
  url: Schema.String,
  hosted: HostedTemplateManifest,
  profile: Schema.String,
  apiUrl: Schema.String,
  projectHost: Schema.String,
});

const receiptFile = (path: Path.Path, workdir: string, name: string) =>
  path.join(
    workdir,
    "supabase",
    ".temp",
    `bootstrap-${createHash("sha256").update(name).digest("hex")}.json`,
  );

const readReceipt = Effect.fn("bootstrap.hosted.readReceipt")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* CommandSettings;
  const canonicalPath = receiptFile(path, settings.workdir, name.toLowerCase());
  const originalPath = receiptFile(path, settings.workdir, name);
  for (const file of new Set([canonicalPath, originalPath])) {
    const receipt = yield* fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Receipt))),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    );
    if (receipt !== undefined) return { path: file, receipt };
  }
  const legacyPendingProject = yield* fs.exists(`${originalPath}.pending-project`);
  return { path: legacyPendingProject ? originalPath : canonicalPath, receipt: undefined };
});

export const savedHostedLaunch = Effect.fn("bootstrap.hosted.readSavedLaunch")(function* (
  name: string,
) {
  const { receipt } = yield* readReceipt(name);
  if (receipt?.deployed !== true) return undefined;
  if (
    receipt.templateName !== undefined &&
    receipt.templateName.toLowerCase() !== name.toLowerCase()
  )
    return yield* invalid("The saved launch template name differs from the requested template.");
  const saved = yield* Schema.decodeEffect(Schema.fromJsonString(SavedIdentity))(receipt.identity);
  return {
    starter: {
      name: receipt.templateName ?? name,
      description: "Saved hosted launch",
      start: "",
      url: saved.url,
      hosted: saved.hosted,
    },
    receipt: JSON.stringify(receipt),
  };
});

export const bootstrapHosted = Effect.fn("bootstrap.hosted")(function* (
  starter: StarterTemplate & { readonly hosted: HostedTemplateManifest },
  flags: BootstrapFlags,
  options: {
    readonly reopenReceipt?: string;
    readonly readinessSchedule?: Schedule.Schedule<unknown>;
    readonly pollSchedule?: Schedule.Schedule<unknown>;
    readonly projectReadinessSchedule?: Schedule.Schedule<unknown>;
  } = {},
) {
  const settings = yield* CommandSettings;
  const configValues = yield* CliConfigValues;
  const trusted = yield* configValues.load({
    workdir: settings.workdir,
    projectRef: Option.none(),
  });
  const computeEnabled = yield* trusted.get(CliConfigKeys.experimental.compute.enabled);
  const enabled = yield* resolveExperimentalFeature({
    feature: "compute",
    configValue: Effect.succeed(
      computeEnabled.origin.tier === "default"
        ? true
        : Option.getOrElse(computeEnabled.value, () => true),
    ),
  });
  if (!enabled)
    return yield* invalid(
      "Hosted bootstrap requires Compute. Remove the explicit Compute disable to continue.",
    );
  const filesystem = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  let leaseRoot = paths.resolve(settings.workdir);
  const missingSegments: string[] = [];
  while (true) {
    const canonical = yield* filesystem
      .realPath(leaseRoot)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
    if (canonical !== undefined) {
      leaseRoot = paths.join(canonical, ...missingSegments.reverse());
      break;
    }
    const parent = paths.dirname(leaseRoot);
    if (parent === leaseRoot)
      return yield* invalid(
        "The working directory's filesystem root is unavailable. Choose a workdir on an accessible drive.",
      );
    missingSegments.push(paths.basename(leaseRoot));
    leaseRoot = parent;
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const api = yield* CommandPlatformApi;
      const output = yield* Output;
      const tty = yield* Tty;
      const browser = yield* Browser;
      const resolver = yield* ProjectRefResolver;
      const templates = yield* TemplateService;
      const http = yield* HttpClient.HttpClient;
      const dnsResolver = yield* DnsResolverFlag;
      const leaseDirectory = paths.join(settings.supabaseHome, "cache", "bootstrap-leases");
      yield* filesystem.makeDirectory(leaseDirectory, { recursive: true, mode: 0o700 });
      yield* holdLock(
        paths.join(leaseDirectory, `${createHash("sha256").update(leaseRoot).digest("hex")}.db`),
        "10 seconds",
        "Hosted bootstrap",
      ).pipe(
        Effect.mapError((error) =>
          invalid(
            isLockBusy(error)
              ? "Another hosted bootstrap is running in this workdir. Retry shortly."
              : "Could not acquire the hosted bootstrap lease. Check that the CLI state directory is writable.",
          ),
        ),
      );
      const savedReceipt = yield* readReceipt(starter.name);
      const receiptPath = savedReceipt.path;
      const pendingProjectPath = `${receiptPath}.pending-project`;
      const projectRecovery = () =>
        invalid(
          `Project creation has an unknown outcome; run \`supabase projects list\` with the original account and profile. Have support confirm the original request has settled before continuing with an explicitly verified --remote target. Only after confirming no project was created, remove ${JSON.stringify(pendingProjectPath)} and retry; see the hosted starter recovery guide.`,
        );
      let receipt = savedReceipt.receipt;
      if (
        options.reopenReceipt !== undefined &&
        (receipt?.deployed !== true || JSON.stringify(receipt) !== options.reopenReceipt)
      )
        return yield* invalid(
          "The saved launch changed before it could be reopened. Retry the command.",
        );
      const identity = JSON.stringify({
        url: starter.url,
        hosted: starter.hosted,
        profile: settings.profile,
        apiUrl: settings.apiUrl,
        projectHost: settings.projectHost,
      });
      let manifest = starter.hosted;
      let sourceUrl = starter.url;
      if (receipt !== undefined) {
        if (receipt.identity !== identity && !receipt.deployed)
          return yield* invalid(
            `The saved launch for ${starter.name} uses a different template manifest. Restore the original template to retry, or use a separate workdir and a different project.`,
          );
        const saved = yield* Schema.decodeEffect(Schema.fromJsonString(SavedIdentity))(
          receipt.identity,
        );
        if (
          saved.profile !== settings.profile ||
          saved.apiUrl !== settings.apiUrl ||
          saved.projectHost !== settings.projectHost
        )
          return yield* invalid(
            "The saved launch uses a different account or API configuration. Restore that configuration to reopen it.",
          );
        if (receipt.deployed) {
          manifest = saved.hosted;
          sourceUrl = saved.url;
        }
      }
      yield* validateComputeName(manifest.compute);
      const readinessPath = manifest.readinessPath ?? "/";
      const launchPath = manifest.launchPath ?? "/";
      for (const [label, value] of [
        ["readinessPath", readinessPath],
        ["launchPath", launchPath],
      ]) {
        if (value === undefined || !isAppPath(value))
          return yield* invalid(
            `Hosted ${label} must be an absolute path without a host, query, fragment or traversal segments.`,
          );
      }
      const templateUrl = yield* Effect.try({
        try: () => new URL(sourceUrl),
        catch: () => invalid("Hosted templates require a valid GitHub source URL."),
      });
      if (!isGithubTemplateUrl(templateUrl)) {
        return yield* invalid("Hosted templates require an HTTPS GitHub tree source URL.");
      }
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
      if (flags.newProject && receipt !== undefined && receipt.createdProject !== true)
        return yield* invalid(
          "--new-project cannot resume a saved launch for an existing project or one without creation provenance. Use a separate workdir and a different project.",
        );
      yield* ensureLogin({ openBrowser: tty.stdinIsTty });
      if (receipt === undefined && !explicit && (yield* fs.exists(pendingProjectPath)))
        return yield* projectRecovery();
      let projectRef = receipt?.projectRef;
      if (explicit) {
        const selected = yield* resolveProjectTarget(flags);
        if (projectRef !== undefined && selected !== projectRef)
          return yield* invalid(
            "The selected project differs from this template's saved launch. Use a separate workdir.",
          );
        projectRef = selected;
      }
      if (projectRef === undefined && !flags.newProject) {
        projectRef = Option.getOrUndefined(yield* resolver.resolveOptional(Option.none()));
        if (projectRef === undefined) {
          if (!tty.stdinIsTty || !output.interactive)
            return yield* invalid(
              "Select a hosted project with --remote=<ref>, or pass --new-project.",
            );
          const projects = yield* api.v1.listAllProjects();
          const eligible = yield* Effect.filter(
            projects,
            (project) =>
              listCompute(api, project.id).pipe(
                Effect.as(true),
                Effect.catchTag("ComputeUnavailableError", () => Effect.succeed(false)),
                Effect.catch(() =>
                  output
                    .raw(
                      `Could not check Compute availability for project ${project.id}; skipping it.\n`,
                      "stderr",
                    )
                    .pipe(Effect.as(false)),
                ),
              ),
            { concurrency: 5 },
          );
          const selected = yield* output.promptSelect(
            "Select a project for this hosted template:",
            [
              ...eligible.map((project) => ({
                value: project.id,
                label: project.name,
                hint: project.id,
              })),
              { value: "new", label: "Create a new project" },
            ],
          );
          if (selected !== "new") projectRef = selected;
        }
      }
      if (projectRef !== undefined && !explicit) yield* resolver.resolve(Option.some(projectRef));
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
      if (receipt?.createdProject === true && !receipt.deployed && projectRef !== undefined)
        yield* waitForProjectHealth(
          projectRef,
          options.projectReadinessSchedule,
          bucketNames.length > 0 ? ["db", "storage"] : ["db"],
        );
      if (
        receipt !== undefined &&
        !receipt.deployed &&
        (receipt.computeUploadId !== undefined || receipt.acceptedSpec !== undefined)
      )
        return yield* invalid(
          `The previous Compute deployment has an unknown or interrupted outcome. Bootstrap will not resubmit it or adopt a build by name. Inspect it with \`supabase compute status ${manifest.compute} --remote=${receipt.projectRef}\` and have support reconcile the original request. Preserve this receipt; launch from a separate workdir into a different project if needed.`,
        );
      let existing = projectRef === undefined ? [] : yield* listCompute(api, projectRef);
      const collision = existing.find((compute) => compute.name === manifest.compute);
      if (collision !== undefined && receipt?.acceptedSpec === undefined) {
        return yield* invalid(
          `Compute ${manifest.compute} already exists in project ${projectRef}. Bootstrap cannot establish ownership; use a different project.`,
        );
      }
      if (receipt?.deployed === true && collision === undefined)
        return yield* invalid(
          "The saved Compute deployment no longer exists. Restore the original deployment, or use a separate workdir and a different project to launch again.",
        );
      const writeReceipt = Effect.fn("bootstrap.hosted.saveReceipt")(function* () {
        yield* fs.makeDirectory(path.dirname(receiptPath), { recursive: true });
        yield* fs.writeFileString(`${receiptPath}.tmp`, JSON.stringify(receipt));
        yield* fs.rename(`${receiptPath}.tmp`, receiptPath);
      });
      if (receipt?.acceptedSpec !== undefined && collision !== undefined) {
        if (
          receipt.deployed &&
          (collision.deleting === true ||
            collision.buildState !== "active" ||
            receipt.imageVersion === undefined ||
            receipt.imageVersion.length === 0)
        )
          return yield* invalid(
            "The saved deployment is not an identifiable active build. Reconcile the Compute deployment before reopening it.",
          );
        if (
          receipt.acceptedSpec !== computeSpecIdentity(collision) ||
          (receipt.imageVersion !== undefined && receipt.imageVersion !== collision.imageVersion)
        )
          return yield* invalid(
            "The deployed compute changed outside this launch. Bootstrap cannot reopen it safely.",
          );
        if (!receipt.deployed)
          return yield* invalid(
            "The interrupted build cannot be identified safely by the current Compute API. Reconcile this deployment before retrying; bootstrap will not adopt a build by name.",
          );
      }
      const finish = Effect.fn("bootstrap.hosted.finish")(function* (projectRef: string) {
        const baseUrl = computeUrl(projectRef, settings.projectHost, manifest.compute);
        const url = `${baseUrl}${launchPath}`;
        const readinessUrl = `${baseUrl}${readinessPath}`;
        yield* Effect.gen(function* () {
          const response = yield* http
            .execute(HttpClientRequest.get(readinessUrl))
            .pipe(Effect.timeout("10 seconds"));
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
          Effect.withSpan("bootstrap.hosted.awaitReady"),
        );
        if (
          tty.stdinIsTty &&
          output.interactive &&
          output.format === "text" &&
          !(yield* computeMachineOutputRequested())
        )
          yield* browser.open(url);
        const result = {
          template: starter.name,
          project_ref: projectRef,
          compute_name: manifest.compute,
          url,
          ready: true,
        };
        if (yield* emitComputeMachineOutput(result)) return;
        if (output.format === "text") yield* output.success(`Hosted app ready: ${url}`);
        else yield* output.success("", result);
      });
      if (receipt?.deployed === true && collision !== undefined) {
        if (projectRef !== undefined) return yield* finish(projectRef);
      }
      const workdir = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-bootstrap-" });
      yield* templates.download(sourceUrl, workdir);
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
      if (
        parseComputeSecretsScope(
          typeof entry.secrets_scope === "string" ? entry.secrets_scope : [...entry.secrets_scope],
        ) === undefined
      )
        return yield* invalid("Hosted compute must configure a valid secrets_scope.");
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
      const sourceHash = yield* hashDirectory(workdir);
      if (receipt !== undefined && receipt.sourceHash !== sourceHash)
        return yield* invalid(
          "The template source changed since this launch began. Restore the original source to retry, or use a separate workdir and a different project for the updated template.",
        );
      const policy = yield* TargetPolicy;
      const consent = yield* requireHostedMutationConsent({
        action: `Launch hosted template ${starter.name}${projectRef === undefined ? " in a new project" : ` in project ${projectRef}`}`,
        details: [
          `Deploy public compute ${manifest.compute} with secrets scope ${JSON.stringify(entry.secrets_scope)}`,
          ...bucketNames.map(
            (name) =>
              `Create ${manifest.storage?.find((bucket) => bucket.name === name)?.public === true ? "public" : "private"} storage bucket ${name}`,
          ),
          ...(manifest.migrations === true
            ? ["Apply the template's pending migrations without roles, seeds or vault changes"]
            : []),
        ],
      }).pipe(
        Effect.provideService(TargetPolicy, {
          ...policy,
          consent:
            projectRef !== undefined || bucketNames.length > 0 || manifest.migrations === true
              ? "no"
              : policy.consent,
        }),
      );
      let createdPassword: string | undefined;
      if (projectRef === undefined) {
        const pendingPath = pendingProjectPath;
        if (yield* fs.exists(pendingPath)) return yield* projectRecovery();
        const password = yield* selectedConfig.get(CliConfigKeys.linkedDb.password);
        const created = yield* projectCreateCore({
          name: starter.name,
          beforeRequest: Effect.gen(function* () {
            yield* fs.makeDirectory(path.dirname(receiptPath), { recursive: true });
            yield* fs.writeFileString(
              pendingPath,
              JSON.stringify({ identity, name: starter.name }),
            );
          }),
          orgId: "",
          dbPassword: Option.getOrElse(password.value, () => ""),
          region: undefined,
          size: undefined,
          highAvailability: undefined,
          releaseChannel: undefined,
          postgresEngine: undefined,
          templateUrl: undefined,
          emitStructuredResult: false,
          emitResult: false,
          consent,
        }).pipe(
          Effect.catchTags({
            ProjectsCreateUnexpectedStatusError: (error) =>
              Effect.gen(function* () {
                if (rejectedCreate(error.status)) {
                  yield* fs.remove(pendingPath, { force: true });
                  return yield* error;
                }
                return yield* projectRecovery();
              }),
            ProjectsCreateNetworkError: () => projectRecovery(),
          }),
        );
        if (!PROJECT_REF_PATTERN.test(created.ref)) return yield* projectRecovery();
        projectRef = created.ref;
        createdPassword = created.dbPassword;
        receipt = {
          identity,
          projectRef,
          buckets: [],
          deployed: false,
          sourceHash,
          createdProject: true,
          templateName: starter.name,
        };
        yield* fs.makeDirectory(path.dirname(receiptPath), { recursive: true });
        yield* fs.writeFileString(`${receiptPath}.tmp`, JSON.stringify(receipt));
        yield* fs.rename(`${receiptPath}.tmp`, receiptPath);
        yield* fs.remove(pendingPath);
        yield* waitForProjectHealth(
          projectRef,
          options.projectReadinessSchedule,
          bucketNames.length > 0 ? ["db", "storage"] : ["db"],
        );
        existing = yield* listCompute(api, projectRef);
        if (existing.some((compute) => compute.name === manifest.compute))
          return yield* invalid(
            "The newly created project already contains the template's compute name.",
          );
      }
      receipt ??= {
        identity,
        projectRef,
        buckets: [],
        deployed: false,
        sourceHash,
        templateName: starter.name,
      };
      yield* writeReceipt();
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
        const pendingBucketPath = `${receiptPath}.pending-bucket`;
        const bucketRecovery = () =>
          invalid(
            `Storage bucket creation has an unknown outcome; inspect \`supabase storage ls ss:/// --experimental --remote=${projectRef}\` and have support confirm the original request has settled. Only after confirming no bucket was created, remove ${JSON.stringify(pendingBucketPath)} and retry. Preserve any created bucket and follow the hosted starter recovery guide to finish manually.`,
          );
        const pendingBucket = yield* fs
          .readFileString(pendingBucketPath)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
        if (pendingBucket !== undefined) {
          if (!receipt.buckets.includes(pendingBucket)) return yield* bucketRecovery();
          yield* fs.remove(pendingBucketPath);
        }
        const buckets = yield* gateway.listBuckets;
        for (const bucket of manifest.storage) {
          if (
            buckets.some((existingBucket) => existingBucket.name === bucket.name) &&
            !receipt.buckets.includes(bucket.name)
          )
            return yield* invalid(
              `Storage bucket ${bucket.name} already exists and is not owned by this launch.`,
            );
        }
        for (const bucket of manifest.storage) {
          const existingBucket = buckets.find(
            (existingBucket) => existingBucket.name === bucket.name,
          );
          if (existingBucket !== undefined) {
            if (existingBucket.public !== (bucket.public ?? false))
              return yield* invalid(
                `Storage bucket ${bucket.name} visibility differs from this template. Restore its expected visibility before retrying.`,
              );
            continue;
          }
          if (receipt.buckets.includes(bucket.name))
            return yield* invalid(
              `Storage bucket ${bucket.name} recorded by this launch is missing. Restore the original bucket before retrying; bootstrap will not recreate an owned bucket automatically.`,
            );
          yield* fs.writeFileString(pendingBucketPath, bucket.name);
          yield* gateway
            .createBucket(bucket.name, {
              public: bucket.public ?? false,
              fileSizeLimit: 0,
              allowedMimeTypes: [],
            })
            .pipe(
              Effect.catchTags({
                StorageGatewayStatusError: (error) =>
                  Effect.gen(function* () {
                    if (rejectedCreate(error.status)) {
                      yield* fs.remove(pendingBucketPath);
                      return yield* error;
                    }
                    return yield* bucketRecovery();
                  }),
                StorageGatewayNetworkError: () => bucketRecovery(),
              }),
            );
          receipt = { ...receipt, buckets: [...receipt.buckets, bucket.name] };
          yield* writeReceipt();
          yield* fs.remove(pendingBucketPath);
        }
      }
      if (manifest.migrations === true && !receipt.deployed) {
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
          workdir,
          templateIdentity: `${starter.name}:${starter.url}`,
          conn,
          dnsResolver,
        });
      }
      if (!receipt.deployed || collision === undefined) {
        const receiptBeforeDeploy = receipt;
        let awaitingAcceptance = false;
        const deployed = yield* deployOneCompute({
          project,
          prepared,
          recoverySuggestion:
            "The accepted build cannot be resumed safely with the current Compute API. Reconcile the owned deployment before retrying, or launch the corrected template from a separate workdir into a different project.",

          name: manifest.compute,
          projectRef,
          refSuffix: ` --remote=${projectRef}`,
          instances: Option.none(),
          exposure: Option.none(),
          secretsScope: Option.none(),
          noWait: false,
          machineOutput: true,
          beforeDeploy: ({ contextUploadId }) =>
            Effect.gen(function* () {
              const current = yield* listCompute(api, projectRef);
              if (current.some((compute) => compute.name === manifest.compute))
                return yield* invalid(
                  `Compute ${manifest.compute} appeared during upload. Bootstrap cannot establish ownership; use a different project.`,
                );
              if (receipt !== undefined) receipt = { ...receipt, computeUploadId: contextUploadId };
              yield* writeReceipt();
              awaitingAcceptance = true;
            }),
          onSettled: (record) => {
            if (
              record.deleting === true ||
              record.buildState !== "active" ||
              receipt?.acceptedSpec !== computeSpecIdentity(record)
            )
              return invalid(
                "The accepted Compute deployment is not the active build returned by the API. Reconcile this deployment before retrying.",
              );
            return Effect.void;
          },
          onAccepted: (record) => {
            awaitingAcceptance = false;
            if (receipt !== undefined)
              receipt = { ...receipt, acceptedSpec: computeSpecIdentity(record) };
            return writeReceipt().pipe(
              Effect.flatMap(() =>
                record.deleting === true
                  ? invalid(
                      "The accepted Compute deployment is deleting. Reconcile this deployment before retrying.",
                    )
                  : Effect.void,
              ),
            );
          },
          ...(options.pollSchedule === undefined ? {} : { pollSchedule: options.pollSchedule }),
        }).pipe(
          Effect.catchIf(
            (error) =>
              awaitingAcceptance &&
              ((error._tag === "ComputeApiUnexpectedStatusError" && rejectedCreate(error.status)) ||
                isComputeTargetUnavailable(error)),
            (error) =>
              Effect.gen(function* () {
                receipt = receiptBeforeDeploy;
                yield* writeReceipt();
                return yield* error;
              }),
          ),
        );
        if (deployed.image_version === undefined || deployed.image_version.length === 0)
          return yield* invalid(
            "The current Compute API did not identify the deployed image version. Reconcile this deployment before retrying; bootstrap cannot report a safely identifiable launch.",
          );
        receipt = {
          ...receipt,
          deployed: true,
          imageVersion: deployed.image_version,
        };
        yield* writeReceipt();
      }
      yield* finish(projectRef);
    }),
  );
});

const hashDirectory = Effect.fn("bootstrap.hosted.hashSource")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = createHash("sha256");
  const directories = [""];
  while (directories.length > 0) {
    const directory = directories.shift() ?? "";
    for (const name of [...(yield* fs.readDirectory(path.join(root, directory)))].sort()) {
      const relative = path.join(directory, name);
      const absolute = path.join(root, relative);
      const info = yield* fs.stat(absolute);
      if (info.type === "Directory") directories.push(relative);
      else {
        const bytes = yield* fs.readFile(absolute);
        hash.update(JSON.stringify([relative, bytes.length]));
        hash.update(bytes);
      }
    }
  }
  return hash.digest("hex");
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
  const treePath = /^\/[^/]+\/[^/]+\/tree\/[^/]+\/.+/.test(url.pathname);
  const anonymousUrl = url.username.length === 0 && url.password.length === 0;
  return trustedHost && treePath && anonymousUrl;
};
