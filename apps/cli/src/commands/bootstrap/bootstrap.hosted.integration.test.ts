import { BunServices } from "@effect/platform-bun";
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
import { branchRow } from "../../../tests/helpers/remote-selection.ts";
import { configValuesLayer, flagInput } from "../../../tests/helpers/config-values-layer.ts";
import { mockStdin, mockAnalytics } from "../../../tests/helpers/mocks.ts";
import { CommandPlatformApiFactory } from "../../auth/command-platform-api-factory.service.ts";
import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { DbConnection } from "../../command-internal/db-connection.service.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { legacyProjectStateLayer } from "../../shared/config/legacy-project-state.layer.ts";
import { commandTargetLayer } from "../../shared/output/command-target.layer.ts";
import { DnsResolverFlag, DebugFlag, WorkdirFlag } from "../../command-internal/global-flags.ts";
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
import { applyHostedMigrations } from "./bootstrap.migrations.ts";
import { bootstrapHosted } from "./bootstrap.hosted.ts";
import type { BootstrapFlags } from "./bootstrap.command.ts";

const IMMEDIATE = Schedule.recurs(1);
const STARTER: StarterTemplate & { readonly hosted: HostedTemplateManifest } = {
  name: "hosted-demo",
  description: "Hosted fixture",
  url: "https://github.com/example/starters/tree/main/demo",
  start: "echo must-never-run",
  hosted: { compute: "web", migrations: false, readinessPath: "/health" },
};

function flags(overrides: Partial<BootstrapFlags> = {}): BootstrapFlags {
  return {
    template: Option.some(STARTER.name),
    remote: Option.some({ _tag: "Ref", ref: COMPUTE_PROJECT_REF }),
    projectRef: Option.none(),
    newProject: false,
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
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = yield* makeComputeProject({
      "supabase/config.toml": 'project_id = "fixture"\n',
    });
    const compute = setupCompute({
      workdir: project.dir,
      yes: true,
      interactive,
      ...(outputFlag === undefined ? {} : { outputFlag }),
      routes,
      promptSelectResponses: ["org-1", "us-east-1"],
    });
    const opened: string[] = [];
    const statements: string[] = [];
    const batches: string[][] = [];
    const appliedMigrations: Array<{ migration_id: string; content_hash: string }> = [];
    const downloads: string[] = [];
    const templates = Layer.succeed(TemplateService, {
      listSamples: Effect.succeed([starter]),
      download: Effect.fn("HostedFixture.download")(function* (_url: string, dir: string) {
        downloads.push(dir);
        if (starter.hosted.migrations) {
          yield* fs.makeDirectory(path.join(dir, "supabase", "migrations"), { recursive: true });
          yield* fs.writeFileString(
            path.join(dir, "supabase", "migrations", "20260101000000_fixture.sql"),
            "create table public.hosted_fixture (id integer);",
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
        yield* fs.makeDirectory(path.join(dir, "supabase", "compute", "web"), { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "supabase", "config.toml"),
          '[compute.web]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "none"\n',
        );
        yield* fs.writeFileString(
          path.join(dir, "supabase", "compute", "web", "index.mjs"),
          'export default { fetch: () => new Response("ready") };\n',
        );
      }, Effect.orDie),
    });
    return {
      ...compute,
      project,
      downloads,
      opened,
      statements,
      batches,
      appliedMigrations,
      layer: Layer.mergeAll(
        compute.layer,
        Layer.effect(
          CommandSettings,
          CommandSettings.pipe(
            Effect.map((settings) => ({ ...settings, poolerHost: "supabase.com" })),
            Effect.provide(compute.layer),
          ),
        ),
        configValuesLayer({
          flags: [flagInput("linkedDb.password", "password", "fixture-password")],
        }),
        Layer.succeed(DnsResolverFlag, "native"),
        Layer.succeed(WorkdirFlag, Option.some(project.dir)),
        legacyProjectStateLayer.pipe(Layer.provide(BunServices.layer)),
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
              query: () => Effect.succeed(appliedMigrations),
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

function deploymentRoutes(): ComputeHttpRoutes {
  return {
    [`GET ${computeRoute()}`]: [
      { status: 200, body: { data: [] } },
      { status: 200, body: { data: [computeResource({ name: "web", runtime: "node" })] } },
    ],
    [`POST ${computeRoute("/web/uploads")}`]: {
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
    [`POST ${computeRoute("/web/deploy")}`]: {
      status: 202,
      body: { data: computeResource({ name: "web", runtime: "node" }) },
    },
    [`GET ${computeRoute("/web")}`]: {
      status: 200,
      body: { data: computeResource({ name: "web", runtime: "node", imageVersion: "v1" }) },
    },
    "GET /compute/v1/web/health": { status: 200 },
  };
}

describe("hosted bootstrap", () => {
  it.effect(
    "routes the catalog entry to a hosted deployment and reopens its ready app without redeploying",
    () =>
      Effect.gen(function* () {
        const test = yield* fixture(deploymentRoutes());
        yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
        expect(test.opened).toEqual([`https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web/`]);
        expect(test.out.messages).toContainEqual(
          expect.objectContaining({
            type: "success",
            message: expect.stringContaining("Hosted app ready"),
          }),
        );
        expect(test.out.promptTextCalls).toEqual([]);
        expect(test.downloads).toHaveLength(1);
        expect(test.http.routeKeys).toContain("PUT /context.tar.gz");
        const firstRequests = test.http.requests.length;
        yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
        expect(test.downloads).toHaveLength(1);
        expect(test.opened).toHaveLength(2);
        expect(
          test.http.requests.slice(firstRequests).every((request) => request.method === "GET"),
        ).toBe(true);
        expect(
          test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
        ).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses an existing application without a receipt before mutating it", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        [`GET ${computeRoute()}`]: {
          status: 200,
          body: { data: [computeResource({ name: "web", runtime: "node" })] },
        },
      });
      const error = yield* bootstrapHosted(STARTER, flags(), { readinessSchedule: IMMEDIATE }).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("already exists");
      expect(test.http.routeKeys).toContain(`GET ${computeRoute()}`);
      expect(test.http.requests.every((request) => request.method === "GET")).toBe(true);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
  it.effect("keeps a failed readiness launch closed and retries the saved deployment", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        ...deploymentRoutes(),
        "GET /compute/v1/web/health": [{ status: 503 }, { status: 503 }, { status: 200 }],
      });
      const error = yield* bootstrapHosted(STARTER, flags(), { readinessSchedule: IMMEDIATE }).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(BootstrapHealthError);
      expect(test.opened).toEqual([]);
      expect(test.out.messages.some((message) => message.type === "success")).toBe(false);
      yield* bootstrapHosted(STARTER, flags(), { readinessSchedule: IMMEDIATE }).pipe(
        Effect.provide(test.layer),
      );
      expect(test.opened).toHaveLength(1);
      expect(test.downloads).toHaveLength(1);
      expect(
        test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
      ).toHaveLength(1);
      const mismatch = yield* bootstrapHosted(
        STARTER,
        flags({ remote: Option.some({ _tag: "Ref", ref: "zyxwvutsrqponmlkjihg" }) }),
      ).pipe(Effect.provide(test.layer), Effect.flip);
      expect(mismatch).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(mismatch.message).toContain("selected project differs");
      expect(test.opened).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
              { status: 200, body: [{ name: "db", healthy: false, status: "COMING_UP" }] },
              { status: 200, body: [{ name: "db", healthy: true, status: "ACTIVE_HEALTHY" }] },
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
          "json",
        );
        const createFlags = flags({ newProject: true, remote: Option.none() });
        yield* bootstrap(createFlags, Schedule.recurs(2)).pipe(Effect.provide(test.layer));
        expect(test.opened).toEqual([]);
        expect(JSON.parse(test.out.stdoutText)).toMatchObject({
          template: "hosted-demo",
          project_ref: COMPUTE_PROJECT_REF,
          ready: true,
        });
        const healthRoute = `GET /v1/projects/${COMPUTE_PROJECT_REF}/health`;
        expect(test.http.routeKeys.filter((route) => route === healthRoute)).toHaveLength(3);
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
        yield* bootstrap(createFlags, Schedule.recurs(2)).pipe(Effect.provide(test.layer));
        expect(test.http.routeKeys.filter((route) => route === "POST /v1/projects")).toHaveLength(
          1,
        );
        expect(
          test.http.routeKeys.filter((route) => route === "POST /storage/v1/bucket"),
        ).toHaveLength(1);
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("applies template migrations without executing roles or seed files", () =>
    Effect.gen(function* () {
      const starter = { ...STARTER, hosted: { ...STARTER.hosted, migrations: true } };
      const test = yield* fixture(
        {
          ...deploymentRoutes(),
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
      );
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      const sql = test.statements.join("\n");
      expect(sql).toContain("create table public.hosted_fixture");
      const migrationBatch = test.batches.find((batch) =>
        batch.some((statement) => statement.includes("create table public.hosted_fixture")),
      );
      expect(migrationBatch).toBeDefined();
      expect(
        migrationBatch?.some((statement) =>
          statement.includes("INSERT INTO supabase_migrations.bootstrap_migrations"),
        ),
      ).toBe(true);
      expect(sql).not.toContain("forbidden_fixture_role");
      expect(sql).not.toContain("forbidden_fixture_seed");
      expect(test.opened).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([
    { buildState: "failed" as const, expected: ComputeBuildFailedError },
    { buildState: "building" as const, expected: ComputeBuildTimeoutError },
  ])(
    "keeps an accepted $buildState deployment closed and retries without duplicating resources",
    ({ buildState, expected }) =>
      Effect.gen(function* () {
        const test = yield* fixture({
          ...deploymentRoutes(),
          [`GET ${computeRoute()}`]: [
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
        expect(test.http.routeKeys).toContain(`POST ${computeRoute("/web/deploy")}`);
        expect(test.http.routeKeys).not.toContain("GET /compute/v1/web/health");
        expect(test.opened).toEqual([]);
        yield* bootstrapHosted(STARTER, flags(), { pollSchedule: IMMEDIATE }).pipe(
          Effect.provide(test.layer),
        );
        expect(test.opened).toHaveLength(1);
        const deployCount = test.http.routeKeys.filter(
          (route) => route === `POST ${computeRoute("/web/deploy")}`,
        ).length;
        expect(deployCount).toBe(buildState === "failed" ? 2 : 1);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("resumes storage provisioning after failure without recreating an owned bucket", () =>
    Effect.gen(function* () {
      const starter = {
        ...STARTER,
        hosted: { ...STARTER.hosted, storage: [{ name: "uploads" }, { name: "avatars" }] },
      };
      const test = yield* fixture(
        {
          ...deploymentRoutes(),
          [`GET ${computeRoute()}`]: { status: 200, body: { data: [] } },
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}/api-keys`]: {
            status: 200,
            body: [{ name: "service_role", api_key: "fixture-service-role" }],
          },
          "GET /storage/v1/bucket": [
            { status: 200, body: [] },
            { status: 200, body: [{ id: "uploads", name: "uploads" }] },
          ],
          "POST /storage/v1/bucket": [
            { status: 200, body: { name: "uploads" } },
            { status: 403, body: { message: "temporary denial" } },
            { status: 200, body: { name: "avatars" } },
          ],
        },
        true,
        starter,
      );
      const error = yield* bootstrap(flags()).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toBeInstanceOf(StorageGatewayStatusError);
      expect(test.opened).toEqual([]);
      expect(test.http.routeKeys).not.toContain(`POST ${computeRoute("/web/deploy")}`);
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      const bucketPosts = test.http.requests.filter(
        (request) =>
          request.method === "POST" && new URL(request.url).pathname === "/storage/v1/bucket",
      );
      expect(bucketPosts.map((request) => JSON.parse(request.body).name)).toEqual([
        "uploads",
        "avatars",
        "avatars",
      ]);
      expect(test.opened).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([
    { hash: "2af3067353af4b7a3be32a188c214706dd32daf1ecaf4fdcf2a74ce5744d5e92", changed: false },
    { hash: "different-content-hash", changed: true },
  ])(
    "checks the saved migration hash before replaying SQL (changed: $changed)",
    ({ hash, changed }) =>
      Effect.gen(function* () {
        const test = yield* fixture();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = path.join(test.project.dir, "supabase", "migrations");
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          path.join(dir, "20260101000000_fixture.sql"),
          "create table public.hosted_fixture (id integer);",
        );
        test.appliedMigrations.push({
          migration_id: "a91a2f9c031c639bd11ae6428938c5558f03c9816196dc0495c9499883126b21",
          content_hash: hash,
        });
        const result = yield* applyHostedMigrations({
          workdir: test.project.dir,
          templateIdentity: "fixture",
          conn: {
            host: "db.example",
            port: 5432,
            user: "postgres",
            password: "fixture",
            database: "postgres",
          },
          dnsResolver: "native",
        }).pipe(Effect.provide(test.layer), Effect.result);
        if (changed) {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "BootstrapInvalidTemplateError",
              message: expect.stringContaining("differs from the version already applied"),
            },
          });
        } else {
          expect(result).toMatchObject({ _tag: "Success" });
        }
        expect(test.statements.join("\n")).not.toContain("create table public.hosted_fixture");
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
  it.effect("refuses an existing unowned storage bucket before creating buckets or deploying", () =>
    Effect.gen(function* () {
      const starter = { ...STARTER, hosted: { ...STARTER.hosted, storage: [{ name: "uploads" }] } };
      const test = yield* fixture(
        {
          ...deploymentRoutes(),
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}/api-keys`]: {
            status: 200,
            body: [{ name: "service_role", api_key: "fixture-service-role" }],
          },
          "GET /storage/v1/bucket": { status: 200, body: [{ id: "uploads", name: "uploads" }] },
        },
        true,
        starter,
      );
      const error = yield* bootstrap(flags()).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("not owned by this launch");
      expect(test.http.requests.every((request) => request.method === "GET")).toBe(true);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
        const receipts = (yield* fs.readDirectory(temp)).filter(
          (name) => name.startsWith("bootstrap-") && name.endsWith(".json"),
        );
        expect(receipts).toHaveLength(1);
        expect(
          JSON.parse(yield* fs.readFileString(path.join(temp, receipts[0] ?? "missing"))),
        ).toMatchObject({ projectRef: COMPUTE_PROJECT_REF, deployed: true });
        expect(test.opened).toEqual([`https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web/`]);
        yield* bootstrap(branchFlags).pipe(Effect.provide(test.layer));
        expect(
          test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
        ).toHaveLength(1);
        expect(yield* fs.readFileString(path.join(temp, "project-ref"))).toBe(parentRef);
        expect(yield* fs.readFileString(path.join(temp, "linked-project.json"))).toBe(
          linkedMetadata,
        );
        expect(test.opened).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
