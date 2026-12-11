import { BunCrypto, BunServices } from "@effect/platform-bun";
import { makeApiClient } from "@supabase/api/effect";
import { Effect, FileSystem, Layer, Option, Path, Predicate, Redacted, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { CommandPlatformApiFactory } from "../../src/auth/command-platform-api-factory.service.ts";
import { CommandPlatformApi } from "../../src/auth/command-platform-api.service.ts";
import { CommandSettings } from "../../src/config/command-settings.service.ts";
import { projectRefLayer } from "../../src/config/project-ref.layer.ts";
import { commandTargetLayer } from "../../src/shared/output/command-target.layer.ts";
import { ProjectRefResolver } from "../../src/config/project-ref.service.ts";
import { CliArgs } from "../../src/shared/cli/cli-args.service.ts";
import { OutputFlag, YesFlag } from "../../src/command-internal/global-flags.ts";
import { TargetPolicy } from "../../src/command-internal/target/target-policy.ts";
import { randomLayer } from "../../src/shared/runtime/random.layer.ts";
import { ProjectRefNotLinkedError } from "../../src/config/project-ref.errors.ts";
import { mockLinkedProjectCacheLayer } from "./command-mocks.ts";
import { configValuesLayer } from "./config-values-layer.ts";
import { TelemetryState } from "../../src/telemetry/telemetry-state.service.ts";
import { mockOutput, mockProcessControl, mockRuntimeInfo, mockTty } from "./mocks.ts";
import { realLinkedProjectCache } from "./permission-real-layers.ts";

/**
 * Shared scaffolding for the `supabase compute` command integration tests.
 *
 * Every compute command reads a real `supabase/config.toml` and compute
 * directory, so these tests run against a per-test temp project instead of a
 * mocked filesystem; only the network is faked.
 */

export const COMPUTE_PROJECT_REF = "abcdefghijklmnopqrst";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  /**
   * Query parameters, which `url` does not carry — `HttpClientRequest` keeps them
   * separate, so a test asserting what a GET asked for must read this. The
   * analytics logs endpoint puts the whole SQL query here.
   */
  readonly urlParams: Readonly<Record<string, string>>;
  /** The request body decoded as UTF-8 — meaningful for the JSON requests. */
  readonly body: string;
  /** Byte length of the body, which is what matters for the binary upload. */
  readonly byteLength: number;
}

interface StubResponse {
  readonly headers?: Readonly<Record<string, string>>;
  readonly status: number;
  readonly body?: unknown;
  /** A pre-encoded body sent as is, for responses that are not JSON (multipart downloads). */
  readonly raw?: string;
}

/**
 * A request that never reaches a status code — the connection itself failed.
 * Distinct from a `StubResponse` with an error status, which is a server that
 * answered.
 */
interface StubTransportFailure {
  readonly transportError: string;
}

function isTransportFailure(
  stub: StubResponse | StubTransportFailure,
): stub is StubTransportFailure {
  return "transportError" in stub;
}

/** How a test answers one request; sequential entries reply to repeated calls. */
type RouteHandler =
  | StubResponse
  | StubTransportFailure
  | ReadonlyArray<StubResponse | StubTransportFailure>;

export interface ComputeHttpRoutes {
  /** Keyed `"<METHOD> <pathname>"`, e.g. `"GET /v2/projects/abc.../compute"`. */
  readonly [route: string]: RouteHandler;
}

function respond(
  request: HttpClientRequest.HttpClientRequest,
  stub: StubResponse,
  encodedBody: string,
): HttpClientResponse.HttpClientResponse {
  const hasBody = stub.body !== undefined;
  return HttpClientResponse.fromWeb(
    request,
    new Response(hasBody ? encodedBody : "", {
      status: stub.status,
      headers: { "content-type": hasBody ? "application/json" : "text/plain", ...stub.headers },
    }),
  );
}

const jsonCodec = Schema.fromJsonString(Schema.Unknown);

function isRouteSequence(
  handler: RouteHandler,
): handler is ReadonlyArray<StubResponse | StubTransportFailure> {
  return Array.isArray(handler);
}

/**
 * A single HTTP stub shared by the Management API client and the presigned
 * build-context upload, so a test can assert the whole request sequence — mint
 * the slot, PUT the bytes, deploy, poll — in the order it happened.
 */
function mockComputeHttp(routes: ComputeHttpRoutes) {
  const requests: Array<RecordedRequest> = [];
  const remaining = new Map<string, Array<StubResponse | StubTransportFailure>>(
    Object.entries(routes).map(([route, handler]) => [
      route,
      isRouteSequence(handler) ? [...handler] : [handler],
    ]),
  );

  const handle = (
    request: HttpClientRequest.HttpClientRequest,
  ): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError> =>
    Effect.suspend(() => {
      const bytes = Predicate.isTagged("Uint8Array")(request.body)
        ? request.body.body
        : new Uint8Array(0);
      const url = new URL(request.url);
      requests.push({
        method: request.method,
        url: request.url,
        // UrlParams is iterable over [key, value] pairs, not an array.
        urlParams: Object.fromEntries(
          Array.from(request.urlParams, ([key, value]) => [
            key,
            Redacted.isRedacted(value) ? Redacted.value(value) : value,
          ]),
        ),
        body: new TextDecoder().decode(bytes),
        byteLength: bytes.length,
      });

      const key = `${request.method} ${url.pathname}`;
      const queue = remaining.get(key);
      if (queue === undefined || queue.length === 0) {
        const stub = { status: 599, body: { error: `unstubbed route: ${key}` } };
        return Schema.encodeEffect(jsonCodec)(stub.body).pipe(
          Effect.map((encodedBody) => respond(request, stub, encodedBody)),
          Effect.mapError(
            (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause,
                  description: "Failed to encode mocked JSON response",
                }),
              }),
          ),
        );
      }
      // The last stub for a route keeps answering, so a poll loop does not have
      // to be stubbed a fixed number of times.
      const stub = queue.length === 1 ? queue[0]! : queue.shift()!;
      if (isTransportFailure(stub)) {
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: stub.transportError,
            }),
          }),
        );
      }
      if (stub.raw !== undefined) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(stub.raw, { status: stub.status, headers: stub.headers }),
          ),
        );
      }
      if (stub.body === undefined) {
        return Effect.succeed(respond(request, stub, ""));
      }
      return Schema.encodeEffect(jsonCodec)(stub.body).pipe(
        Effect.map((encodedBody) => respond(request, stub, encodedBody)),
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause,
                description: "Failed to encode mocked JSON response",
              }),
            }),
        ),
      );
    });

  const httpClientLayer = Layer.succeed(HttpClient.HttpClient, HttpClient.make(handle));

  const apiLayer = Layer.effect(
    CommandPlatformApi,
    // The commands' own retry schedules are under test; the client's backoff must not hide them.
    makeApiClient(
      {
        baseUrl: "https://api.supabase.com",
        accessToken: "test-token",
        userAgent: "supabase",
        headers: {
          "X-Supabase-Command": "compute",
          "X-Supabase-Command-Run-ID": "run-123",
        },
      },
      { retry: { maxRetries: 0 } },
    ),
  ).pipe(Layer.provide(httpClientLayer));

  return {
    layer: Layer.mergeAll(apiLayer, httpClientLayer),
    httpClientLayer,
    requests,
    get routeKeys(): Array<string> {
      return requests.map((request) => `${request.method} ${new URL(request.url).pathname}`);
    },
    /** The requests in the shape the permission drift helpers take. */
    get driftRequests() {
      return requests.map(({ method, url, urlParams }) => ({
        method,
        url,
        urlParams: new URLSearchParams(urlParams).toString(),
      }));
    },
  };
}

/** Compute resource JSON, as the Management API's JSON:API envelope wraps it. */
export function computeResource(options: {
  readonly name: string;
  readonly runtime?: string;
  readonly size?: string;
  readonly exposure?: string;
  readonly instances?: number;
  readonly buildState?: "building" | "active" | "failed";
  readonly stateReason?: string;
  readonly imageVersion?: string;
  readonly deleting?: boolean;
  readonly instanceCounts?: {
    declared: number;
    live: number;
    ready: number;
    stale: number;
  };
  readonly instancesError?: string;
}) {
  return {
    type: "project_compute_instance",
    id: options.name,
    attributes: {
      spec: {
        ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
        size: options.size ?? "2gb-1vcpu",
        exposure: options.exposure ?? "public",
        instances: options.instances ?? 1,
      },
      build_state: options.buildState ?? "active",
      secret_generation: "gen-1",
      ...(options.stateReason === undefined ? {} : { state_reason: options.stateReason }),
      ...(options.imageVersion === undefined ? {} : { image_version: options.imageVersion }),
      ...(options.deleting === undefined ? {} : { deleting: options.deleting }),
      ...(options.instanceCounts === undefined ? {} : { instances: options.instanceCounts }),
      ...(options.instancesError === undefined ? {} : { instances_error: options.instancesError }),
    },
  };
}

export const computeRoute = (suffix = "") => `/v2/projects/${COMPUTE_PROJECT_REF}/compute${suffix}`;

export const computeLogsRoute = () =>
  `/v1/projects/${COMPUTE_PROJECT_REF}/analytics/endpoints/logs`;

export function computeLogRow(options: {
  readonly id?: string;
  readonly tsMs?: number;
  readonly stream?: string;
  readonly message?: string;
  readonly compute?: string;
  readonly attributes?: Readonly<Record<string, string>>;
}) {
  const stream = options.stream ?? "worker_guest_logs";
  return {
    id: options.id ?? "row-1",
    ts_ms: options.tsMs ?? 1_788_187_532_576,
    stream,
    event_message: options.message ?? "compute shim: listening on :8080 (serving)",
    log_attributes: {
      subservice: stream,
      worker: options.compute ?? "api",
      project: COMPUTE_PROJECT_REF,
      ...options.attributes,
    },
  };
}

export function computeIngressLogRow(options: {
  readonly id?: string;
  readonly tsMs?: number;
  readonly compute?: string;
  readonly status?: string;
  readonly method?: string;
  readonly path?: string;
  readonly durationMs?: string;
}) {
  const method = options.method ?? "GET";
  const path = options.path ?? "/";
  return computeLogRow({
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.tsMs === undefined ? {} : { tsMs: options.tsMs }),
    ...(options.compute === undefined ? {} : { compute: options.compute }),
    stream: "worker_ingress_logs",

    message: `${method} ${path}`,
    attributes: {
      method,
      path,
      status: options.status ?? "200",
      duration_ms: options.durationMs ?? "23",
      instance_id: "microvm-3f4b0c03-9310-3f72-940d-f56deeef795e",
    },
  });
}

export function computeApiLogRow(options: {
  readonly id?: string;
  readonly tsMs?: number;
  readonly compute?: string;
  readonly event?: string;
  readonly reason?: string;
}) {
  const compute = options.compute ?? "api";
  const event = options.event ?? "deploy_accepted";
  return computeLogRow({
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.tsMs === undefined ? {} : { tsMs: options.tsMs }),
    compute,
    stream: "worker_api_logs",
    message: `${event} ${COMPUTE_PROJECT_REF}/${compute}`,
    attributes: { event, ...(options.reason === undefined ? {} : { reason: options.reason }) },
  });
}

/** A per-test temp project, optionally pre-seeded with files. */
export function makeComputeProject(files: Readonly<Record<string, string>> = {}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-compute-" });
    for (const [relativePath, contents] of Object.entries(files)) {
      const absolutePath = path.join(dir, relativePath);
      yield* fs.makeDirectory(path.dirname(absolutePath), { recursive: true });
      yield* fs.writeFileString(absolutePath, contents);
    }
    return { dir };
  });
}

/**
 * Writes `files` under `workdir` and links it to {@link COMPUTE_PROJECT_REF}, for
 * `describeHostedConsent` scenarios whose runtime resolves the project from the real filesystem.
 */
export const seedLinkedComputeProject = (
  workdir: string,
  files: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const all = { ...files, "supabase/.temp/project-ref": COMPUTE_PROJECT_REF };
    for (const [relativePath, contents] of Object.entries(all)) {
      const absolutePath = `${workdir}/${relativePath}`;
      yield* fs.makeDirectory(absolutePath.slice(0, absolutePath.lastIndexOf("/")), {
        recursive: true,
      });
      yield* fs.writeFileString(absolutePath, contents);
    }
  });

/**
 * `CommandSettings` for the compute commands: the workdir they treat as the
 * project, and the host their URLs are built on, plus every other field
 * `CommandSettingsShape` requires.
 */
const testCliConfigLayer = (workdir: string, explicitWorkdir: boolean) =>
  Layer.effect(
    CommandSettings,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return CommandSettings.of({
        profile: "supabase",
        profileEnvValue: Option.none(),
        supabaseHome: path.join(workdir, ".supabase"),
        githubToken: Option.none(),
        apiUrl: "https://api.supabase.com",
        projectHost: "supabase.co",
        poolerHost: "pooler.supabase.com",
        dashboardUrl: "https://supabase.com/dashboard",
        profileSource: "builtin",
        accessToken: Option.some(Redacted.make("sbp_test")),
        projectId: Option.none(),
        workdir,
        explicitWorkdir,
        workdirEnvValue: Option.none(),
        userAgent: "supabase",
        apiMaxRetries: Option.none(),
      });
    }),
  ).pipe(Layer.provide(BunServices.layer));

/** The resolver, stubbed: `--project-ref` wins, else the linked project. */
const testProjectRefLayer = (linked: boolean) => {
  const resolve = (
    flagValue: Option.Option<string>,
  ): Effect.Effect<string, ProjectRefNotLinkedError> =>
    Option.isSome(flagValue)
      ? Effect.succeed(flagValue.value)
      : linked
        ? Effect.succeed(COMPUTE_PROJECT_REF)
        : Effect.fail(
            new ProjectRefNotLinkedError({
              message: "Cannot find project ref. Have you run supabase link?",
            }),
          );
  return Layer.succeed(ProjectRefResolver, {
    resolve,
    resolveRef: (flagValue: Option.Option<string>) =>
      resolve(flagValue).pipe(
        Effect.map((ref) => ({ ref, source: "file" as const, matchesLinkedRef: true })),
      ),
    resolveForLink: () =>
      Effect.fail(new ProjectRefNotLinkedError({ message: "Not available in compute tests" })),
    resolveOptional: () =>
      Effect.succeed(linked ? Option.some(COMPUTE_PROJECT_REF) : Option.none()),
    promptProjectRef: () =>
      Effect.fail(new ProjectRefNotLinkedError({ message: "Not available in compute tests" })),
  });
};

export interface ComputeSetupOptions {
  readonly workdir: string;
  /** cliSettings.explicitWorkdir override — true iff --workdir/SUPABASE_WORKDIR was set verbatim. */
  readonly explicitWorkdir?: boolean;
  /**
   * The directory the command was invoked from, when it differs from the
   * project — which is what a relative `--source` resolves against.
   */
  readonly cwd?: string;
  readonly format?: "text" | "json" | "stream-json";
  readonly interactive?: boolean;
  /**
   * Whether stdin is a terminal; defaults to `interactive`. Set false to model a
   * piped stdin with a TTY stdout, as in `printf 'api\n' | supabase compute
   * delete api`.
   */
  readonly stdinIsTty?: boolean;
  /** Picks the mock resolver's linkage; ignored with `realLayers`, where the workdir's ref file decides. */
  readonly linked?: boolean;
  readonly promptTextResponses?: ReadonlyArray<string>;
  readonly promptSelectResponses?: ReadonlyArray<string>;
  readonly promptMultiSelectResponses?: ReadonlyArray<ReadonlyArray<string>>;
  readonly routes?: ComputeHttpRoutes;
  /**
   * The `-o`/`--output` flag, with every value the global flag accepts —
   * including `table` and `csv`, which these commands are meant to ignore and
   * render text for.
   */
  readonly outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml" | "table" | "csv";
  /** The root `--yes`, which `push` and `delete` read through `resolveYes`. */
  readonly yes?: boolean;
  /** Raw argv, which `resolveYes` scans for an explicit `--yes=false`. */
  readonly cliArgs?: ReadonlyArray<string>;
  /**
   * The signal `awaitSignal` resolves with. `logs --follow` races its poll loop
   * against this, so a test that wants the tail to end supplies one; the default
   * never fires, modelling a terminal nobody has interrupted.
   */
  readonly signal?: "SIGINT" | "SIGTERM" | "SIGHUP";
  /**
   * Runs the real `projectRefLayer` (an unlinked workdir reaches its picker) and the real
   * linked-project cache, so their `GET /v1/projects` and `GET /v1/projects/{ref}` calls go
   * through `routes`. Linkage then comes from the workdir's `.temp/project-ref`, not `linked`.
   */
  readonly realLayers?: boolean;
}

/**
 * `TelemetryState`, recording whether it was flushed.
 *
 * Every compute command is supposed to write the telemetry state file on every
 * invocation, success or failure — which is only observable if the mock says so,
 * so the shared always-void mock cannot cover it.
 */
function mockComputeTelemetryState() {
  let flushed = false;
  return {
    layer: Layer.succeed(TelemetryState, {
      flush: Effect.sync(() => {
        flushed = true;
      }),
      stitchLogin: () => Effect.void,
      clearDistinctId: Effect.void,
      resetIdentity: Effect.void,
    }),
    get flushed() {
      return flushed;
    },
  };
}

export function setupCompute(options: ComputeSetupOptions) {
  const interactive = options.interactive ?? (options.format ?? "text") === "text";
  const out = mockOutput({
    format: options.format ?? "text",
    interactive,
    ...(options.promptTextResponses === undefined
      ? {}
      : { promptTextResponses: options.promptTextResponses }),
    ...(options.promptSelectResponses === undefined
      ? {}
      : { promptSelectResponses: options.promptSelectResponses }),
    ...(options.promptMultiSelectResponses === undefined
      ? {}
      : { promptMultiSelectResponses: options.promptMultiSelectResponses }),
  });
  const http = mockComputeHttp(options.routes ?? {});
  const telemetry = mockComputeTelemetryState();
  const processControl = mockProcessControl(
    options.signal === undefined ? {} : { signal: options.signal },
  );
  const tty = mockTty({ stdinIsTty: options.stdinIsTty ?? interactive, stdoutIsTty: interactive });
  const cliSettings = testCliConfigLayer(options.workdir, options.explicitWorkdir ?? false);
  const projectRef =
    options.realLayers === true
      ? projectRefLayer.pipe(
          Layer.provide(
            Layer.succeed(CommandPlatformApiFactory, {
              make: CommandPlatformApi.pipe(Effect.provide(http.layer)),
            }),
          ),
          Layer.provide(cliSettings),
          Layer.provide(tty),
          Layer.provide(commandTargetLayer.pipe(Layer.provide(out.layer))),
          Layer.provide(out.layer),
          Layer.provide(BunServices.layer),
        )
      : testProjectRefLayer(options.linked !== false);
  const linkedProjectCache =
    options.realLayers === true
      ? realLinkedProjectCache({ httpClient: http.httpClientLayer, cliSettings })
      : mockLinkedProjectCacheLayer;

  return {
    out,
    http,
    telemetry,
    processControl,
    layer: Layer.mergeAll(
      out.layer,
      http.layer,
      mockRuntimeInfo({ cwd: options.cwd ?? options.workdir }),
      tty,
      cliSettings,
      configValuesLayer(),
      projectRef,
      telemetry.layer,
      linkedProjectCache,
      randomLayer,
      BunCrypto.layerDigest,
      Layer.succeed(CommandPlatformApiFactory, {
        make: CommandPlatformApi.pipe(Effect.provide(http.layer)),
      }),
      Layer.succeed(
        OutputFlag,
        options.outputFlag === undefined ? Option.none() : Option.some(options.outputFlag),
      ),
      Layer.succeed(YesFlag, options.yes ?? false),
      Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
      Layer.succeed(CliArgs, { args: options.cliArgs ?? [] }),
      processControl.layer,
      BunServices.layer,
    ),
  };
}
