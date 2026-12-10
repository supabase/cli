import { BunCrypto, BunServices } from "@effect/platform-bun";
import {
  ConfigProvider,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Redacted,
  Stream,
} from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type {
  DatabaseInstance,
  Observation,
  ServiceCreation,
  ServiceInstance,
  Stack,
  StackCredentials,
} from "@supabase/stack/effect";

import { CommandProject } from "../../src/command-internal/command-project.service.ts";
import { LinkedProjectCache } from "../../src/telemetry/linked-project-cache.service.ts";
import { CliArgs } from "../../src/shared/cli/cli-args.service.ts";
import { commandRuntimeLayer } from "../../src/shared/runtime/command-runtime.layer.ts";
import { CommandPlatformApi } from "../../src/auth/command-platform-api.service.ts";
import { CommandPlatformApiFactory } from "../../src/auth/command-platform-api-factory.service.ts";
import { ProjectRefNotLinkedError } from "../../src/config/project-ref.errors.ts";
import { unusedGateway } from "./unused-stack.ts";
import { ProjectRefResolver } from "../../src/config/project-ref.service.ts";
import { generateLocalJwt } from "../../src/command-internal/local-jwt.ts";
import { OutputFlag, YesFlag } from "../../src/command-internal/global-flags.ts";
import { TargetPolicy } from "../../src/command-internal/target/target-policy.ts";
import { commandTargetLayer } from "../../src/shared/output/command-target.layer.ts";
import { StackApi } from "../../src/command-internal/stack-api.ts";
import { stackBackendLayer } from "../../src/command-internal/stack-backend.ts";
import type { OutputFormat } from "../../src/shared/output/types.ts";
import { cliConfigValuesTestLayer } from "./config-values-layer.ts";
import { mockOutput, mockRuntimeInfo, mockStdin, mockTty } from "./mocks.ts";
import { unusedStackServices } from "./unused-stack.ts";
import {
  VALID_REF,
  jsonResponse,
  transportFailure,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApi,
  mockCommandPlatformApiService,
  mockTelemetryStateTracked,
} from "./command-mocks.ts";
import { projectResponse, realLinkedProjectCache } from "./permission-real-layers.ts";
import { selection } from "./pins.ts";

interface StorageRoute {
  readonly method: string;
  readonly match: string;
  readonly status?: number;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly transport?: boolean;
  readonly transportDescription?: string;
  readonly when?: (reqBody: unknown) => boolean;
  readonly persist?: boolean;
}

interface RecordedStorageRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | undefined>;
  readonly body: unknown;
  /** The CA the request's `FetchHttpClient.RequestInit` trusts, when it sets one. */
  readonly ca: unknown;
}

export interface SetupStorageOptions {
  readonly toml?: string;
  readonly routes?: ReadonlyArray<StorageRoute>;
  readonly files?: Readonly<Record<string, string>>;
  readonly format?: OutputFormat;
  readonly local?: boolean;
  readonly yes?: boolean;
  readonly confirm?: ReadonlyArray<boolean>;
  readonly promptConfirmFail?: boolean;
  readonly stdinIsTty?: boolean;
  readonly pipedAnswers?: ReadonlyArray<string>;
  readonly cliArgs?: ReadonlyArray<string>;
  readonly commandPath?: ReadonlyArray<string>;
  readonly projectRef?: string;
  readonly apiKeys?: ReadonlyArray<{
    name: string;
    api_key?: string | null;
    type?: string | null;
    secret_jwt_template?: Record<string, unknown> | null;
  }>;
  /** The linked project's branches, answering a `--remote=<branch>` lookup. */
  readonly branches?: ReadonlyArray<Record<string, unknown>>;
  readonly linkedFails?: boolean;
  readonly explicitWorkdir?: boolean;
  readonly stackBackend?: boolean;
  readonly stackApi?: SetupStorageStackApiOptions;
  /** Records the Management API requests through the real factory and runs the real linked-project cache. */
  readonly recordManagementApi?: boolean;
}

export interface SetupStorageStackApiOptions {
  readonly present?: boolean;
  readonly found?: boolean;
  readonly lifecycle?: "running" | "starting" | "stopping" | "stopped";
  readonly storageEndpoint?: boolean;
  readonly storageWakeEnabled?: boolean;
  readonly storageState?:
    | "dormant"
    | "starting"
    | "ready"
    | "stopping"
    | "stopped"
    | "failed"
    | "disabled";
  readonly storageError?: string;
  /** The certificate the stack saved at its last start with `api.tls`; its API serves HTTPS. */
  readonly apiTlsCert?: string;
}

/** Direct handler tests omit the executor, so complete the registered project's cache here. */
export const withStorageProjectCompletion =
  <F, A, E, R>(handler: (flags: F) => Effect.Effect<A, E, R>) =>
  (flags: F) =>
    Effect.gen(function* () {
      const cache = yield* LinkedProjectCache;
      let project: string | undefined;
      return yield* handler(flags).pipe(
        Effect.provideService(CommandProject, {
          register: (ref) =>
            Effect.sync(() => {
              project = ref;
            }),
        }),
        Effect.ensuring(
          Effect.suspend(() => (project === undefined ? Effect.void : cache.cache(project))),
        ),
      );
    });

const STORAGE_STACK_ID = "e".repeat(64);
export const STORAGE_TEST_JWT_SECRET = "storage-test-jwt-secret-with-at-least-32-chars";
const stackCredentials = {
  jwtSecret: STORAGE_TEST_JWT_SECRET,
  postgresRootKey: "a".repeat(64),
  databasePassword: "postgres",
  publishableKey: "sb_publishable_storage_test",
  secretKey: "sb_secret_storage_test",
  anonKey: generateLocalJwt(STORAGE_TEST_JWT_SECRET, "anon"),
  serviceRoleKey: generateLocalJwt(STORAGE_TEST_JWT_SECRET, "service_role"),
  jwks: JSON.stringify({
    keys: [{ kty: "oct", k: Buffer.from(STORAGE_TEST_JWT_SECRET).toString("base64url") }],
  }),
  gotrueJwtKeys: "[]",
  remoteJwks: "[]",
  anonKeyIsOverride: false,
  serviceRoleKeyIsOverride: false,
} satisfies StackCredentials;
const databaseCreation: Extract<ServiceCreation, { service: "database" }> = {
  service: "database",
  pin: selection.database,
  config: {
    databasePassword: Redacted.make("postgres"),
    jwtSecret: Redacted.make(STORAGE_TEST_JWT_SECRET),
    jwtExpiry: 3600,
  },
  endpoints: { sql: { port: 54329 } },
};
const storageCreation: Extract<ServiceCreation, { service: "storage" }> = {
  service: "storage",
  pin: selection.storage,
  config: {
    jwtSecret: STORAGE_TEST_JWT_SECRET,
    serviceRoleKey: stackCredentials.serviceRoleKey,
    filePath: "/tmp/storage",
  },
  endpoints: { http: { port: 59999 } },
};

const observation = (
  id: string,
  config: ServiceCreation,
  lifecycle: "running" | "starting" | "stopping" | "stopped",
  health: "starting" | "healthy" | "unhealthy" | undefined,
  wakeEnabled: boolean,
  endpoint?: {
    readonly name: string;
    readonly protocol: "tcp" | "http";
    readonly host: string;
    readonly port: number;
    readonly scheme?: "https";
  },
  error?: string,
): Observation => ({
  id,
  config,
  endpoints: endpoint === undefined ? [] : [endpoint],
  lifecycle,
  health,
  error:
    error === undefined ? undefined : { _tag: "ServiceError", operation: "status", message: error },
  exit: undefined,
  currentOperation: undefined,
  wakeEnabled,
});

const instance = <K extends ServiceCreation["service"]>(
  id: string,
  creation: Extract<ServiceCreation, { service: K }>,
  status: Effect.Effect<Observation, never>,
): ServiceInstance<K> => ({
  id,
  service: creation.service,
  start: Effect.void,
  ready: Effect.void,
  stop: Effect.void,
  restart: () => Effect.void,
  destroy: Effect.void,
  prepare: Effect.void,
  status,
  followStatus: Stream.empty,
  readLogs: () => Stream.empty,
  credentials: () => Effect.succeed({}),
});

export function buildStorageStackApi(
  workdir: string,
  opts: SetupStorageStackApiOptions | undefined,
) {
  const options = opts ?? {};
  const storageState = options.storageState ?? "dormant";
  const lifecycle = options.lifecycle ?? "running";
  const storageEnabled = storageState !== "disabled";
  const storageLifecycle =
    storageState === "disabled"
      ? "stopped"
      : storageState === "dormant"
        ? "stopped"
        : storageState === "ready" || storageState === "failed"
          ? "running"
          : storageState;
  const storageHealth =
    storageState === "ready" || storageState === "dormant"
      ? "healthy"
      : storageState === "failed"
        ? "unhealthy"
        : storageState === "starting"
          ? "starting"
          : undefined;
  const storageWakeEnabled =
    options.storageWakeEnabled ?? (storageState === "dormant" || storageState === "stopping");
  const dbObservation = observation(
    "database-id",
    databaseCreation,
    lifecycle,
    lifecycle === "running" ? "healthy" : undefined,
    false,
    { name: "sql", protocol: "tcp", host: "127.0.0.1", port: 54329 },
    undefined,
  );
  const storageObservation = observation(
    "storage-id",
    storageCreation,
    storageLifecycle,
    storageHealth,
    storageWakeEnabled,
    options.storageEndpoint === false
      ? undefined
      : {
          name: "http",
          protocol: "http",
          host: "127.0.0.1",
          port: 59999,
          ...(options.apiTlsCert === undefined ? {} : { scheme: "https" as const }),
        },
    options.storageError,
  );
  const database = {
    ...instance("database-id", databaseCreation, Effect.succeed(dbObservation)),
    saveSnapshot: () => Effect.die("unused"),
    restoreSnapshot: () => Effect.die("unused"),
    resetData: Effect.die("unused"),
  } satisfies DatabaseInstance;
  const storage = instance("storage-id", storageCreation, Effect.succeed(storageObservation));
  const members = storageEnabled
    ? [
        { id: database.id, activation: "eager" as const },
        { id: storage.id, activation: "lazy" as const },
      ]
    : [{ id: database.id, activation: "eager" as const }];
  const stack: Stack = {
    id: STORAGE_STACK_ID,
    services: {
      create: () => Effect.die("unused"),
      get: (id: string) =>
        id === database.id ? Effect.succeed(database) : Effect.succeed(storage),
      list: Effect.succeed(storageEnabled ? [database, storage] : [database]),
    },
    apiTls: {
      get: Effect.succeed(
        options.apiTlsCert === undefined ? undefined : { cert: options.apiTlsCert },
      ),
    },
    credentials: { get: Effect.succeed(stackCredentials) },
    composition: {
      plan: () => Effect.succeed([]),
      supabase: () => Effect.die("unused"),
      configure: () => Effect.die("unused"),
      describe: Effect.succeed({ members, dependencies: [] }),
      start: Effect.die("unused"),
      stop: Effect.die("unused"),
      restart: Effect.die("unused"),
    },
    startupEndpointChanges: Effect.die("unused"),
    stop: Effect.die("unused"),
    destroy: Effect.die("unused"),
    gateway: unusedGateway,
    commands: { run: () => Effect.die("unused") },
  };
  const definition = {
    id: STORAGE_STACK_ID,
    identity: { projectRoot: workdir, branchContext: "main", stackName: "default" },
    runtime: "native" as const,
    instances: [
      { id: database.id, creation: databaseCreation },
      ...(storageEnabled ? [{ id: storage.id, creation: storageCreation }] : []),
    ],
    composition: { members, dependencies: [] },
    lifetime: "detached" as const,
  };
  const findStackCalls: Array<{ readonly projectRoot: string }> = [];
  const layer =
    options.present === false
      ? Layer.succeed(StackApi, {
          create: () => Effect.die("Service not found: supabase/stack/StackApi"),
          open: () => Effect.die("Service not found: supabase/stack/StackApi"),
          discover: () => Effect.die("Service not found: supabase/stack/StackApi"),
          find: () => Effect.die("Service not found: supabase/stack/StackApi"),
          findDeleted: () => Effect.die("Service not found: supabase/stack/StackApi"),
        })
      : Layer.succeed(StackApi, {
          create: () => Effect.die("unused"),
          discover: () => Effect.die("unused"),
          find: () =>
            Effect.succeed(
              options.found === false
                ? Option.none()
                : Option.some({ definition, host: undefined }),
            ),
          findDeleted: () => Effect.die("unused"),
          open: () => {
            findStackCalls.push({ projectRoot: workdir });
            return Effect.succeed(stack);
          },
        });
  return { layer, stackCalls: { findStack: findStackCalls } };
}

/** A recording `HttpClient` that answers Storage requests from `routes`, first match first. */
function recordingStorageHttp(routes: ReadonlyArray<StorageRoute>) {
  const requests: Array<RecordedStorageRequest> = [];
  const consumed = new Set<number>();

  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, _url, _signal, fiber) => {
      const init = Context.getOption(fiber.context, FetchHttpClient.RequestInit).pipe(
        Option.getOrUndefined,
      );
      const tls = Predicate.hasProperty(init, "tls") ? init.tls : undefined;
      let body: unknown;
      if (request.body._tag === "Uint8Array") {
        try {
          body = JSON.parse(new TextDecoder().decode(request.body.body));
        } catch {
          body = undefined;
        }
      }
      requests.push({
        method: request.method,
        url: request.url,
        headers: { ...request.headers },
        body,
        ca: Predicate.hasProperty(tls, "ca") ? tls.ca : undefined,
      });
      let index = -1;
      for (let i = 0; i < routes.length; i++) {
        const r = routes[i];
        if (r === undefined) continue;
        if (consumed.has(i)) continue;
        if (r.method !== request.method) continue;
        if (!request.url.includes(r.match)) continue;
        if (r.when !== undefined && !r.when(body)) continue;
        index = i;
        break;
      }
      if (index === -1) {
        return Effect.succeed(jsonResponse(request, 404, { message: "no mock route" }));
      }
      const route = routes[index]!;
      if (route.persist !== true) consumed.add(index);
      if (route.transport === true) {
        return Effect.fail(transportFailure(request, route.transportDescription));
      }
      if (route.rawBody !== undefined) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(route.rawBody, { status: route.status ?? 200 }),
          ),
        );
      }
      return Effect.succeed(jsonResponse(request, route.status ?? 200, route.body ?? {}));
    }),
  );

  return { layer, requests };
}

/** Storage requests that change state; the object and vector list endpoints are POST reads. */
const isStorageWrite = (request: { readonly method: string; readonly url: string }) =>
  request.method !== "GET" &&
  !request.url.includes("/storage/v1/object/list/") &&
  !request.url.includes("/storage/v1/vector/ListVectorBuckets");

const STORAGE_TEST_API_KEYS = [
  {
    name: "service_role",
    api_key: "test-service-role-key",
    type: "secret",
    secret_jwt_template: { role: "service_role" },
  },
];

const STORAGE_TEST_BRANCH_REF = "branchprojectrefabcd";

/** A linked-project branch row for the `branches` option. */
export const storageTestBranch = (name: string): Record<string, unknown> => ({
  id: "11111111-2222-4333-8444-555555555555",
  name,
  project_ref: STORAGE_TEST_BRANCH_REF,
  parent_project_ref: VALID_REF,
  is_default: false,
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: true,
});

/** `describeHostedConsent` api option answering the api-keys lookup a hosted Storage run makes. */
export const storageConsentApi = {
  byMethod: { GET: { status: 200, body: STORAGE_TEST_API_KEYS } },
} as const;

/** The Storage services a handler needs under `describeHostedConsent`, plus its write count. */
export function storageConsentServices(workdir: string, routes: ReadonlyArray<StorageRoute>) {
  const http = recordingStorageHttp(routes);
  const layer = Layer.mergeAll(
    http.layer,
    cliConfigValuesTestLayer,
    unusedStackServices,
    buildStorageStackApi(workdir, undefined).layer,
  );
  return { layer, writes: () => http.requests.filter(isStorageWrite).length };
}

/**
 * Builds the layer and recorded state for a `storage` command integration test:
 * a recording `HttpClient` for the Storage gateway, an on-disk `config.toml`,
 * project-ref resolution, tracked telemetry/linked-project cache, and a lazy
 * Management API factory for api-keys.
 */
export function setupStorage(workdir: string, opts: SetupStorageOptions) {
  /* The fixture files are written once per setup, on first use: later acquisitions of the
     returned layers never rewrite what a test changed since. */
  const writeWorkdirFiles = Effect.runSync(
    Effect.cached(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        if (opts.toml !== undefined) {
          yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
          yield* fs.writeFileString(path.join(workdir, "supabase", "config.toml"), opts.toml);
        }
        for (const [rel, content] of Object.entries(opts.files ?? {})) {
          const abs = path.join(workdir, rel);
          yield* fs.makeDirectory(path.dirname(abs), { recursive: true });
          yield* fs.writeFileString(abs, content);
        }
      }),
    ),
  );
  const workdirFiles = Layer.effectDiscard(writeWorkdirFiles).pipe(
    Layer.provide(BunServices.layer),
  );

  const out = mockOutput({
    format: opts.format ?? "text",
    promptConfirmResponses: opts.confirm,
    promptConfirmFail: opts.promptConfirmFail,
  });

  const { layer: httpLayer, requests } = recordingStorageHttp(opts.routes ?? []);

  const telemetry = mockTelemetryStateTracked();
  const linkedCache = mockLinkedProjectCacheTracked();

  const projectRefRef = opts.projectRef ?? VALID_REF;
  const notLinked = () =>
    new ProjectRefNotLinkedError({
      message: "Cannot find project ref. Have you run supabase link?",
    });
  const projectRefLayer = Layer.succeed(ProjectRefResolver, {
    resolve: () =>
      opts.linkedFails === true ? Effect.fail(notLinked()) : Effect.succeed(projectRefRef),
    resolveRef: (flagValue: Option.Option<string>) =>
      Option.isSome(flagValue) && flagValue.value.length > 0
        ? Effect.succeed({ ref: flagValue.value, source: "flag" as const, matchesLinkedRef: false })
        : opts.linkedFails === true
          ? Effect.fail(notLinked())
          : Effect.succeed({ ref: projectRefRef, source: "file" as const, matchesLinkedRef: true }),
    resolveForLink: () =>
      opts.linkedFails === true ? Effect.fail(notLinked()) : Effect.succeed(projectRefRef),
    resolveOptional: () => Effect.succeedSome(projectRefRef),
    // An explicit `--project-ref` flag takes precedence and short-circuits before
    // `linkedFails`, so a test can resolve a ref even for an "unlinked" workdir.
    promptProjectRef: () => Effect.succeed(projectRefRef),
  });

  const managementApi = mockCommandPlatformApiService({
    v1: {
      getProjectApiKeys: () => Effect.succeed(opts.apiKeys ?? STORAGE_TEST_API_KEYS),
      listAllBranches: () => Effect.succeed(opts.branches ?? []),
    },
  });

  const recorded =
    opts.recordManagementApi === true
      ? mockCommandPlatformApi({
          handler: (request) =>
            Effect.succeed(
              request.method === "GET" && request.url.endsWith(`/v1/projects/${projectRefRef}`)
                ? jsonResponse(request, 200, projectResponse(projectRefRef))
                : request.method === "GET" &&
                    request.url.endsWith(`/v1/projects/${projectRefRef}/api-keys`)
                  ? jsonResponse(request, 200, opts.apiKeys ?? STORAGE_TEST_API_KEYS)
                  : jsonResponse(request, 404, { message: "no mock route" }),
            ),
        })
      : undefined;

  const stackApi = buildStorageStackApi(workdir, opts.stackApi);
  const cliSettings = mockCommandSettings({
    workdir,
    explicitWorkdir: opts.explicitWorkdir ?? false,
  });

  const layer = Layer.mergeAll(
    out.layer,
    commandTargetLayer.pipe(Layer.provide(out.layer)),
    Layer.succeed(TargetPolicy, { group: "selectable", consent: "no" }),
    Layer.succeed(OutputFlag, opts.format === "json" ? Option.some("json") : Option.none()),
    httpLayer,
    telemetry.layer,
    recorded === undefined
      ? linkedCache.layer
      : realLinkedProjectCache({ httpClient: recorded.httpClientLayer, cliSettings }),
    cliSettings,
    BunServices.layer,
    BunCrypto.layer,
    cliConfigValuesTestLayer,
    projectRefLayer,
    recorded === undefined
      ? Layer.succeed(CommandPlatformApiFactory, {
          make: CommandPlatformApi.pipe(Effect.provide(managementApi.layer)),
        })
      : recorded.factoryLayer,
    Layer.succeed(YesFlag, opts.yes ?? false),
    // `storage rm` confirms deletions via `promptYesNo`, answered by `confirm`;
    // other storage commands ignore it.
    mockTty({ stdinIsTty: opts.stdinIsTty ?? true, stdoutIsTty: false }),
    mockStdin(
      opts.stdinIsTty ?? true,
      opts.pipedAnswers ? `${opts.pipedAnswers.join("\n")}\n` : undefined,
    ),
    // `cp` resolves relative local paths against the original cwd; point it at
    // the temp workdir for tests.
    mockRuntimeInfo({ cwd: workdir }),
    // `resolveYes` scans the raw argv for an explicit `--yes=false`.
    Layer.succeed(CliArgs, { args: opts.cliArgs ?? [] }),
    opts.commandPath === undefined
      ? Layer.empty
      : commandRuntimeLayer(opts.commandPath).pipe(
          Layer.provide([BunServices.layer, BunCrypto.layer]),
        ),
    unusedStackServices,
    stackApi.layer,
    ...(opts.stackBackend === true ? [stackBackendLayer("stack")] : []),
    ...(recorded === undefined
      ? []
      : [
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord(process.env, { preserveEmptyStrings: true }),
          ),
        ]),
  ).pipe(Layer.provide(workdirFiles));

  return {
    layer,
    out,
    requests,
    telemetry,
    linkedCache,
    stackCalls: stackApi.stackCalls,
    managementRequests: recorded?.requests ?? [],
    managementCalls: managementApi.requests,
  };
}
