import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { vi } from "vitest";
import * as ShellQuote from "../../command-internal/shell-quote.ts";
import { createHash } from "node:crypto";
import * as Platform from "../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schedule } from "effect";
import {
  COMPUTE_PROJECT_REF,
  computeResource,
  computeRoute,
  makeComputeProject,
  setupCompute,
  type ComputeHttpRoutes,
} from "../../../tests/helpers/compute.ts";
import {
  mockCommandCredentialsLayer,
  mockLoginApi,
  mockLoginCrypto,
} from "../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../tests/helpers/permission-drift.ts";
import { branchRow } from "../../../tests/helpers/remote-selection.ts";
import { configValuesLayer, flagInput } from "../../../tests/helpers/config-values-layer.ts";
import { mockStdin, mockAnalytics, mockOutput } from "../../../tests/helpers/mocks.ts";
import { CommandPlatformApiFactory } from "../../auth/command-platform-api-factory.service.ts";
import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { DbConnection } from "../../command-internal/db-connection.service.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { legacyProjectStateLayer } from "../../shared/config/legacy-project-state.layer.ts";
import { CommandTarget } from "../../shared/output/command-target.service.ts";
import { commandTargetLayer } from "../../shared/output/command-target.layer.ts";
import {
  AgentFlag,
  DnsResolverFlag,
  DebugFlag,
  WorkdirFlag,
} from "../../command-internal/global-flags.ts";
import { Output } from "../../shared/output/output.service.ts";
import { CommandSettings } from "../../config/command-settings.service.ts";
import { Browser } from "../../shared/runtime/browser.service.ts";
import {
  TemplateService,
  type StarterTemplate,
  type HostedTemplateManifest,
} from "./bootstrap.templates.ts";
import {
  ComputeBuildFailedError,
  ComputeBuildTimeoutError,
} from "../../shared/compute/compute.errors.ts";
import { StorageGatewayStatusError } from "../../command-internal/storage-gateway.errors.ts";
import { BootstrapHealthError, BootstrapInvalidTemplateError } from "./bootstrap.errors.ts";
import { bootstrap } from "./bootstrap.handler.ts";
import { bootstrapHosted } from "./bootstrap.hosted.ts";
import type { BootstrapFlags } from "./bootstrap.command.ts";

const IMMEDIATE = Schedule.recurs(1);
const STARTER: StarterTemplate & { readonly hosted: HostedTemplateManifest } = {
  name: "hosted-demo",
  description: "Hosted fixture",
  url: "https://github.com/example/starters/tree/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/demo",
  start: "echo must-never-run",
  hosted: { compute: "web", migrations: false, readinessPath: "/health" },
};

function flags(overrides: Partial<BootstrapFlags> = {}): BootstrapFlags {
  return {
    template: Option.some(STARTER.name),
    remote: Option.some({ _tag: "Ref", ref: COMPUTE_PROJECT_REF }),
    projectRef: Option.none(),
    newProject: false,
    templateSha: Option.none(),
    password: Option.none(),
    ...overrides,
  };
}

function fixture(
  routes: ComputeHttpRoutes = {},
  enabled = true,
  starter = STARTER,
  interactive = true,
  outputFlag?: "json",
  options: {
    readonly yes?: boolean;
    readonly password?: boolean;
    readonly config?: string;
    readonly source?: string;
    readonly migrationSql?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly linked?: boolean;
    readonly promptSelectResponses?: ReadonlyArray<string>;
  } = {},
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = yield* makeComputeProject({
      "supabase/config.toml": 'project_id = "fixture"\n',
    });
    const supabaseHome = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-bootstrap-home-" });
    const compute = setupCompute({
      workdir: project.dir,
      yes: options.yes ?? true,
      linked: options.linked ?? true,
      interactive,
      ...(outputFlag === undefined ? {} : { outputFlag }),
      routes,
      promptSelectResponses: options.promptSelectResponses ?? ["org-1", "us-east-1"],
    });
    const opened: string[] = [];
    const statements: string[] = [];
    const batches: string[][] = [];
    const downloadUrls: string[] = [];
    const downloads: string[] = [];
    const templates = Layer.succeed(TemplateService, {
      listSamples: Effect.succeed([starter]),
      download: Effect.fn("HostedFixture.download")(function* (_url: string, dir: string) {
        downloads.push(dir);
        downloadUrls.push(_url);
        if (starter.hosted.migrations) {
          yield* fs.makeDirectory(path.join(dir, "supabase", "migrations"), { recursive: true });
          yield* fs.writeFileString(
            path.join(dir, "supabase", "migrations", "20260101000000_fixture.sql"),
            options.migrationSql ?? "create table public.hosted_fixture (id integer);",
          );
          yield* fs.writeFileString(
            path.join(dir, "supabase", "roles.sql"),
            "create role forbidden_fixture_role;",
          );
          yield* fs.writeFileString(
            path.join(dir, "supabase", "seed.sql"),
            "select 'forbidden_fixture_seed';",
          );
        }
        yield* fs.makeDirectory(path.join(dir, "supabase", "compute", starter.hosted.compute), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(dir, "supabase", "config.toml"),
          options.config ??
            `[compute.${starter.hosted.compute}]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "none"\n`,
        );
        yield* fs.writeFileString(
          path.join(dir, "supabase", "compute", starter.hosted.compute, "index.mjs"),
          options.source ?? 'export default { fetch: () => new Response("ready") };\n',
        );
      }, Effect.orDie),
    });
    return {
      ...compute,
      project,
      downloads,
      downloadUrls,
      opened,
      statements,
      batches,
      layer: Layer.mergeAll(
        compute.layer,
        Layer.effect(
          CommandSettings,
          CommandSettings.pipe(
            Effect.map((settings) => ({ ...settings, poolerHost: "supabase.com", supabaseHome })),
            Effect.provide(compute.layer),
          ),
        ),
        configValuesLayer({
          ...(options.env === undefined ? {} : { env: options.env }),
          flags:
            options.password === false
              ? []
              : [flagInput("linkedDb.password", "password", "fixture-password")],
        }),
        Layer.succeed(DnsResolverFlag, "native"),
        Layer.succeed(WorkdirFlag, Option.some(project.dir)),
        legacyProjectStateLayer.pipe(Layer.provide(Platform.layer)),
        Layer.succeed(DbConnection, {
          connect: () =>
            Effect.succeed({
              extensionExists: () => Effect.succeed(false),
              copyToCsv: () => Effect.succeed(new Uint8Array()),
              queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
              exec: (sql) =>
                Effect.sync(() => {
                  statements.push(sql);
                }),
              execBatch: (batch) =>
                Effect.sync(() => {
                  statements.push(...batch.map((statement) => statement.sql));
                  batches.push(batch.map((statement) => statement.sql));
                }),
              query: () => Effect.succeed([]),
            }),
        }),
        debugLoggerLayer.pipe(Layer.provide(Layer.succeed(DebugFlag, false))),
        commandTargetLayer.pipe(Layer.provide(compute.out.layer)),
        Layer.succeed(CommandPlatformApiFactory, {
          make: CommandPlatformApi.pipe(Effect.provide(compute.layer)),
        }),
        templates,
        mockCommandCredentialsLayer,
        mockStdin(interactive),
        Layer.succeed(DebugFlag, false),
        mockLoginApi().layer,
        mockLoginCrypto().layer,
        mockAnalytics().layer,
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED: enabled ? "1" : "0",
          }),
        ),
        Layer.succeed(Browser, {
          open: (url) =>
            Effect.sync(() => {
              opened.push(url);
            }),
        }),
      ),
    };
  });
}

function deploymentRoutes(name = "web", projectRef = COMPUTE_PROJECT_REF): ComputeHttpRoutes {
  const route = (suffix = "") => `/v2/projects/${projectRef}/compute${suffix}`;
  return {
    [`GET ${route()}`]: [
      { status: 200, body: { data: [] } },
      { status: 200, body: { data: [] } },
      {
        status: 200,
        body: { data: [computeResource({ name, runtime: "node", imageVersion: "v1" })] },
      },
    ],
    [`POST ${route(`/${name}/uploads`)}`]: {
      status: 201,
      body: {
        data: {
          type: "project_compute_instance_upload",
          id: "cafe0000000000000000000000000000",
          attributes: {
            url: "https://upload.example/context.tar.gz",
            method: "PUT",
            expires_at: "2099-01-01T00:00:00Z",
          },
        },
      },
    },
    "PUT /context.tar.gz": { status: 200 },
    [`POST ${route(`/${name}/deploy`)}`]: {
      status: 202,
      body: { data: computeResource({ name, runtime: "node", imageVersion: "v1" }) },
    },
    [`GET ${route(`/${name}`)}`]: {
      status: 200,
      body: { data: computeResource({ name, runtime: "node", imageVersion: "v1" }) },
    },
    [`GET /compute/v1/${name}/health`]: { status: 200 },
  };
}

describe("hosted bootstrap", () => {
  it.effect.each(["main", "abc123", "a".repeat(39)])(
    "rejects mutable source %s before download",
    (ref) =>
      Effect.gen(function* () {
        const starter = { ...STARTER, url: `https://github.com/example/starters/tree/${ref}/demo` };
        const test = yield* fixture({}, true, starter);
        const error = yield* bootstrapHosted(starter, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(test.downloads).toEqual([]);
        expect(test.http.requests).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("rejects a catalog commit different from the approved SHA", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const error = yield* bootstrapHosted(
        STARTER,
        flags({ templateSha: Option.some("b".repeat(40)) }),
      ).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("approved");
      expect(test.downloads).toEqual([]);
      expect(test.http.requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("rejects approved source flag for a legacy starter", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const error = yield* bootstrap(
        flags({
          template: Option.some("scratch"),
          templateSha: Option.some("a".repeat(40)),
          remote: Option.none(),
        }),
      ).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("only to hosted");
      expect(test.downloads).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each(["all", "supabase", " ALL ", " SUPABASE "])(
    "rejects broad hosted secrets scope %s",
    (scope) =>
      Effect.gen(function* () {
        const test = yield* fixture(deploymentRoutes(), true, STARTER, true, undefined, {
          config: `[compute.web]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "${scope}"\n`,
        });
        const error = yield* bootstrapHosted(STARTER, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(error.message).toContain("explicit list");
        expect(test.out.promptConfirmCalls).toEqual([]);
        expect(test.http.requests.every((request) => request.method === "GET")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("defaults existing-project consent to no and leaves a declined workdir untouched", () =>
    Effect.gen(function* () {
      const test = yield* fixture(deploymentRoutes(), true, STARTER, true, undefined, {
        yes: false,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.remove(path.join(test.project.dir, "supabase"), { recursive: true });
      const output = mockOutput({ interactive: true, promptConfirmResponses: [false] });
      const error = yield* bootstrapHosted(STARTER, flags()).pipe(
        Effect.provide(Layer.mergeAll(test.layer, output.layer)),
        Effect.flip,
      );
      expect(error._tag).toBe("HostedMutationDeclinedError");
      expect(output.promptConfirmCalls).toEqual([
        expect.objectContaining({ opts: { defaultValue: false } }),
      ]);
      expect(yield* fs.readDirectory(test.project.dir)).toEqual([]);
      expect(test.http.requests.every((request) => request.method === "GET")).toBe(true);
      expect(test.statements).toEqual([]);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("discloses migration privileges and separate skipped setup before consent", () =>
    Effect.gen(function* () {
      const starter = { ...STARTER, hosted: { ...STARTER.hosted, migrations: true } };
      const test = yield* fixture(deploymentRoutes(), true, starter, true, undefined, {
        yes: false,
      });
      const output = mockOutput({ interactive: true, promptConfirmResponses: [false] });
      yield* bootstrapHosted(starter, flags()).pipe(
        Effect.provide(Layer.mergeAll(test.layer, output.layer)),
        Effect.flip,
      );
      expect(output.stderrText).toContain("connected database role's privileges");
      expect(output.stderrText).toContain("Skip separate roles.sql and seed files and Vault setup");
      expect(output.stderrText).not.toContain("without roles, seeds or vault changes");
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("rejects local migration transaction control before prompts or hosted writes", () =>
    Effect.gen(function* () {
      const starter = { ...STARTER, hosted: { ...STARTER.hosted, migrations: true } };
      const test = yield* fixture(deploymentRoutes(), true, starter, true, undefined, {
        yes: false,
        migrationSql: "BEGIN; SELECT 1; COMMIT;",
      });
      const error = yield* bootstrapHosted(starter, flags()).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "BootstrapInvalidTemplateError",
        message: expect.stringContaining("must run inside one transaction"),
      });
      expect(test.out.promptConfirmCalls).toEqual([]);
      expect(test.out.promptTextCalls).toEqual([]);
      expect(test.http.requests.every((request) => request.method === "GET")).toBe(true);
      expect(test.statements).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("discloses all custom secret names before value entry and consent", () =>
    Effect.gen(function* () {
      const test = yield* fixture(
        {
          ...deploymentRoutes(),
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}/secrets`]: {
            status: 200,
            body: [{ name: "EXISTING", value: "remote-digest" }],
          },
        },
        true,
        STARTER,
        true,
        undefined,
        {
          yes: false,
          config:
            '[compute.web]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = ["EXISTING", "TOKEN", "OTHER", "SUPABASE_URL"]\n',
        },
      );
      const output = yield* Output.pipe(Effect.provide(test.layer));
      const prompts: string[] = [];
      const error = yield* bootstrap(flags()).pipe(
        Effect.provide(
          Layer.mergeAll(
            test.layer,
            Layer.succeed(Output, {
              ...output,
              promptPassword: (message) =>
                Effect.sync(() => {
                  prompts.push(message);
                  expect(test.out.stderrText).toContain(
                    "Required hosted secrets: EXISTING, TOKEN, OTHER.",
                  );
                  expect(test.http.requests.every(({ method }) => method === "GET")).toBe(true);
                  return "private-value";
                }),
              promptConfirm: () =>
                Effect.sync(() => {
                  expect(test.out.stderrText).toContain(
                    "Required hosted secrets: EXISTING, TOKEN, OTHER.",
                  );
                  expect(test.http.requests.every(({ method }) => method === "GET")).toBe(true);
                  return false;
                }),
            }),
          ),
        ),
        Effect.flip,
      );
      expect(error._tag).toBe("HostedMutationDeclinedError");
      expect(prompts).toEqual(["Value for TOKEN:", "Value for OTHER:"]);
      expect(test.out.stderrText).not.toContain("private-value");
      expect(test.out.stderrText).not.toContain("remote-digest");
      expect(test.statements).toEqual([]);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("rejects template environment interpolation without exposing shell secrets", () =>
    Effect.gen(function* () {
      const secret = "private-shell-secret-never-print";
      const test = yield* fixture(deploymentRoutes(), true, STARTER, true, undefined, {
        env: { PRIVATE_TEMPLATE_SECRET: secret },
        config:
          '[compute.web]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "env(PRIVATE_TEMPLATE_SECRET)"\n',
      });
      const error = yield* bootstrapHosted(STARTER, flags()).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("literal values");
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(test.out.stderrText).not.toContain(secret);
      expect(test.out.promptConfirmCalls).toEqual([]);
      expect(test.http.requests.every((request) => request.method === "GET")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([
    { suffix: 'source = "missing"\n', expected: "ComputeSourceMissingError" },
    { suffix: 'exclude = ["**"]\n', expected: "ComputeSourceMissingError" },
  ])("validates Compute source before creating a project: $expected", ({ suffix, expected }) =>
    Effect.gen(function* () {
      const test = yield* fixture({}, true, STARTER, true, undefined, {
        config:
          '[compute.web]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "none"\n' +
          suffix,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.remove(path.join(test.project.dir, "supabase"), { recursive: true });
      const error = yield* bootstrapHosted(
        STARTER,
        flags({ newProject: true, remote: Option.none() }),
      ).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error._tag).toBe(expected);
      expect(test.http.requests).toEqual([]);
      expect(yield* fs.readDirectory(test.project.dir)).toEqual([]);
      expect(test.statements).toEqual([]);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each(["explicit", "linked"] as const)(
    "announces the %s project once in deployment consent",
    (target) =>
      Effect.gen(function* () {
        const test = yield* fixture(deploymentRoutes());
        yield* Effect.gen(function* () {
          const commandTarget = yield* CommandTarget;
          if (target === "explicit")
            yield* commandTarget.announce({
              text: `project ${COMPUTE_PROJECT_REF}`,
              json: { kind: "linked", project_ref: COMPUTE_PROJECT_REF, environment: "production" },
            });
          yield* bootstrap(flags(target === "linked" ? { remote: Option.none() } : {}));
        }).pipe(Effect.provide(test.layer));
        const confirmation = test.out.stderrText
          .split("\n")
          .find((line) => line.startsWith("Confirmed by --yes:"));
        expect(confirmation).toBe(
          `Confirmed by --yes: Deploy hosted template ${STARTER.name} on project ${COMPUTE_PROJECT_REF}`,
        );
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("deploys the catalog entry then reports its existing app without redeploying", () =>
    Effect.gen(function* () {
      const test = yield* fixture(deploymentRoutes());
      yield* bootstrap(flags({ templateSha: Option.some("A".repeat(40)) })).pipe(
        Effect.provide(test.layer),
      );
      expect(test.opened).toEqual([]);
      expect(test.out.messages).toContainEqual(
        expect.objectContaining({
          type: "success",
          message: expect.stringContaining("Compute service web ready"),
        }),
      );
      expect(test.out.promptTextCalls).toEqual([]);
      expect(test.downloads).toHaveLength(1);
      expect(test.downloadUrls).toEqual([STARTER.url]);
      expect(test.out.stderrText).toContain(`Hosted source: ${STARTER.url}`);
      expect(test.out.stderrText).toContain('Hosted secrets scope: "none"');
      expect(test.http.routeKeys).toContain("PUT /context.tar.gz");
      const firstRequests = test.http.requests.length;
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      expect(test.downloads).toHaveLength(1);
      expect(test.opened).toEqual([]);
      expect(
        test.http.requests.slice(firstRequests).every((request) => request.method === "GET"),
      ).toBe(true);
      expect(
        test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect(
    "honors an explicit Compute disable before contacting the project or downloading a template",
    () =>
      Effect.gen(function* () {
        const test = yield* fixture({}, false);
        const error = yield* bootstrapHosted(STARTER, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(test.http.requests).toEqual([]);
        expect(test.downloads).toEqual([]);
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([
    "//attacker.example",
    "/../private",
    "/health?token=secret",
    "/\\attacker.example",
  ])("rejects unsafe readiness path %s before contacting any host", (readinessPath) =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const starter = { ...STARTER, hosted: { ...STARTER.hosted, readinessPath } };
      const error = yield* bootstrapHosted(starter, flags()).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("readinessPath");
      expect(test.http.requests).toEqual([]);
      expect(test.downloads).toEqual([]);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect(
    "creates the chosen new project once and provisions the template bucket before deploying",
    () =>
      Effect.gen(function* () {
        const starter = {
          ...STARTER,
          hosted: { ...STARTER.hosted, storage: [{ name: "uploads", public: false }] },
        };
        const test = yield* fixture(
          {
            ...deploymentRoutes(),
            "GET /v1/organizations": {
              status: 200,
              body: [{ id: "org-1", slug: "org-1", name: "Fixture" }],
            },
            "POST /v1/projects": {
              status: 201,
              body: {
                id: COMPUTE_PROJECT_REF,
                ref: COMPUTE_PROJECT_REF,
                name: "hosted-demo",
                organization_id: "org-1",
                organization_slug: "org-1",
                region: "us-east-1",
                status: "COMING_UP",
              },
            },
            [`GET /v1/projects/${COMPUTE_PROJECT_REF}/health`]: [
              { status: 404, body: { message: "Project is initializing" } },
              {
                status: 200,
                body: [
                  { name: "db", healthy: true, status: "ACTIVE_HEALTHY" },
                  { name: "storage", healthy: false, status: "COMING_UP" },
                ],
              },
              {
                status: 200,
                body: [
                  { name: "db", healthy: true, status: "ACTIVE_HEALTHY" },
                  { name: "storage", healthy: true, status: "ACTIVE_HEALTHY" },
                ],
              },
            ],
            [`GET /v1/projects/${COMPUTE_PROJECT_REF}/api-keys`]: {
              status: 200,
              body: [{ name: "service_role", api_key: "fixture-service-role" }],
            },
            "GET /storage/v1/bucket": { status: 200, body: [] },
            "POST /storage/v1/bucket": { status: 200, body: { name: "uploads" } },
          },
          true,
          starter,
          true,
        );
        const createFlags = flags({ newProject: true, remote: Option.none() });
        yield* bootstrap(createFlags, Schedule.recurs(2)).pipe(Effect.provide(test.layer));
        expect(test.opened).toEqual([]);
        expect(test.out.stderrText).toContain(
          `Confirmed by --yes: Deploy hosted template ${STARTER.name} in a new project`,
        );
        expect(test.out.messages).toContainEqual(
          expect.objectContaining({
            type: "success",
            message: expect.stringContaining("Compute service web ready"),
          }),
        );
        const healthRoute = `GET /v1/projects/${COMPUTE_PROJECT_REF}/health`;
        expect(test.http.routeKeys.filter((route) => route === healthRoute)).toHaveLength(3);
        expect(
          test.http.requests
            .filter((request) => new URL(request.url).pathname.endsWith("/health"))
            .filter((request) => new URL(request.url).pathname.startsWith("/v1/projects/"))
            .map((request) =>
              new URLSearchParams(
                request.queryEntries.map(([key, value]): [string, string] => [key, value]),
              ).getAll("services"),
            ),
        ).toEqual([1, 2, 3].map(() => ["db", "storage"]));
        const healthyIndex = test.http.routeKeys.lastIndexOf(healthRoute);
        expect(test.http.routeKeys.indexOf(`GET ${computeRoute()}`)).toBeGreaterThan(healthyIndex);
        const bucketIndex = test.http.routeKeys.indexOf("POST /storage/v1/bucket");
        const deployIndex = test.http.routeKeys.indexOf(`POST ${computeRoute("/web/deploy")}`);
        expect(bucketIndex).toBeGreaterThan(healthyIndex);
        expect(deployIndex).toBeGreaterThan(bucketIndex);
        expect(
          JSON.parse(
            test.http.requests.find(
              (request) =>
                request.method === "POST" && new URL(request.url).pathname === "/storage/v1/bucket",
            )?.body ?? "null",
          ),
        ).toMatchObject({ name: "uploads", public: false });
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("checks Compute only for the selected project", () =>
    Effect.gen(function* () {
      const otherRef = "zzzzzzzzzzzzzzzzzzzz";
      const projects = [COMPUTE_PROJECT_REF, otherRef].map((id) => ({
        id,
        ref: id,
        name: id,
        organization_id: "org-1",
        organization_slug: "org-1",
        region: "us-east-1",
        status: "ACTIVE_HEALTHY",
        created_at: "2026-01-01T00:00:00Z",
        database: {
          host: `db.${id}.supabase.co`,
          version: "17",
          postgres_engine: "17",
          release_channel: "ga",
        },
      }));
      const test = yield* fixture(
        {
          "GET /v1/projects": { status: 200, body: projects },
          [`GET ${computeRoute()}`]: {
            status: 200,
            body: { data: [computeResource({ name: "web" })] },
          },
        },
        true,
        STARTER,
        true,
        undefined,
        { linked: false, promptSelectResponses: [COMPUTE_PROJECT_REF] },
      );
      yield* bootstrapHosted(STARTER, flags({ remote: Option.none() })).pipe(
        Effect.provide(test.layer),
      );
      expect(test.http.routeKeys.filter((route) => route.includes("/compute"))).toEqual([
        `GET ${computeRoute()}`,
      ]);
      expect(test.http.requests.some((request) => request.url.includes(otherRef))).toBe(false);
      expect(JSON.stringify(test.out.promptSelectCalls)).toContain("Compute access required");
      expect(test.out.stderrText).not.toContain("deprecated");
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("identifies a created project when Compute access is unavailable", () =>
    Effect.gen(function* () {
      const test = yield* fixture(
        {
          "GET /v1/organizations": {
            status: 200,
            body: [{ id: "org-1", slug: "org-1", name: "Fixture" }],
          },
          "POST /v1/projects": {
            status: 201,
            body: {
              id: COMPUTE_PROJECT_REF,
              ref: COMPUTE_PROJECT_REF,
              name: "hosted-demo",
              organization_id: "org-1",
              organization_slug: "org-1",
              region: "us-east-1",
              status: "ACTIVE_HEALTHY",
            },
          },
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}/health`]: {
            status: 200,
            body: [{ name: "db", healthy: true, status: "ACTIVE_HEALTHY" }],
          },
          [`GET ${computeRoute()}`]: { status: 404, body: { message: "Compute unavailable" } },
        },
        true,
        STARTER,
        true,
        undefined,
        { yes: false },
      );
      const error = yield* bootstrapHosted(
        STARTER,
        flags({ newProject: true, remote: Option.none() }),
        { projectReadinessSchedule: IMMEDIATE },
      ).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toMatchObject({
        _tag: "ComputeUnavailableError",
        detail: expect.stringContaining(`Project ${COMPUTE_PROJECT_REF} was created`),
        suggestion: expect.stringContaining(`--remote=${COMPUTE_PROJECT_REF}`),
      });
      expect(test.out.stderrText).toContain("requires Compute access");
      expect(test.out.stderrText).toContain(
        `https://supabase.com/dashboard/project/${COMPUTE_PROJECT_REF}`,
      );
      expect(test.http.routeKeys.filter((route) => route === "POST /v1/projects")).toHaveLength(1);
      expect(test.http.routeKeys).not.toContain(`POST ${computeRoute("/web/deploy")}`);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("prints the launch path only for a newly deployed app", () =>
    Effect.gen(function* () {
      const starter = { ...STARTER, hosted: { ...STARTER.hosted, launchPath: "/welcome" } };
      const test = yield* fixture(deploymentRoutes(), true, starter, false, "json");
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      expect(JSON.parse(test.out.stdoutText)).toMatchObject({
        url: `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web/welcome`,
        ready: true,
        readiness_scope: "service",
      });
      const existing = yield* fixture(
        {
          [`GET ${computeRoute()}`]: {
            status: 200,
            body: { data: [computeResource({ name: "web" })] },
          },
        },
        true,
        starter,
        false,
        "json",
      );
      yield* bootstrap(flags()).pipe(Effect.provide(existing.layer));
      expect(JSON.parse(existing.out.stdoutText)).toMatchObject({
        existing: true,
        url: `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web`,
      });
      expect(existing.http.routeKeys).toEqual([`GET ${computeRoute()}`]);
      expect(test.opened).toEqual([]);
      expect(existing.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([true, false])(
    "applies template migrations without roles or seeds (password supplied: %s)",
    (password) =>
      Effect.gen(function* () {
        const starter = { ...STARTER, hosted: { ...STARTER.hosted, migrations: true } };
        const test = yield* fixture(
          {
            ...deploymentRoutes(),
            [`POST /v1/projects/${COMPUTE_PROJECT_REF}/network-bans/retrieve`]: {
              status: 200,
              body: { banned_ipv4_addresses: [] },
            },
            [`POST /v1/projects/${COMPUTE_PROJECT_REF}/cli/login-role`]: {
              status: 201,
              body: {
                role: "temporary_fixture_role",
                password: "temporary-fixture-password",
                ttl_seconds: 3600,
              },
            },
            [`GET /v1/projects/${COMPUTE_PROJECT_REF}/config/database/pooler`]: {
              status: 200,
              body: [
                {
                  identifier: "primary",
                  database_type: "PRIMARY",
                  is_using_scram_auth: true,
                  db_user: "postgres",
                  db_host: "db.example",
                  db_port: 5432,
                  db_name: "postgres",
                  connection_string: `postgres://postgres.${COMPUTE_PROJECT_REF}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                  connectionString: `postgres://postgres.${COMPUTE_PROJECT_REF}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                  default_pool_size: null,
                  max_client_conn: null,
                  pool_mode: "transaction",
                },
              ],
            },
          },
          true,
          starter,
          true,
          undefined,
          { password },
        );
        yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
        if (!password) {
          expect(test.http.routeKeys).toContain(
            `POST /v1/projects/${COMPUTE_PROJECT_REF}/cli/login-role`,
          );
          expect(test.http.routeKeys).toContain(
            `POST /v1/projects/${COMPUTE_PROJECT_REF}/network-bans/retrieve`,
          );
          assertPermissionDrift({
            command: "bootstrap",
            activeFlags: { remote: COMPUTE_PROJECT_REF },
            requests: test.http.requests
              .filter((request) => new URL(request.url).hostname === "api.supabase.com")
              .map((request) => ({
                method: request.method,
                url: request.url,
                urlParams: new URLSearchParams(request.urlParams).toString(),
                body: request.body === "" ? undefined : JSON.parse(request.body),
              })),
          });
        }
        const sql = test.statements.join("\n");
        expect(sql).toContain("create table public.hosted_fixture");
        const migrationBatch = test.batches.find((batch) =>
          batch.some((statement) => statement.includes("create table public.hosted_fixture")),
        );
        expect(migrationBatch).toBeDefined();
        expect(
          migrationBatch?.some((statement) =>
            statement.includes("INSERT INTO supabase_migrations.schema_migrations"),
          ),
        ).toBe(true);
        expect(sql).not.toContain("bootstrap_migrations");
        expect(sql).not.toContain("forbidden_fixture_role");
        expect(sql).not.toContain("forbidden_fixture_seed");
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([
    { buildState: "failed" as const, expected: ComputeBuildFailedError },
    { buildState: "building" as const, expected: ComputeBuildTimeoutError },
  ])("keeps a $buildState deployment closed", ({ buildState, expected }) =>
    Effect.gen(function* () {
      const test = yield* fixture({
        ...deploymentRoutes(),
        [`GET ${computeRoute()}`]: [
          { status: 200, body: { data: [] } },
          { status: 200, body: { data: [] } },
          {
            status: 200,
            body: {
              data: [
                computeResource({
                  name: "web",
                  runtime: "node",
                  buildState: buildState === "failed" ? "failed" : "active",
                }),
              ],
            },
          },
        ],
        [`POST ${computeRoute("/web/deploy")}`]: [
          {
            status: 202,
            body: {
              data: computeResource({ name: "web", runtime: "node", buildState: "building" }),
            },
          },
          {
            status: 202,
            body: {
              data: computeResource({ name: "web", runtime: "node", buildState: "active" }),
            },
          },
        ],
        [`GET ${computeRoute("/web")}`]: {
          status: 200,
          body: { data: computeResource({ name: "web", runtime: "node", buildState }) },
        },
      });
      const error = yield* bootstrapHosted(STARTER, flags(), { pollSchedule: IMMEDIATE }).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(expected);
      expect(error).toMatchObject({
        suggestion: expect.stringContaining(
          process.platform === "win32"
            ? "$env:SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED='true'; supabase compute status web"
            : "SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=true supabase compute status web",
        ),
      });
      expect(test.http.routeKeys).toContain(`POST ${computeRoute("/web/deploy")}`);
      expect(test.http.routeKeys).not.toContain("GET /compute/v1/web/health");
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([
    { compute: "" },
    { compute: "web", storage: [{ name: "uploads", public: "true" }] },
    { compute: "web", migrations: "true" },
    { compute: "web", readinessPath: 1 },
  ])("rejects malformed selected hosted requirements: %j", (hosted) =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const catalog = Layer.succeed(TemplateService, {
        listSamples: Effect.succeed([{ ...STARTER, hosted }]),
        download: () => Effect.die("invalid template must not download"),
      });
      const error = yield* bootstrap(flags()).pipe(
        Effect.provide(Layer.mergeAll(test.layer, catalog)),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("Invalid hosted template manifest");
      expect(test.http.requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect(
    "uses the linked project noninteractively and reports its launch path without opening a browser",
    () =>
      Effect.gen(function* () {
        const starter = { ...STARTER, hosted: { ...STARTER.hosted, launchPath: "/login" } };
        const test = yield* fixture(deploymentRoutes(), true, starter, false);
        yield* bootstrap(flags({ remote: Option.none() })).pipe(Effect.provide(test.layer));
        expect(test.opened).toEqual([]);
        expect(test.http.routeKeys).toContain("GET /compute/v1/web/health");
        expect(test.out.messages).toContainEqual(
          expect.objectContaining({
            type: "success",
            message: expect.stringContaining("/compute/v1/web/login"),
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect(
    "refuses an incompatible pre-seeded storage bucket before creating buckets or deploying",
    () =>
      Effect.gen(function* () {
        const starter = {
          ...STARTER,
          hosted: { ...STARTER.hosted, storage: [{ name: "missing" }, { name: "uploads" }] },
        };
        const test = yield* fixture(
          {
            ...deploymentRoutes(),
            [`GET /v1/projects/${COMPUTE_PROJECT_REF}/api-keys`]: {
              status: 200,
              body: [{ name: "service_role", api_key: "fixture-service-role" }],
            },
            "GET /storage/v1/bucket": {
              status: 200,
              body: [{ id: "uploads", name: "uploads", public: true }],
            },
          },
          true,
          starter,
        );
        const error = yield* bootstrap(flags()).pipe(Effect.provide(test.layer), Effect.flip);
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(error.message).toContain("visibility");
        expect(test.http.requests.every((request) => request.method === "GET")).toBe(true);
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
  it.effect(
    "deploys an explicit branch to its canonical project and preserves the checkout link on reopen",
    () =>
      Effect.gen(function* () {
        const parentRef = "zyxwvutsrqponmlkjihg";
        const test = yield* fixture({
          ...deploymentRoutes(),
          [`GET /v1/projects/${parentRef}/branches`]: {
            status: 200,
            body: [
              branchRow("feature-x", {
                project_ref: COMPUTE_PROJECT_REF,
                parent_project_ref: parentRef,
              }),
            ],
          },
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temp = path.join(test.project.dir, "supabase", ".temp");
        yield* fs.makeDirectory(temp, { recursive: true });
        const linkedMetadata = JSON.stringify({
          ref: parentRef,
          name: "Production",
          organization_slug: "fixture-org",
          organization_id: "org-1",
        });
        yield* fs.writeFileString(path.join(temp, "project-ref"), parentRef);
        yield* fs.writeFileString(path.join(temp, "linked-project.json"), linkedMetadata);
        const branchFlags = flags({ remote: Option.some({ _tag: "Branch", name: "feature-x" }) });
        yield* bootstrap(branchFlags).pipe(Effect.provide(test.layer));
        expect(test.http.routeKeys).toContain(`GET /v1/projects/${parentRef}/branches`);
        expect(test.http.routeKeys).toContain(`POST ${computeRoute("/web/deploy")}`);
        expect(
          test.http.requests
            .filter((request) => new URL(request.url).pathname.startsWith("/v2/projects/"))
            .every((request) =>
              new URL(request.url).pathname.startsWith(
                `/v2/projects/${COMPUTE_PROJECT_REF}/compute`,
              ),
            ),
        ).toBe(true);
        expect(test.opened).toEqual([]);
        yield* bootstrap(branchFlags).pipe(Effect.provide(test.layer));
        expect(
          test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
        ).toHaveLength(1);
        expect(yield* fs.readFileString(path.join(temp, "project-ref"))).toBe(parentRef);
        expect(yield* fs.readFileString(path.join(temp, "linked-project.json"))).toBe(
          linkedMetadata,
        );
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});

describe("hosted Compute deployment intent", () => {
  it.effect("refuses a name that appears during upload without recording a deploy intent", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        ...deploymentRoutes(),
        [`GET ${computeRoute()}`]: [
          { status: 200, body: { data: [] } },
          { status: 200, body: { data: [computeResource({ name: "web", runtime: "node" })] } },
        ],
      });
      const error = yield* bootstrapHosted(STARTER, flags()).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("appeared during upload");
      expect(test.http.routeKeys).toContain("PUT /context.tar.gz");
      expect(test.http.routeKeys).not.toContain(`POST ${computeRoute("/web/deploy")}`);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each(["spec", "deleting"])(
    "does not report success when the settled deployment changes (%s)",
    (change) =>
      Effect.gen(function* () {
        const settled = computeResource({
          name: "web",
          runtime: "node",
          imageVersion: "v1",
          deleting: change === "deleting",
        });
        if (change === "spec") settled.attributes.spec.size = "large";
        const test = yield* fixture({
          ...deploymentRoutes(),
          [`POST ${computeRoute("/web/deploy")}`]: {
            status: 202,
            body: {
              data: computeResource({ name: "web", runtime: "node", buildState: "building" }),
            },
          },
          [`GET ${computeRoute("/web")}`]: { status: 200, body: { data: settled } },
        });
        const error = yield* bootstrapHosted(STARTER, flags(), { pollSchedule: IMMEDIATE }).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(test.opened).toEqual([]);
        expect(test.http.routeKeys).not.toContain("GET /compute/v1/web/health");
        expect(test.out.messages.some((message) => message.type === "success")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});

describe("hosted Compute rejected deployment", () => {
  it.effect.each([403, 404, 429])(
    "permits retry after a definite deploy POST rejection (%s)",
    (status) =>
      Effect.gen(function* () {
        const test = yield* fixture({
          ...deploymentRoutes(),
          [`GET ${computeRoute()}`]: { status: 200, body: { data: [] } },
          [`POST ${computeRoute("/web/deploy")}`]: [
            { status, body: { message: "request rejected before acceptance" } },
            {
              status: 202,
              body: { data: computeResource({ name: "web", runtime: "node", imageVersion: "v1" }) },
            },
          ],
        });
        const error = yield* bootstrapHosted(STARTER, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        if (status === 404) expect(error._tag).toBe("ComputeUnavailableError");
        else expect(error).toMatchObject({ _tag: "ComputeApiUnexpectedStatusError", status });
        expect(test.opened).toEqual([]);
        yield* bootstrapHosted(STARTER, flags()).pipe(Effect.provide(test.layer));
        expect(
          test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
        ).toHaveLength(2);
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});

describe("hosted Compute uncertain deployment responses", () => {
  it.effect.each([202, 500])(
    "stops after an unreadable or uncertain deploy response (%s)",
    (status) =>
      Effect.gen(function* () {
        const test = yield* fixture({
          ...deploymentRoutes(),
          [`GET ${computeRoute()}`]: { status: 200, body: { data: [] } },
          [`POST ${computeRoute("/web/deploy")}`]: { status, body: { message: "unknown outcome" } },
        });
        yield* bootstrapHosted(STARTER, flags()).pipe(Effect.provide(test.layer), Effect.flip);
        expect(test.http.routeKeys).not.toContain("GET /compute/v1/web/health");
        expect(test.out.messages.some((message) => message.type === "success")).toBe(false);
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});

describe("stateless hosted bootstrap", () => {
  it.effect("installs from an empty directory without creating local install files", () =>
    Effect.gen(function* () {
      const test = yield* fixture(deploymentRoutes(), true, STARTER, true, undefined, {
        linked: false,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.remove(path.join(test.project.dir, "supabase"), { recursive: true });
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      expect(test.opened).toEqual([]);
      expect(test.downloads).toHaveLength(1);
      expect(yield* fs.readDirectory(test.project.dir)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([
    { interactive: true, yes: false },
    { interactive: true, yes: true },
    { interactive: false, yes: false },
  ])("reports an existing app without prompting or opening: %j", ({ interactive, yes }) =>
    Effect.gen(function* () {
      const test = yield* fixture(
        {
          [`GET ${computeRoute()}`]: {
            status: 200,
            body: { data: [computeResource({ name: "web" })] },
          },
        },
        true,
        STARTER,
        interactive,
        undefined,
        { yes, linked: false },
      );
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      expect(test.opened).toEqual([]);
      expect(test.out.promptConfirmCalls).toEqual([]);
      expect(test.out.promptTextCalls).toEqual([]);
      expect(test.downloads).toEqual([]);
      expect(test.statements).toEqual([]);
      expect(test.http.routeKeys).toEqual([`GET ${computeRoute()}`]);
      expect(test.out.messages).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining(
            `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web`,
          ),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([false, true])(
    "reports from a different directory without local install state (legacy files: %s)",
    (legacyFiles) =>
      Effect.gen(function* () {
        const original = yield* fixture(deploymentRoutes());
        yield* bootstrap(flags()).pipe(Effect.provide(original.layer));
        const test = yield* fixture(
          {
            [`GET ${computeRoute()}`]: {
              status: 200,
              body: { data: [computeResource({ name: "web" })] },
            },
            "GET /compute/v1/web/health": { status: 200 },
          },
          true,
          STARTER,
          false,
          "json",
          { linked: false },
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(test.project.dir, "supabase", ".temp");
        yield* fs.remove(path.join(test.project.dir, "supabase"), { recursive: true });
        const receipt = `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`;
        const files = [
          receipt,
          `${receipt}.pending-project`,
          `${receipt}.pending-bucket`,
          `${receipt}.lock`,
        ];
        if (legacyFiles) {
          yield* fs.makeDirectory(directory, { recursive: true });
          for (const file of files)
            yield* fs.writeFileString(path.join(directory, file), "legacy-data");
        }
        yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
        expect(JSON.parse(test.out.stdoutText)).toMatchObject({
          existing: true,
          project_ref: COMPUTE_PROJECT_REF,
          compute_name: "web",
          build_state: "active",
        });
        expect(test.project.dir).not.toBe(original.project.dir);
        expect(test.downloads).toEqual([]);
        expect(test.statements).toEqual([]);
        expect(test.opened).toEqual([]);
        expect(test.http.routeKeys).toEqual([`GET ${computeRoute()}`]);
        if (legacyFiles) {
          expect((yield* fs.readDirectory(directory)).sort()).toEqual(files.sort());
          for (const file of files)
            expect(yield* fs.readFileString(path.join(directory, file))).toBe("legacy-data");
        } else expect(yield* fs.readDirectory(test.project.dir)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([undefined, "json"] as const)(
    "reports every existing app state read-only (%s)",
    (format) =>
      Effect.gen(function* () {
        for (const resource of [
          { buildState: "active" as const },
          { buildState: "building" as const },
          { buildState: "failed" as const },
          { exposure: "private" },
          { deleting: true },
          { instances: 0 },
        ]) {
          const test = yield* fixture(
            {
              [`GET ${computeRoute()}`]: {
                status: 200,
                body: { data: [computeResource({ name: "web", ...resource })] },
              },
            },
            true,
            STARTER,
            true,
            format,
            { yes: false },
          );
          yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
          const hasUrl =
            (resource.buildState ?? "active") === "active" &&
            resource.exposure !== "private" &&
            !resource.deleting &&
            resource.instances !== 0;
          if (format === "json") {
            const result = JSON.parse(test.out.stdoutText);
            expect(result).toMatchObject({
              existing: true,
              build_state: resource.buildState ?? "active",
              exposure: resource.exposure ?? "public",
              declared_instances: resource.instances ?? 1,
              deleting: resource.deleting ?? false,
            });
            expect(result).not.toHaveProperty("ready");
            if (hasUrl)
              expect(result.url).toBe(`https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web`);
            else expect(result).not.toHaveProperty("url");
          } else {
            const messages = JSON.stringify(test.out.messages);
            expect(messages).toContain(
              resource.deleting ? "deleting" : (resource.buildState ?? "active"),
            );
            if (!hasUrl) expect(messages).toContain("supabase compute status web --remote=");
            expect(
              messages.includes(`https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web`),
            ).toBe(hasUrl);
            expect(messages).not.toContain("app ready");
          }
          expect(test.downloads).toEqual([]);
          expect(test.opened).toEqual([]);
          expect(test.statements).toEqual([]);
          expect(test.out.promptConfirmCalls).toEqual([]);
          expect(test.out.promptTextCalls).toEqual([]);
          expect(test.out.promptSelectCalls).toEqual([]);
          expect(test.http.routeKeys).toEqual([`GET ${computeRoute()}`]);
        }
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("installs the same template into another project from the same directory", () =>
    Effect.gen(function* () {
      const otherRef = "zyxwvutsrqponmlkjihg";
      const test = yield* fixture({ ...deploymentRoutes(), ...deploymentRoutes("web", otherRef) });
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      yield* bootstrap(flags({ remote: Option.some({ _tag: "Ref", ref: otherRef }) })).pipe(
        Effect.provide(test.layer),
      );
      expect(test.downloads).toHaveLength(2);
      expect(test.http.routeKeys).toContain(`POST /v2/projects/${otherRef}/compute/web/deploy`);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("installs two distinct templates in one project without changing the first app", () =>
    Effect.gen(function* () {
      const test = yield* fixture(deploymentRoutes());
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      const starter = {
        ...STARTER,
        name: "second-demo",
        hosted: { ...STARTER.hosted, compute: "worker" },
      };
      const second = yield* fixture(
        {
          ...deploymentRoutes("worker"),
          [`GET ${computeRoute()}`]: {
            status: 200,
            body: { data: [computeResource({ name: "web" })] },
          },
        },
        true,
        starter,
      );
      yield* bootstrap(flags({ template: Option.some(starter.name) })).pipe(
        Effect.provide(second.layer),
      );
      expect(second.downloads).toHaveLength(1);
      expect(second.http.routeKeys).toContain(`POST ${computeRoute("/worker/deploy")}`);
      expect(second.http.routeKeys).not.toContain(`POST ${computeRoute("/web/deploy")}`);
      expect(second.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});

describe("hosted bootstrap target configuration", () => {
  it.effect("honors the explicit Compute disable in the resolved workdir", () =>
    Effect.gen(function* () {
      const test = yield* fixture();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.writeFileString(
        path.join(test.project.dir, "supabase", "config.toml"),
        "[experimental.compute]\nenabled = false\n",
      );
      const error = yield* bootstrapHosted(STARTER, flags()).pipe(
        Effect.provide(
          Layer.mergeAll(test.layer, ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
        ),
        Effect.flip,
      );
      expect(error.message).toContain("Remove the explicit Compute disable");
      expect(test.http.requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect(
    "resolves the selected remote before decoding base fields with missing environment values",
    () =>
      Effect.gen(function* () {
        const test = yield* fixture({
          [`GET ${computeRoute()}`]: {
            status: 200,
            body: { data: [computeResource({ name: "web" })] },
          },
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(
          path.join(test.project.dir, "supabase", "config.toml"),
          `project_id = "base"
[db]
port = "env(HOSTED_MISSING_BASE_PORT)"
[remotes.production]
project_id = "${COMPUTE_PROJECT_REF}"
[remotes.production.db]
port = 54322
`,
        );
        yield* bootstrapHosted(STARTER, flags()).pipe(Effect.provide(test.layer));
        expect(test.http.routeKeys).toContain(`GET ${computeRoute()}`);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});

describe("hosted bootstrap failures", () => {
  it.effect("passes manual redirect policy to the readiness Fetch transport", () =>
    Effect.gen(function* () {
      const test = yield* fixture(deploymentRoutes());
      const requests: RequestInit[] = [];
      const fetchLayer = FetchHttpClient.layer.pipe(
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch, (async (_url, init) => {
            if (!String(_url).endsWith("/health")) return new Response(null, { status: 200 });
            requests.push(init ?? {});
            return new Response(null, {
              status: 302,
              headers: { location: "https://never-contact.invalid" },
            });
          }) as typeof globalThis.fetch),
        ),
      );
      const error = yield* bootstrapHosted(STARTER, flags(), { readinessSchedule: IMMEDIATE }).pipe(
        Effect.provide(Layer.mergeAll(test.layer, fetchLayer)),
        Effect.flip,
      );
      expect(error).toMatchObject({ status: 302 });
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((request) => request.redirect === "manual")).toBe(true);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([
    { platform: "posix" as const, failure: { status: 503 } },
    { platform: "windows" as const, failure: { transportError: "connection refused" } },
  ])("reports recovery when HTTP readiness fails (%s)", ({ platform, failure }) =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.spyOn(ShellQuote, "currentShellPlatform").mockReturnValue(platform)),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const test = yield* fixture({
        ...deploymentRoutes(),
        "GET /compute/v1/web/health": failure,
      });
      const error = yield* bootstrapHosted(STARTER, flags(), {
        readinessSchedule: IMMEDIATE,
      }).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toBeInstanceOf(BootstrapHealthError);
      expect(error).toMatchObject("status" in failure ? { status: 503 } : { transport: true });
      expect(error.message).toContain(`https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web`);
      expect(error.message).toContain(
        platform === "windows"
          ? `$env:SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED='true'; supabase compute status web --remote=${COMPUTE_PROJECT_REF}`
          : `SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=true supabase compute status web --remote=${COMPUTE_PROJECT_REF}`,
      );
      expect(test.opened).toEqual([]);
      expect(test.out.messages.some((message) => message.type === "success")).toBe(false);
      expect(
        test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([400, 408, 500, 201])(
    "does not retry a failed project create or save local state (HTTP %s)",
    (status) =>
      Effect.gen(function* () {
        const test = yield* fixture({
          "GET /v1/organizations": {
            status: 200,
            body: [{ id: "org-1", slug: "org-1", name: "Fixture" }],
          },
          "POST /v1/projects": { status, body: { message: "project failure" } },
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.remove(path.join(test.project.dir, "supabase"), { recursive: true });
        const error = yield* bootstrapHosted(
          STARTER,
          flags({ newProject: true, remote: Option.none() }),
        ).pipe(Effect.provide(test.layer), Effect.flip);
        if (status !== 400) expect(error.message).toContain("supabase projects list");
        expect(test.http.routeKeys.filter((route) => route === "POST /v1/projects")).toHaveLength(
          1,
        );
        expect(test.http.routeKeys).not.toContain(`GET ${computeRoute()}`);
        expect(test.opened).toEqual([]);
        expect(yield* fs.readDirectory(test.project.dir)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each([403, 500])(
    "does not continue or retry after a failed bucket create (HTTP %s)",
    (status) =>
      Effect.gen(function* () {
        const starter = {
          ...STARTER,
          hosted: { ...STARTER.hosted, storage: [{ name: "uploads" }, { name: "avatars" }] },
        };
        const test = yield* fixture(
          {
            [`GET ${computeRoute()}`]: { status: 200, body: { data: [] } },
            [`GET /v1/projects/${COMPUTE_PROJECT_REF}/api-keys`]: {
              status: 200,
              body: [{ name: "service_role", api_key: "fixture-service-role" }],
            },
            "GET /storage/v1/bucket": { status: 200, body: [] },
            "POST /storage/v1/bucket": { status, body: { message: "bucket failure" } },
          },
          true,
          starter,
        );
        const error = yield* bootstrap(flags()).pipe(Effect.provide(test.layer), Effect.flip);
        if (status === 403) expect(error).toBeInstanceOf(StorageGatewayStatusError);
        else expect(error.message).toContain("unknown outcome");
        expect(
          test.http.routeKeys.filter((route) => route === "POST /storage/v1/bucket"),
        ).toHaveLength(1);
        expect(test.http.routeKeys).not.toContain(`POST ${computeRoute("/web/deploy")}`);
        expect(
          test.http.requests.some(
            (request) => request.method === "DELETE" || request.method === "PUT",
          ),
        ).toBe(false);
        expect(test.statements).toEqual([]);
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("reuses a compatible pre-seeded bucket without writing it", () =>
    Effect.gen(function* () {
      const starter = {
        ...STARTER,
        hosted: { ...STARTER.hosted, storage: [{ name: "uploads", public: false }] },
      };
      const test = yield* fixture(
        {
          ...deploymentRoutes(),
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}/api-keys`]: {
            status: 200,
            body: [{ name: "service_role", api_key: "fixture-service-role" }],
          },
          "GET /storage/v1/bucket": {
            status: 200,
            body: [{ id: "uploads", name: "uploads", public: false }],
          },
        },
        true,
        starter,
      );
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      expect(
        test.http.requests
          .filter((request) => new URL(request.url).pathname.startsWith("/storage/"))
          .every((request) => request.method === "GET"),
      ).toBe(true);
      expect(test.http.routeKeys).toContain(`POST ${computeRoute("/web/deploy")}`);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});

describe("hosted bootstrap agent text mode", () => {
  it.effect("reports an existing app without prompting or opening a browser on a TTY", () =>
    Effect.gen(function* () {
      const test = yield* fixture(
        {
          [`GET ${computeRoute()}`]: {
            status: 200,
            body: { data: [computeResource({ name: "web" })] },
          },
          "GET /compute/v1/web/health": { status: 200 },
        },
        true,
        STARTER,
        true,
        undefined,
        { yes: false },
      );
      yield* bootstrap(flags()).pipe(
        Effect.provide(Layer.mergeAll(test.layer, Layer.succeed(AgentFlag, "yes"))),
      );
      expect(test.out.promptConfirmCalls).toEqual([]);
      expect(test.out.promptSelectCalls).toEqual([]);
      expect(test.opened).toEqual([]);
      expect(test.downloads).toEqual([]);
      expect(test.http.routeKeys).toEqual([`GET ${computeRoute()}`]);
      expect(test.out.messages).toContainEqual(
        expect.objectContaining({
          type: "success",
          message: expect.stringContaining("active"),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each(["agent", "json", "noninteractive"] as const)(
    "gives usable existing and new project recovery without a target in %s mode",
    (mode) =>
      Effect.gen(function* () {
        const test = yield* fixture(
          {},
          true,
          STARTER,
          mode !== "noninteractive",
          mode === "json" ? "json" : undefined,
          {
            linked: false,
            yes: false,
          },
        );
        const error = yield* bootstrap(
          flags({ remote: Option.none(), templateSha: Option.some("a".repeat(40)) }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(test.layer, Layer.succeed(AgentFlag, mode === "agent" ? "yes" : "no")),
          ),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(error.message).toContain(
          `supabase bootstrap hosted-demo --remote=<ref> --yes --template-sha=${"a".repeat(40)}`,
        );
        expect(error.message).toContain("supabase projects create");
        for (const flag of ["--org-id", "--region", "--db-password", "--yes"])
          expect(error.message).toContain(flag);
        expect(error.message).not.toContain("--new-project");
        expect(test.out.promptConfirmCalls).toEqual([]);
        expect(test.out.promptSelectCalls).toEqual([]);
        expect(test.http.requests).toEqual([]);
        expect(test.opened).toEqual([]);
        expect(test.downloads).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});

describe("hosted bootstrap noninteractive guards", () => {
  it.effect("gives consent flags for missing-secret recovery without prior consent", () =>
    Effect.gen(function* () {
      const test = yield* fixture(
        {
          ...deploymentRoutes(),
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}/secrets`]: { status: 200, body: [] },
        },
        true,
        STARTER,
        false,
        undefined,
        {
          yes: false,
          config:
            '[compute.web]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = ["TOKEN"]\n',
        },
      );
      const error = yield* bootstrap(flags()).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain(
        `supabase secrets set --env-file <private-env-file> --remote=${COMPUTE_PROJECT_REF} --yes`,
      );
      expect(error.message).toContain(`retry bootstrap with --remote=${COMPUTE_PROJECT_REF} --yes`);
      expect(test.out.promptConfirmCalls).toEqual([]);
      expect(test.http.requests.every(({ method }) => method === "GET")).toBe(true);
      expect(test.statements).toEqual([]);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect("requires authentication without starting browser login or asking for a code", () =>
    Effect.gen(function* () {
      const test = yield* fixture({}, true, STARTER, true);
      const settings = yield* CommandSettings.pipe(Effect.provide(test.layer));
      const login = mockLoginApi();
      const error = yield* bootstrap(flags()).pipe(
        Effect.provide(
          Layer.mergeAll(
            test.layer,
            Layer.succeed(CommandSettings, { ...settings, accessToken: Option.none() }),
            Layer.succeed(AgentFlag, "yes"),
            mockCommandCredentialsLayer,
            login.layer,
          ),
        ),
        Effect.flip,
      );
      expect(error._tag).toBe("AccessTokenRequiredError");
      expect(error.message).toContain("supabase login");
      expect(error.message).toContain("SUPABASE_ACCESS_TOKEN");
      expect(test.out.promptTextCalls).toEqual([]);
      expect(test.out.promptConfirmCalls).toEqual([]);
      expect(test.out.promptSelectCalls).toEqual([]);
      expect(login.loginCallCount).toBe(0);
      expect(test.http.requests).toEqual([]);
      expect(test.opened).toEqual([]);
      expect(test.downloads).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );

  it.effect.each(["agent", "json"] as const)(
    "rejects --new-project --yes before asking for project settings in %s mode",
    (mode) =>
      Effect.gen(function* () {
        const test = yield* fixture({}, true, STARTER, true, mode === "json" ? "json" : undefined);
        const output = yield* Output.pipe(Effect.provide(test.layer));
        const passwords: string[] = [];
        const error = yield* bootstrap(
          flags({
            remote: Option.none(),
            newProject: true,
            templateSha: Option.some("a".repeat(40)),
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              test.layer,
              Layer.succeed(AgentFlag, mode === "agent" ? "yes" : "no"),
              Layer.succeed(Output, {
                ...output,
                promptPassword: (message) =>
                  Effect.sync(() => {
                    passwords.push(message);
                    return "unused";
                  }),
              }),
            ),
          ),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(error.message).toContain("supabase projects create");
        expect(error.message).toContain(
          `supabase bootstrap hosted-demo --remote=<ref> --yes --template-sha=${"a".repeat(40)}`,
        );
        for (const flag of ["--org-id", "--region", "--db-password", "--yes", "--remote=<ref>"])
          expect(error.message).toContain(flag);
        expect(test.out.promptTextCalls).toEqual([]);
        expect(test.out.promptConfirmCalls).toEqual([]);
        expect(test.out.promptSelectCalls).toEqual([]);
        expect(passwords).toEqual([]);
        expect(test.http.requests).toEqual([]);
        expect(test.statements).toEqual([]);
        expect(test.opened).toEqual([]);
        expect(test.downloads).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
  );
});
