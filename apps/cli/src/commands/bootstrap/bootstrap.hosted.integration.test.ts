import { createHash } from "node:crypto";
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
import { assertPermissionDrift } from "../../../tests/helpers/permission-drift.ts";
import { branchRow } from "../../../tests/helpers/remote-selection.ts";
import { configValuesLayer, flagInput } from "../../../tests/helpers/config-values-layer.ts";
import { mockStdin, mockAnalytics, mockOutput } from "../../../tests/helpers/mocks.ts";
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
import { bootstrapHosted, savedHostedLaunch } from "./bootstrap.hosted.ts";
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
  options: {
    readonly yes?: boolean;
    readonly password?: boolean;
    readonly config?: string;
    readonly source?: string;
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
          options.config ??
            '[compute.web]\nruntime = "node"\nsize = "2gb"\nexposure = "public"\nsecrets_scope = "none"\n',
        );
        yield* fs.writeFileString(
          path.join(dir, "supabase", "compute", "web", "index.mjs"),
          options.source ?? 'export default { fetch: () => new Response("ready") };\n',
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
      { status: 200, body: { data: [] } },
      {
        status: 200,
        body: { data: [computeResource({ name: "web", runtime: "node", imageVersion: "v1" })] },
      },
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
      body: { data: computeResource({ name: "web", runtime: "node", imageVersion: "v1" }) },
    },
    [`GET ${computeRoute("/web")}`]: {
      status: 200,
      body: { data: computeResource({ name: "web", runtime: "node", imageVersion: "v1" }) },
    },
    "GET /compute/v1/web/health": { status: 200 },
  };
}

describe("hosted bootstrap", () => {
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([
    { suffix: 'source = "missing"\n', expected: "ComputeSourceMissingError" },
    { suffix: 'exclude = ["**"]\n', expected: "ComputeSourceMissingError" },
  ])(
    "validates Compute source before saving receipts or creating a project: $expected",
    ({ suffix, expected }) =>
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("rejects --new-project when the saved launch used an existing project", () =>
    Effect.gen(function* () {
      const test = yield* fixture(deploymentRoutes());
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      const requests = test.http.requests.length;
      const error = yield* bootstrap(flags({ newProject: true, remote: Option.none() })).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(error.message).toContain("existing project");
      expect(test.http.requests).toHaveLength(requests);
      expect(test.downloads).toHaveLength(1);
      expect(test.opened).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "preserves a legacy mixed-case pending project intent without creating another project",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const starter = { ...STARTER, name: "Hosted-Demo" };
        const test = yield* fixture({}, true, starter);
        const directory = path.join(test.project.dir, "supabase", ".temp");
        yield* fs.makeDirectory(directory, { recursive: true });
        const pending = path.join(
          directory,
          `bootstrap-${createHash("sha256").update(starter.name).digest("hex")}.json.pending-project`,
        );
        yield* fs.writeFileString(pending, JSON.stringify({ identity: "legacy request" }));
        const error = yield* bootstrap(
          flags({ template: Option.some(starter.name), remote: Option.none(), newProject: true }),
        ).pipe(Effect.provide(test.layer), Effect.flip);
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(error.message).toContain("unknown outcome");
        expect(test.http.requests.every((request) => request.method === "GET")).toBe(true);
        expect(test.opened).toEqual([]);
        expect(yield* fs.readFileString(pending)).toContain("legacy request");
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reopens a named saved launch case-insensitively without fetching the catalog", () =>
    Effect.gen(function* () {
      const test = yield* fixture(deploymentRoutes());
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      let listed = false;
      const templates = Layer.succeed(TemplateService, {
        listSamples: Effect.sync(() => {
          listed = true;
        }).pipe(Effect.andThen(Effect.die("catalog unavailable"))),
        download: () => Effect.die("saved launch must not download"),
      });
      const requests = test.http.requests.length;
      yield* bootstrap(flags({ template: Option.some(STARTER.name.toUpperCase()) })).pipe(
        Effect.provide(Layer.mergeAll(test.layer, templates)),
      );
      expect(listed).toBe(false);
      const saved = yield* savedHostedLaunch(STARTER.name.toUpperCase()).pipe(
        Effect.provide(test.layer),
      );
      expect(saved?.starter.name).toBe(STARTER.name);
      expect(test.opened).toHaveLength(2);
      expect(test.downloads).toHaveLength(1);
      expect(test.http.requests.slice(requests).every((request) => request.method === "GET")).toBe(
        true,
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([
    "url",
    "profile",
    "apiUrl",
    "projectHost",
    "compute",
    "readinessPath",
    "storage",
    "acceptedSpec",
    "imageVersion",
  ] as const)("refuses an unsafe saved %s without downloading or mutating", (field) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const test = yield* fixture(deploymentRoutes());
      yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
      const file = path.join(
        test.project.dir,
        "supabase",
        ".temp",
        `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`,
      );
      const receipt = JSON.parse(yield* fs.readFileString(file));
      const identity = JSON.parse(receipt.identity);
      if (field === "acceptedSpec" || field === "imageVersion") delete receipt[field];
      else if (field === "compute") identity.hosted.compute = "../web";
      else if (field === "readinessPath") identity.hosted.readinessPath = "//attacker.example";
      else if (field === "storage")
        identity.hosted.storage = [{ name: "duplicate" }, { name: "duplicate" }];
      else identity[field] = field === "url" ? "https://attacker.example/source" : "different";
      receipt.identity = JSON.stringify(identity);
      yield* fs.writeFileString(file, JSON.stringify(receipt));
      const requests = test.http.requests.length;
      const error = yield* bootstrap(flags()).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toBeDefined();
      expect(test.http.requests.slice(requests).every((request) => request.method === "GET")).toBe(
        true,
      );
      expect(test.downloads).toHaveLength(1);
      expect(test.opened).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each(["missing", "incomplete", "changed"] as const)(
    "refuses a saved launch that became %s before the lease",
    (change) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const test = yield* fixture(deploymentRoutes());
        yield* bootstrap(flags()).pipe(Effect.provide(test.layer));
        const saved = yield* savedHostedLaunch(STARTER.name).pipe(Effect.provide(test.layer));
        expect(saved).toBeDefined();
        if (saved === undefined) return;
        const file = path.join(
          test.project.dir,
          "supabase",
          ".temp",
          `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`,
        );
        if (change === "missing") yield* fs.remove(file);
        else {
          const receipt = JSON.parse(yield* fs.readFileString(file));
          if (change === "incomplete") receipt.deployed = false;
          else receipt.imageVersion = "different";
          yield* fs.writeFileString(file, JSON.stringify(receipt));
        }
        const requests = test.http.requests.length;
        const error = yield* bootstrapHosted(saved.starter, flags(), {
          reopenReceipt: saved.receipt,
        }).pipe(Effect.provide(test.layer), Effect.flip);
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(error.message).toContain("changed before");
        expect(test.http.requests).toHaveLength(requests);
        expect(test.downloads).toHaveLength(1);
        expect(test.opened).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([undefined, ""])(
    "does not report a launch without an image version (%s)",
    (imageVersion) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const resource = computeResource({
          name: "web",
          runtime: "node",
          ...(imageVersion === undefined ? {} : { imageVersion }),
        });
        const test = yield* fixture({
          ...deploymentRoutes(),
          [`POST ${computeRoute("/web/deploy")}`]: { status: 202, body: { data: resource } },
          [`GET ${computeRoute("/web")}`]: { status: 200, body: { data: resource } },
        });
        const error = yield* bootstrap(flags()).pipe(Effect.provide(test.layer), Effect.flip);
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(error.message).toContain("image version");
        expect(test.opened).toEqual([]);
        expect(test.http.routeKeys).not.toContain("GET /compute/v1/web/health");
        expect(test.out.messages.some((message) => message.type === "success")).toBe(false);
        const file = path.join(
          test.project.dir,
          "supabase",
          ".temp",
          `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`,
        );
        const receipt = JSON.parse(yield* fs.readFileString(file));
        expect(receipt.deployed).toBe(false);
        expect(receipt.acceptedSpec).toBeDefined();
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reopens a completed launch using its saved manifest after catalog changes", () =>
    Effect.gen(function* () {
      const test = yield* fixture(deploymentRoutes());
      yield* bootstrapHosted(STARTER, flags()).pipe(Effect.provide(test.layer));
      const requests = test.http.requests.length;
      const updated = {
        ...STARTER,
        url: "https://github.com/example/starters/tree/main/updated-demo",
        hosted: {
          compute: "replacement",
          migrations: true,
          readinessPath: "/new-health",
          launchPath: "/new-launch",
          storage: [{ name: "new-bucket" }],
        },
      };
      yield* bootstrapHosted(updated, flags()).pipe(Effect.provide(test.layer));
      expect(test.opened).toEqual([
        `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web/`,
        `https://${COMPUTE_PROJECT_REF}.supabase.co/compute/v1/web/`,
      ]);
      expect(test.downloads).toHaveLength(1);
      expect(test.http.requests.slice(requests).every((request) => request.method === "GET")).toBe(
        true,
      );
      expect(test.http.routeKeys).not.toContain("GET /compute/v1/replacement/new-health");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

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

  it.effect.each([
    { buildState: "building" as const, missingIdentity: false, deleting: false },
    { buildState: "failed" as const, missingIdentity: false, deleting: false },
    { buildState: "active" as const, missingIdentity: true, deleting: false },
    { buildState: "active" as const, missingIdentity: false, deleting: true },
  ])(
    "refuses unsafe completed-launch reopen (build: $buildState, missing identity: $missingIdentity, deleting: $deleting)",
    ({ buildState, missingIdentity, deleting }) =>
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
                    imageVersion: "v1",
                    buildState,
                    deleting,
                  }),
                ],
              },
            },
          ],
        });
        yield* bootstrapHosted(STARTER, flags()).pipe(Effect.provide(test.layer));
        if (missingIdentity) {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = path.join(test.project.dir, "supabase", ".temp");
          const receiptName = (yield* fs.readDirectory(dir)).find(
            (name) => name.startsWith("bootstrap-") && name.endsWith(".json"),
          );
          const receiptPath = path.join(dir, receiptName ?? "missing");
          const receipt = JSON.parse(yield* fs.readFileString(receiptPath));
          delete receipt.imageVersion;
          yield* fs.writeFileString(receiptPath, JSON.stringify(receipt));
        }
        const requests = test.http.requests.length;
        const error = yield* bootstrapHosted(STARTER, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(error).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(test.opened).toHaveLength(1);
        expect(
          test.http.requests.slice(requests).every((request) => request.method === "GET"),
        ).toBe(true);
        expect(
          test.http.routeKeys.filter((route) => route === "GET /compute/v1/web/health"),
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
        expect(
          test.http.requests
            .filter((request) => new URL(request.url).pathname.endsWith("/health"))
            .filter((request) => new URL(request.url).pathname.startsWith("/v1/projects/"))
            .map((request) => request.urlParams),
        ).toEqual([1, 2, 3].map(() => ({ services: "storage" })));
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

  it.effect("refuses a second project creation after an ambiguous server failure", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        "GET /v1/organizations": {
          status: 200,
          body: [{ id: "org-1", slug: "org-1", name: "Fixture" }],
        },
        "POST /v1/projects": { status: 500, body: { message: "unknown creation outcome" } },
      });
      const createFlags = flags({ newProject: true, remote: Option.none() });
      yield* bootstrapHosted(STARTER, createFlags).pipe(Effect.provide(test.layer), Effect.flip);
      expect(test.http.routeKeys.filter((route) => route === "POST /v1/projects")).toHaveLength(1);
      const retry = yield* bootstrapHosted(STARTER, createFlags).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(retry).toBeInstanceOf(BootstrapInvalidTemplateError);
      expect(retry.message).toContain("unknown outcome");
      expect(test.http.routeKeys.filter((route) => route === "POST /v1/projects")).toHaveLength(1);
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("waits for health when retrying a project created through the picker", () =>
    Effect.gen(function* () {
      const test = yield* fixture(
        {
          ...deploymentRoutes(),
          "GET /v1/projects": { status: 200, body: [] },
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
            { status: 200, body: [{ name: "db", healthy: false, status: "COMING_UP" }] },
            { status: 200, body: [{ name: "db", healthy: false, status: "COMING_UP" }] },
            { status: 200, body: [{ name: "db", healthy: true, status: "ACTIVE_HEALTHY" }] },
          ],
        },
        true,
        STARTER,
        true,
        undefined,
        {
          linked: false,
          promptSelectResponses: ["new", "org-1", "us-east-1"],
        },
      );
      const pickerFlags = flags({ remote: Option.none() });
      const error = yield* bootstrapHosted(STARTER, pickerFlags, {
        projectReadinessSchedule: IMMEDIATE,
      }).pipe(Effect.provide(test.layer), Effect.flip);
      expect(error).toBeInstanceOf(BootstrapHealthError);
      expect(test.http.routeKeys).not.toContain(`GET ${computeRoute()}`);
      expect(test.opened).toEqual([]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const receipts = (yield* fs.readDirectory(
        path.join(test.project.dir, "supabase", ".temp"),
      )).filter((name) => name.startsWith("bootstrap-") && name.endsWith(".json"));
      expect(receipts).toHaveLength(1);
      expect(
        JSON.parse(
          yield* fs.readFileString(
            path.join(test.project.dir, "supabase", ".temp", receipts[0] ?? "missing"),
          ),
        ),
      ).toMatchObject({ createdProject: true, deployed: false });
      yield* bootstrapHosted(STARTER, pickerFlags, { projectReadinessSchedule: IMMEDIATE }).pipe(
        Effect.provide(test.layer),
      );
      const healthRoute = `GET /v1/projects/${COMPUTE_PROJECT_REF}/health`;
      expect(test.http.routeKeys.filter((route) => route === healthRoute)).toHaveLength(3);
      expect(test.http.routeKeys.indexOf(`GET ${computeRoute()}`)).toBeGreaterThan(
        test.http.routeKeys.lastIndexOf(healthRoute),
      );
      expect(test.http.routeKeys.filter((route) => route === "POST /v1/projects")).toHaveLength(1);
      expect(test.opened).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
    "refuses to adopt an interrupted $buildState deployment without build provenance",
    ({ buildState, expected }) =>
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
        expect(test.http.routeKeys).toContain(`POST ${computeRoute("/web/deploy")}`);
        expect(test.http.routeKeys).not.toContain("GET /compute/v1/web/health");
        expect(test.opened).toEqual([]);
        const retry = yield* bootstrapHosted(STARTER, flags(), { pollSchedule: IMMEDIATE }).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(retry).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(retry.message).toContain("unknown or interrupted outcome");
        expect(test.opened).toEqual([]);
        const deployCount = test.http.routeKeys.filter(
          (route) => route === `POST ${computeRoute("/web/deploy")}`,
        ).length;
        expect(deployCount).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([false, true])(
    "checks owned bucket privacy before resuming provisioning (public: %s)",
    (publicBucket) =>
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
              { status: 200, body: [{ id: "uploads", name: "uploads", public: publicBucket }] },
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
        const drift = yield* bootstrapHosted(
          { ...starter, hosted: { ...starter.hosted, readinessPath: "/changed" } },
          flags(),
        ).pipe(Effect.provide(test.layer), Effect.flip);
        expect(drift).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(drift.message).toContain("different project");
        if (publicBucket) {
          const mismatch = yield* bootstrap(flags()).pipe(Effect.provide(test.layer), Effect.flip);
          expect(mismatch).toBeInstanceOf(BootstrapInvalidTemplateError);
          expect(mismatch.message).toContain("uploads");
          expect(test.http.routeKeys).not.toContain(`POST ${computeRoute("/web/deploy")}`);
          expect(
            test.http.routeKeys.filter((route) => route === "POST /storage/v1/bucket"),
          ).toHaveLength(2);
          expect(test.opened).toEqual([]);
          return;
        }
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
          "GET /storage/v1/bucket": {
            status: 200,
            body: [{ id: "uploads", name: "uploads", public: false }],
          },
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

describe("hosted bootstrap uncertain creates", () => {
  it.effect.each([400, 408, 500, 201])(
    "keeps project intent only for uncertain HTTP %s",
    (status) =>
      Effect.gen(function* () {
        const test = yield* fixture({
          "GET /v1/organizations": {
            status: 200,
            body: [{ id: "org-1", slug: "org-1", name: "Fixture" }],
          },
          "POST /v1/projects": { status, body: { message: "project failure" } },
        });
        const createFlags = flags({ newProject: true, remote: Option.none() });
        const error = yield* bootstrapHosted(STARTER, createFlags).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const receiptPath = path.join(
          test.project.dir,
          "supabase",
          ".temp",
          `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`,
        );
        expect(yield* fs.exists(`${receiptPath}.pending-project`)).toBe(status !== 400);
        if (status !== 400) {
          expect(error.message).toContain("supabase projects list");
          const retry = yield* bootstrapHosted(STARTER, createFlags).pipe(
            Effect.provide(test.layer),
            Effect.flip,
          );
          expect(retry.message).toContain("original request has settled");
          const linkedRetry = yield* bootstrapHosted(
            STARTER,
            flags({ remote: Option.none() }),
          ).pipe(Effect.provide(test.layer), Effect.flip);
          expect(linkedRetry.message).toContain("unknown outcome");
          expect(test.http.routeKeys).not.toContain(`GET ${computeRoute()}`);
          expect(test.http.routeKeys.filter((route) => route === "POST /v1/projects")).toHaveLength(
            1,
          );
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([false, true])(
    "blocks another bucket create after a lost response, including when listed: %s",
    (listed) =>
      Effect.gen(function* () {
        const starter = {
          ...STARTER,
          hosted: { ...STARTER.hosted, storage: [{ name: "uploads" }] },
        };
        const test = yield* fixture(
          {
            [`GET ${computeRoute()}`]: { status: 200, body: { data: [] } },
            [`GET /v1/projects/${COMPUTE_PROJECT_REF}/api-keys`]: {
              status: 200,
              body: [{ name: "service_role", api_key: "fixture-service-role" }],
            },
            "GET /storage/v1/bucket": [
              { status: 200, body: [] },
              {
                status: 200,
                body: listed ? [{ id: "uploads", name: "uploads", public: false }] : [],
              },
            ],
            "POST /storage/v1/bucket": { status: 500, body: { message: "unknown outcome" } },
          },
          true,
          starter,
        );
        const first = yield* bootstrapHosted(starter, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(first.message).toContain("unknown outcome");
        const retry = yield* bootstrapHosted(starter, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(retry.message).toContain(
          `supabase storage ls ss:/// --experimental --remote=${COMPUTE_PROJECT_REF}`,
        );
        expect(retry.message).toContain("hosted starter recovery guide");
        expect(
          test.http.routeKeys.filter((route) => route === "POST /storage/v1/bucket"),
        ).toHaveLength(1);
        expect(test.http.routeKeys).not.toContain(`POST ${computeRoute("/web/deploy")}`);
        expect(
          test.http.requests.some(
            (request) => request.method === "DELETE" || request.method === "PUT",
          ),
        ).toBe(false);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const receiptPath = path.join(
          test.project.dir,
          "supabase",
          ".temp",
          `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`,
        );
        expect(yield* fs.readFileString(`${receiptPath}.pending-bucket`)).toBe("uploads");
        expect(JSON.parse(yield* fs.readFileString(receiptPath)).buckets).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

it.effect(
  "recovers a definitively rejected bucket create while blocking a pre-request interruption",
  () =>
    Effect.gen(function* () {
      const starter = { ...STARTER, hosted: { ...STARTER.hosted, storage: [{ name: "uploads" }] } };
      const test = yield* fixture(
        {
          ...deploymentRoutes(),
          [`GET ${computeRoute()}`]: { status: 200, body: { data: [] } },
          [`GET /v1/projects/${COMPUTE_PROJECT_REF}/api-keys`]: {
            status: 200,
            body: [{ name: "service_role", api_key: "fixture-service-role" }],
          },
          "GET /storage/v1/bucket": { status: 200, body: [] },
          "POST /storage/v1/bucket": [
            { status: 403, body: { message: "denied" } },
            { status: 200, body: { name: "uploads" } },
          ],
        },
        true,
        starter,
      );
      const first = yield* bootstrapHosted(starter, flags()).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(first).toBeInstanceOf(StorageGatewayStatusError);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const receiptPath = path.join(
        test.project.dir,
        "supabase",
        ".temp",
        `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`,
      );
      const pendingPath = `${receiptPath}.pending-bucket`;
      expect(yield* fs.exists(pendingPath)).toBe(false);
      yield* fs.writeFileString(pendingPath, "uploads");
      const retry = yield* bootstrapHosted(starter, flags()).pipe(
        Effect.provide(test.layer),
        Effect.flip,
      );
      expect(retry.message).toContain("unknown outcome");
      expect(
        test.http.routeKeys.filter((route) => route === "POST /storage/v1/bucket"),
      ).toHaveLength(1);
      yield* fs.remove(pendingPath);
      yield* bootstrapHosted(starter, flags(), { pollSchedule: IMMEDIATE }).pipe(
        Effect.provide(test.layer),
      );
      expect(
        test.http.routeKeys.filter((route) => route === "POST /storage/v1/bucket"),
      ).toHaveLength(2);
      expect(yield* fs.exists(pendingPath)).toBe(false);
      expect(JSON.parse(yield* fs.readFileString(receiptPath)).buckets).toEqual(["uploads"]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);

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
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const receiptPath = path.join(
        test.project.dir,
        "supabase",
        ".temp",
        `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`,
      );
      expect(JSON.parse(yield* fs.readFileString(receiptPath)).computeUploadId).toBeUndefined();
      expect(test.opened).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect.each([false, true])(
    "never resubmits a lost deploy response when reads are stale (visible: %s)",
    (visible) =>
      Effect.gen(function* () {
        const test = yield* fixture({
          ...deploymentRoutes(),
          [`GET ${computeRoute()}`]: [
            { status: 200, body: { data: [] } },
            { status: 200, body: { data: [] } },
            {
              status: 200,
              body: {
                data: visible
                  ? [computeResource({ name: "web", runtime: "node", imageVersion: "other" })]
                  : [],
              },
            },
          ],
          [`POST ${computeRoute("/web/deploy")}`]: {
            transportError: "response lost after acceptance",
          },
        });
        yield* bootstrapHosted(STARTER, flags()).pipe(Effect.provide(test.layer), Effect.flip);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const receiptPath = path.join(
          test.project.dir,
          "supabase",
          ".temp",
          `bootstrap-${createHash("sha256").update(STARTER.name).digest("hex")}.json`,
        );
        const receipt = JSON.parse(yield* fs.readFileString(receiptPath));
        expect(receipt).toMatchObject({
          deployed: false,
          computeUploadId: "cafe0000000000000000000000000000",
        });
        expect(receipt.acceptedSpec).toBeUndefined();
        expect(JSON.stringify(receipt)).not.toContain("upload.example");
        const requestCount = test.http.requests.length;
        const retry = yield* bootstrapHosted(STARTER, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(retry).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(retry.message).toContain("unknown or interrupted outcome");
        expect(retry.message).toContain(`--remote=${COMPUTE_PROJECT_REF}`);
        expect(
          test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
        ).toHaveLength(1);
        expect(
          test.http.requests.slice(requestCount).some((request) => request.method === "POST"),
        ).toBe(false);
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
        expect(test.opened).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

describe("hosted Compute uncertain deployment responses", () => {
  it.effect.each([202, 500])(
    "preserves intent after an unreadable or uncertain deploy response (%s)",
    (status) =>
      Effect.gen(function* () {
        const test = yield* fixture({
          ...deploymentRoutes(),
          [`GET ${computeRoute()}`]: { status: 200, body: { data: [] } },
          [`POST ${computeRoute("/web/deploy")}`]: { status, body: { message: "unknown outcome" } },
        });
        yield* bootstrapHosted(STARTER, flags()).pipe(Effect.provide(test.layer), Effect.flip);
        const retry = yield* bootstrapHosted(STARTER, flags()).pipe(
          Effect.provide(test.layer),
          Effect.flip,
        );
        expect(retry).toBeInstanceOf(BootstrapInvalidTemplateError);
        expect(retry.message).toContain("unknown or interrupted outcome");
        expect(
          test.http.routeKeys.filter((route) => route === `POST ${computeRoute("/web/deploy")}`),
        ).toHaveLength(1);
        expect(test.opened).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
