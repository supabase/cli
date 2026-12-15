import { ProjectRefResolver } from "../../config/project-ref.service.ts";
import { commandTargetLayer } from "../../shared/output/command-target.layer.ts";
import { legacyProjectStateLayer } from "../../shared/config/legacy-project-state.layer.ts";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path, Schedule } from "effect";

import {
  mockAnalytics,
  mockBrowser,
  mockOutput,
  mockRuntimeInfo,
  mockStdin,
  mockTelemetryRuntime,
  mockTty,
} from "../../../tests/helpers/mocks.ts";
import {
  type ApiHandler,
  VALID_REF,
  jsonResponse,
  mockCommandCredentialsTracked,
  mockLoginApi,
  mockLoginCrypto,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  withEnvVar,
} from "../../../tests/helpers/command-mocks.ts";
import {
  DebugFlag,
  DnsResolverFlag,
  NetworkIdFlag,
  OutputFlag,
  ProfileFlag,
  WorkdirFlag,
  YesFlag,
} from "../../command-internal/global-flags.ts";
import { CliArgs } from "../../shared/cli/cli-args.service.ts";
import { SuccessTrailer, successTrailerLayer } from "../../shared/cli/success-trailer.ts";
import { assertPermissionDrift } from "../../../tests/helpers/permission-drift.ts";
import { DbConnection, type PgConnInput } from "../../command-internal/db-connection.service.ts";
import { debugLoggerLayer } from "../../command-internal/debug-logger.layer.ts";
import { TargetPolicy } from "../../command-internal/target/target-policy.ts";
import { identityStitchLayer } from "../../command-internal/identity-stitch.ts";
import { commandSettingsLayer } from "../../config/command-settings.layer.ts";
import { linkedProjectCacheLayer } from "../../telemetry/linked-project-cache.layer.ts";
import { flagInput } from "../../../tests/helpers/config-values-layer.ts";
import { CliConfigFlagInputs, makeCliConfigFlagInputs } from "../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { TemplateService } from "./bootstrap.templates.ts";
import { bootstrap } from "./bootstrap.handler.ts";
import type { V1GetProjectOutput } from "@supabase/api/effect";
import type { BootstrapFlags } from "./bootstrap.command.ts";

const FAST_BACKOFF = Schedule.exponential("1 milli");

const PROJECT = {
  id: VALID_REF,
  ref: VALID_REF,
  organization_id: "org-1",
  organization_slug: "acme",
  name: "alpha",
  region: "us-east-1",
  status: "COMING_UP",
};
// Schema-valid `V1GetProjectOutput`: the linked-project cache decodes it with the typed client.
const PROJECT_DETAIL: typeof V1GetProjectOutput.Type = {
  id: VALID_REF,
  ref: VALID_REF,
  organization_id: "org-1",
  organization_slug: "acme",
  name: "alpha",
  region: "us-east-1",
  created_at: "2026-01-01T00:00:00Z",
  status: "COMING_UP",
  database: {
    host: "db.example.com",
    version: "15",
    postgres_engine: "15",
    release_channel: "ga",
  },
};
const ORGS = [{ id: "org-1", slug: "acme", name: "Acme Inc" }];
const API_KEYS = [{ name: "anon", api_key: "anon-key" }];
const HEALTHY = [{ name: "db", healthy: true, status: "ACTIVE_HEALTHY" }];

// Drives the handler through the prompt workdir path (no `--workdir` flag, no `SUPABASE_WORKDIR`
// env): `cliSettings.workdir` (the cwd-walk result) then diverges from the bootstrap workdir, so
// the cache must follow the bootstrap workdir for `linked-project.json` to land beside `project-ref`.
describe("bootstrap linked-project cache location", () => {
  it.live(
    "writes linked-project.json into the prompted bootstrap workdir, not cliSettings.workdir",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parent = yield* fs.makeTempDirectoryScoped({
          prefix: "supabase-bootstrap-workdir-cache-",
        });
        const subdir = "myproj";
        const bootstrapWorkdir = path.join(parent, subdir);

        // Pre-seeds a migration file at the bootstrap workdir (before it exists) so the push step
        // must find it via the `workdir` local variable, never `cliSettings.workdir` (the cwd-walk
        // result from `parent`, which has no `supabase/migrations` and would report "up to date").
        const migrationsDir = path.join(bootstrapWorkdir, "supabase", "migrations");
        yield* fs.makeDirectory(migrationsDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(migrationsDir, "20240101000000_test.sql"),
          "create table t ();",
        );
        // Also pre-seeds `supabase/roles.sql` so `includeRoles: true` is pinned under test; without
        // it, the custom-roles branch is a no-op and that value goes unasserted.
        yield* fs.writeFileString(
          path.join(bootstrapWorkdir, "supabase", "roles.sql"),
          "create role app;",
        );

        const out = mockOutput({ format: "text", promptTextResponses: [subdir] });

        const handler: ApiHandler = (request, recorded) => {
          const url = recorded.urlWithParams;
          if (recorded.method === "POST" && /\/v1\/projects(\?|$)/.test(url)) {
            return Effect.succeed(jsonResponse(request, 201, PROJECT));
          }
          if (url.includes("/api-keys")) {
            return Effect.succeed(jsonResponse(request, 200, API_KEYS));
          }
          if (url.includes("/health")) {
            return Effect.succeed(jsonResponse(request, 200, HEALTHY));
          }
          if (url.includes("/v1/organizations")) {
            return Effect.succeed(jsonResponse(request, 200, ORGS));
          }
          // Pooler config: the direct db host is never reachable in-process, so `resolveLinkedConn`
          // falls back to the IPv4 pooler fed by the saved pooler-url file. Checked before the
          // broader `/v1/projects/{ref}` GET below, which would otherwise also match this path.
          if (recorded.method === "GET" && url.includes("/config/database/pooler")) {
            return Effect.succeed(
              jsonResponse(request, 200, [
                {
                  identifier: "primary",
                  database_type: "PRIMARY",
                  is_using_scram_auth: true,
                  db_user: "postgres",
                  db_host: "db.example",
                  db_port: 5432,
                  db_name: "postgres",
                  connection_string: `postgres://postgres.${VALID_REF}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                  connectionString: `postgres://postgres.${VALID_REF}:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`,
                  default_pool_size: null,
                  max_client_conn: null,
                  pool_mode: "transaction",
                },
              ]),
            );
          }
          // GET /v1/projects/{ref} — read by the linked-project cache.
          if (recorded.method === "GET" && url.includes(`/v1/projects/${VALID_REF}`)) {
            return Effect.succeed(jsonResponse(request, 200, PROJECT_DETAIL));
          }
          return Effect.succeed(jsonResponse(request, 404, {}));
        };
        const api = mockCommandPlatformApi({ handler });

        // `dbPushCore` needs a `DbConnection`; tracked here so the test can assert it targets the
        // created project's ref, not a divergent one.
        const pushConnectCalls: Array<PgConnInput> = [];
        const dbConnectionLayer = Layer.succeed(DbConnection, {
          connect: (conn: PgConnInput) =>
            Effect.sync(() => {
              pushConnectCalls.push(conn);
              return {
                extensionExists: () => Effect.succeed(false),
                copyToCsv: () => Effect.succeed(new Uint8Array()),
                queryRaw: () => Effect.succeed({ fields: [], rows: [], commandTag: "" }),
                exec: () => Effect.void,
                execBatch: () => Effect.void,
                query: () => Effect.succeed([]),
              };
            }),
        });
        const templateLayer = Layer.succeed(TemplateService, {
          listSamples: Effect.succeed([]),
          download: () => Effect.void,
        });

        // GlobalFlag services don't cross sibling boundaries in `Layer.mergeAll`, so
        // provide them explicitly into the real config layer.
        const flagsLayer = Layer.mergeAll(
          Layer.succeed(ProfileFlag, "supabase"),
          Layer.succeed(WorkdirFlag, Option.none()),
          Layer.succeed(YesFlag, false),
          Layer.succeed(TargetPolicy, { group: "account", consent: "yes" }),
          Layer.succeed(OutputFlag, Option.none()),
          Layer.succeed(DebugFlag, false),
          Layer.succeed(DnsResolverFlag, "native"),
          Layer.succeed(NetworkIdFlag, Option.none()),
          Layer.succeed(CliArgs, { args: [] }),
        );
        const runtime = mockRuntimeInfo({ cwd: parent });
        const credentials = mockCommandCredentialsTracked();
        const debugLogger = debugLoggerLayer.pipe(Layer.provide(flagsLayer));

        const configLayer = commandSettingsLayer.pipe(
          Layer.provide(flagsLayer),
          Layer.provide(debugLogger),
          Layer.provide(runtime),
          Layer.provide(BunServices.layer),
        );
        const cacheLayer = linkedProjectCacheLayer.pipe(
          Layer.provide(configLayer),
          Layer.provide(credentials.layer),
          Layer.provide(api.httpClientLayer),
          // Stitches identity from X-Gotrue-Id via the single `IdentityStitch` service; consent
          // "denied" makes the stitch a no-op, so this test's assertions are unchanged.
          Layer.provide(
            identityStitchLayer.pipe(
              Layer.provide(mockAnalytics().layer),
              Layer.provide(mockTelemetryRuntime({ consent: "denied" })),
              Layer.provide(BunServices.layer),
            ),
          ),
          // The cache also fires org/project groupIdentify, reading Analytics directly.
          Layer.provide(mockAnalytics().layer),
          Layer.provide(BunServices.layer),
        );

        const layer = Layer.mergeAll(
          BunServices.layer,
          legacyProjectStateLayer.pipe(Layer.provide(BunServices.layer)),
          out.layer,
          Layer.mock(ProjectRefResolver, {}),
          commandTargetLayer.pipe(Layer.provide(out.layer)),
          api.layer,
          api.factoryLayer,
          api.httpClientLayer,
          configLayer,
          cacheLayer,
          credentials.layer,
          mockTty({ stdinIsTty: true, stdoutIsTty: false }),
          runtime,
          mockTelemetryStateTracked().layer,
          mockAnalytics().layer,
          templateLayer,
          dbConnectionLayer,
          mockLoginApi({ gotrueId: "gotrue-user" }).layer,
          mockLoginCrypto().layer,
          mockBrowser,
          mockStdin(true),
          flagsLayer,
          debugLogger,
          successTrailerLayer,
          cliConfigValuesLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                BunServices.layer,
                out.layer,
                Layer.succeed(
                  CliConfigFlagInputs,
                  makeCliConfigFlagInputs([flagInput("linkedDb.password", "password", "s3cret")]),
                ),
              ),
            ),
          ),
        );

        const flags: BootstrapFlags = {
          template: Option.some("scratch"),
          remote: Option.none(),
          projectRef: Option.none(),
          newProject: false,
          templateSha: Option.none(),
          password: Option.some("s3cret"),
        };

        // Token via env => ensure-login is a no-op and the cache has a bearer token. Every
        // ambient input the settings layer reads is pinned around the provide — including
        // `SUPABASE_HOME`, one hop down in the profile-file path — so the real
        // `commandSettingsLayer` builds inside the sandbox.
        yield* withEnvVar(
          "SUPABASE_ACCESS_TOKEN",
          "sbp_" + "a".repeat(40),
          withEnvVar(
            "SUPABASE_WORKDIR",
            undefined,
            withEnvVar(
              "SUPABASE_HOME",
              undefined,
              withEnvVar(
                "SUPABASE_PROFILE",
                undefined,
                withEnvVar(
                  "SUPABASE_PROJECT_ID",
                  undefined,
                  withEnvVar(
                    "SUPABASE_DB_PASSWORD",
                    undefined,
                    withEnvVar(
                      "GITHUB_TOKEN",
                      undefined,
                      Effect.gen(function* () {
                        const successTrailer = yield* SuccessTrailer;
                        yield* bootstrap(flags, FAST_BACKOFF);

                        expect(yield* successTrailer.workingDirectory).toBe(bootstrapWorkdir);
                      }).pipe(Effect.provide(layer)),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );

        const projectRef = path.join(bootstrapWorkdir, "supabase", ".temp", "project-ref");
        const cacheInWorkdir = path.join(
          bootstrapWorkdir,
          "supabase",
          ".temp",
          "linked-project.json",
        );
        const cacheInParent = path.join(parent, "supabase", ".temp", "linked-project.json");

        expect(yield* fs.exists(projectRef)).toBe(true);
        expect(yield* fs.exists(cacheInWorkdir)).toBe(true);
        expect(yield* fs.exists(cacheInParent)).toBe(false);

        expect(pushConnectCalls).toHaveLength(1);
        expect(pushConnectCalls[0]?.host).toBe("aws-0-us-east-1.pooler.supabase.com");
        expect(pushConnectCalls[0]?.user).toBe(`postgres.${VALID_REF}`);
        expect(out.stderrText).toContain("Applying migration 20240101000000_test.sql...");
        const questions = out.promptConfirmCalls.map((c) => c.message);
        expect(questions).toEqual([
          expect.stringContaining("Create a new Supabase project from the"),
          expect.stringContaining("overwrite existing files"),
        ]);
        expect(out.stderrText).toContain("Seeding globals from roles.sql...");
        // With no `supabase/seed.sql` file, the seed glob matches nothing, so this line only
        // prints when `includeSeed` is true.
        expect(out.stderrText).toContain("Seed files are up to date.");

        // The tenant service probes share the recording client; only the Management API
        // requests are mapped.
        expect(
          api.requests
            .map(({ method, url }) => ({ method, url: new URL(url) }))
            .filter(({ url }) => url.origin === "https://api.supabase.com")
            .map(({ method, url }) => `${method} ${url.pathname}${url.search}`),
        ).toEqual([
          "GET /v1/organizations",
          "POST /v1/projects",
          `GET /v1/projects/${VALID_REF}/api-keys`,
          `GET /v1/projects/${VALID_REF}/config/storage`,
          `GET /v1/projects/${VALID_REF}/config/database/pooler`,
          `GET /v1/projects/${VALID_REF}/health`,
          `GET /v1/projects/${VALID_REF}`,
        ]);
        assertPermissionDrift({ command: "bootstrap", requests: api.requests, exact: true });
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
