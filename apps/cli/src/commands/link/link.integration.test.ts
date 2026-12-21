import * as Platform from "../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import type { V1ListAllBranchesOutput } from "@supabase/api/effect";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Predicate,
  Schema,
} from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequestModule from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  mockAnalytics,
  mockContextualAnalytics,
  mockOutput,
  mockTty,
} from "../../../tests/helpers/mocks.ts";
import { cliConfigValuesTestLayer } from "../../../tests/helpers/config-values-layer.ts";
import {
  VALID_REF,
  buildTestRuntime,
  jsonResponse,
  mockCommandPlatformApi,
  statusCodeFailure,
  transportFailure,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApiService,
  mockTelemetryStateTracked,
  useTempWorkdir,
  unverifiedTargetBanner,
} from "../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../tests/helpers/permission-drift.ts";
import { CommandExecutor, commandExecutorLayer } from "../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { LinkedProjectCache } from "../../telemetry/linked-project-cache.service.ts";
import { linkExecution, type LinkFlags } from "./link.command.ts";

const link = (input: LinkFlags) =>
  CommandExecutor.use((executor) => executor.run(linkExecution, input, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["link"]), commandProjectLayer]),
  );

const HEALTHY_PROJECT = {
  id: VALID_REF,
  ref: VALID_REF,
  name: "My Project",
  organization_id: "org_123",
  organization_slug: "acme",
  status: "ACTIVE_HEALTHY",
  region: "us-east-1",
  created_at: "2026-01-01T00:00:00Z",
  database: {
    host: "db.example.co",
    version: "15.1.0.117",
    postgres_engine: "15",
    release_channel: "ga",
  },
};

const SERVICE_KEYS = [
  {
    name: "service_role",
    api_key: "service-role-key",
    type: "secret",
    secret_jwt_template: { role: "service_role" },
  },
  { name: "anon", api_key: "anon-key", type: "publishable" },
];

const POOLER_PRIMARY = [
  {
    identifier: "primary",
    database_type: "PRIMARY",
    db_user: "postgres",
    db_host: "pooler.example.co",
    db_port: 6543,
    db_name: "postgres",
    connection_string: "postgresql://postgres.ref:[YOUR-PASSWORD]@pooler.example.co:6543/postgres",
    connectionString: "",
    default_pool_size: null,
    max_client_conn: null,
    pool_mode: "transaction",
  },
];

type LinkBranches = typeof V1ListAllBranchesOutput.Type;
type LinkBranch = LinkBranches[number];

// The currently-linked parent project's ref (env / cache / temp-file candidate).
const PARENT_REF = VALID_REF;
// Distinct 20-lowercase-letter refs used to disambiguate which parent
// candidate (env / linked-project.json cache / project-ref file) won.
const BRANCH_PROJECT_REF = "branchprojectrefabcd";
const OTHER_BRANCH_PROJECT_REF = "otherbranchprojectre";
const CACHE_ONLY_REF = "cachecachecachecache";
const FILE_ONLY_REF = "filefilefilefilefile";
const POSITIONAL_REF = "positionalrefaaaaaaa";

const LINK_BRANCH: LinkBranch = {
  id: "11111111-2222-4333-8444-555555555555",
  name: "feature-branch",
  project_ref: BRANCH_PROJECT_REF,
  parent_project_ref: PARENT_REF,
  is_default: false,
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: true,
};

const LINK_BRANCH_OTHER: LinkBranch = {
  ...LINK_BRANCH,
  id: "44444444-5555-4666-8777-888888888888",
  name: "other-branch",
  project_ref: OTHER_BRANCH_PROJECT_REF,
};

// A default branch's `project_ref` is the parent's own ref, so `getProject(ref)` returns 200
// for it, routing telemetry into the normal 200 arm rather than the 404 branch arm.
const LINK_BRANCH_DEFAULT: LinkBranch = {
  ...LINK_BRANCH,
  id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
  name: "main",
  project_ref: PARENT_REF,
  is_default: true,
};

const LINK_BRANCH_ZETA: LinkBranch = {
  ...LINK_BRANCH,
  id: "22222222-3333-4444-8555-666666666666",
  name: "zeta",
};

const LINK_BRANCH_ALPHA: LinkBranch = {
  ...LINK_BRANCH,
  id: "33333333-4444-4555-8666-777777777777",
  name: "alpha",
};

const LINK_BRANCH_STAGING: LinkBranch = {
  ...LINK_BRANCH,
  id: "55555555-6666-4777-8888-999999999999",
  name: "staging",
};

// `status: CREATING_PROJECT` with an empty `project_ref`: not finished provisioning yet.
const LINK_BRANCH_NOT_READY: LinkBranch = {
  ...LINK_BRANCH,
  id: "66666666-7777-4888-8999-aaaaaaaaaaaa",
  project_ref: "",
  status: "CREATING_PROJECT",
};

function manyBranches(count: number): LinkBranches {
  return Array.from({ length: count }, (_, i) => ({
    ...LINK_BRANCH,
    id: `00000000-0000-4000-8000-${i.toString().padStart(12, "0")}`,
    name: `branch-${i.toString().padStart(2, "0")}`,
  }));
}

const FREE_ORG = {
  id: "org_123",
  name: "Acme",
  plan: "free",
  opt_in_tags: [],
  allowed_release_channels: [],
};

const UNPAUSE_SUGGESTION = `An admin must unpause it from the Supabase dashboard at https://supabase.com/dashboard/project/${VALID_REF}`;

interface V1StubResult {
  readonly ok?: unknown;
  readonly fail?: HttpClientError.HttpClientError;
}

interface SetupOpts {
  format?: "text" | "json" | "stream-json";
  project?: V1StubResult;
  organization?: V1StubResult;
  apiKeys?: V1StubResult;
  storageConfig?: V1StubResult;
  poolerConfig?: V1StubResult;
  branches?: V1StubResult;
  tenant?: "ok" | "fail";
  restVersion?: string;
  gotrueVersion?: string;
  storageVersion?: string;
  projectId?: Option.Option<string>;
  analytics?: ReturnType<typeof mockAnalytics>;
  fileSystem?: Layer.Layer<FileSystem.FileSystem>;
}

const tempRoot = useTempWorkdir("supabase-link-int-");

function stub(result: V1StubResult | undefined, defaultOk: unknown) {
  if (result?.fail !== undefined) return () => Effect.fail(result.fail);
  return () => Effect.succeed(result?.ok ?? defaultOk);
}

function tenantHttpLayer(opts: SetupOpts): Layer.Layer<HttpClient.HttpClient> {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        if (opts.tenant === "fail") {
          return yield* transportFailure(request);
        }
        const url = request.url;
        if (url.includes("/rest/v1/")) {
          const body = yield* restInfoJson({
            info: { version: opts.restVersion ?? "11.1.0" },
          }).pipe(Effect.orDie);
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (url.includes("/auth/v1/health")) {
          const body = yield* gotrueHealthJson({ version: opts.gotrueVersion ?? "v2.74.2" }).pipe(
            Effect.orDie,
          );
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (url.includes("/storage/v1/version")) {
          return HttpClientResponse.fromWeb(
            request,
            new Response(opts.storageVersion ?? "1.28.0", { status: 200 }),
          );
        }
        return HttpClientResponse.fromWeb(request, new Response("", { status: 404 }));
      }),
    ),
  );
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const analytics = opts.analytics ?? mockAnalytics();
  const telemetry = mockTelemetryStateTracked();
  const linkedCache = mockLinkedProjectCacheTracked();
  const atCache: Array<{ ref: string; stdout: string; result: boolean; failures: number }> = [];
  const observedCache = Layer.effect(
    LinkedProjectCache,
    Effect.map(LinkedProjectCache, (cache) => ({
      cache: (ref: string) =>
        Effect.sync(() => {
          atCache.push({
            ref,
            stdout: out.stdoutText,
            result: out.events.some((event) => event.type === "result"),
            failures: out.failures.length,
          });
        }).pipe(Effect.andThen(cache.cache(ref))),
    })),
  ).pipe(Layer.provide(linkedCache.layer));
  const apiMock = mockCommandPlatformApiService({
    v1: {
      getProject: stub(opts.project, HEALTHY_PROJECT),
      getAnOrganization: stub(opts.organization, FREE_ORG),
      getProjectApiKeys: stub(opts.apiKeys, SERVICE_KEYS),
      getStorageConfig: stub(opts.storageConfig, { migrationVersion: "2026-01-01-000000" }),
      getPoolerConfig: stub(opts.poolerConfig, POOLER_PRIMARY),
      listAllBranches: stub(opts.branches, []),
    },
  });
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    projectId: opts.projectId ?? Option.none(),
  });
  const layer = Layer.merge(
    buildTestRuntime({
      out,
      api: { layer: apiMock.layer, httpClientLayer: tenantHttpLayer(opts) },
      cliSettings,
      analytics,
      telemetry: telemetry.layer,
      linkedProjectCache: observedCache,
      fileSystem: opts.fileSystem,
    }),
    cliConfigValuesTestLayer,
  );
  return {
    layer,
    out,
    analytics,
    telemetry,
    linkedCache,
    atCache,
    apiMock,
    workdir: tempRoot.current,
  };
}

const flags = (overrides: Partial<LinkFlags> = {}): LinkFlags => ({
  refOrBranch: Option.none(),
  projectRef: Option.some(VALID_REF),
  password: Option.none(),
  skipPooler: false,
  frozen: false,
  ...overrides,
});

const tempDir = Effect.fnUntraced(function* (workdir: string) {
  const path = yield* Path.Path;
  return path.join(workdir, "supabase", ".temp");
});

const readTemp = Effect.fnUntraced(function* (workdir: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(yield* tempDir(workdir), name));
});

const existsTemp = Effect.fnUntraced(function* (workdir: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs
    .exists(path.join(yield* tempDir(workdir), name))
    .pipe(Effect.orElseSucceed(() => false));
});

const writeTempContent = Effect.fnUntraced(function* (
  workdir: string,
  name: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* tempDir(workdir);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, name), content);
});

const failRemoveFsLayer = (name: string): Layer.Layer<FileSystem.FileSystem> =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (real) =>
      FileSystem.FileSystem.of({
        ...real,
        remove: (path, options) =>
          path.endsWith(name)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: path,
                  description: "simulated remove failure",
                }),
              )
            : real.remove(path, options),
      }),
    ),
  ).pipe(Layer.provide(Platform.layer));

// Seeds the 3rd-priority parent candidate for a branch-name lookup, and the file
// `resolver.resolveForLink` falls back to for a plain ref link.
const writeLinkedParentRef = (workdir: string, ref: string) =>
  writeTempContent(workdir, "project-ref", ref);

// Seeds the 2nd-priority parent candidate, in the shape `link`'s own success path writes.
const writeLinkedProjectCacheFile = (workdir: string, content: string) =>
  writeTempContent(workdir, "linked-project.json", content);

function linkedProjectCacheJson(ref: string): string {
  return `{"ref":"${ref}","name":"Parent Project","organization_id":"org_123","organization_slug":"acme"}`;
}

const decodeLinkedProjectCache = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ref: Schema.String,
      name: Schema.String,
      organization_id: Schema.String,
      organization_slug: Schema.String,
    }),
  ),
  { onExcessProperty: "error" },
);

const jsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const restInfoJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ info: Schema.Struct({ version: Schema.String }) })),
);

const gotrueHealthJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

function transportFailureForMock() {
  return transportFailure(HttpClientRequestModule.get("https://api.supabase.com/mock"));
}

describe("link integration", () => {
  describe("plain project-ref linking", () => {
    it.effect("links a project, writing the project-ref and version files", () => {
      const { layer, out, workdir } = setup();
      return Effect.gen(function* () {
        yield* link(flags());
        expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
        expect(yield* readTemp(workdir, "postgres-version")).toBe("15.1.0.117");
        expect(yield* readTemp(workdir, "storage-migration")).toBe("2026-01-01-000000");
        expect(yield* readTemp(workdir, "rest-version")).toBe("v11.1.0");
        expect(yield* readTemp(workdir, "gotrue-version")).toBe("v2.74.2");
        expect(yield* readTemp(workdir, "storage-version")).toBe("v1.28.0");
        expect(yield* readTemp(workdir, "pooler-url")).toBe(
          "postgresql://postgres.ref@pooler.example.co:5432/postgres",
        );
        expect(out.stdoutText).toContain("Finished supabase link.");
      }).pipe(Effect.provide(layer));
    });

    it.effect("skips the storage migration file when the API has no migration version", () => {
      const { layer, workdir } = setup({ storageConfig: { ok: { migrationVersion: null } } });
      return Effect.gen(function* () {
        yield* link(flags());
        expect(yield* existsTemp(workdir, "storage-migration")).toBe(false);
      }).pipe(Effect.provide(layer));
    });

    it.effect("writes linked-project.json with ref/name/org metadata", () => {
      const { layer, workdir } = setup();
      return Effect.gen(function* () {
        yield* link(flags());
        const linked = yield* decodeLinkedProjectCache(
          yield* readTemp(workdir, "linked-project.json"),
        );
        expect(linked).toEqual({
          ref: VALID_REF,
          name: "My Project",
          organization_id: "org_123",
          organization_slug: "acme",
        });
      }).pipe(Effect.provide(layer));
    });

    it.effect("emits cli_project_linked + org/project groupIdentify keyed by org id", () => {
      const { layer, analytics } = setup();
      return Effect.gen(function* () {
        yield* link(flags());
        expect(analytics.captured.map((c) => c.event)).toContain("cli_project_linked");
        expect(analytics.groupIdentified).toEqual([
          {
            groupType: "organization",
            groupKey: "org_123",
            properties: { organization_slug: "acme" },
          },
          {
            groupType: "project",
            groupKey: VALID_REF,
            properties: { organization_slug: "acme" },
          },
        ]);
        const capture = analytics.captured.find((c) => c.event === "cli_project_linked");
        expect(capture?.properties).not.toHaveProperty("linked_via");
        expect(capture?.properties).not.toHaveProperty("parent_project_ref");
      }).pipe(Effect.provide(layer));
    });

    it.effect("resolves the ref from SUPABASE_PROJECT_ID when no flag is given", () => {
      const { layer, workdir } = setup({ projectId: Option.some(VALID_REF) });
      return Effect.gen(function* () {
        yield* link(flags({ projectRef: Option.none() }));
        expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
      }).pipe(Effect.provide(layer));
    });

    it.effect("positional valid ref beats SUPABASE_PROJECT_ID as the link target", () => {
      const { layer, workdir } = setup({ projectId: Option.some(VALID_REF) });
      return Effect.gen(function* () {
        yield* link(flags({ refOrBranch: Option.some(POSITIONAL_REF), projectRef: Option.none() }));
        expect(yield* readTemp(workdir, "project-ref")).toBe(POSITIONAL_REF);
      }).pipe(Effect.provide(layer));
    });

    it.effect("fails in non-TTY with no --project-ref and no PROJECT_ID", () => {
      const { layer } = setup();
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(link(flags({ projectRef: Option.none() })));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("ProjectRefRequiredError");
          expect(causeText).toContain(`required flag(s) "project-ref" not set`);
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "fails with InvalidProjectRefError for a malformed ref from SUPABASE_PROJECT_ID (env stays strict)",
      () => {
        const { layer } = setup({ projectId: Option.some("BADREF") });
        return Effect.gen(function* () {
          const exit = yield* Effect.exit(link(flags({ projectRef: Option.none() })));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("InvalidProjectRefError");
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "tolerates a 404 project (branch linking): writes project-ref, skips telemetry",
      () => {
        const { layer, workdir, analytics } = setup({
          project: { fail: statusCodeFailure(404) },
        });
        return Effect.gen(function* () {
          yield* link(flags());
          expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
          expect(yield* existsTemp(workdir, "postgres-version")).toBe(false);
          expect(yield* existsTemp(workdir, "linked-project.json")).toBe(false);
          expect(analytics.captured.map((c) => c.event)).not.toContain("cli_project_linked");
          expect(analytics.groupIdentified).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("fails with project-paused error + dashboard suggestion when INACTIVE", () => {
      const { layer, analytics } = setup({
        project: { ok: { ...HEALTHY_PROJECT, status: "INACTIVE" } },
      });
      return Effect.gen(function* () {
        const error = yield* Effect.flip(link(flags()));
        expect(Predicate.isTagged(error, "ProjectPausedError")).toBe(true);
        expect(error).toMatchObject({
          message: expect.stringContaining("project is paused"),
          suggestion: `${UNPAUSE_SUGGESTION}\nProjects on a paid plan are not paused for inactivity. Plans: https://supabase.com/dashboard/org/acme/billing?panel=subscriptionPlan&source=cli`,
        });
        expect(analytics.captured.filter((c) => c.event === "cli_upgrade_suggested")).toEqual([
          expect.objectContaining({
            properties: expect.objectContaining({
              feature_key: "project_paused",
              org_slug: "acme",
              fix_kind: "plan",
            }),
          }),
        ]);
      }).pipe(Effect.provide(layer));
    });

    for (const [orgCase, organization] of [
      ["a paid org", { ok: { ...FREE_ORG, plan: "pro" } }],
      ["an unreadable org", { fail: statusCodeFailure(403) }],
    ] as const) {
      it.effect(`adds no plan line to the paused error for ${orgCase}`, () => {
        const { layer, analytics } = setup({
          project: { ok: { ...HEALTHY_PROJECT, status: "INACTIVE" } },
          organization,
        });
        return Effect.gen(function* () {
          const error = yield* Effect.flip(link(flags()));
          expect(Predicate.isTagged(error, "ProjectPausedError")).toBe(true);
          expect(error).toMatchObject({ suggestion: UNPAUSE_SUGGESTION });
          expect(analytics.captured.map((c) => c.event)).not.toContain("cli_upgrade_suggested");
        }).pipe(Effect.provide(layer));
      });
    }

    it.effect("warns to stderr when status is not ACTIVE_HEALTHY but still links", () => {
      const { layer, out, workdir } = setup({
        project: { ok: { ...HEALTHY_PROJECT, status: "COMING_UP" } },
      });
      return Effect.gen(function* () {
        yield* link(flags());
        expect(out.stderrText).toContain(
          "WARNING: Project status is COMING_UP instead of Active Healthy. Some operations might fail.",
        );
        expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
      }).pipe(Effect.provide(layer));
    });

    it.effect("fails with LinkProjectStatusError on an unexpected status", () => {
      const { layer } = setup({ project: { fail: statusCodeFailure(500) } });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(link(flags()));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("LinkProjectStatusError");
          expect(causeText).toContain("Unexpected error retrieving remote project status");
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("fails with auth error when api-keys returns non-200", () => {
      const { layer } = setup({ apiKeys: { fail: statusCodeFailure(401) } });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(link(flags()));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("LinkAuthTokenError");
          expect(causeText).toContain(
            "Authorization failed for the access token and project ref pair",
          );
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("fails with missing-key error when api-keys are empty", () => {
      const { layer } = setup({ apiKeys: { ok: [] } });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(link(flags()));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("LinkMissingKeyError");
          expect(causeText).toContain("Anon key not found.");
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("resolves keys by legacy name when no type field is present", () => {
      const { layer, out, workdir } = setup({
        apiKeys: {
          ok: [
            { name: "anon", api_key: "anon-key" },
            { name: "service_role", api_key: "service-role-key" },
          ],
        },
      });
      return Effect.gen(function* () {
        yield* link(flags());
        expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
        expect(out.stdoutText).toContain("Finished supabase link.");
      }).pipe(Effect.provide(layer));
    });

    it.effect("fails with missing-key error when the only secret key is not service_role", () => {
      const { layer } = setup({
        apiKeys: {
          ok: [
            {
              name: "other",
              api_key: "other-key",
              type: "secret",
              secret_jwt_template: { role: "authenticated" },
            },
          ],
        },
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(link(flags()));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("LinkMissingKeyError");
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("ignores best-effort service errors without failing the link", () => {
      const { layer, out, workdir } = setup({
        storageConfig: { fail: statusCodeFailure(500) },
        poolerConfig: { fail: statusCodeFailure(503) },
        tenant: "fail",
      });
      return Effect.gen(function* () {
        yield* link(flags());
        expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
        expect(out.stdoutText).toContain("Finished supabase link.");
        expect(yield* existsTemp(workdir, "storage-migration")).toBe(false);
        expect(yield* existsTemp(workdir, "rest-version")).toBe(false);
      }).pipe(Effect.provide(layer));
    });

    const TENANT_VERSION_FILES = ["rest-version", "gotrue-version", "storage-version"];
    const VERSION_FILES = ["storage-migration", ...TENANT_VERSION_FILES];

    it.effect(
      "re-linking to another project drops the old version files when the version checks are skipped",
      () => {
        const { layer, workdir } = setup({ apiKeys: { fail: statusCodeFailure(403) } });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, FILE_ONLY_REF);
          for (const name of VERSION_FILES) yield* writeTempContent(workdir, name, "old-project");
          yield* link(flags());
          expect(yield* readTemp(workdir, "storage-migration")).toBe("2026-01-01-000000");
          for (const name of TENANT_VERSION_FILES)
            expect(yield* existsTemp(workdir, name)).toBe(false);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "re-linking to another project drops the old version files when the service calls fail",
      () => {
        const { layer, workdir } = setup({
          storageConfig: { fail: statusCodeFailure(500) },
          tenant: "fail",
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, FILE_ONLY_REF);
          for (const name of VERSION_FILES) yield* writeTempContent(workdir, name, "old-project");
          yield* link(flags());
          for (const name of VERSION_FILES) expect(yield* existsTemp(workdir, name)).toBe(false);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "re-linking to another project still links when a version file cannot be removed",
      () => {
        const { layer, workdir } = setup({
          storageConfig: { fail: statusCodeFailure(500) },
          tenant: "fail",
          fileSystem: failRemoveFsLayer("rest-version"),
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, FILE_ONLY_REF);
          for (const name of VERSION_FILES) yield* writeTempContent(workdir, name, "old-project");
          yield* link(flags());
          expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
          expect(yield* readTemp(workdir, "rest-version")).toBe("old-project");
          for (const name of ["storage-migration", "gotrue-version", "storage-version"])
            expect(yield* existsTemp(workdir, name)).toBe(false);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "linking with no saved project-ref drops leftover version files when the service calls fail",
      () => {
        const { layer, workdir } = setup({
          storageConfig: { fail: statusCodeFailure(500) },
          tenant: "fail",
        });
        return Effect.gen(function* () {
          for (const name of VERSION_FILES) yield* writeTempContent(workdir, name, "leftover");
          yield* link(flags());
          for (const name of VERSION_FILES) expect(yield* existsTemp(workdir, name)).toBe(false);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "re-linking the same project keeps its version files when the service calls fail",
      () => {
        const { layer, workdir } = setup({
          storageConfig: { fail: statusCodeFailure(500) },
          tenant: "fail",
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, VALID_REF);
          for (const name of VERSION_FILES) yield* writeTempContent(workdir, name, "same-project");
          yield* link(flags());
          for (const name of VERSION_FILES)
            expect(yield* readTemp(workdir, name)).toBe("same-project");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("removes pooler-url and skips the pooler fetch when --skip-pooler is set", () => {
      const { layer, workdir, apiMock } = setup();
      return Effect.gen(function* () {
        yield* writeTempContent(workdir, "pooler-url", "stale-pooler-url");
        yield* link(flags({ skipPooler: true }));
        expect(yield* existsTemp(workdir, "pooler-url")).toBe(false);
        expect(apiMock.requests.map((r) => r.method)).not.toContain("getPoolerConfig");
      }).pipe(Effect.provide(layer));
    });

    it.effect("fails when writing the project-ref file errors", () => {
      // Makes `<workdir>/supabase` a file so every temp write fails; with no version in the
      // project status, project-ref is the first mandatory write to hit the broken path.
      const out = mockOutput({ format: "text" });
      const apiMock = mockCommandPlatformApiService({
        v1: {
          getProject: () =>
            Effect.succeed({
              ...HEALTHY_PROJECT,
              database: { ...HEALTHY_PROJECT.database, version: "" },
            }),
          getProjectApiKeys: () => Effect.succeed(SERVICE_KEYS),
          getStorageConfig: () => Effect.succeed({ migrationVersion: "m" }),
          getPoolerConfig: () => Effect.succeed(POOLER_PRIMARY),
        },
      });
      const cliSettings = mockCommandSettings({
        workdir: tempRoot.current,
        projectId: Option.none(),
      });
      const layer = Layer.merge(
        buildTestRuntime({
          out,
          api: { layer: apiMock.layer, httpClientLayer: tenantHttpLayer({ tenant: "fail" }) },
          cliSettings,
        }),
        cliConfigValuesTestLayer,
      );
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(tempRoot.current, "supabase"), "not-a-dir");
        const exit = yield* Effect.exit(link(flags()));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* existsTemp(tempRoot.current, "project-ref")).toBe(false);
      }).pipe(Effect.provide(layer));
    });

    it.effect("delivers text success before one cache attempt and flushes telemetry", () => {
      const { layer, telemetry, atCache } = setup();
      return Effect.gen(function* () {
        yield* link(flags());
        expect(atCache).toEqual([
          { ref: VALID_REF, stdout: "Finished supabase link.\n", result: false, failures: 0 },
        ]);
        expect(telemetry.flushCount).toBe(1);
      }).pipe(Effect.provide(layer));
    });

    it.effect("attempts the cache once before delivering a failure after ref resolution", () => {
      const { layer, out, telemetry, atCache } = setup({
        format: "stream-json",
        project: { fail: statusCodeFailure(401) },
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(link(flags()));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(atCache).toEqual([{ ref: VALID_REF, stdout: "", result: false, failures: 0 }]);
        expect(out.failures).toHaveLength(1);
        expect(telemetry.flushCount).toBe(1);
      }).pipe(Effect.provide(layer));
    });

    it.effect("json output: emits a structured success and suppresses the Finished line", () => {
      const { layer, out, workdir } = setup({ format: "json" });
      return Effect.gen(function* () {
        yield* link(flags());
        const result = JSON.parse(out.stdoutText);
        expect(result).toMatchObject({ project_ref: VALID_REF });
        expect(result).not.toHaveProperty("branch");
        expect(out.stdoutText).not.toContain("Finished supabase link.");
        expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
      }).pipe(Effect.provide(layer));
    });

    it.effect("stream-json output: emits a structured success", () => {
      const { layer, out } = setup({ format: "stream-json" });
      return Effect.gen(function* () {
        yield* link(flags());
        expect(out.events.find((e) => e.type === "result")?.data).toMatchObject({
          project_ref: VALID_REF,
        });
      }).pipe(Effect.provide(layer));
    });
  });

  describe("ref-or-branch argument conflicts", () => {
    it.effect(
      "fails with LinkRefArgConflictError when both the positional and --project-ref are set",
      () => {
        const { layer, telemetry, linkedCache } = setup();
        return Effect.gen(function* () {
          const exit = yield* Effect.exit(link(flags({ refOrBranch: Option.some(VALID_REF) })));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkRefArgConflictError");
            expect(causeText).toContain(
              "Cannot use both the [ref-or-branch] argument and the --project-ref flag.",
            );
          }
          expect(telemetry.flushed).toBe(true);
          expect(linkedCache.cached).toBe(false);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "treats an empty-string positional as absent, falling through to the no-value behavior",
      () => {
        const { layer } = setup();
        return Effect.gen(function* () {
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some(""), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("ProjectRefRequiredError");
            expect(causeText).toContain(`required flag(s) "project-ref" not set`);
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "treats an empty-string --project-ref as absent, falling through to the no-value behavior",
      () => {
        const { layer } = setup();
        return Effect.gen(function* () {
          const exit = yield* Effect.exit(link(flags({ projectRef: Option.some("") })));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("ProjectRefRequiredError");
            expect(causeText).toContain(`required flag(s) "project-ref" not set`);
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "an empty-string positional alongside a real --project-ref links normally (no conflict)",
      () => {
        const { layer, workdir } = setup();
        return Effect.gen(function* () {
          yield* link(flags({ refOrBranch: Option.some(""), projectRef: Option.some(VALID_REF) }));
          expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "links directly from a positional ref argument without calling the branches endpoint",
      () => {
        const { layer, workdir, apiMock } = setup();
        return Effect.gen(function* () {
          yield* link(flags({ refOrBranch: Option.some(VALID_REF), projectRef: Option.none() }));
          expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
          expect(apiMock.requests.map((r) => r.method)).not.toContain("listAllBranches");
        }).pipe(Effect.provide(layer));
      },
    );
  });

  describe("branch-name resolution: parent chain", () => {
    it.effect(
      "THE HEADLINE REGRESSION: relinking a different branch resolves via the cached real parent, not the previously-linked branch ref",
      () => {
        // Simulates the state left behind by a prior `supabase link feature-branch`:
        // project-ref holds the branch's own ref, but linked-project.json still holds the
        // real parent.
        const { layer, workdir, apiMock } = setup({
          branches: { ok: [LINK_BRANCH, LINK_BRANCH_OTHER] },
          project: { fail: statusCodeFailure(404) },
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, BRANCH_PROJECT_REF);
          yield* writeLinkedProjectCacheFile(workdir, linkedProjectCacheJson(PARENT_REF));
          yield* link(
            flags({ refOrBranch: Option.some("other-branch"), projectRef: Option.none() }),
          );
          const branchCall = apiMock.requests.find((r) => r.method === "listAllBranches");
          expect(branchCall?.input).toMatchObject({ ref: PARENT_REF });
          expect(yield* readTemp(workdir, "project-ref")).toBe(OTHER_BRANCH_PROJECT_REF);
          expect(yield* readTemp(workdir, "linked-project.json")).toBe(
            linkedProjectCacheJson(PARENT_REF),
          );
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "SUPABASE_PROJECT_ID wins over both the cache file and the project-ref file when ref-shaped",
      () => {
        const { layer, apiMock } = setup({
          branches: { ok: [LINK_BRANCH] },
          projectId: Option.some(PARENT_REF),
        });
        const workdir = tempRoot.current;
        return Effect.gen(function* () {
          yield* writeLinkedProjectCacheFile(workdir, linkedProjectCacheJson(CACHE_ONLY_REF));
          yield* writeLinkedParentRef(workdir, FILE_ONLY_REF);
          yield* link(
            flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
          );
          const branchCall = apiMock.requests.find((r) => r.method === "listAllBranches");
          expect(branchCall?.input).toMatchObject({ ref: PARENT_REF });
          expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "a garbage SUPABASE_PROJECT_ID hard-fails the branch lookup with LinkParentRefInvalidError, never falling through to the cache (PR #6168 review)",
      () => {
        // The first present candidate decides, even if invalid — a typo'd override must not
        // silently fall through to the cache.
        const { layer, apiMock, workdir } = setup({
          branches: { ok: [LINK_BRANCH] },
          projectId: Option.some("not-a-valid-ref"),
        });
        return Effect.gen(function* () {
          yield* writeLinkedProjectCacheFile(workdir, linkedProjectCacheJson(CACHE_ONLY_REF));
          yield* writeLinkedParentRef(workdir, FILE_ONLY_REF);
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("LinkParentRefInvalidError");
          }
          expect(apiMock.requests.find((r) => r.method === "listAllBranches")).toBeUndefined();
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "degrades to the project-ref file when the linked-project.json cache is unreadable or has no usable ref",
      () => {
        const { layer, apiMock, workdir } = setup({ branches: { ok: [LINK_BRANCH] } });
        const corruptCacheContents = [
          "not json at all {",
          "null",
          `{"notRef":"x"}`,
          `{"ref":12345}`,
          `{"ref":""}`,
        ];
        return Effect.gen(function* () {
          for (const content of corruptCacheContents) {
            // Re-seeds every iteration: a successful link overwrites project-ref with the
            // resolved branch ref, clobbering this fixture for the next iteration.
            yield* writeLinkedParentRef(workdir, FILE_ONLY_REF);
            yield* writeLinkedProjectCacheFile(workdir, content);
            yield* link(
              flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
            );
            const branchCall = apiMock.requests
              .filter((r) => r.method === "listAllBranches")
              .at(-1);
            expect(branchCall?.input).toMatchObject({ ref: FILE_ONLY_REF });
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "fails with LinkParentRefInvalidError when a parent candidate exists but none is ref-shaped",
      () => {
        const { layer, workdir, apiMock } = setup();
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, "not-a-real-ref!!");
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkParentRefInvalidError");
            expect(causeText).toContain(
              `Cannot resolve branch "feature-branch": the linked project ref is invalid`,
            );
            expect(causeText).toContain(
              "Relink the parent project first: supabase link --project-ref",
            );
          }
          expect(apiMock.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "fails with LinkBranchNotLinkedError when no parent candidate exists anywhere",
      () => {
        const { layer, apiMock } = setup();
        return Effect.gen(function* () {
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkBranchNotLinkedError");
            expect(causeText).toContain(`Cannot resolve "feature-branch": it is not a project ref`);
            expect(causeText).toContain(
              "If it is a branch name, link the parent project first: supabase link --project-ref",
            );
          }
          expect(apiMock.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "cache alone (linked-project.json with no project-ref file) is never proof of a link: fails with LinkBranchNotLinkedError, no API call (PR #6168 review)",
      () => {
        const { layer, apiMock, workdir } = setup();
        // Simulates a failed prior `link --project-ref <parent>`: `getProject` returned 200
        // (so `linked-project.json` got written) but a later step failed before `project-ref`
        // itself was written. That stale cache entry must never be trusted as parent-resolution
        // evidence for a new branch lookup.
        return Effect.gen(function* () {
          yield* writeLinkedProjectCacheFile(workdir, linkedProjectCacheJson(PARENT_REF));
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkBranchNotLinkedError");
            expect(causeText).toContain(`Cannot resolve "feature-branch": it is not a project ref`);
          }
          expect(apiMock.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "treats an unreadable project-ref path (e.g. a directory) as no candidate rather than failing",
      () => {
        const { layer, workdir, apiMock } = setup();
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          // A directory (not a missing file) makes `fs.readFileString` fail with a real read error.
          yield* fs.makeDirectory(path.join(yield* tempDir(workdir), "project-ref"), {
            recursive: true,
          });
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("LinkBranchNotLinkedError");
          }
          expect(apiMock.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      },
    );
  });

  describe("branch-name resolution: 404-path cache write/invalidation (PR #6168 review)", () => {
    it.effect(
      "name-resolved branch link with no cache file (P1 fix): persists {ref: parentRef}, and a follow-up branch resolution proves the parent chain survives",
      () => {
        const { layer, workdir, apiMock } = setup({
          branches: { ok: [LINK_BRANCH, LINK_BRANCH_OTHER] },
          project: { fail: statusCodeFailure(404) },
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          yield* link(
            flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
          );
          expect(yield* readTemp(workdir, "linked-project.json")).toBe(`{"ref":"${PARENT_REF}"}`);

          // A second branch-name link must resolve via the parent this write just persisted.
          // project-ref was overwritten by the first call, so this also proves the cache (not
          // the file) is what a second resolution uses.
          yield* link(
            flags({ refOrBranch: Option.some("other-branch"), projectRef: Option.none() }),
          );
          const branchCalls = apiMock.requests.filter((r) => r.method === "listAllBranches");
          expect(branchCalls.at(-1)?.input).toMatchObject({ ref: PARENT_REF });
          expect(yield* readTemp(workdir, "project-ref")).toBe(OTHER_BRANCH_PROJECT_REF);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "name-resolved branch link whose cache already agrees with the parent: cache left byte-identical (richer record not clobbered by the ref-only write)",
      () => {
        const { layer, workdir } = setup({
          branches: { ok: [LINK_BRANCH] },
          project: { fail: statusCodeFailure(404) },
        });
        const richCache = linkedProjectCacheJson(PARENT_REF);
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          yield* writeLinkedProjectCacheFile(workdir, richCache);
          yield* link(
            flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
          );
          expect(yield* readTemp(workdir, "linked-project.json")).toBe(richCache);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "raw ref-shaped 404 link whose ref IS among the stale cache's branches: keeps the cache, link still succeeds",
      () => {
        const { layer, workdir, apiMock } = setup({
          project: { fail: statusCodeFailure(404) },
          branches: { ok: [LINK_BRANCH] },
        });
        const cacheContent = linkedProjectCacheJson(CACHE_ONLY_REF);
        return Effect.gen(function* () {
          yield* writeLinkedProjectCacheFile(workdir, cacheContent);
          yield* link(flags({ projectRef: Option.some(BRANCH_PROJECT_REF) }));
          expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
          expect(yield* readTemp(workdir, "linked-project.json")).toBe(cacheContent);
          const branchCall = apiMock.requests.find((r) => r.method === "listAllBranches");
          expect(branchCall?.input).toMatchObject({ ref: CACHE_ONLY_REF });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "raw ref-shaped 404 link whose ref is NOT among the stale cache's branches: deletes the cache, link still succeeds",
      () => {
        const { layer, workdir } = setup({
          project: { fail: statusCodeFailure(404) },
          branches: { ok: [LINK_BRANCH_OTHER] },
        });
        return Effect.gen(function* () {
          yield* writeLinkedProjectCacheFile(workdir, linkedProjectCacheJson(CACHE_ONLY_REF));
          yield* link(flags({ projectRef: Option.some(BRANCH_PROJECT_REF) }));
          expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
          expect(yield* existsTemp(workdir, "linked-project.json")).toBe(false);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "raw ref-shaped 404 link where the correlation lookup itself fails: DELETES the unverified cache, link still succeeds (fail-safe, PR #6168 review)",
      () => {
        const { layer, workdir } = setup({
          project: { fail: statusCodeFailure(404) },
          branches: { fail: statusCodeFailure(500) },
        });
        const cacheContent = linkedProjectCacheJson(CACHE_ONLY_REF);
        return Effect.gen(function* () {
          yield* writeLinkedProjectCacheFile(workdir, cacheContent);
          yield* link(flags({ projectRef: Option.some(BRANCH_PROJECT_REF) }));
          expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
          expect(yield* existsTemp(workdir, "linked-project.json")).toBe(false);
        }).pipe(Effect.provide(layer));
      },
    );
  });

  describe("branch-name resolution: matching and safety", () => {
    it.effect(
      "resolves a positional branch name via the parent linked in the project-ref temp file",
      () => {
        const { layer, workdir, apiMock } = setup({ branches: { ok: [LINK_BRANCH] } });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          yield* link(
            flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
          );
          expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
          const branchRequest = apiMock.requests.find((r) => r.method === "listAllBranches");
          expect(branchRequest?.input).toMatchObject({ ref: PARENT_REF });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "resolves a branch name passed via --project-ref using the same linked-parent lookup",
      () => {
        const { layer, workdir } = setup({ branches: { ok: [LINK_BRANCH] } });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          yield* link(flags({ projectRef: Option.some("feature-branch") }));
          expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("resolves a branch by its UUID", () => {
      const { layer, workdir } = setup({ branches: { ok: [LINK_BRANCH] } });
      return Effect.gen(function* () {
        yield* writeLinkedParentRef(workdir, PARENT_REF);
        yield* link(flags({ refOrBranch: Option.some(LINK_BRANCH.id), projectRef: Option.none() }));
        expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
      }).pipe(Effect.provide(layer));
    });

    it.effect("resolves a branch by an UPPERCASE-hex UUID spelling (PR #6168 review)", () => {
      const { layer, workdir } = setup({ branches: { ok: [LINK_BRANCH] } });
      return Effect.gen(function* () {
        yield* writeLinkedParentRef(workdir, PARENT_REF);
        yield* link(
          flags({
            refOrBranch: Option.some(LINK_BRANCH.id.toUpperCase()),
            projectRef: Option.none(),
          }),
        );
        expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "fails with LinkBranchNotReadyError and never falls through to link the parent, even with SUPABASE_PROJECT_ID set",
      () => {
        const { layer, workdir, apiMock } = setup({
          branches: { ok: [LINK_BRANCH_NOT_READY] },
          projectId: Option.some(PARENT_REF),
        });
        return Effect.gen(function* () {
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkBranchNotReadyError");
            expect(causeText).toContain(
              `Branch "feature-branch" has no project ref yet (status: CREATING_PROJECT)`,
            );
          }
          expect(yield* existsTemp(workdir, "project-ref")).toBe(false);
          expect(apiMock.requests).toEqual([
            { method: "listAllBranches", input: { ref: PARENT_REF } },
          ]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("a failed branch lookup leaves an existing project-ref file untouched", () => {
      const { layer, workdir } = setup({ branches: { ok: [LINK_BRANCH] } });
      // The project-ref file doubles as the existing link and the parent candidate here.
      return Effect.gen(function* () {
        yield* writeLinkedParentRef(workdir, PARENT_REF);
        const exit = yield* Effect.exit(
          link(flags({ refOrBranch: Option.some("does-not-exist"), projectRef: Option.none() })),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* readTemp(workdir, "project-ref")).toBe(PARENT_REF);
      }).pipe(Effect.provide(layer));
    });
  });

  describe("branch-name resolution: message variants", () => {
    it.effect("caps the available-branches list at 20 names with a remainder count", () => {
      const { layer, workdir } = setup({ branches: { ok: manyBranches(25) } });
      return Effect.gen(function* () {
        yield* writeLinkedParentRef(workdir, PARENT_REF);
        const exit = yield* Effect.exit(
          link(flags({ refOrBranch: Option.some("does-not-exist"), projectRef: Option.none() })),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("LinkBranchNotFoundError");
          expect(causeText).toContain("branch-00");
          expect(causeText).toContain("branch-19");
          expect(causeText).not.toContain("branch-20");
          expect(causeText).toContain("… (5 more — run supabase branches list)");
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect('suggests a case-insensitive near-miss ("Did you mean")', () => {
      const { layer, workdir } = setup({
        branches: { ok: [LINK_BRANCH, LINK_BRANCH_STAGING] },
      });
      return Effect.gen(function* () {
        yield* writeLinkedParentRef(workdir, PARENT_REF);
        const exit = yield* Effect.exit(
          link(flags({ refOrBranch: Option.some("Staging"), projectRef: Option.none() })),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain(`Did you mean "staging"?`);
          expect(causeText).not.toContain("If you meant a project ref");
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "includes a ref-typo hint for an all-lowercase value not found in an empty branch list",
      () => {
        const { layer, workdir } = setup({ branches: { ok: [] } });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("missingbranch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkBranchNotFoundError");
            expect(causeText).toContain(
              `Branch "missingbranch" not found: project ${PARENT_REF} has no branches.`,
            );
            expect(causeText).toContain(
              `If you meant a project ref: refs are exactly 20 lowercase letters ("missingbranch" has 13).`,
            );
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("omits the ref-typo hint when the value is not purely lowercase letters", () => {
      const { layer, workdir } = setup({ branches: { ok: [LINK_BRANCH] } });
      return Effect.gen(function* () {
        yield* writeLinkedParentRef(workdir, PARENT_REF);
        const exit = yield* Effect.exit(
          link(flags({ refOrBranch: Option.some("my-branch"), projectRef: Option.none() })),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("LinkBranchNotFoundError");
          expect(causeText).toContain(`Branch "my-branch" not found for project ${PARENT_REF}.`);
          expect(causeText).not.toContain("If you meant a project ref");
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("lists sorted available branch names when the branch is not found", () => {
      const { layer, workdir, telemetry, linkedCache } = setup({
        branches: { ok: [LINK_BRANCH_ZETA, LINK_BRANCH_ALPHA] },
      });
      return Effect.gen(function* () {
        yield* writeLinkedParentRef(workdir, PARENT_REF);
        const exit = yield* Effect.exit(
          link(flags({ refOrBranch: Option.some("missing-branch"), projectRef: Option.none() })),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("LinkBranchNotFoundError");
          expect(causeText).toContain(
            `Branch "missing-branch" not found for project ${PARENT_REF}. Available branches: alpha, zeta`,
          );
        }
        expect(telemetry.flushed).toBe(true);
        expect(linkedCache.cached).toBe(false);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "surfaces a dedicated message when listing branches 404s (parent may itself be a branch)",
      () => {
        const { layer, workdir } = setup({ branches: { fail: statusCodeFailure(404) } });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkBranchListStatusError");
            expect(causeText).toContain(
              `Cannot list branches for project ${PARENT_REF} (HTTP 404)`,
            );
            expect(causeText).toContain(
              `If ${PARENT_REF} is itself a preview branch, link its parent project first: supabase link --project-ref`,
            );
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "fails with LinkBranchListStatusError when listing branches returns a non-200, non-404 status",
      () => {
        const { layer, workdir } = setup({ branches: { fail: statusCodeFailure(500) } });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkBranchListStatusError");
            expect(causeText).toContain("unexpected list branches status 500");
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "fails with LinkBranchListNetworkError when listing branches fails at the transport layer",
      () => {
        const { layer, workdir } = setup({ branches: { fail: transportFailureForMock() } });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkBranchListNetworkError");
            expect(causeText).toContain("failed to list branches:");
          }
        }).pipe(Effect.provide(layer));
      },
    );
  });

  describe("branch-name resolution: output contract", () => {
    it.effect(
      "text mode: shows the Resolving branch... spinner, writes the resolved line to stderr, and keeps stdout to the Finished line",
      () => {
        const { layer, out, workdir } = setup({ branches: { ok: [LINK_BRANCH] } });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          yield* link(
            flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
          );
          expect(out.progressEvents).toContainEqual({
            type: "start",
            message: "Resolving branch...",
          });
          expect(out.stderrText).toBe(
            `Resolved branch "feature-branch" of project ${PARENT_REF} to project ref ${BRANCH_PROJECT_REF}.\n` +
              unverifiedTargetBanner(BRANCH_PROJECT_REF),
          );
          expect(out.stdoutText).toBe("Finished supabase link.\n");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "json mode: emits branch + parent_project_ref in the success payload with zero progress events",
      () => {
        const { layer, out, workdir } = setup({
          format: "json",
          branches: { ok: [LINK_BRANCH] },
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          yield* link(
            flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
          );
          expect(yield* readTemp(workdir, "project-ref")).toBe(BRANCH_PROJECT_REF);
          expect(JSON.parse(out.stdoutText)).toMatchObject({
            project_ref: BRANCH_PROJECT_REF,
            branch: "feature-branch",
            parent_project_ref: PARENT_REF,
          });
          expect(out.progressEvents).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "json mode: a branch-list failure produces zero progress events (spinner suppressed)",
      () => {
        const { layer, out, workdir } = setup({
          format: "json",
          branches: { fail: statusCodeFailure(500) },
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          const exit = yield* Effect.exit(
            link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() })),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const causeText = Cause.pretty(exit.cause);
            expect(causeText).toContain("LinkBranchListStatusError");
          }
          expect(out.progressEvents).toEqual([]);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("stream-json mode: delivers the branch result before caching the branch ref", () => {
      const { layer, out, atCache, workdir } = setup({
        format: "stream-json",
        branches: { ok: [LINK_BRANCH] },
        project: { fail: statusCodeFailure(404) },
      });
      return Effect.gen(function* () {
        yield* writeLinkedParentRef(workdir, PARENT_REF);
        yield* link(
          flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
        );
        expect(out.events.find((e) => e.type === "result")?.data).toMatchObject({
          project_ref: BRANCH_PROJECT_REF,
          branch: "feature-branch",
          parent_project_ref: PARENT_REF,
        });
        expect(atCache).toEqual([
          { ref: BRANCH_PROJECT_REF, stdout: out.stdoutText, result: true, failures: 0 },
        ]);
      }).pipe(Effect.provide(layer));
    });
  });

  describe("branch-name resolution: telemetry", () => {
    it.effect(
      "fires cli_project_linked with linked_via/parent_project_ref and a project group, no groupIdentify, and never the branch name",
      () => {
        const analytics = mockContextualAnalytics();
        const { layer, workdir } = setup({
          branches: { ok: [LINK_BRANCH] },
          analytics,
          // A branch's own project ref always 404s on `getProject`, routing telemetry into
          // the branch-resolution arm instead of the plain project arm.
          project: { fail: statusCodeFailure(404) },
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          yield* link(
            flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }),
          );
          const capture = analytics.captured.find((c) => c.event === "cli_project_linked");
          const properties = capture?.properties;
          expect(properties).toMatchObject({
            linked_via: "branch",
            parent_project_ref: PARENT_REF,
          });
          expect(properties?.["groups"]).toEqual({ project: BRANCH_PROJECT_REF });
          expect(analytics.groupIdentified).toHaveLength(0);
          expect(yield* jsonText(analytics.captured)).not.toContain("feature-branch");
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect(
      "default-branch link (getProject(parent) returns 200): the normal 200 arm ALSO carries linked_via/parent_project_ref, plus its usual org/project groupIdentify richness (PR #6168 review)",
      () => {
        const analytics = mockContextualAnalytics();
        const { layer, workdir } = setup({
          branches: { ok: [LINK_BRANCH_DEFAULT] },
          analytics,
          // No `project` override — `HEALTHY_PROJECT.ref === PARENT_REF`, so
          // `getProject(PARENT_REF)` returns 200 here, unlike the 404 test above.
        });
        return Effect.gen(function* () {
          yield* writeLinkedParentRef(workdir, PARENT_REF);
          yield* link(flags({ refOrBranch: Option.some("main"), projectRef: Option.none() }));
          const captures = analytics.captured.filter((c) => c.event === "cli_project_linked");
          expect(captures).toHaveLength(1);
          const properties = captures[0]?.properties;
          expect(properties).toMatchObject({
            linked_via: "branch",
            parent_project_ref: PARENT_REF,
          });
          expect(properties?.["groups"]).toEqual({ organization: "org_123", project: PARENT_REF });
          expect(analytics.groupIdentified).toEqual([
            {
              groupType: "organization",
              groupKey: "org_123",
              properties: { organization_slug: "acme" },
            },
            {
              groupType: "project",
              groupKey: PARENT_REF,
              properties: { organization_slug: "acme" },
            },
          ]);
          expect(yield* jsonText(analytics.captured)).not.toContain('"main"');
        }).pipe(Effect.provide(layer));
      },
    );
  });
});

// Records the Management API requests `link` makes, which the service-level mock above cannot.
describe("link permissions", () => {
  const API = "https://api.supabase.com";

  function setupRecording(
    opts: {
      readonly selectResponses?: ReadonlyArray<string>;
      /* A project-scoped token without API Key Secrets read: `reveal=true` is refused. */
      readonly revealRefused?: boolean;
      readonly paused?: boolean;
    } = {},
  ) {
    const out = mockOutput({ format: "text", promptSelectResponses: opts.selectResponses });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        Effect.sync(() => {
          const { pathname } = new URL(request.url);
          if (request.method !== "GET") {
            return jsonResponse(request, 404, { message: "unexpected request" });
          }
          if (pathname === "/v1/projects") {
            return jsonResponse(request, 200, [HEALTHY_PROJECT]);
          }
          if (pathname === `/v1/organizations/${HEALTHY_PROJECT.organization_slug}`) {
            return jsonResponse(request, 200, FREE_ORG);
          }
          const match = /^\/v1\/projects\/([a-z]{20})(\/.*)?$/.exec(pathname);
          if (match === null) {
            // Tenant service probes: unreachable, which the link tolerates.
            return jsonResponse(request, 404, {});
          }
          const [, ref, rest = ""] = match;
          if (rest === "") {
            return ref === BRANCH_PROJECT_REF
              ? jsonResponse(request, 404, { message: "not found" })
              : jsonResponse(request, 200, {
                  ...HEALTHY_PROJECT,
                  id: ref,
                  ref,
                  ...(opts.paused === true ? { status: "INACTIVE" } : {}),
                });
          }
          if (rest === "/branches") return jsonResponse(request, 200, [LINK_BRANCH]);
          if (rest === "/api-keys") {
            return opts.revealRefused === true
              ? jsonResponse(request, 403, {
                  message:
                    "Your account does not have the necessary privileges to access this endpoint.",
                })
              : jsonResponse(request, 200, SERVICE_KEYS);
          }
          if (rest === "/config/storage") {
            return jsonResponse(request, 200, {
              migrationVersion: "2026-01-01-000000",
            });
          }
          if (rest === "/config/database/pooler") {
            return jsonResponse(request, 200, POOLER_PRIMARY);
          }
          return jsonResponse(request, 404, { message: "unexpected request" });
        }),
    });
    const layer = Layer.merge(
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({
          workdir: tempRoot.current,
          projectId: Option.none(),
        }),
        tty: mockTty({ stdinIsTty: true }),
      }),
      cliConfigValuesTestLayer,
    );
    return { layer, api, out, workdir: tempRoot.current };
  }

  const managementCalls = (api: { requests: ReadonlyArray<{ method: string; url: string }> }) =>
    api.requests
      .map(({ method, url }) => ({ method, url: new URL(url) }))
      .filter(({ url }) => url.origin === API)
      .map(({ method, url }) => `${method} ${url.pathname}${url.search}`);

  it.effect("links by --project-ref, reading the project, its keys, storage and the pooler", () => {
    const { layer, api, workdir } = setupRecording();
    return Effect.gen(function* () {
      yield* link(flags());

      expect(managementCalls(api)).toEqual([
        `GET /v1/projects/${VALID_REF}`,
        `GET /v1/projects/${VALID_REF}/api-keys`,
        `GET /v1/projects/${VALID_REF}/config/storage`,
        `GET /v1/projects/${VALID_REF}/config/database/pooler`,
      ]);
      expect(api.requests.find(({ url }) => url.endsWith("/api-keys"))?.urlParams).toContain(
        "reveal=true",
      );
      expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
      assertPermissionDrift({
        command: "link",
        activeFlags: { "project-ref": VALID_REF, "skip-pooler": false },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the organization when the project is paused", () => {
    const { layer, api } = setupRecording({ paused: true });
    return Effect.gen(function* () {
      yield* Effect.flip(link(flags()));

      expect(managementCalls(api)).toEqual([
        `GET /v1/projects/${VALID_REF}`,
        `GET /v1/organizations/${HEALTHY_PROJECT.organization_slug}`,
      ]);
      assertPermissionDrift({
        command: "link",
        activeFlags: { "project-ref": VALID_REF, "skip-pooler": false },
        requests: api.requests,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("links with a token that cannot read secret keys, skipping the version checks", () => {
    const { layer, api, out, workdir } = setupRecording({ revealRefused: true });
    return Effect.gen(function* () {
      yield* link(flags());

      expect(api.requests.map(({ method, urlWithParams }) => `${method} ${urlWithParams}`)).toEqual(
        [
          `GET ${API}/v1/projects/${VALID_REF}`,
          `GET ${API}/v1/projects/${VALID_REF}/api-keys?reveal=true`,
          `GET ${API}/v1/projects/${VALID_REF}/config/storage`,
          `GET ${API}/v1/projects/${VALID_REF}/config/database/pooler`,
        ],
      );
      expect(out.stderrText).toContain("API Key Secrets: read");
      expect(yield* readTemp(workdir, "project-ref")).toBe(VALID_REF);
      assertPermissionDrift({
        command: "link",
        activeFlags: { "project-ref": VALID_REF, "skip-pooler": false },
        requests: api.requests,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists the projects for the picker when no ref is given on a TTY", () => {
    const { layer, api } = setupRecording({ selectResponses: [VALID_REF] });
    return Effect.gen(function* () {
      yield* link(flags({ projectRef: Option.none() }));

      expect(managementCalls(api)).toEqual([
        "GET /v1/projects",
        `GET /v1/projects/${VALID_REF}`,
        `GET /v1/projects/${VALID_REF}/api-keys`,
        `GET /v1/projects/${VALID_REF}/config/storage`,
        `GET /v1/projects/${VALID_REF}/config/database/pooler`,
      ]);
      assertPermissionDrift({
        command: "link",
        activeFlags: { "skip-pooler": false },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("resolves a branch name through the linked parent's branch list", () => {
    const { layer, api, workdir } = setupRecording();
    return Effect.gen(function* () {
      yield* writeLinkedParentRef(workdir, PARENT_REF);

      yield* link(flags({ refOrBranch: Option.some("feature-branch"), projectRef: Option.none() }));

      expect(managementCalls(api)).toEqual([
        `GET /v1/projects/${PARENT_REF}/branches`,
        `GET /v1/projects/${BRANCH_PROJECT_REF}`,
        `GET /v1/projects/${BRANCH_PROJECT_REF}/api-keys`,
        `GET /v1/projects/${BRANCH_PROJECT_REF}/config/storage`,
        `GET /v1/projects/${BRANCH_PROJECT_REF}/config/database/pooler`,
      ]);
      assertPermissionDrift({
        command: "link",
        activeFlags: { "skip-pooler": false },
        requests: api.requests,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "verifies a cached parent against its branch list when linking a raw branch ref",
    () => {
      const { layer, api, workdir } = setupRecording();
      return Effect.gen(function* () {
        yield* writeLinkedProjectCacheFile(workdir, linkedProjectCacheJson(PARENT_REF));

        yield* link(flags({ projectRef: Option.some(BRANCH_PROJECT_REF) }));

        expect(managementCalls(api)).toEqual([
          `GET /v1/projects/${BRANCH_PROJECT_REF}`,
          `GET /v1/projects/${BRANCH_PROJECT_REF}/api-keys`,
          `GET /v1/projects/${BRANCH_PROJECT_REF}/config/storage`,
          `GET /v1/projects/${BRANCH_PROJECT_REF}/config/database/pooler`,
          `GET /v1/projects/${PARENT_REF}/branches`,
        ]);
        assertPermissionDrift({
          command: "link",
          activeFlags: { "project-ref": BRANCH_PROJECT_REF, "skip-pooler": false },
          requests: api.requests,
        });
      }).pipe(Effect.provide(layer));
    },
  );
});
