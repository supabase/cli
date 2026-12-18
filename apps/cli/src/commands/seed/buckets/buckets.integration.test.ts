import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import { loadCliConfig } from "@supabase/config/internal";
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { mockOutput, mockStdin, mockTty } from "../../../../tests/helpers/mocks.ts";
import {
  VALID_REF,
  jsonResponse,
  statusCodeFailure,
  transportFailure,
  withEnvVar,
  mockCommandSettings,
  mockCommandPlatformApi,
  mockCommandPlatformApiService,
  mockLinkedProjectCacheTracked,
  mockTelemetryStateTracked,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { OutputFlag, YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { commandTargetLayer } from "../../../shared/output/command-target.layer.ts";
import type { OutputFormat } from "../../../shared/output/types.ts";
import { ProjectRefResolver } from "../../../config/project-ref.service.ts";
import { ProjectRefNotLinkedError } from "../../../config/project-ref.errors.ts";
import { generateLocalJwt } from "../../../command-internal/local-jwt.ts";
import { seedBucketsRun } from "../../../command-internal/seed-buckets.ts";
import { seedBuckets } from "./buckets.handler.ts";
import { SeedConfigLoadError } from "./buckets.errors.ts";
import type { BucketsFlags } from "./buckets.command.ts";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandPlatformApiFactory } from "../../../auth/command-platform-api-factory.service.ts";
import { runtimeInfoLayer } from "../../../shared/runtime/runtime-info.layer.ts";
import { stackBackendLayer } from "../../../command-internal/stack-backend.ts";
import { projectStateModeLayer } from "../../../shared/config/project-state-mode.ts";
import {
  StackStorageCapabilityError,
  StackStorageUnavailableError,
} from "../../../command-internal/stack-storage.ts";
import {
  BARE_REMOTE,
  NO_TARGET,
  branchLookupsOf,
  describeDbTargetSelection,
  remoteTarget,
  storageTargetOf,
} from "../../../../tests/helpers/db-target-selection.ts";
import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import {
  buildStorageStackApi,
  STORAGE_TEST_JWT_SECRET,
  storageConsentApi,
  storageConsentServices,
  storageTestBranch,
  type SetupStorageStackApiOptions,
} from "../../../../tests/helpers/storage.ts";
import { unusedStackServices } from "../../../../tests/helpers/unused-stack.ts";
import {
  legacyStateAccesses,
  recordingFileSystem,
  seedLegacyStateDecoys,
} from "../../../../tests/helpers/legacy-state-guard.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";

interface MockRoute {
  readonly method: string;
  /** Substring matched against the request URL. */
  readonly match: string;
  readonly status?: number;
  readonly body?: unknown;
  /** When set, the route fails with a transport error instead of responding. */
  readonly transport?: boolean;
  /** Transport-error description (defaults to "ECONNREFUSED"); e.g. a malformed-response. */
  readonly transportDescription?: string;
}

const DEFAULT_FLAGS: BucketsFlags = NO_TARGET;

function failureErrors<A, E>(exit: Exit.Exit<A, E>): ReadonlyArray<E> {
  if (!Exit.isFailure(exit)) return [];
  expect(exit.cause.reasons.every(Cause.isFailReason)).toBe(true);
  return exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error);
}

const setupSeedBuckets = Effect.fnUntraced(function* (
  workdir: string,
  opts: {
    readonly toml?: string;
    readonly routes?: ReadonlyArray<MockRoute>;
    readonly files?: Readonly<Record<string, string>>;
    readonly format?: OutputFormat;
    readonly confirm?: ReadonlyArray<boolean>;
    readonly promptConfirmFail?: boolean;
    /** Piped (non-TTY) stdin answers, one consumed per confirmation prompt. */
    readonly pipedAnswers?: ReadonlyArray<string>;
    readonly args?: ReadonlyArray<string>;
    readonly yes?: boolean;
    /** Project ref returned by the project-ref resolver for --remote tests. */
    readonly projectRef?: string;
    /** API keys response for Management API mock. */
    readonly apiKeys?: ReadonlyArray<{
      name: string;
      api_key?: string | null;
      type?: string | null;
      secret_jwt_template?: Record<string, unknown> | null;
    }>;
    /** The linked project's branches, answering a `--remote=<branch>` lookup. */
    readonly branches?: ReadonlyArray<Record<string, unknown>>;
    /** When true, the project-ref resolver fails with ProjectRefNotLinkedError. */
    readonly linkedFails?: boolean;
    /** When set, the Management API `getProjectApiKeys` call fails with this error. */
    readonly apiKeysFail?: HttpClientError.HttpClientError;
    /** cliSettings.explicitWorkdir override — true iff --workdir/SUPABASE_WORKDIR was set verbatim. */
    readonly explicitWorkdir?: boolean;
    /** Selects the `stack` backend; omitted/false keeps the legacy default. */
    readonly stackBackend?: boolean;
    readonly stackApi?: SetupStorageStackApiOptions;
    /** `--stack`. */
    readonly stack?: string;
    /** Records the Management API requests through the real factory and runs the real linked-project cache. */
    readonly recordManagementApi?: boolean;
  },
) {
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

  const out = mockOutput({
    format: opts.format ?? "text",
    promptConfirmResponses: opts.confirm,
    promptConfirmFail: opts.promptConfirmFail,
  });

  const requests: Array<{
    method: string;
    url: string;
    headers: Record<string, string>;
    body: unknown;
  }> = [];
  const routes = opts.routes ?? [];
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const reqBody = request.body;
      let body: unknown;
      if (Predicate.isTagged(reqBody, "Uint8Array")) {
        try {
          body = JSON.parse(new TextDecoder().decode(reqBody.body));
        } catch {
          body = undefined;
        }
      }
      requests.push({
        method: request.method,
        url: request.url,
        headers: { ...request.headers },
        body,
      });
      const route = routes.find(
        (r) => r.method === request.method && request.url.includes(r.match),
      );
      if (route === undefined) {
        return Effect.succeed(jsonResponse(request, 404, { message: "no mock route" }));
      }
      if (route.transport === true) {
        return Effect.fail(transportFailure(request, route.transportDescription));
      }
      return Effect.succeed(jsonResponse(request, route.status ?? 200, route.body ?? {}));
    }),
  );

  const telemetry = mockTelemetryStateTracked();
  const linkedCache = mockLinkedProjectCacheTracked();

  const projectRefRef = opts.projectRef ?? VALID_REF;
  const projectRefLayer = Layer.succeed(ProjectRefResolver, {
    resolve: () =>
      opts.linkedFails === true
        ? Effect.fail(
            new ProjectRefNotLinkedError({
              message: "Cannot find project ref. Have you run supabase link?",
            }),
          )
        : Effect.succeed(projectRefRef),
    resolveForLink: () =>
      opts.linkedFails === true
        ? Effect.fail(
            new ProjectRefNotLinkedError({
              message: "Cannot find project ref. Have you run supabase link?",
            }),
          )
        : Effect.succeed(projectRefRef),
    resolveRef: (flagValue: Option.Option<string>) =>
      Option.isSome(flagValue) && flagValue.value.length > 0
        ? Effect.succeed({ ref: flagValue.value, source: "flag" as const, matchesLinkedRef: false })
        : opts.linkedFails === true
          ? Effect.fail(
              new ProjectRefNotLinkedError({
                message: "Cannot find project ref. Have you run supabase link?",
              }),
            )
          : Effect.succeed({ ref: projectRefRef, source: "file" as const, matchesLinkedRef: true }),
    resolveOptional: () => Effect.succeedSome(projectRefRef),
    // An explicit `--project-ref` flag takes precedence and short-circuits
    // before `linkedFails`, so a test can prove the flag resolves a ref even
    // for an "unlinked" workdir.
    promptProjectRef: () => Effect.succeed(projectRefRef),
  });

  const defaultApiKeys = [
    {
      name: "service_role",
      api_key: "test-service-role-key",
      type: "secret",
      secret_jwt_template: { role: "service_role" },
    },
  ];
  const managementApi = mockCommandPlatformApiService({
    v1: {
      getProjectApiKeys: () =>
        opts.apiKeysFail !== undefined
          ? Effect.fail(opts.apiKeysFail)
          : Effect.succeed(opts.apiKeys ?? defaultApiKeys),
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
                  ? jsonResponse(request, 200, opts.apiKeys ?? defaultApiKeys)
                  : jsonResponse(request, 404, { message: "no mock route" }),
            ),
        })
      : undefined;

  const stackApi = buildStorageStackApi(workdir, opts.stackApi);
  const recorder = recordingFileSystem();

  const layer = Layer.mergeAll(
    out.layer,
    commandTargetLayer.pipe(Layer.provide(out.layer)),
    Layer.succeed(TargetPolicy, { group: "selectable", consent: "no" }),
    Layer.succeed(OutputFlag, opts.format === "json" ? Option.some("json") : Option.none()),
    httpLayer,
    telemetry.layer,
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(process.env, { preserveEmptyStrings: true })),
    mockCommandSettings({
      workdir,
      explicitWorkdir: opts.explicitWorkdir ?? false,
      ...(opts.stack === undefined ? {} : { stack: opts.stack }),
    }),
    Platform.layer,
    Platform.cryptoLayer,
    recorder.layer,
    cliConfigValuesTestLayer,
    runtimeInfoLayer,
    // Seed-bucket prompts model an interactive user answering via `confirm`, or a real pipe
    // when `pipedAnswers` is set.
    mockTty({ stdinIsTty: opts.pipedAnswers === undefined, stdoutIsTty: false }),
    mockStdin(
      opts.pipedAnswers === undefined,
      opts.pipedAnswers ? `${opts.pipedAnswers.join("\n")}\n` : undefined,
    ),
    Layer.succeed(CliArgs, { args: opts.args ?? ["seed", "buckets"] }),
    commandRuntimeLayer(["seed", "buckets"]).pipe(
      Layer.provide([Platform.layer, Platform.cryptoLayer]),
    ),
    Layer.succeed(YesFlag, opts.yes ?? false),
    projectRefLayer,
    recorded === undefined
      ? Layer.succeed(CommandPlatformApiFactory, {
          make: CommandPlatformApi.pipe(Effect.provide(managementApi.layer)),
        })
      : recorded.factoryLayer,
    recorded === undefined
      ? linkedCache.layer
      : realLinkedProjectCache({
          httpClient: recorded.httpClientLayer,
          cliSettings: mockCommandSettings({ workdir }),
        }),
    unusedStackServices,
    ...(opts.stackBackend === true ? [stackBackendLayer("stack"), stackApi.layer] : []),
  );

  return {
    layer,
    out,
    requests,
    telemetry,
    linkedCache,
    stackCalls: stackApi.stackCalls,
    managementRequests: recorded?.requests ?? [],
    accessed: recorder.accessed,
    managementCalls: managementApi.requests,
  };
});

const VECTOR_LIST = "/storage/v1/vector/ListVectorBuckets";
const VECTOR_CREATE = "/storage/v1/vector/CreateVectorBucket";
const VECTOR_DELETE = "/storage/v1/vector/DeleteVectorBucket";

// A known-good dotenvx test vector: this ciphertext decrypts to "value" under the keypair below.
const VAULT_PRIVATE_KEY = "7fd7210cef8f331ee8c55897996aaaafd853a2b20a4dc73d6d75759f65d2a7eb";
const VAULT_ENCRYPTED =
  "encrypted:BKiXH15AyRzeohGyUrmB6cGjSklCrrBjdesQlX1VcXo/Xp20Bi2gGZ3AlIqxPQDmjVAALnhZamKnuY73l8Dz1P+BYiZUgxTSLzdCvdYUyVbNekj2UudbdUizBViERtZkuQwZHIv/";

describe("seed buckets", () => {
  const tmp = useTempWorkdir("supabase-seed-buckets-");

  // Ambient SUPABASE_API_*/SUPABASE_AUTH_* values and the dotenvx private-key
  // env vars would shadow the dotenv fixtures below, so pin them unset for
  // every test here (the ambient-override tests set their own inside this pin).
  const OVERRIDE_ENV_KEYS = [
    "SUPABASE_SERVICES_HOSTNAME",
    "SUPABASE_API_ENABLED",
    "SUPABASE_API_EXTERNAL_URL",
    "SUPABASE_API_PORT",
    "SUPABASE_API_TLS_ENABLED",
    "SUPABASE_API_TLS_CERT_PATH",
    "SUPABASE_API_TLS_KEY_PATH",
    "SUPABASE_AUTH_JWT_SECRET",
    "SUPABASE_AUTH_SERVICE_ROLE_KEY",
    "DOTENV_PRIVATE_KEY",
    "DOTENV_PRIVATE_KEY_LOCAL",
  ] as const;

  const seedScenario = <A, E>(body: Effect.Effect<A, E, Platform.Services>): Effect.Effect<A, E> =>
    OVERRIDE_ENV_KEYS.reduce<Effect.Effect<A, E>>(
      (acc, key) => withEnvVar(key, undefined, acc),
      body.pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
    );

  it.effect("short-circuits with no output when nothing is configured", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: 'project_id = "test"\n',
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests).toHaveLength(0);
      expect(out.stderrText).toBe("");
    }).pipe(seedScenario),
  );

  it.effect(
    "hard-fails a malformed SUPABASE_API_PORT even when nothing is configured to seed",
    () =>
      Effect.gen(function* () {
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: 'project_id = "test"\n',
          files: { "supabase/.env": "SUPABASE_API_PORT=not-a-port\n" },
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("(sets api.port): expected a port (0-65535).");
        }
        expect(requests).toHaveLength(0);
      }).pipe(seedScenario),
  );

  it.effect(
    "hard-fails a broken TLS cert/key pairing even when nothing is configured to seed",
    () =>
      Effect.gen(function* () {
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: 'project_id = "test"\n[api.tls]\nenabled = true\ncert_path = "kong.crt"\n',
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(
            "Missing required field in config: api.tls.key_path",
          );
        }
        expect(requests).toHaveLength(0);
      }).pipe(seedScenario),
  );

  it.effect(
    "hard-fails an undecryptable encrypted: service_role_key even when nothing is configured to seed",
    () =>
      Effect.gen(function* () {
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: 'project_id = "test"\n[auth]\nservice_role_key = "encrypted:not-a-real-ciphertext"\n',
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("failed to parse config");
        }
        expect(requests).toHaveLength(0);
      }).pipe(seedScenario),
  );

  it.effect("emits an empty JSON result for a no-op run (json mode)", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: 'project_id = "test"\n',
        format: "json",
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests).toHaveLength(0);
      const success = out.messages.find((m) => m.type === "success");
      expect(success?.data?.["buckets_created"]).toEqual([]);
      expect(success?.data?.["objects_uploaded"]).toEqual([]);
    }).pipe(seedScenario),
  );

  it.effect("tolerates null string fields in 200 responses", () =>
    Effect.gen(function* () {
      // A JSON `null` for a string field decodes to "" and must not abort — a
      // list entry with `name: null` and a create response with `message: null`
      // are both tolerated, not treated as a parse failure.
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.docs]\npublic = false\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [{ name: null, id: "legacy" }] },
          { method: "POST", match: "/storage/v1/bucket", body: { message: null } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Creating Storage bucket: docs");
      expect(
        requests.some((r) => r.method === "POST" && r.url.endsWith("/storage/v1/bucket")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("tolerates a null element in a bucket list", () =>
    Effect.gen(function* () {
      // A null array element decodes to an empty-name entry and must not abort
      // the run; the configured bucket is still created. A genuine type mismatch
      // (string/number element) still aborts — see the malformed-response test.
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.docs]\npublic = false\n",
        routes: [
          {
            method: "GET",
            match: "/storage/v1/bucket",
            body: [null, { name: "other", id: "o" }],
          },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "docs" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Creating Storage bucket: docs");
      expect(
        requests.some((r) => r.method === "POST" && r.url.endsWith("/storage/v1/bucket")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("creates a new bucket and updates an existing one (overwrite default yes)", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n[storage.buckets.private]\npublic = false\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [{ name: "test", id: "test" }] },
          { method: "PUT", match: "/storage/v1/bucket/test", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "private" } },
        ],
        // Non-interactive text mode: prompt fails → overwrite default (true) applies.
        promptConfirmFail: true,
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Updating Storage bucket: test");
      expect(out.stderrText).toContain("Creating Storage bucket: private");
      expect(requests.some((r) => r.method === "PUT" && r.url.includes("/bucket/test"))).toBe(true);
      expect(
        requests.some((r) => r.method === "POST" && r.url.endsWith("/storage/v1/bucket")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("skips the update when the overwrite prompt is declined", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [{ name: "test", id: "test" }] },
        ],
        confirm: [false],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).not.toContain("Updating Storage bucket");
      expect(requests.some((r) => r.method === "PUT")).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect(
    "honors a piped decline for the overwrite prompt when non-interactive (db reset path)",
    () =>
      Effect.gen(function* () {
        const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: "[storage.buckets.test]\npublic = true\n",
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [{ name: "test", id: "test" }] },
          ],
          pipedAnswers: ["n"],
        });
        // interactive: false on a pipe doesn't silently take the default — the
        // prompt still prints its label, scans one line, and honors the parsed
        // answer, so the piped "n" skips the overwrite (default is yes).
        const exit = yield* seedBucketsRun({
          projectRef: "",
          emitSummary: false,
          interactive: false,
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(out.stderrText).toContain(
          "already exists. Do you want to overwrite its properties?",
        );
        expect(out.stderrText).not.toContain("Updating Storage bucket");
        expect(requests.some((r) => r.method === "PUT")).toBe(false);
      }).pipe(seedScenario),
  );

  it.effect("creates configured vector buckets and leaves stale ones (prune default no)", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.vector]\nenabled = true\n[storage.vector.buckets.documents-openai]\n[storage.vector.buckets.existing-vec]\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          {
            method: "POST",
            match: VECTOR_LIST,
            body: {
              vectorBuckets: [
                { vectorBucketName: "existing-vec" },
                { vectorBucketName: "stale-vec" },
              ],
            },
          },
          { method: "POST", match: VECTOR_CREATE, body: {} },
          { method: "POST", match: VECTOR_DELETE, body: {} },
        ],
        // Non-interactive: prune prompt fails → default (false) → no delete.
        promptConfirmFail: true,
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Updating vector buckets...");
      expect(out.stderrText).toContain("Creating vector bucket: documents-openai");
      expect(out.stderrText).toContain("Bucket already exists: existing-vec");
      expect(requests.some((r) => r.url.includes(VECTOR_CREATE))).toBe(true);
      expect(requests.some((r) => r.url.includes(VECTOR_DELETE))).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect("treats a null vectorBuckets list as empty", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.vector]\nenabled = true\n[storage.vector.buckets.documents-openai]\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: VECTOR_LIST, body: { vectorBuckets: null } },
          { method: "POST", match: VECTOR_CREATE, body: {} },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Creating vector bucket: documents-openai");
      expect(requests.some((r) => r.url.includes(VECTOR_CREATE))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("prunes a stale vector bucket when the prompt is accepted", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.vector]\nenabled = true\n[storage.vector.buckets.keep-vec]\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          {
            method: "POST",
            match: VECTOR_LIST,
            body: {
              vectorBuckets: [{ vectorBucketName: "keep-vec" }, { vectorBucketName: "stale-vec" }],
            },
          },
          { method: "POST", match: VECTOR_DELETE, body: {} },
        ],
        confirm: [true],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Pruning vector bucket: stale-vec");
      expect(requests.some((r) => r.url.includes(VECTOR_DELETE))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect(
    "prunes a stale vector bucket when the caller passes yes (db reset project-env path)",
    () =>
      Effect.gen(function* () {
        // db reset resolves `yes` from the nested project `.env` and passes it with
        // `interactive: false`; the pre-resolved `yes` must drive pruning even
        // though no prompt is answered and resolveYes would otherwise default to false.
        const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: "[storage.vector]\nenabled = true\n[storage.vector.buckets.keep-vec]\n",
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [] },
            {
              method: "POST",
              match: VECTOR_LIST,
              body: {
                vectorBuckets: [
                  { vectorBucketName: "keep-vec" },
                  { vectorBucketName: "stale-vec" },
                ],
              },
            },
            { method: "POST", match: VECTOR_DELETE, body: {} },
          ],
          // No `confirm` and no `--yes` flag — pruning is driven solely by the passed `yes`.
        });
        yield* seedBucketsRun({
          projectRef: "",
          emitSummary: false,
          interactive: false,
          yes: true,
        }).pipe(Effect.provide(layer));
        expect(out.stderrText).toContain("Pruning vector bucket: stale-vec");
        expect(requests.some((r) => r.url.includes(VECTOR_DELETE))).toBe(true);
      }).pipe(seedScenario),
  );

  it.effect("warns and continues when vector buckets are unavailable in the region", () =>
    Effect.gen(function* () {
      const { layer, out } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.vector]\nenabled = true\n[storage.vector.buckets.documents-openai]\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          {
            method: "POST",
            match: VECTOR_LIST,
            status: 400,
            body: { code: "FeatureNotEnabled" },
          },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("WARNING:");
      expect(out.stderrText).toContain(
        "Vector buckets are not available in this project's region yet",
      );
    }).pipe(seedScenario),
  );

  it.effect("warns and continues when the local vector service is unavailable", () =>
    Effect.gen(function* () {
      const { layer, out } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.vector]\nenabled = true\n[storage.vector.buckets.documents-openai]\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          {
            method: "POST",
            match: VECTOR_LIST,
            status: 404,
            body: { message: "Route POST:/vector/ListVectorBuckets not found" },
          },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain(
        "Vector buckets are not available in the local storage service",
      );
      expect(out.stderrText).toContain("supabase link");
      expect(out.stderrText).toContain("restart the local stack");
    }).pipe(seedScenario),
  );

  it.effect("propagates an unclassified vector error", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.vector]\nenabled = true\n[storage.vector.buckets.documents-openai]\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: VECTOR_LIST, status: 500, body: { message: "boom" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("uploads objects from a bucket's objects_path", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        // Relative objects_path resolves under supabase/.
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
        files: {
          "supabase/assets/a.txt": "hello",
          "supabase/assets/sub/b.txt": "world",
        },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/object/", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Uploading: supabase/assets/a.txt => images/a.txt");
      expect(out.stderrText).toContain("Uploading: supabase/assets/sub/b.txt => images/sub/b.txt");
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(2);
    }).pipe(seedScenario),
  );

  it.effect("sets the object Content-Type from the file bytes, not the extension", () =>
    Effect.gen(function* () {
      // Content-type is sniffed from the first 512 bytes; only a generic
      // text/plain sniff is refined by extension. A PNG named `.txt` uploads as
      // image/png (bytes win), and a JSON text file refines to application/json.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase", "assets"), { recursive: true });
      // Real PNG magic bytes — written raw (a UTF-8 string would mangle 0x89).
      yield* fs.writeFile(
        path.join(tmp.current, "supabase", "assets", "logo.txt"),
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
      );
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "assets", "data.json"),
        '{"a":1}',
      );
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/object/", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      const byKey = (suffix: string) => uploads.find((r) => r.url.endsWith(suffix));
      expect(byKey("images/logo.txt")?.headers["content-type"]).toBe("image/png");
      expect(byKey("images/data.json")?.headers["content-type"]).toBe("application/json");
    }).pipe(seedScenario),
  );

  const UPLOAD_ROUTES: ReadonlyArray<MockRoute> = [
    { method: "GET", match: "/storage/v1/bucket", body: [] },
    { method: "POST", match: "/storage/v1/object/", body: {} },
    { method: "POST", match: "/storage/v1/bucket", body: {} },
  ];
  const decodeJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
  const userMetadataOf = (header: string | undefined) =>
    decodeJsonString(Buffer.from(header ?? "", "base64").toString("utf8"));

  const IMAGES_WITH_METADATA =
    '[storage.buckets.images]\nobjects_path = "./assets"\nobjects_metadata_path = "./assets.json"\n';

  it.effect("resolves an absolute objects_path as-is", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const absRoot = path.join(tmp.current, "external-assets");
      yield* fs.makeDirectory(absRoot, { recursive: true });
      yield* fs.writeFileString(path.join(absRoot, "a.txt"), "hello");
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        // An absolute objects_path is left untouched — no supabase/ prefix.
        toml: `[storage.buckets.images]\npublic = true\nobjects_path = "${absRoot}"\n`,
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/object/", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain(`Uploading: ${path.join(absRoot, "a.txt")} => images/a.txt`);
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(1);
      expect(uploads[0]?.headers).not.toHaveProperty("x-metadata");
    }).pipe(seedScenario),
  );

  it.effect("resolves an absolute objects_metadata_path as-is", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const absManifest = path.join(tmp.current, "external-metadata.json");
      yield* fs.writeFileString(absManifest, '{"a.txt":{"source":"absolute"}}');
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: `[storage.buckets.images]\nobjects_path = "./assets"\nobjects_metadata_path = "${absManifest}"\n`,
        files: { "supabase/assets/a.txt": "hello" },
        routes: UPLOAD_ROUTES,
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      const upload = requests.find((r) => r.url.endsWith("/storage/v1/object/images/a.txt"));
      expect(yield* userMetadataOf(upload?.headers["x-metadata"])).toEqual({
        source: "absolute",
      });
    }).pipe(seedScenario),
  );

  it.effect("sends objects_metadata_path entries as the listed objects' user metadata", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          "[storage.buckets.images]",
          'objects_path = "./assets"',
          'objects_metadata_path = "./assets.json"',
          "[storage.buckets.docs]",
          'objects_path = "./docs"',
        ].join("\n"),
        files: {
          "supabase/assets/a.txt": "hello",
          "supabase/assets/sub/b.txt": "world",
          "supabase/assets.json":
            '{"sub/b.txt":{"caption":"café ☕","nested":{"tags":["a",1,null],"public":false}}}',
          "supabase/docs/readme.txt": "docs",
          "supabase/docs/.DS_Store": "junk",
        },
        routes: UPLOAD_ROUTES,
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(3);
      const listed = uploads.find((r) => r.url.endsWith("/object/images/sub/b.txt"));
      const unlisted = uploads.find((r) => r.url.endsWith("/object/images/a.txt"));
      const unconfigured = uploads.find((r) => r.url.endsWith("/object/docs/readme.txt"));
      expect(yield* userMetadataOf(listed?.headers["x-metadata"])).toEqual({
        caption: "café ☕",
        nested: { tags: ["a", 1, null], public: false },
      });
      for (const upload of [listed, unlisted, unconfigured]) {
        expect(upload?.headers["x-upsert"]).toBe("true");
      }
      expect(unlisted?.headers).not.toHaveProperty("x-metadata");
      expect(unconfigured?.headers).not.toHaveProperty("x-metadata");
      /* A bucket without objects_metadata_path is still walked at upload, after bucket writes. */
      const created = out.stderrText.indexOf("Creating Storage bucket: docs");
      expect(created).toBeGreaterThanOrEqual(0);
      expect(
        out.stderrText.indexOf("Skipping OS metadata file: supabase/docs/.DS_Store"),
      ).toBeGreaterThan(created);
    }).pipe(seedScenario),
  );

  it.effect.each([
    { name: "an empty manifest", manifest: "{}", header: undefined },
    { name: "empty object metadata", manifest: '{"a.txt":{}}', header: "e30=" },
  ])("uploads objects with $name", ({ manifest, header }) =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: IMAGES_WITH_METADATA,
        files: { "supabase/assets/a.txt": "hello", "supabase/assets.json": manifest },
        routes: UPLOAD_ROUTES,
      });
      yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      const upload = requests.find((r) => r.url.endsWith("/storage/v1/object/images/a.txt"));
      expect(upload).toBeDefined();
      expect(upload?.headers["x-metadata"]).toBe(header);
    }).pipe(seedScenario),
  );

  it.effect("ignores objects_metadata_path when objects_path is empty", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\nobjects_metadata_path = "./missing.json"\n',
        routes: UPLOAD_ROUTES,
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.filter((r) => r.url.includes("/storage/v1/object/"))).toEqual([]);
    }).pipe(seedScenario),
  );

  it.effect("keys a single-file objects_path in objects_metadata_path by its basename", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.docs]\nobjects_path = "./assets/guide.txt"\nobjects_metadata_path = "./docs.json"\n',
        files: {
          "supabase/assets/guide.txt": "read me",
          "supabase/docs.json": '{"guide.txt":{"lang":"en"}}',
        },
        routes: UPLOAD_ROUTES,
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      const upload = requests.find((r) => r.url.endsWith("/storage/v1/object/docs/guide.txt"));
      expect(yield* userMetadataOf(upload?.headers["x-metadata"])).toEqual({ lang: "en" });
    }).pipe(seedScenario),
  );

  it.effect.each<{
    readonly name: string;
    readonly toml: string;
    readonly files: Readonly<Record<string, string>>;
    readonly message: string;
  }>([
    {
      name: "lies inside the bucket's own, missing objects_path",
      toml: '[storage.buckets.images]\nobjects_path = "./assets"\nobjects_metadata_path = "./assets/meta.json"\n',
      files: {},
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets/meta.json is inside objects_path for bucket images.",
    },
    {
      name: "lies inside another bucket's objects_path",
      toml: [
        "[storage.buckets.all]",
        'objects_path = "./assets"',
        "[storage.buckets.images]",
        'objects_path = "./assets/img"',
        'objects_metadata_path = "./assets/img.json"',
      ].join("\n"),
      files: { "supabase/assets/img/a.png": "png", "supabase/assets/img.json": "{}" },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets/img.json is inside objects_path for bucket all.",
    },
    {
      name: "does not exist",
      toml: IMAGES_WITH_METADATA,
      files: { "supabase/assets/a.txt": "hello" },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets.json does not exist.",
    },
    {
      name: "is a directory",
      toml: IMAGES_WITH_METADATA,
      files: { "supabase/assets/a.txt": "hello", "supabase/assets.json/b.txt": "world" },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets.json is not a file.",
    },
    {
      name: "is not valid JSON",
      toml: IMAGES_WITH_METADATA,
      files: { "supabase/assets/a.txt": "hello", "supabase/assets.json": '{"a.txt": s3cr3t}' },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets.json is not valid JSON.",
    },
    {
      name: "is not a JSON object",
      toml: IMAGES_WITH_METADATA,
      files: { "supabase/assets/a.txt": "hello", "supabase/assets.json": '[{"a.txt":{}}]' },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets.json must contain a JSON object.",
    },
    {
      name: "maps keys to non-object metadata",
      toml: IMAGES_WITH_METADATA,
      files: {
        "supabase/assets/a.txt": "hello",
        "supabase/assets/b.txt": "world",
        "supabase/assets.json": '{"a.txt":"owner","b.txt":["x"]}',
      },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets.json has non-object metadata for keys: a.txt, b.txt.",
    },
    {
      name: "lists keys with no matching file",
      toml: IMAGES_WITH_METADATA,
      files: {
        "supabase/assets/a.txt": "hello",
        "supabase/assets.json":
          '{"a.txt":{},"A.TXT":{},"./a.txt":{},"gone/b.txt":{},"x\\u001b[2K":{},"c.txt":{},"d.txt":{}}',
      },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets.json lists keys with no matching file under supabase/assets: A.TXT, ./a.txt, gone/b.txt, x\\u001b[2K, c.txt and 1 more. Keys must be exact object paths, such as a.txt, with / separators.",
    },
    {
      name: "has metadata over 6000 bytes of JSON",
      toml: IMAGES_WITH_METADATA,
      files: {
        "supabase/assets/a.txt": "hello",
        "supabase/assets/b.txt": "world",
        "supabase/assets.json": JSON.stringify({
          "a.txt": { pad: "é".repeat(2995) },
          "b.txt": { pad: `${"é".repeat(2995)}x` },
        }),
      },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets.json has metadata over 6000 bytes of JSON for keys: b.txt.",
    },
    {
      name: "is invalid on a later bucket",
      toml: [
        "[storage.buckets.docs]",
        'objects_path = "./docs"',
        'objects_metadata_path = ""',
        "[storage.buckets.images]",
        'objects_path = "./assets"',
        'objects_metadata_path = "./assets.json"',
      ].join("\n"),
      files: {
        "supabase/docs/readme.txt": "docs",
        "supabase/assets/a.txt": "hello",
        "supabase/assets.json": '{"gone.txt":{}}',
      },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets.json lists keys with no matching file under supabase/assets: gone.txt. Keys must be exact object paths, such as a.txt, with / separators.",
    },
  ])(
    "fails before any Storage request when objects_metadata_path $name",
    ({ toml, files, message }) =>
      Effect.gen(function* () {
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml,
          files,
          routes: UPLOAD_ROUTES,
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        const [error] = failureErrors(exit);
        expect(error).toBeInstanceOf(SeedConfigLoadError);
        expect(error).toHaveProperty("message", message);
        expect(requests).toEqual([]);
      }).pipe(seedScenario),
  );

  it.live("fails on a FIFO objects_metadata_path without waiting for a writer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase", "assets"), { recursive: true });
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "assets", "a.txt"), "hello");
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mkfifo = yield* spawner.exitCode(
        ChildProcess.make("mkfifo", [path.join(tmp.current, "supabase", "assets.json")]),
      );
      expect(mkfifo).toBe(0);
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: IMAGES_WITH_METADATA,
        routes: UPLOAD_ROUTES,
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      const [error] = failureErrors(exit);
      expect(error).toBeInstanceOf(SeedConfigLoadError);
      expect(error).toHaveProperty(
        "message",
        "Invalid objects_metadata_path for bucket images: supabase/assets.json is not a file.",
      );
      expect(requests).toEqual([]);
    }).pipe(seedScenario),
  );

  it.effect.each<{
    readonly name: string;
    readonly manifest: string;
    readonly files: Readonly<Record<string, string>>;
    readonly link: { readonly target: string; readonly at: string };
    readonly message: string;
  }>([
    {
      name: "a manifest reached through a symlinked objects_path",
      manifest: "./real-assets/meta.json",
      files: { "supabase/real-assets/a.txt": "hello", "supabase/real-assets/meta.json": "{}" },
      link: { target: "./real-assets", at: "assets" },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/real-assets/meta.json is inside objects_path for bucket images.",
    },
    {
      name: "a symlinked manifest that sits inside objects_path",
      manifest: "./assets/meta.json",
      files: { "supabase/assets/a.txt": "hello", "supabase/meta.json": "{}" },
      link: { target: "../meta.json", at: "assets/meta.json" },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/assets/meta.json is inside objects_path for bucket images.",
    },
    {
      name: "a symlinked manifest that points inside objects_path",
      manifest: "./meta.json",
      files: { "supabase/assets/a.txt": "hello", "supabase/assets/real.json": "{}" },
      link: { target: "./assets/real.json", at: "meta.json" },
      message:
        "Invalid objects_metadata_path for bucket images: supabase/meta.json is inside objects_path for bucket images.",
    },
  ])("rejects $name", ({ manifest, files, link, message }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: `[storage.buckets.images]\nobjects_path = "./assets"\nobjects_metadata_path = "${manifest}"\n`,
        files,
        routes: UPLOAD_ROUTES,
      });
      yield* fs.symlink(link.target, path.join(tmp.current, "supabase", link.at));
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      const [error] = failureErrors(exit);
      expect(error).toBeInstanceOf(SeedConfigLoadError);
      expect(error).toHaveProperty("message", message);
      expect(requests).toEqual([]);
    }).pipe(seedScenario),
  );

  it.effect("fails with a config-load error on malformed config.toml", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, { toml: "[storage\n" });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("emits a structured result and suppresses prompts in json mode", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [{ name: "test", id: "test" }] },
          { method: "PUT", match: "/storage/v1/bucket/test", body: {} },
        ],
        format: "json",
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.promptConfirmCalls).toHaveLength(0);
      expect(requests.some((r) => r.method === "PUT" && r.url.includes("/bucket/test"))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("treats a missing config file as embedded defaults: local no-op, no text output", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {});
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests).toHaveLength(0);
      expect(out.stderrText).toBe("");
    }).pipe(seedScenario),
  );

  it.effect("emits an empty JSON result for a missing config file (local no-op, json mode)", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, { format: "json" });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests).toHaveLength(0);
      const success = out.messages.find((m) => m.type === "success");
      expect(success?.data?.["buckets_created"]).toEqual([]);
      expect(success?.data?.["objects_uploaded"]).toEqual([]);
    }).pipe(seedScenario),
  );

  it.effect("does not skip a --remote run when the config file is absent", () =>
    Effect.gen(function* () {
      // A remote run never short-circuits on empty config: even with no config
      // file, the remote client is built, the service-role key fetched, and
      // buckets listed — failures surface instead of a silent success.
      const flags: BucketsFlags = BARE_REMOTE;
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        projectRef: VALID_REF,
        apiKeys: [
          {
            name: "service_role",
            api_key: "remote-service-role-key",
            type: "secret",
            secret_jwt_template: { role: "service_role" },
          },
        ],
        args: ["seed", "buckets", "--remote"],
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(
        requests.some(
          (r) =>
            r.method === "GET" &&
            r.url.startsWith(`https://${VALID_REF}.supabase.co`) &&
            r.url.includes("/storage/v1/bucket"),
        ),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("honors an explicit external_url and service_role_key", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          "[api]",
          'external_url = "http://gateway.test:9999"',
          "[auth]",
          'service_role_key = "explicit-key"',
          "[storage.buckets.media]",
          "public = true",
          'allowed_mime_types = ["image/png"]',
          'file_size_limit = "0"',
        ].join("\n"),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "media" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.every((r) => r.url.startsWith("http://gateway.test:9999"))).toBe(true);
      expect(requests.every((r) => r.headers["apikey"] === "explicit-key")).toBe(true);
      expect(requests.every((r) => r.headers["authorization"] === "Bearer explicit-key")).toBe(
        true,
      );
    }).pipe(seedScenario),
  );

  it.effect("omits the Authorization header for an opaque sb_ service key", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          "[auth]",
          'service_role_key = "sb_secret_localkey"',
          "[storage.buckets.media]",
          "public = true",
        ].join("\n"),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "media" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.every((r) => r.headers["apikey"] === "sb_secret_localkey")).toBe(true);
      expect(requests.every((r) => r.headers["authorization"] === undefined)).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("regenerates the service-role key when it is set to an empty string", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: ["[auth]", 'service_role_key = ""', "[storage.buckets.media]", "public = true"].join(
          "\n",
        ),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "media" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(
        requests.every((r) => (r.headers["authorization"] ?? "").startsWith("Bearer ey")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("rejects a jwt_secret shorter than 16 characters", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[auth]\njwt_secret = "tooshort"\n[storage.buckets.media]\npublic = true\n',
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain(
          "Invalid config for auth.jwt_secret. Must be at least 16 characters",
        );
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("fails on an invalid bucket file_size_limit before any Storage call", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        // First bucket is valid; the second has an unparseable size — all sizes
        // are parsed at config-load, before any Storage call, so nothing is mutated.
        toml: [
          "[storage.buckets.ok]",
          "public = true",
          "[storage.buckets.bad]",
          'file_size_limit = "not-a-size"',
        ].join("\n"),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: {} },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("invalid size");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("rejects a malformed file_size_limit numeral", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        // parseFloat would parse "1.2.3" as 1.2; the whole config must be
        // rejected instead.
        toml: '[storage.buckets.media]\npublic = true\nfile_size_limit = "1.2.3MiB"\n',
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("invalid size");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("fails on an invalid storage-level file_size_limit (only vector buckets)", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        // No storage buckets inherit it, only a vector bucket is configured — the
        // storage-level file_size_limit is still validated at config-load and aborts.
        toml: [
          '[storage]\nfile_size_limit = "bogus"',
          "[storage.vector]\nenabled = true",
          "[storage.vector.buckets.docs-openai]",
        ].join("\n"),
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("invalid size");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("fails on an invalid storage-level file_size_limit even with nothing to seed", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        // No buckets and no vector buckets — the storage-level file_size_limit is
        // still validated at config-load, before the no-op short-circuit, so it
        // still aborts.
        toml: '[storage]\nfile_size_limit = "bogus"\n',
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("invalid size");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("inherits the storage-level file_size_limit when a bucket omits it", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        // Custom storage-level limit; the bucket omits file_size_limit, so the
        // storage-level value (5MiB) is inherited.
        toml: '[storage]\nfile_size_limit = "5MiB"\n[storage.buckets.media]\npublic = true\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "media" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      const create = requests.find(
        (r) => r.method === "POST" && r.url.endsWith("/storage/v1/bucket"),
      );
      // 5MiB = 5 * 1024 * 1024 (not the 50MiB bucket schema default).
      expect(create?.body).toMatchObject({ file_size_limit: 5 * 1024 * 1024 });
    }).pipe(seedScenario),
  );

  it.effect("derives the service-role key from auth.jwt_secret when no key is set", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          "[auth]",
          'jwt_secret = "custom-jwt-secret-at-least-32-characters-long"',
          "[storage.buckets.docs]",
          "public = false",
        ].join("\n"),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "docs" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("propagates a transport failure from the Storage gateway", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        routes: [{ method: "GET", match: "/storage/v1/bucket", transport: true }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("appends the port-conflict hint on a malformed local response", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api]\nport = 7654\n[storage.buckets.test]\npublic = true\n",
        // A malformed response (not connection-refused) is the port-conflict signal.
        routes: [
          {
            method: "GET",
            match: "/storage/v1/bucket",
            transport: true,
            transportDescription: "malformed HTTP response",
          },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain(
          "Another process may be listening on the configured API port 7654",
        );
        expect(causeText).toContain("lsof -nP -iTCP:7654 -sTCP:LISTEN");
      }
    }).pipe(seedScenario),
  );

  it.effect("omits the port-conflict hint on a connection-refused local failure", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        // Stack simply stopped → ECONNREFUSED. The local-gateway hint only fires
        // for malformed/timeout failures, not connection-refused.
        toml: "[api]\nport = 7654\n[storage.buckets.test]\npublic = true\n",
        routes: [{ method: "GET", match: "/storage/v1/bucket", transport: true }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).not.toContain("Another process may be listening");
      }
    }).pipe(seedScenario),
  );

  it.effect("reports the external_url port (not api.port) in the local hint", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        // external_url overrides the host:port the gateway targets, so the hint
        // reports 9999, not 7654.
        toml: '[api]\nport = 7654\nexternal_url = "http://127.0.0.1:9999"\n[storage.buckets.test]\npublic = true\n',
        routes: [
          {
            method: "GET",
            match: "/storage/v1/bucket",
            transport: true,
            transportDescription: "malformed HTTP response",
          },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("configured API port 9999");
        expect(causeText).not.toContain("port 7654");
      }
    }).pipe(seedScenario),
  );

  it.effect("omits the port-conflict hint for a non-loopback external_url", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api]\nexternal_url = "http://gateway.test:9999"\n[storage.buckets.test]\npublic = true\n',
        routes: [{ method: "GET", match: "/storage/v1/bucket", transport: true }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).not.toContain("Another process may be listening");
      }
    }).pipe(seedScenario),
  );

  it.effect("omits the port-conflict hint on a --remote transport failure", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        projectRef: VALID_REF,
        args: ["seed", "buckets", "--remote"],
        routes: [{ method: "GET", match: "/storage/v1/bucket", transport: true }],
      });
      const exit = yield* seedBuckets(BARE_REMOTE).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).not.toContain("Another process may be listening");
      }
    }).pipe(seedScenario),
  );

  it.effect("fails when a bucket create returns a non-object body", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          // The create 200 body is decoded into {name}; a non-object body fails.
          { method: "POST", match: "/storage/v1/bucket", body: [] },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to parse response body");
      }
    }).pipe(seedScenario),
  );

  it.effect("skips vector seeding when enabled but no vector buckets are configured", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.vector]\nenabled = true\n[storage.buckets.images]\npublic = true\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).not.toContain("Updating vector buckets...");
      expect(requests.some((r) => r.url.includes("/vector/"))).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect("falls back to the default host when external_url is empty", () =>
    seedScenario(
      // Clear both host overrides so getHostname resolves to loopback
      // deterministically, regardless of the test environment's DOCKER_HOST.
      withEnvVar(
        "SUPABASE_SERVICES_HOSTNAME",
        undefined,
        withEnvVar(
          "DOCKER_HOST",
          undefined,
          Effect.gen(function* () {
            const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
              toml: '[api]\nexternal_url = ""\n[storage.buckets.images]\npublic = true\n',
              routes: [
                { method: "GET", match: "/storage/v1/bucket", body: [] },
                { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
              ],
            });
            const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
            expect(Exit.isSuccess(exit)).toBe(true);
            expect(requests.every((r) => r.url.startsWith("http://127.0.0.1:54321"))).toBe(true);
          }),
        ),
      ),
    ),
  );

  it.effect("calls the gateway on the SUPABASE_API_PORT override, not the config.toml port", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_API_PORT",
        "55511",
        Effect.gen(function* () {
          const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
            toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
            routes: [
              { method: "GET", match: "/storage/v1/bucket", body: [] },
              { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
            ],
          });
          const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(requests.length).toBeGreaterThan(0);
          expect([...new Set(requests.map((r) => new URL(r.url).port))]).toEqual(["55511"]);
        }),
      ),
    ),
  );

  it.effect("honors a SUPABASE_API_PORT set only in supabase/.env", () =>
    Effect.gen(function* () {
      // The dotenv walk participates in the override, same as the other
      // `projectEnvValues` consumers — no ambient env needed.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_API_PORT=55512\n" },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect([...new Set(requests.map((r) => new URL(r.url).port))]).toEqual(["55512"]);
    }).pipe(seedScenario),
  );

  it.effect("uses SUPABASE_SERVICES_HOSTNAME set only in supabase/.env", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_SERVICES_HOSTNAME=dotenv-host\n" },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.url.startsWith("http://dotenv-host:54321"))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("prefers a shell SUPABASE_SERVICES_HOSTNAME over supabase/.env", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_SERVICES_HOSTNAME",
        "shell-host",
        Effect.gen(function* () {
          const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
            toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
            files: { "supabase/.env": "SUPABASE_SERVICES_HOSTNAME=dotenv-host\n" },
            routes: [
              { method: "GET", match: "/storage/v1/bucket", body: [] },
              { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
            ],
          });
          const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(requests.length).toBeGreaterThan(0);
          expect(requests.every((r) => r.url.startsWith("http://shell-host:54321"))).toBe(true);
        }),
      ),
    ),
  );

  it.effect(
    "switches the gateway to https when SUPABASE_API_TLS_ENABLED overrides the config",
    () =>
      Effect.gen(function* () {
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
          files: { "supabase/.env": "SUPABASE_API_TLS_ENABLED=true\n" },
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [] },
            { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
          ],
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(requests.length).toBeGreaterThan(0);
        expect(requests.every((r) => r.url.startsWith("https:"))).toBe(true);
      }).pipe(seedScenario),
  );

  it.effect("rejects SUPABASE_API_PORT=0 with the canonical missing-field error", () =>
    Effect.gen(function* () {
      // `api.enabled` with a zero port is invalid config (the `api.port` check unit);
      // the override must not smuggle a zero port into the gateway URL.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_API_PORT=0\n" },
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("Missing required field in config: api.port");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("allows a zero api.port when the API is disabled, matching config validation", () =>
    Effect.gen(function* () {
      // The canonical zero-port rejection is gated on `api.enabled`
      // (the `api.port` check unit); a disabled API with port 0 proceeds.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api]\nenabled = false\nport = 54321\n[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_API_PORT=0\n" },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
    }).pipe(seedScenario),
  );

  it.effect("hard-fails on a malformed SUPABASE_API_PORT override before any gateway call", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_API_PORT=not-a-port\n" },
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("(sets api.port): expected a port (0-65535).");
        expect(causeText).toContain("not-a-port");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("honors a SUPABASE_API_EXTERNAL_URL set only in supabase/.env", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_API_EXTERNAL_URL=http://127.0.0.1:55513\n" },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.url.startsWith("http://127.0.0.1:55513/"))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("lets an external_url override win over a port override", () =>
    Effect.gen(function* () {
      // `resolveApiExternalUrl`: a non-empty external_url short-circuits
      // the scheme://host:port derivation, so the port override is inert here.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
        files: {
          "supabase/.env":
            "SUPABASE_API_EXTERNAL_URL=http://127.0.0.1:55514\nSUPABASE_API_PORT=59999\n",
        },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect([...new Set(requests.map((r) => new URL(r.url).port))]).toEqual(["55514"]);
    }).pipe(seedScenario),
  );

  it.effect(
    "turns TLS cert validation on when SUPABASE_API_ENABLED=true overrides the config",
    () =>
      Effect.gen(function* () {
        // The override works in both directions: a config with `enabled = false`
        // skips the cert/key pairing check, so flipping it on via env must restore
        // the established missing-field rejection.
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: '[api]\nenabled = false\n[api.tls]\nenabled = true\ncert_path = "kong.crt"\n[storage.buckets.images]\npublic = true\n',
          files: { "supabase/.env": "SUPABASE_API_ENABLED=true\n" },
          routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(
            "Missing required field in config: api.tls.key_path",
          );
        }
        expect(requests).toHaveLength(0);
      }).pipe(seedScenario),
  );

  it.effect("skips TLS cert validation when SUPABASE_API_ENABLED=false overrides the config", () =>
    Effect.gen(function* () {
      // cert_path without key_path fails validation when the gate is on; the
      // env-overridden `api.enabled` must switch that gate off, exactly like the
      // raw config value would.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api.tls]\nenabled = true\ncert_path = "kong.crt"\n[storage.buckets.images]\npublic = true\n',
        files: { "supabase/.env": "SUPABASE_API_ENABLED=false\n" },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      // tls.enabled still picks the scheme; only the cert/key validation is gated.
      expect(requests.every((r) => r.url.startsWith("https:"))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("reads TLS cert/key paths supplied through env overrides", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api.tls]\nenabled = true\n[storage.buckets.images]\npublic = true\n",
        files: {
          "supabase/.env":
            "SUPABASE_API_TLS_CERT_PATH=kong.crt\nSUPABASE_API_TLS_KEY_PATH=kong.key\n",
          "supabase/kong.crt": "-----BEGIN CERTIFICATE-----\nstub\n-----END CERTIFICATE-----\n",
          "supabase/kong.key": "-----BEGIN PRIVATE KEY-----\nstub\n-----END PRIVATE KEY-----\n",
        },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.url.startsWith("https:"))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("fails on an env-supplied cert path without a key path", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[api.tls]\nenabled = true\n[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_API_TLS_CERT_PATH=kong.crt\n" },
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain(
          "Missing required field in config: api.tls.key_path",
        );
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("hard-fails on a malformed SUPABASE_API_TLS_ENABLED override", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_API_TLS_ENABLED=notabool\n" },
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("(sets api.tls.enabled): expected true or false.");
        expect(causeText).toContain("notabool");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("sends a SUPABASE_AUTH_SERVICE_ROLE_KEY set only in supabase/.env as the api key", () =>
    Effect.gen(function* () {
      // The auth vars go through the same env/dotenv override composition as the
      // SUPABASE_API_* family.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_AUTH_SERVICE_ROLE_KEY=sb_secret_dotenv_only_key\n" },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.headers["apikey"] === "sb_secret_dotenv_only_key")).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("derives the api key from a SUPABASE_AUTH_JWT_SECRET set only in supabase/.env", () =>
    Effect.gen(function* () {
      const secret = "a-dotenv-only-secret-at-least-16-chars";
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        files: { "supabase/.env": `SUPABASE_AUTH_JWT_SECRET=${secret}\n` },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      const apiKey = generateLocalJwt(secret, "service_role");
      expect(requests.every((r) => r.headers["apikey"] === apiKey)).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("decrypts an encrypted: service_role_key with the private key from supabase/.env", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: `[auth]\nservice_role_key = "${VAULT_ENCRYPTED}"\n[storage.buckets.images]\npublic = true\n`,
        files: { "supabase/.env": `DOTENV_PRIVATE_KEY=${VAULT_PRIVATE_KEY}\n` },
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.headers["apikey"] === "value")).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("hard-fails an undecryptable encrypted: service_role_key before any gateway call", () =>
    Effect.gen(function* () {
      // An undecryptable `encrypted:` value aborts instead of being sent as
      // literal key material.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[auth]\nservice_role_key = "encrypted:not-a-real-ciphertext"\n[storage.buckets.images]\npublic = true\n',
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to parse config");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("hard-fails an undecryptable encrypted: jwt_secret before any gateway call", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[auth]\njwt_secret = "encrypted:not-a-real-ciphertext"\n[storage.buckets.images]\npublic = true\n',
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to parse config");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("tolerates bucket entries with a missing field", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        routes: [
          // A missing `name` decodes to "" and is tolerated (non-object elements
          // and wrong-typed fields are not — see below).
          { method: "GET", match: "/storage/v1/bucket", body: [{ id: "x" }] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.some((r) => r.method === "POST")).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("fails on a malformed bucket-list response before any mutation", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        routes: [
          // A non-object element or wrong-typed field aborts parsing before any
          // create.
          {
            method: "GET",
            match: "/storage/v1/bucket",
            body: [{ id: "x" }, "not-an-object", { name: 42, id: "y" }],
          },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to parse response body");
      }
      expect(requests.some((r) => r.method === "POST")).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect("fails on a non-array bucket-list response (misrouted gateway)", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: { message: "not an array" } },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(requests.some((r) => r.method === "POST")).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect("treats a non-200 2xx gateway response as an error (exactly 200 is expected)", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", status: 201, body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("Error status 201");
      }
    }).pipe(seedScenario),
  );

  it.effect(
    "trusts the Kong CA for an explicit https external_url even when tls.enabled is false",
    () =>
      Effect.gen(function* () {
        // An https external_url always takes the CA-injection path (no
        // validation, no error), regardless of `tls.enabled`.
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: '[api]\nexternal_url = "https://127.0.0.1:54321"\n[storage.buckets.images]\npublic = true\n',
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [] },
            { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
          ],
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(requests.every((r) => r.url.startsWith("https://127.0.0.1:54321"))).toBe(true);
      }).pipe(seedScenario),
  );

  it.effect("builds an https base URL with a host override when tls is enabled", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_SERVICES_HOSTNAME",
        "docker.host",
        Effect.gen(function* () {
          const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
            toml: "[api]\nport = 7654\n[api.tls]\nenabled = true\n[storage.buckets.images]\npublic = true\n",
            routes: [
              { method: "GET", match: "/storage/v1/bucket", body: [] },
              { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
            ],
          });
          const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(requests.every((r) => r.url.startsWith("https://docker.host:7654"))).toBe(true);
        }),
      ),
    ),
  );

  it.effect("brackets an IPv6 local host when building the gateway URL", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_SERVICES_HOSTNAME",
        "::1",
        Effect.gen(function* () {
          const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
            toml: "[api]\nport = 54321\n[storage.buckets.images]\npublic = true\n",
            routes: [
              { method: "GET", match: "/storage/v1/bucket", body: [] },
              { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
            ],
          });
          const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          // IPv6 hosts are bracketed: http://[::1]:54321, not http://::1:54321.
          expect(requests.every((r) => r.url.startsWith("http://[::1]:54321"))).toBe(true);
        }),
      ),
    ),
  );

  it.effect("falls back to the TCP Docker daemon host when only DOCKER_HOST is set", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_SERVICES_HOSTNAME",
        undefined,
        withEnvVar(
          "DOCKER_HOST",
          "tcp://docker.internal:2375",
          Effect.gen(function* () {
            const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
              toml: "[storage.buckets.images]\npublic = true\n",
              routes: [
                { method: "GET", match: "/storage/v1/bucket", body: [] },
                { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
              ],
            });
            const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
            expect(Exit.isSuccess(exit)).toBe(true);
            // Dials the TCP daemon host, not loopback, when only DOCKER_HOST is set.
            expect(requests.every((r) => r.url.startsWith("http://docker.internal:54321"))).toBe(
              true,
            );
          }),
        ),
      ),
    ),
  );

  it.live("skips non-regular files during the object walk", () =>
    Effect.gen(function* () {
      // A FIFO is neither a regular file nor a directory, exercising the skip path.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase", "assets"), { recursive: true });
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "assets", "a.txt"), "hello");
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mkfifo = yield* spawner.exitCode(
        ChildProcess.make("mkfifo", [path.join(tmp.current, "supabase", "assets", "pipe")]),
      );
      expect(mkfifo).toBe(0);
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/object/", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Skipping non-regular file: supabase/assets/pipe");
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(1);
    }).pipe(seedScenario),
  );

  it.effect("skips a dangling symlink without failing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase", "assets"), { recursive: true });
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "assets", "a.txt"), "hello");
      yield* fs.symlink(
        "./does-not-exist",
        path.join(tmp.current, "supabase", "assets", "dangling"),
      );
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/object/", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Skipping non-regular file: supabase/assets/dangling");
      expect(out.stderrText).toContain("Uploading: supabase/assets/a.txt => images/a.txt");
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(1);
    }).pipe(seedScenario),
  );

  it.effect("skips OS metadata files during the object walk (CLI-1950)", () =>
    Effect.gen(function* () {
      // These files must never even be attempted for upload — covering the
      // "silently becomes a public object" failure mode, not just an
      // upload-time abort.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase", "assets"), { recursive: true });
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "assets", "a.txt"), "hello");
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "assets", ".DS_Store"), "junk");
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "assets", "Thumbs.db"), "junk");
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "assets", "desktop.ini"),
        "junk",
      );
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/object/", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Skipping OS metadata file: supabase/assets/.DS_Store");
      expect(out.stderrText).toContain("Skipping OS metadata file: supabase/assets/Thumbs.db");
      expect(out.stderrText).toContain("Skipping OS metadata file: supabase/assets/desktop.ini");
      expect(out.stderrText).toContain("Uploading: supabase/assets/a.txt => images/a.txt");
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(1);
    }).pipe(seedScenario),
  );

  it.effect(
    "skips a .DS_Store file in a MIME-restricted bucket instead of uploading it (CLI-1950)",
    () =>
      Effect.gen(function* () {
        // The mock HTTP route doesn't enforce allowed_mime_types server-side
        // (real Storage-service behavior), so this doesn't simulate a 415 — it
        // only asserts the junk file is skipped client-side while the real image
        // still uploads.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tmp.current, "supabase", "assets"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(tmp.current, "supabase", "assets", "logo.png"),
          "fake-png-bytes",
        );
        yield* fs.writeFileString(
          path.join(tmp.current, "supabase", "assets", ".DS_Store"),
          "junk",
        );
        const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: [
            "[storage.buckets.images]",
            "public = true",
            'allowed_mime_types = ["image/png"]',
            'objects_path = "./assets"',
          ].join("\n"),
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [] },
            { method: "POST", match: "/storage/v1/object/", body: {} },
            { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
          ],
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(out.stderrText).toContain("Skipping OS metadata file: supabase/assets/.DS_Store");
        expect(out.stderrText).toContain("Uploading: supabase/assets/logo.png => images/logo.png");
        const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
        expect(uploads).toHaveLength(1);
      }).pipe(seedScenario),
  );

  it.effect("skips a .DS_Store file when objects_path points directly at it (CLI-1950)", () =>
    Effect.gen(function* () {
      // Covers collectFiles' single-file branch: objects_path resolves directly to
      // a junk-named file rather than a directory.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
      yield* fs.writeFileString(path.join(tmp.current, "supabase", ".DS_Store"), "junk");
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./.DS_Store"\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Skipping OS metadata file: supabase/.DS_Store");
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(0);
    }).pipe(seedScenario),
  );

  // Root bypasses POSIX permission bits, so chmod 000 wouldn't block open() there
  // and the open-vs-stat distinction this test relies on would vanish.
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  it.effect.skipIf(isRoot)(
    "skips a symlink to an unreadable regular file and keeps seeding siblings",
    () =>
      Effect.gen(function* () {
        // The symlink target is opened, not just stat'd, so mode 000 (stat
        // succeeds, open fails) is skipped rather than aborting the run. The
        // unreadable file must live outside the walked tree — a plain file there
        // would be queued and legitimately abort.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tmp.current, "supabase", "assets"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(tmp.current, "supabase", "private"), {
          recursive: true,
        });
        yield* fs.writeFileString(path.join(tmp.current, "supabase", "assets", "a.txt"), "hello");
        const secret = path.join(tmp.current, "supabase", "private", "secret.txt");
        yield* fs.writeFileString(secret, "top secret");
        yield* fs.chmod(secret, 0o000);
        yield* fs.symlink(
          "../private/secret.txt",
          path.join(tmp.current, "supabase", "assets", "link-to-secret"),
        );
        const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [] },
            { method: "POST", match: "/storage/v1/object/", body: {} },
            { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
          ],
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(out.stderrText).toContain(
          "Skipping non-regular file: supabase/assets/link-to-secret",
        );
        expect(out.stderrText).toContain("Uploading: supabase/assets/a.txt => images/a.txt");
        const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
        expect(uploads).toHaveLength(1);
      }).pipe(seedScenario),
  );

  it.effect("does not descend into a symlinked directory (nested symlinks are not followed)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase", "assets", "realdir"), {
        recursive: true,
      });
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "assets", "a.txt"), "hello");
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "assets", "realdir", "c.txt"),
        "world",
      );
      yield* fs.symlink("./realdir", path.join(tmp.current, "supabase", "assets", "linkdir"));
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/object/", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Skipping non-regular file: supabase/assets/linkdir");
      expect(out.stderrText).toContain(
        "Uploading: supabase/assets/realdir/c.txt => images/realdir/c.txt",
      );
      expect(out.stderrText).not.toContain("supabase/assets/linkdir/c.txt");
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(2);
    }).pipe(seedScenario),
  );

  it.effect("follows a symlinked objects_path root and uploads its files", () =>
    Effect.gen(function* () {
      // A symlinked root is followed and its target walked; only nested
      // symlinks are skipped.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase", "real-assets"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "real-assets", "a.txt"),
        "hello",
      );
      yield* fs.symlink("./real-assets", path.join(tmp.current, "supabase", "linked-assets"));
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./linked-assets"\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/object/", body: {} },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Uploading: supabase/linked-assets/a.txt => images/a.txt");
      const uploads = requests.filter((r) => r.url.includes("/storage/v1/object/"));
      expect(uploads).toHaveLength(1);
    }).pipe(seedScenario),
  );

  it.effect("--yes overwrites an existing bucket and echoes the prompt line", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.assets]\npublic = true\n",
        yes: true,
        routes: [
          {
            method: "GET",
            match: "/storage/v1/bucket",
            body: [{ name: "assets", id: "assets" }],
          },
          { method: "PUT", match: "/storage/v1/bucket/assets", body: {} },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      // The bucket name is bold-rendered, so assert the stable suffix.
      expect(out.stderrText).toContain(
        "already exists. Do you want to overwrite its properties? [Y/n] y",
      );
      expect(out.stderrText).toContain("Updating Storage bucket: assets");
      expect(requests.some((r) => r.method === "PUT")).toBe(true);
      expect(out.promptConfirmCalls).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("auto-confirms the overwrite from SUPABASE_YES in the project .env", () =>
    Effect.gen(function* () {
      // SUPABASE_YES lives only in supabase/.env, not the shell or --yes flag.
      // The standalone command must resolve it itself, not rely on the
      // `db reset`-passed `opts.yes`.
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.assets]\npublic = true\n",
        files: { "supabase/.env": "SUPABASE_YES=true\n" },
        routes: [
          {
            method: "GET",
            match: "/storage/v1/bucket",
            body: [{ name: "assets", id: "assets" }],
          },
          { method: "PUT", match: "/storage/v1/bucket/assets", body: {} },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain(
        "already exists. Do you want to overwrite its properties? [Y/n] y",
      );
      expect(out.stderrText).toContain("Updating Storage bucket: assets");
      expect(requests.some((r) => r.method === "PUT")).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("--yes prunes a stale vector bucket and echoes the prompt line", () =>
    Effect.gen(function* () {
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.vector]\nenabled = true\n[storage.vector.buckets.vec1]\n",
        yes: true,
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          {
            method: "POST",
            match: VECTOR_LIST,
            body: { vectorBuckets: [{ vectorBucketName: "stale" }] },
          },
          { method: "POST", match: VECTOR_CREATE, body: {} },
          { method: "POST", match: VECTOR_DELETE, body: {} },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      // Bucket name + config path are bold-rendered, so assert the stable suffix.
      expect(out.stderrText).toContain("Do you want to prune it? [y/N] y");
      expect(requests.some((r) => r.url.endsWith(VECTOR_DELETE))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("--remote seeds the remote storage project", () =>
    Effect.gen(function* () {
      const flags: BucketsFlags = BARE_REMOTE;
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        projectRef: VALID_REF,
        apiKeys: [
          {
            name: "service_role",
            api_key: "remote-service-role-key",
            type: "secret",
            secret_jwt_template: { role: "service_role" },
          },
        ],
        args: ["seed", "buckets", "--remote"],
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
        ],
      });
      const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Creating Storage bucket: test");
      expect(requests.some((r) => r.url.startsWith(`https://${VALID_REF}.supabase.co`))).toBe(true);
      expect(requests.some((r) => r.headers["apikey"] === "remote-service-role-key")).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("--remote sends objects_metadata_path entries as user metadata", () =>
    Effect.gen(function* () {
      const flags: BucketsFlags = BARE_REMOTE;
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: IMAGES_WITH_METADATA,
        files: { "supabase/assets/a.txt": "hello", "supabase/assets.json": '{"a.txt":{"k":"v"}}' },
        projectRef: VALID_REF,
        apiKeys: [
          {
            name: "service_role",
            api_key: "remote-service-role-key",
            type: "secret",
            secret_jwt_template: { role: "service_role" },
          },
        ],
        args: ["seed", "buckets", "--remote"],
        routes: UPLOAD_ROUTES,
      });
      const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      const upload = requests.find(
        (r) =>
          r.url.startsWith(`https://${VALID_REF}.supabase.co`) &&
          r.url.endsWith("/object/images/a.txt"),
      );
      expect(yield* userMetadataOf(upload?.headers["x-metadata"])).toEqual({ k: "v" });
    }).pipe(seedScenario),
  );

  it.effect("--remote fails on an invalid objects_metadata_path before storage or key calls", () =>
    Effect.gen(function* () {
      const flags: BucketsFlags = BARE_REMOTE;
      const { layer, out, requests, managementRequests } = yield* setupSeedBuckets(tmp.current, {
        toml: IMAGES_WITH_METADATA,
        files: { "supabase/assets/a.txt": "hello", "supabase/assets.json": "{" },
        projectRef: VALID_REF,
        args: ["seed", "buckets", "--remote"],
        recordManagementApi: true,
        routes: UPLOAD_ROUTES,
      });
      const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
      const [error] = failureErrors(exit);
      expect(error).toBeInstanceOf(SeedConfigLoadError);
      expect(error).toHaveProperty(
        "message",
        "Invalid objects_metadata_path for bucket images: supabase/assets.json is not valid JSON.",
      );
      expect(requests).toEqual([]);
      expect(managementRequests.filter((r) => r.url.includes("/api-keys"))).toEqual([]);
      expect(out.promptConfirmCalls).toEqual([]);
    }).pipe(seedScenario),
  );

  it.effect("fetches the revealed api keys and fills the cache through the real layers", () =>
    Effect.gen(function* () {
      const { layer, requests, managementRequests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        projectRef: VALID_REF,
        args: ["seed", "buckets", "--remote"],
        recordManagementApi: true,
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
        ],
      });
      const fs = yield* FileSystem.FileSystem;
      yield* seedBuckets(BARE_REMOTE).pipe(Effect.provide(layer));
      expect(
        managementRequests.map(({ method, urlWithParams }) => `${method} ${urlWithParams}`),
      ).toEqual([
        `GET https://api.supabase.com/v1/projects/${VALID_REF}/api-keys?reveal=true`,
        `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
      ]);
      expect(requests.length).toBeGreaterThan(0);
      expect(yield* fs.exists(`${tmp.current}/supabase/.temp/linked-project.json`)).toBe(true);
      assertPermissionDrift({
        command: "seed buckets",
        activeFlags: { remote: true },
        requests: managementRequests,
        exact: true,
      });
    }).pipe(seedScenario),
  );

  it.effect("asks for no api keys when SUPABASE_AUTH_SERVICE_ROLE_KEY is set", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_AUTH_SERVICE_ROLE_KEY",
        "env-service-role-key",
        Effect.gen(function* () {
          const { layer, managementRequests } = yield* setupSeedBuckets(tmp.current, {
            toml: "[storage.buckets.test]\npublic = true\n",
            projectRef: VALID_REF,
            args: ["seed", "buckets", "--remote"],
            recordManagementApi: true,
            routes: [
              { method: "GET", match: "/storage/v1/bucket", body: [] },
              { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
            ],
          });
          yield* seedBuckets(BARE_REMOTE).pipe(Effect.provide(layer));
          expect(managementRequests.map(({ method, url }) => `${method} ${url}`)).toEqual([
            `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
          ]);
          assertPermissionDrift({
            command: "seed buckets",
            activeFlags: { remote: true },
            requests: managementRequests,
          });
        }),
      ),
    ),
  );

  it.effect("makes no Management API request for the local target", () =>
    Effect.gen(function* () {
      const { layer, requests, managementRequests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        recordManagementApi: true,
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
        ],
      });
      const fs = yield* FileSystem.FileSystem;
      yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer));
      expect(requests.length).toBeGreaterThan(0);
      expect(managementRequests).toEqual([]);
      expect(yield* fs.exists(`${tmp.current}/supabase/.temp/linked-project.json`)).toBe(false);
      assertPermissionDrift({
        command: "seed buckets",
        requests: managementRequests,
        exact: true,
      });
    }).pipe(seedScenario),
  );

  describeDbTargetSelection("seed buckets", {
    dbUrl: false,
    workdir: () => tmp.current,
    around: seedScenario,
    attempt: ({ workdir, args, target }) =>
      Effect.gen(function* () {
        const ctx = yield* setupSeedBuckets(workdir, {
          toml: "[storage.buckets.test]\npublic = true\n",
          args,
          branches: [storageTestBranch("feature-x")],
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [] },
            { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
          ],
        });
        return {
          layer: ctx.layer,
          out: ctx.out,
          run: seedBuckets({ ...DEFAULT_FLAGS, ...target }),
          target: () => storageTargetOf(ctx.requests),
          cachedRef: () => ctx.linkedCache.cachedRef,
          branchLookups: () => branchLookupsOf(ctx.managementCalls),
        };
      }),
  });

  it.effect("--local=false stays on the local path", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        args: ["seed", "buckets", "--local=false"],
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
        ],
      });
      const exit = yield* seedBuckets(NO_TARGET).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      // Asserts "some request happened, not the remote host" — keeps this
      // independent of the loopback host env.
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.url.startsWith("http://"))).toBe(true);
      expect(requests.some((r) => r.url.includes("supabase.co"))).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect("--remote fails before any Storage call when the api-keys list is empty", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        projectRef: VALID_REF,
        apiKeys: [],
        args: ["seed", "buckets", "--remote"],
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(BARE_REMOTE).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("Anon key not found.");
      }
      expect(requests.some((r) => r.url.includes("/storage/v1/"))).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect("--remote surfaces tenant.GetApiKeys auth error on a non-200 api-keys response", () =>
    Effect.gen(function* () {
      // A non-200 api-keys response maps to `StorageAuthTokenError` with
      // "Authorization failed for the access token and project ref pair", not
      // the generic "unexpected get api keys status" message.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        projectRef: VALID_REF,
        apiKeysFail: statusCodeFailure(401),
        args: ["seed", "buckets", "--remote"],
        routes: [{ method: "GET", match: "/storage/v1/bucket", body: [] }],
      });
      const exit = yield* seedBuckets(BARE_REMOTE).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("StorageAuthTokenError");
        expect(causeText).toContain(
          "Authorization failed for the access token and project ref pair",
        );
        expect(causeText).not.toContain("unexpected get api keys status");
      }
      expect(requests.some((r) => r.url.includes("/storage/v1/"))).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect("caches the linked project on --remote but not on local", () =>
    Effect.gen(function* () {
      // Gated on a non-empty resolved ref: --remote writes the linked-project
      // cache and group identify; the local path does not.
      const linked = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        projectRef: VALID_REF,
        args: ["seed", "buckets", "--remote"],
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
        ],
      });
      const local = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
        ],
      });
      yield* seedBuckets(BARE_REMOTE).pipe(Effect.provide(linked.layer), Effect.exit);
      expect(linked.linkedCache.cached).toBe(true);
      expect(linked.linkedCache.cachedRef).toBe(VALID_REF);

      yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(local.layer), Effect.exit);
      expect(local.linkedCache.cached).toBe(false);
    }).pipe(seedScenario),
  );

  it.effect("--remote uses SUPABASE_AUTH_SERVICE_ROLE_KEY env var when set", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_AUTH_SERVICE_ROLE_KEY",
        "env-service-role-key",
        Effect.gen(function* () {
          const flags: BucketsFlags = BARE_REMOTE;
          const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
            toml: "[storage.buckets.test]\npublic = true\n",
            projectRef: VALID_REF,
            args: ["seed", "buckets", "--remote"],
            routes: [
              { method: "GET", match: "/storage/v1/bucket", body: [] },
              { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
            ],
          });
          const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(requests.every((r) => r.headers["apikey"] === "env-service-role-key")).toBe(true);
        }),
      ),
    ),
  );

  it.effect("--remote falls back to the project's service-role key when the env var is empty", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_AUTH_SERVICE_ROLE_KEY",
        "",
        Effect.gen(function* () {
          const flags: BucketsFlags = BARE_REMOTE;
          const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
            toml: "[storage.buckets.test]\npublic = true\n",
            projectRef: VALID_REF,
            args: ["seed", "buckets", "--remote"],
            routes: [
              { method: "GET", match: "/storage/v1/bucket", body: [] },
              { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
            ],
          });
          const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(requests.length).toBeGreaterThan(0);
          expect(requests.every((r) => r.headers["apikey"] === "test-service-role-key")).toBe(true);
        }),
      ),
    ),
  );

  it.effect("upserts analytics buckets when analytics.enabled and --remote", () =>
    Effect.gen(function* () {
      const flags: BucketsFlags = BARE_REMOTE;
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          "[storage.analytics]",
          "enabled = true",
          "[storage.analytics.buckets.analytics-bucket]",
          "[storage.buckets.test]",
          "public = true",
        ].join("\n"),
        projectRef: VALID_REF,
        args: ["seed", "buckets", "--remote"],
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
          { method: "GET", match: "/storage/v1/iceberg/bucket", body: [] },
          { method: "POST", match: "/storage/v1/iceberg/bucket", body: {} },
        ],
      });
      const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Updating analytics buckets...");
      expect(out.stderrText).toContain("Creating analytics bucket: analytics-bucket");
      expect(
        requests.some((r) => r.method === "POST" && r.url.includes("/storage/v1/iceberg/bucket")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("does not upsert analytics buckets on local runs", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          "[storage.analytics]",
          "enabled = true",
          "[storage.analytics.buckets.analytics-bucket]",
          "[storage.buckets.test]",
          "public = true",
        ].join("\n"),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.every((r) => !r.url.includes("/iceberg/"))).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("prunes a stale analytics bucket after the single hosted confirmation", () =>
    Effect.gen(function* () {
      const flags: BucketsFlags = BARE_REMOTE;
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          "[storage.analytics]",
          "enabled = true",
          "[storage.analytics.buckets.keep-analytics]",
          "[storage.buckets.test]",
          "public = true",
        ].join("\n"),
        projectRef: VALID_REF,
        args: ["seed", "buckets", "--remote"],
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
          {
            method: "GET",
            match: "/storage/v1/iceberg/bucket",
            body: [
              { name: "keep-analytics", id: "keep-analytics" },
              { name: "stale-analytics", id: "stale-analytics" },
            ],
          },
          { method: "DELETE", match: "/storage/v1/iceberg/bucket/stale-analytics", body: {} },
        ],
        confirm: [true],
      });
      const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Pruning analytics bucket: stale-analytics");
      expect(out.stderrText).toContain(
        `Delete analytics buckets not declared in ${join(tmp.current, "supabase", "config.toml")}: stale-analytics`,
      );
      expect(out.promptConfirmCalls.map((call) => call.message)).toEqual(["Seed storage buckets?"]);
      expect(
        requests.some(
          (r) => r.method === "DELETE" && r.url.includes("/iceberg/bucket/stale-analytics"),
        ),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect(
    "overwrites an existing hosted bucket under one confirmation, with no per-bucket prompt",
    () =>
      Effect.gen(function* () {
        const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: "[storage.buckets.test]\npublic = true\n",
          projectRef: VALID_REF,
          args: ["seed", "buckets", "--remote"],
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [{ name: "test", id: "test" }] },
            { method: "PUT", match: "/storage/v1/bucket/test", body: {} },
          ],
        });
        const exit = yield* seedBuckets(BARE_REMOTE).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(out.stderrText).toContain("Overwrite the properties of buckets: test");
        expect(out.promptConfirmCalls.map((call) => call.message)).toEqual([
          "Seed storage buckets?",
        ]);
        expect(requests.some((r) => r.method === "PUT")).toBe(true);
        expect(
          requests.filter((r) => r.method === "GET" && r.url.endsWith("/storage/v1/bucket")),
        ).toHaveLength(1);
      }).pipe(seedScenario),
  );

  it.effect("announces the local stack target and asks for no consent", () =>
    Effect.gen(function* () {
      const { layer, out } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Target: local stack (");
      expect(out.promptConfirmCalls).toEqual([]);
    }).pipe(seedScenario),
  );

  it.effect("--remote fails when the project is not linked", () =>
    Effect.gen(function* () {
      const flags: BucketsFlags = BARE_REMOTE;
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.test]\npublic = true\n",
        linkedFails: true,
        args: ["seed", "buckets", "--remote"],
        routes: [],
      });
      const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("succeeds on the TLS local path and uses an https base URL", () =>
    seedScenario(
      // The mock replaces HttpClient.HttpClient directly (bypassing fetch), so
      // real TLS cert verification isn't exercised here — this only confirms the
      // embedded-CA resolution path doesn't throw and the gateway is called with
      // https:// URLs.
      withEnvVar(
        "SUPABASE_SERVICES_HOSTNAME",
        "localhost",
        Effect.gen(function* () {
          const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
            toml: "[api]\nport = 54321\n[api.tls]\nenabled = true\n[storage.buckets.images]\npublic = true\n",
            routes: [
              { method: "GET", match: "/storage/v1/bucket", body: [] },
              { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
            ],
          });
          const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(requests.every((r) => r.url.startsWith("https://localhost:54321"))).toBe(true);
        }),
      ),
    ),
  );

  it.effect("reads cert_path and key_path from disk when both api.tls paths are set", () =>
    Effect.gen(function* () {
      // Writes a dummy CA PEM and key to disk; both must be present and readable
      // for the handler to succeed.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const certContent = "-----BEGIN CERTIFICATE-----\nZHVtbXk=\n-----END CERTIFICATE-----\n";
      const keyContent = "-----BEGIN PRIVATE KEY-----\nZHVtbXk=\n-----END PRIVATE KEY-----\n";
      yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "custom-ca.crt"), certContent);
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "custom-ca.key"), keyContent);
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api]\nport = 54321\n[api.tls]\nenabled = true\ncert_path = "custom-ca.crt"\nkey_path = "custom-ca.key"\n[storage.buckets.docs]\npublic = false\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "docs" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(
        requests.some((r) => r.method === "POST" && r.url.includes("/storage/v1/bucket")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("re-roots an absolute cert_path/key_path under supabase/", () =>
    Effect.gen(function* () {
      // An absolute-looking "/tmp/kong.crt" is resolved relative to supabase/,
      // not the real /tmp — we only write the cert/key under supabase/tmp/, so
      // a handler that read the literal /tmp path would fail here.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const certContent = "-----BEGIN CERTIFICATE-----\nZHVtbXk=\n-----END CERTIFICATE-----\n";
      const keyContent = "-----BEGIN PRIVATE KEY-----\nZHVtbXk=\n-----END PRIVATE KEY-----\n";
      yield* fs.makeDirectory(path.join(tmp.current, "supabase", "tmp"), { recursive: true });
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "tmp", "kong.crt"), certContent);
      yield* fs.writeFileString(path.join(tmp.current, "supabase", "tmp", "kong.key"), keyContent);
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api]\nport = 54321\n[api.tls]\nenabled = true\ncert_path = "/tmp/kong.crt"\nkey_path = "/tmp/kong.key"\n[storage.buckets.docs]\npublic = false\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "docs" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(
        requests.some((r) => r.method === "POST" && r.url.includes("/storage/v1/bucket")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("--remote merges [remotes.*] storage config override before seeding", () =>
    Effect.gen(function* () {
      // The remote block overrides `base.public` to false and adds a `remote`
      // bucket; `mergeRemoteConfig` merges subtrees recursively rather than
      // replacing [storage.buckets] wholesale, so both buckets are seeded.
      const remoteRef = VALID_REF;
      const flags: BucketsFlags = BARE_REMOTE;
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          'project_id = "test"',
          "[storage.buckets.base]",
          "public = true",
          `[remotes.production]`,
          `project_id = "${remoteRef}"`,
          "[remotes.production.storage.buckets.base]",
          "public = false",
          "[remotes.production.storage.buckets.remote]",
          "public = false",
        ].join("\n"),
        projectRef: remoteRef,
        args: ["seed", "buckets", "--remote"],
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: {} },
        ],
      });
      const exit = yield* seedBuckets(flags).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Loading config override: [remotes.production]");
      expect(out.stderrText).toContain("Creating Storage bucket: base");
      expect(out.stderrText).toContain("Creating Storage bucket: remote");
      expect(
        requests.filter((r) => r.method === "POST" && r.url.includes("/storage/v1/bucket")),
      ).toHaveLength(2);
    }).pipe(seedScenario),
  );

  it.effect("local run uses base config (no [remotes.*] merge)", () =>
    Effect.gen(function* () {
      const remoteRef = VALID_REF;
      const { layer, out, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          'project_id = "test"',
          "[storage.buckets.base]",
          "public = true",
          "[remotes.production]",
          `project_id = "${remoteRef}"`,
          "[remotes.production.storage.buckets.remote]",
          "public = false",
        ].join("\n"),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "base" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain("Creating Storage bucket: base");
      expect(out.stderrText).not.toContain("Creating Storage bucket: remote");
      expect(
        requests.some((r) => r.method === "POST" && r.url.includes("/storage/v1/bucket")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect("fails with exact error message on an invalid bucket name", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        // "good-name" is valid; "bad/name" contains "/" which is not in the allowed set.
        toml: [
          "[storage.buckets.good-name]",
          "public = true",
          '[storage.buckets."bad/name"]',
          "public = false",
        ].join("\n"),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: {} },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain(
          "Invalid Bucket name: bad/name. Only lowercase letters, numbers, dots, hyphens, and spaces are allowed. (^(\\w|!|-|\\.|\\*|'|\\(|\\)| |&|\\$|@|=|;|:|\\+|,|\\?)*$)",
        );
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("accepts valid bucket names that use allowed special characters", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: [
          '[storage.buckets."my.bucket"]',
          "public = true",
          '[storage.buckets."my-bucket"]',
          "public = true",
          '[storage.buckets."my_bucket"]',
          "public = true",
        ].join("\n"),
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: {} },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(3);
    }).pipe(seedScenario),
  );

  it.effect("local run: SUPABASE_AUTH_JWT_SECRET overrides auth.jwt_secret", () =>
    seedScenario(
      // Use a custom secret; the derived JWT will differ from the default secret's JWT.
      withEnvVar(
        "SUPABASE_AUTH_JWT_SECRET",
        "custom-jwt-secret-at-least-32-chars-long!",
        withEnvVar(
          "SUPABASE_AUTH_SERVICE_ROLE_KEY",
          undefined,
          Effect.gen(function* () {
            const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
              toml: [
                "[auth]",
                'jwt_secret = "toml-secret-should-be-ignored-when-env-set-xxxxx"',
                "[storage.buckets.media]",
                "public = true",
              ].join("\n"),
              routes: [
                { method: "GET", match: "/storage/v1/bucket", body: [] },
                { method: "POST", match: "/storage/v1/bucket", body: { name: "media" } },
              ],
            });
            const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
            expect(Exit.isSuccess(exit)).toBe(true);
            expect(
              requests.every((r) => (r.headers["authorization"] ?? "").startsWith("Bearer ey")),
            ).toBe(true);
          }),
        ),
      ),
    ),
  );

  it.effect("local run: SUPABASE_AUTH_SERVICE_ROLE_KEY overrides auth.service_role_key", () =>
    seedScenario(
      withEnvVar(
        "SUPABASE_AUTH_SERVICE_ROLE_KEY",
        "env-local-service-role-key",
        withEnvVar(
          "SUPABASE_AUTH_JWT_SECRET",
          undefined,
          Effect.gen(function* () {
            const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
              toml: [
                "[auth]",
                'service_role_key = "toml-key-should-be-ignored"',
                "[storage.buckets.media]",
                "public = true",
              ].join("\n"),
              routes: [
                { method: "GET", match: "/storage/v1/bucket", body: [] },
                { method: "POST", match: "/storage/v1/bucket", body: { name: "media" } },
              ],
            });
            const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
            expect(Exit.isSuccess(exit)).toBe(true);
            expect(
              requests.every((r) => r.headers["apikey"] === "env-local-service-role-key"),
            ).toBe(true);
          }),
        ),
      ),
    ),
  );

  it.effect("fails when cert_path is set but key_path is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "custom-ca.crt"),
        "-----BEGIN CERTIFICATE-----\nZHVtbXk=\n-----END CERTIFICATE-----\n",
      );
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api.tls]\nenabled = true\ncert_path = "custom-ca.crt"\n[storage.buckets.docs]\npublic = false\n',
        routes: [],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain(
          "Missing required field in config: api.tls.key_path",
        );
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("fails when key_path is set but cert_path is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "custom-ca.key"),
        "-----BEGIN PRIVATE KEY-----\nZHVtbXk=\n-----END PRIVATE KEY-----\n",
      );
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api.tls]\nenabled = true\nkey_path = "custom-ca.key"\n[storage.buckets.docs]\npublic = false\n',
        routes: [],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain(
          "Missing required field in config: api.tls.cert_path",
        );
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("fails when cert_path points to an unreadable file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api.tls]\nenabled = true\ncert_path = "missing-cert.crt"\nkey_path = "missing-key.key"\n[storage.buckets.docs]\npublic = false\n',
        routes: [],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to read TLS cert:");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("fails when key_path points to an unreadable file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
      // cert is readable, key is missing.
      yield* fs.writeFileString(
        path.join(tmp.current, "supabase", "custom-ca.crt"),
        "-----BEGIN CERTIFICATE-----\nZHVtbXk=\n-----END CERTIFICATE-----\n",
      );
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api.tls]\nenabled = true\ncert_path = "custom-ca.crt"\nkey_path = "missing-key.key"\n[storage.buckets.docs]\npublic = false\n',
        routes: [],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to read TLS key:");
      }
      expect(requests).toHaveLength(0);
    }).pipe(seedScenario),
  );

  it.effect("skips TLS validation when api.enabled is false", () =>
    Effect.gen(function* () {
      // Cert/key pairing is validated only when api.enabled is true, so a config
      // with api.enabled=false and only cert_path set must not fail on the
      // missing key_path — it seeds normally.
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[api]\nenabled = false\n[api.tls]\nenabled = true\ncert_path = "custom-ca.crt"\n[storage.buckets.docs]\npublic = false\n',
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "docs" } },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(
        requests.some((r) => r.method === "POST" && r.url.endsWith("/storage/v1/bucket")),
      ).toBe(true);
    }).pipe(seedScenario),
  );

  it.effect(
    "fails before the api-keys fetch when --workdir names a config-less subdirectory of a real ancestor project",
    () =>
      Effect.gen(function* () {
        // The ancestor project has a valid config.toml declaring a bucket; the
        // subdirectory has none of its own — an explicit --workdir must never
        // silently climb to the ancestor's config.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
        yield* fs.writeFileString(
          path.join(tmp.current, "supabase", "config.toml"),
          'project_id = "test"\n[storage.buckets.test]\npublic = true\n',
        );
        const sub = path.join(tmp.current, "nested", "dir");
        yield* fs.makeDirectory(sub, { recursive: true });
        const { layer, requests, telemetry } = yield* setupSeedBuckets(sub, {
          explicitWorkdir: true,
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("SeedMissingProjectConfigError");
        }
        expect(requests).toHaveLength(0);
        expect(telemetry.flushed).toBe(true);
      }).pipe(seedScenario),
  );

  it.effect(
    "an explicit --workdir naming a directory that does not exist at all fails before any credential resolution",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const missing = path.join(tmp.current, "does-not-exist");
        const { layer, requests } = yield* setupSeedBuckets(missing, { explicitWorkdir: true });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("SeedWorkdirError");
          expect(causeText).toContain("failed to change workdir: chdir");
        }
        expect(requests).toHaveLength(0);
      }).pipe(seedScenario),
  );

  it.effect(
    "seedBucketsRun succeeds with a caller-supplied resolvedConfig even when cliSettings.explicitWorkdir is true",
    () =>
      Effect.gen(function* () {
        // `start`/`db reset` call `seedBucketsRun` directly with an
        // already-resolved `resolvedConfig`, bypassing `buckets.handler.ts`'s
        // `requireExplicitWorkdirProject` guard entirely — this proves that
        // reuse path stays untouched even when `explicitWorkdir` is true.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(tmp.current, "supabase"), { recursive: true });
        yield* fs.writeFileString(
          path.join(tmp.current, "supabase", "config.toml"),
          'project_id = "test"\n[storage.buckets.test]\npublic = true\n',
        );
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          explicitWorkdir: true,
          routes: [
            { method: "GET", match: "/storage/v1/bucket", body: [] },
            { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
          ],
        });
        const loaded = yield* loadCliConfig(tmp.current, {
          cliCompat: true,
          search: false,
        }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer]));
        if (loaded === null) {
          throw new Error("test setup: config.toml failed to load");
        }
        const exit = yield* seedBucketsRun({
          projectRef: "",
          emitSummary: false,
          interactive: false,
          resolvedConfig: { config: loaded.config, document: loaded.document },
        }).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(
          requests.some((r) => r.method === "POST" && r.url.endsWith("/storage/v1/bucket")),
        ).toBe(true);
      }).pipe(seedScenario),
  );
});

describe("stack backend", () => {
  const tmp = useTempWorkdir("supabase-seed-buckets-stack-");

  it.effect("creates buckets and uploads objects through the stack's api endpoint and JWT", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
        files: { "supabase/assets/a.txt": "hello" },
        stackBackend: true,
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
          { method: "POST", match: "/storage/v1/object/", body: {} },
        ],
      });
      const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.url.startsWith("http://127.0.0.1:59999"))).toBe(true);
      expect(
        requests.every(
          (r) => r.headers["apikey"] === generateLocalJwt(STORAGE_TEST_JWT_SECRET, "service_role"),
        ),
      ).toBe(true);
      expect(
        requests.some((r) => r.method === "POST" && r.url.endsWith("/storage/v1/bucket")),
      ).toBe(true);
      expect(requests.some((r) => r.url.includes("/storage/v1/object/"))).toBe(true);
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("names a missing --stack even when there is nothing to seed", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        stackBackend: true,
        stack: "feature",
        stackApi: { found: false },
      });
      const error = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
      expect(error).toMatchObject({
        message: 'The local stack "feature" does not exist for this project.',
      });
      expect(requests).toEqual([]);
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("names a stopped --stack instead of suggesting the default stack", () =>
    Effect.gen(function* () {
      const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        stackBackend: true,
        stack: "feature",
        stackApi: { lifecycle: "stopped" },
      });
      const error = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
      expect(error).toMatchObject({
        message: 'The local stack "feature" is not running.',
        suggestion: "Run supabase start --stack feature.",
      });
      expect(requests).toEqual([]);
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("keeps a failed Storage's restart advice on the --stack it selected", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        stackBackend: true,
        stack: "feature",
        stackApi: { storageState: "failed" },
      });
      const error = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
      expect(error).toMatchObject({
        suggestion: "Run supabase stack restart --stack feature, then retry.",
      });
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("keeps Storage's own advice for a --stack that is still starting", () =>
    Effect.gen(function* () {
      const { layer } = yield* setupSeedBuckets(tmp.current, {
        toml: "[storage.buckets.images]\npublic = true\n",
        stackBackend: true,
        stack: "feature",
        stackApi: { lifecycle: "starting" },
      });
      const error = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.flip);
      expect(error).toMatchObject({ suggestion: "The stack is still starting; retry shortly." });
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("seeds buckets without reading or writing supabase/.temp", () =>
    Effect.gen(function* () {
      const { layer, accessed } = yield* setupSeedBuckets(tmp.current, {
        toml: '[storage.buckets.images]\npublic = true\nobjects_path = "./assets"\n',
        files: { "supabase/assets/a.txt": "hello" },
        stackBackend: true,
        routes: [
          { method: "GET", match: "/storage/v1/bucket", body: [] },
          { method: "POST", match: "/storage/v1/bucket", body: { name: "images" } },
          { method: "POST", match: "/storage/v1/object/", body: {} },
        ],
      });
      yield* seedLegacyStateDecoys(tmp.current);

      yield* seedBuckets(DEFAULT_FLAGS).pipe(
        Effect.provide(Layer.merge(layer, projectStateModeLayer("stack"))),
      );

      expect(accessed.some((entry) => entry.endsWith("a.txt"))).toBe(true);
      expect(legacyStateAccesses(accessed)).toEqual([]);
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect("a malformed SUPABASE_API_PORT fails the config load under either backend", () =>
    Effect.gen(function* () {
      for (const stackBackend of [true, false]) {
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: 'project_id = "test"\n',
          files: { "supabase/.env": "SUPABASE_API_PORT=notaport\n" },
          stackBackend,
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("CliConfigValueError");
          expect(causeText).toContain("(sets api.port): expected a port (0-65535).");
        }
        expect(requests).toHaveLength(0);
      }
    }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect(
    "fails with StackStorageCapabilityError when Storage is disabled, before any request",
    () =>
      Effect.gen(function* () {
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: "[storage.buckets.images]\npublic = true\n",
          stackBackend: true,
          stackApi: { storageState: "disabled" },
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        const capability = failureErrors(exit).find(
          (error) => error instanceof StackStorageCapabilityError,
        );
        expect(capability).toBeInstanceOf(StackStorageCapabilityError);
        expect(capability?.suggestion).toContain("--exclude storage");
        expect(requests).toHaveLength(0);
      }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );

  it.effect(
    "fails with StackStorageUnavailableError when no stack is registered for the project",
    () =>
      Effect.gen(function* () {
        const { layer, requests } = yield* setupSeedBuckets(tmp.current, {
          toml: "[storage.buckets.images]\npublic = true\n",
          stackBackend: true,
          stackApi: { found: false },
        });
        const exit = yield* seedBuckets(DEFAULT_FLAGS).pipe(Effect.provide(layer), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        const unavailable = failureErrors(exit).find(
          (error) => error instanceof StackStorageUnavailableError,
        );
        expect(unavailable).toBeInstanceOf(StackStorageUnavailableError);
        expect(unavailable?.suggestion).toContain("supabase start");
        expect(requests).toHaveLength(0);
      }).pipe(Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );
});

describeHostedConsent("seed buckets", {
  api: storageConsentApi,
  setup: (workdir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${workdir}/supabase`, { recursive: true });
      yield* fs.writeFileString(
        `${workdir}/supabase/config.toml`,
        "[storage.buckets.test]\npublic = true\n",
      );
    }),
  invoke: ({ workdir }) => {
    const storage = storageConsentServices(workdir, [
      { method: "GET", match: "/storage/v1/bucket", body: [], persist: true },
      { method: "POST", match: "/storage/v1/bucket", body: { name: "test" } },
    ]);
    return {
      run: seedBuckets(remoteTarget(VALID_REF)).pipe(Effect.provide(storage.layer)),
      mutations: storage.writes,
    };
  },
});
