import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import { V1UpdateAuthServiceConfigOutput } from "@supabase/api/effect";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
  Schema,
} from "effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  cliConfigValuesTestLayer,
  configValuesLayer,
} from "../../../../tests/helpers/config-values-layer.ts";
import { mockOutput } from "../../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  DEFAULT_API_URL,
  VALID_REF,
  jsonResponse,
  statusCodeFailure,
  transportFailure,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApi,
  mockCommandPlatformApiService,
  type ApiHandler,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withEnvVar,
} from "../../../../tests/helpers/command-mocks.ts";
import { v2ProjectConfigResponse } from "../../../../tests/helpers/config-fixtures.ts";
import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import { mockRuntimeInfo, mockStdin, mockTty } from "../../../../tests/helpers/mocks.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import { realLinkedProjectCache } from "../../../../tests/helpers/permission-real-layers.ts";
import { YesFlag } from "../../../command-internal/global-flags.ts";
import {
  HostedMutationConsentRequiredError,
  HostedMutationDeclinedError,
} from "../../../command-internal/hosted-consent/hosted-consent.errors.ts";
import type { RemoteValue } from "../../../command-internal/target/remote-value.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { cliConfigProviderLayer } from "../../../shared/config/cli-config-provider.layer.ts";
import { secretDigestHex } from "./push.secret.ts";
import { configDiff } from "../diff/diff.handler.ts";
import { configPush } from "./push.handler.ts";

const tempRoot = useTempWorkdir("supabase-config-push-int-");

const REF = VALID_REF;
const API = "https://api.supabase.com";

const workdirPath = Effect.fnUntraced(function* (...segments: ReadonlyArray<string>) {
  const path = yield* Path.Path;
  return path.join(tempRoot.current, ...segments);
});

const writeWorkdirFile = Effect.fnUntraced(function* (
  segments: ReadonlyArray<string>,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* workdirPath(...segments);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, contents);
});

const makeWorkdirDirectory = Effect.fnUntraced(function* (...segments: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* workdirPath(...segments);
  yield* fs.makeDirectory(directory, { recursive: true });
  return directory;
});

type WorkdirSeed = Effect.Effect<
  unknown,
  PlatformError.PlatformError | Schema.SchemaError,
  FileSystem.FileSystem | Path.Path
>;

/** Writes `supabase/config.toml` and any `seed` files when the scenario's layer is built. */
const workdirFilesLayer = (toml: string, seed: WorkdirSeed = Effect.void) =>
  Layer.effectDiscard(
    Effect.andThen(writeWorkdirFile(["supabase", "config.toml"], toml), seed),
  ).pipe(Layer.provide(Platform.layer));

const jsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonText = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const v1TransportFailure = (description: string) =>
  Effect.fail(transportFailure(HttpClientRequest.get(DEFAULT_API_URL), description));

/** The shared v2 project-config fixture (schema-default baseline) — see `config-fixtures.ts`. */
const v2Response = v2ProjectConfigResponse;

const jsonRecord = Schema.Record(Schema.String, Schema.Unknown);
const asJsonRecord = Schema.decodeUnknownSync(jsonRecord);
const decodeJsonRecord = Schema.decodeUnknownEffect(jsonRecord);
const decodeJsonRecords = Schema.decodeUnknownEffect(Schema.Array(jsonRecord));
const isJsonRecord = Schema.is(jsonRecord);
const decodeChanges = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.StructWithRest(Schema.Struct({ path: Schema.Array(Schema.String) }), [jsonRecord]),
  ),
);
const decodeStrings = Schema.decodeUnknownEffect(Schema.Array(Schema.String));

/** Digests a plaintext the same way `resolveAuthSecrets` compares against, for building a remote
 *  response whose digest matches or mismatches a local secret value. */
function digestOf(plaintext: string): string {
  const digest = secretDigestHex(REF, plaintext, []);
  if (digest === undefined) {
    throw new Error("digestOf: plaintext must be non-empty and not an env() reference");
  }
  return digest;
}

// Shared test vector (also used by `vault-decrypt.unit.test.ts`/`push.secret.unit.test.ts`);
// decrypts to the plaintext "value".
const DOTENVX_PRIVATE_KEY = "7fd7210cef8f331ee8c55897996aaaafd853a2b20a4dc73d6d75759f65d2a7eb";
const DOTENVX_ENCRYPTED_VALUE =
  "encrypted:BKiXH15AyRzeohGyUrmB6cGjSklCrrBjdesQlX1VcXo/Xp20Bi2gGZ3AlIqxPQDmjVAALnhZamKnuY73l8Dz1P+BYiZUgxTSLzdCvdYUyVbNekj2UudbdUizBViERtZkuQwZHIv/";

// Schema-valid response for the postgrest PATCH when routed through the real typed client
// (`setup()` below); the body itself is never asserted on, only its schema-validity.
const POSTGREST_WRITE_RESPONSE = {
  db_schema: "",
  db_extra_search_path: "",
  max_rows: 0,
  db_pool: null,
  db_pool_acquisition_timeout: null,
  db_pool_max_lifetime: null,
  db_pool_max_idletime: null,
};

/**
 * Every non-nullable field `V1UpdateAuthServiceConfigOutput` requires a
 * concrete value for — the rest of its ~230 fields accept `T | null`, so
 * `null` satisfies them without hand-authoring the whole record.
 */
const AUTH_WRITE_RESPONSE_NON_NULLABLE: Readonly<Record<string, unknown>> = {
  mailer_otp_exp: 3600,
  passkey_enabled: false,
  mfa_phone_otp_length: 6,
  sms_otp_length: 6,
  oauth_server_enabled: false,
  oauth_server_allow_dynamic_registration: false,
  custom_oauth_enabled: false,
  custom_oauth_max_providers: 0,
};

/** Schema-valid `V1UpdateAuthServiceConfigOutput` body for the auth PATCH when it's routed
 *  through the real typed client (`setup()` below). */
function authWriteResponseFixture(): Record<string, unknown> {
  const fixture: Record<string, unknown> = {};
  for (const key of Object.keys(V1UpdateAuthServiceConfigOutput.fields)) {
    fixture[key] =
      key in AUTH_WRITE_RESPONSE_NON_NULLABLE ? AUTH_WRITE_RESPONSE_NON_NULLABLE[key] : null;
  }
  return fixture;
}

// Branch-target fixtures — every ref below is exactly 20 lowercase letters
// (`BRANCH_PROJECT_REF_PATTERN`), distinct from `REF` and from each other, so this file can model
// a branch, its parent, and an unrelated project simultaneously.
const BRANCH_REF = "cccccccccccccccccccc";
const PARENT_REF = "pppppppppppppppppppp";
const PROBE_REF = "zzzzzzzzzzzzzzzzzzzz";
const UUID_TARGET_REF = "rrrrrrrrrrrrrrrrrrrr";
const BRANCH_UUID = "11111111-1111-4111-8111-111111111111";

/**
 * Schema-valid `V1GetProjectOutput` fixture for the live target-detection probe. The default
 * `project` route response has an empty `name`.
 */
const PUSH_TEST_PROJECT = {
  id: REF,
  ref: REF,
  name: "",
  organization_id: "org_test",
  organization_slug: "test-org",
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

/** `V1ListAllBranchesOutput` item — the best-effort branch-name lookup
 * (`findBranchName`) matches on `project_ref`. */
const BRANCH_LIST_ITEM = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "feat-x",
  project_ref: BRANCH_REF,
  parent_project_ref: PARENT_REF,
  region: "us-east-1",
  is_default: false,
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: false,
};

/** `V1GetABranch` body for a branch-name `--remote` lookup. */
const BRANCH_BY_NAME = {
  id: BRANCH_UUID,
  name: "staging",
  project_ref: BRANCH_REF,
  parent_project_ref: REF,
  region: "us-east-1",
  is_default: false,
  persistent: true,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: false,
};

/** The production branch's list row; its project_ref is the parent's own. */
const DEFAULT_BRANCH = {
  ...BRANCH_BY_NAME,
  name: "main",
  project_ref: REF,
  is_default: true,
};

/** `V1GetABranchConfig` body for a UUID `--remote` lookup. */
const BRANCH_CONFIG = {
  ref: UUID_TARGET_REF,
  region: "us-east-1",
  postgres_version: "15",
  postgres_engine: "15",
  release_channel: "ga",
  status: "ACTIVE_HEALTHY",
  db_host: "h",
  db_port: 5432,
};

const writeLinkedProjectRefFile = (ref: string) =>
  writeWorkdirFile(["supabase", ".temp", "project-ref"], ref);

const writeLinkedProjectCacheFile = Effect.fnUntraced(function* (json: Record<string, unknown>) {
  yield* writeWorkdirFile(["supabase", ".temp", "linked-project.json"], yield* jsonText(json));
});

interface SetupOptions {
  readonly toml: string;
  readonly v2?: { status: number; body: unknown } | { status: 200; malformedJson: true } | "fail";
  readonly addons?: { status: number; body: unknown };
  readonly postgrestPatch?: { status: number; body: unknown } | "fail";
  readonly postgresPatch?: { status: number; body: unknown } | "fail";
  /** `V1UpdateStorageConfigOutput` is `Schema.Void` — the response body is never decoded, so any status/body pair proves the point. */
  readonly storagePatch?: { status: number; body: unknown } | "fail";
  /** Defaults to a schema-valid `authWriteResponseFixture()` — override the body/status to
   *  exercise a failure, while still validating the auth PATCH's request body through the real
   *  typed client (`V1UpdateAuthServiceConfigInput`). */
  readonly authPatch?: { status: number; body: unknown } | "fail";
  readonly format?: "text" | "json" | "stream-json";
  readonly yes?: boolean;
  readonly confirm?: ReadonlyArray<boolean>;
  readonly interactive?: boolean;
  /** stdin interactivity; defaults to a TTY so prompt-driven tests reach the confirm. */
  readonly stdinIsTty?: boolean;
  /** Working directory the handler runs from; defaults to the temp project root. */
  readonly runtimeCwd?: string;
  /** cliSettings.workdir override (what `--workdir` resolves to); defaults to the temp project root. */
  readonly workdir?: string;
  /** cliSettings.explicitWorkdir override — true iff --workdir/SUPABASE_WORKDIR was set verbatim. */
  readonly explicitWorkdir?: boolean;
  // Live target-detection probe and branch-name/UUID resolution. Defaults keep every
  // plain-project scenario working without opting in: the project probe succeeds with an
  // unnamed project, and branch-lookup endpoints degrade to "not found"/empty rather than
  // hanging or decode-erroring. `"fail"` simulates a transport failure, distinct from a status.
  readonly project?: { status: number; body: unknown } | "fail";
  readonly branchList?: { status: number; body: unknown } | "fail";
  readonly branchById?: { status: number; body: unknown };
  /**
   * `cliSettings.projectId` override — defaults to `Option.some(REF)`. Pass `Option.none()` so
   * ref resolution falls through to the `.temp/project-ref` file, or `Option.some(<ref>)` to
   * model an env override distinct from any linked-state files.
   */
  readonly projectId?: Option.Option<string>;
  /** Extra workdir files (linked-project state) written alongside `config.toml`. */
  readonly seed?: WorkdirSeed;
  /** Answers the project picker with `REF` and writes the linked-project cache through the real
   *  cache layer. */
  readonly pickerAndRealCache?: boolean;
}

type PushApiRoutes = Pick<
  SetupOptions,
  | "v2"
  | "addons"
  | "postgrestPatch"
  | "postgresPatch"
  | "storagePatch"
  | "authPatch"
  | "project"
  | "branchList"
  | "branchById"
>;

function pushApiHandler(
  opts: PushApiRoutes,
): (request: Parameters<ApiHandler>[0]) => ReturnType<ApiHandler> {
  return (request) => {
    const url = request.url;
    if (url.includes("/billing/addons")) {
      const a = opts.addons ?? {
        status: 200,
        body: { selected_addons: [], available_addons: [] },
      };
      return Effect.succeed(jsonResponse(request, a.status, a.body));
    }
    if (url.includes("/v2/projects/")) {
      if (opts.v2 === "fail") {
        return Effect.fail(transportFailure(request));
      }
      if (opts.v2 !== undefined && "malformedJson" in opts.v2) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("{not valid json", {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      }
      const v2 = opts.v2 ?? { status: 200, body: v2Response() };
      return Effect.succeed(jsonResponse(request, v2.status, v2.body));
    }
    if (url.includes("/postgrest")) {
      if (opts.postgrestPatch === "fail") {
        return Effect.fail(transportFailure(request));
      }
      const p = opts.postgrestPatch ?? { status: 200, body: POSTGREST_WRITE_RESPONSE };
      return Effect.succeed(jsonResponse(request, p.status, p.body));
    }
    if (url.includes("/config/database/postgres")) {
      if (opts.postgresPatch === "fail") {
        return Effect.fail(transportFailure(request));
      }
      const p = opts.postgresPatch ?? { status: 200, body: {} };
      return Effect.succeed(jsonResponse(request, p.status, p.body));
    }
    if (url.includes("/config/storage")) {
      if (opts.storagePatch === "fail") {
        return Effect.fail(transportFailure(request));
      }
      const p = opts.storagePatch ?? { status: 200, body: {} };
      return Effect.succeed(jsonResponse(request, p.status, p.body));
    }
    if (url.includes("/config/auth")) {
      if (opts.authPatch === "fail") {
        return Effect.fail(transportFailure(request));
      }
      const p = opts.authPatch ?? { status: 200, body: authWriteResponseFixture() };
      return Effect.succeed(jsonResponse(request, p.status, p.body));
    }
    if (url.includes("/network-restrictions/apply")) {
      return Effect.succeed(
        jsonResponse(request, 200, { entitlement: "allowed", config: {}, status: "applied" }),
      );
    }
    if (url.includes("/ssl-enforcement")) {
      return Effect.succeed(
        jsonResponse(request, 200, {
          currentConfig: { database: true },
          appliedSuccessfully: true,
        }),
      );
    }
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/projects") {
      return Effect.succeed(jsonResponse(request, 200, [PUSH_TEST_PROJECT]));
    }
    // Live target-detection probe: a bare project ref defaults to a schema-valid, unnamed
    // project, so plain-project scenarios keep working without opting in.
    if (/^\/v1\/projects\/[a-z0-9-]+$/.test(pathname)) {
      if (opts.project === "fail") {
        return Effect.fail(transportFailure(request));
      }
      const p = opts.project ?? { status: 200, body: PUSH_TEST_PROJECT };
      return Effect.succeed(jsonResponse(request, p.status, p.body));
    }
    // Branch resolution + the best-effort branch-name lookup — defaults degrade to
    // "not found"/empty rather than hanging.
    if (/^\/v1\/projects\/[a-z0-9-]+\/branches$/.test(pathname)) {
      if (opts.branchList === "fail") {
        return Effect.fail(transportFailure(request));
      }
      const b = opts.branchList ?? { status: 200, body: [] };
      return Effect.succeed(jsonResponse(request, b.status, b.body));
    }
    if (/^\/v1\/branches\/[0-9a-f-]+$/.test(pathname)) {
      const b = opts.branchById ?? { status: 404, body: {} };
      return Effect.succeed(jsonResponse(request, b.status, b.body));
    }
    // Anything else (webhooks) — succeed with an empty body.
    return Effect.succeed(jsonResponse(request, 200, {}));
  };
}

/**
 * Real-client setup, routed by URL — for scenarios writing only `api` (PATCH /postgrest) and
 * `db.settings` (PATCH /config/database/postgres), whose response schemas are simple enough to
 * satisfy without hand-decoding a ~200-field record. The v2 project-config read always goes
 * through this same mock.
 */
function setup(opts: SetupOptions) {
  const out = mockOutput({
    format: opts.format ?? "text",
    promptConfirmResponses: opts.confirm,
    ...(opts.pickerAndRealCache === true ? { promptSelectResponses: [REF] } : {}),
    interactive:
      opts.interactive ?? ((opts.format ?? "text") === "text" && (opts.stdinIsTty ?? true)),
  });
  const api = mockCommandPlatformApi({ handler: pushApiHandler(opts) });
  const telemetry = mockTelemetryStateTracked();
  const linkedProjectCache = mockLinkedProjectCacheTracked();
  const cliSettings = mockCommandSettings({
    workdir: opts.workdir ?? tempRoot.current,
    explicitWorkdir: opts.explicitWorkdir ?? false,
    ...(opts.projectId === undefined ? {} : { projectId: opts.projectId }),
  });
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api,
      cliSettings,
      runtimeInfo: mockRuntimeInfo({ cwd: opts.runtimeCwd ?? tempRoot.current }),
      telemetry: telemetry.layer,
      linkedProjectCache:
        opts.pickerAndRealCache === true
          ? realLinkedProjectCache({ httpClient: api.httpClientLayer, cliSettings })
          : linkedProjectCache.layer,
      tty: mockTty({
        stdinIsTty: opts.stdinIsTty ?? true,
        stdoutIsTty:
          (opts.format ?? "text") === "text" &&
          (opts.stdinIsTty ?? true) &&
          (opts.interactive ?? true),
      }),
    }),
    mockStdin(opts.stdinIsTty ?? true),
    Layer.succeed(YesFlag, opts.yes ?? false),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
    workdirFilesLayer(opts.toml, opts.seed),
    cliConfigProviderLayer,
    configValuesLayer({ output: out.layer }),
  );
  return { layer, out, api, telemetry, linkedProjectCache };
}

describe("config push integration", () => {
  it.effect("pushes local config (text) and surfaces a PATCH failure", () => {
    // Uses the real typed client: the sparse body (`encodeApiBody` omits unchanged keys) must
    // clear `V1UpdatePostgrestServiceConfigInput`'s schema before the mocked 500 is reached.
    const { layer, out } = setup({
      toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
      yes: true,
      postgrestPatch: { status: 500, body: { message: "boom" } },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ConfigPushApiUpdateStatusError");
      }
      expect(out.stderrText).toContain(`Target: project ${REF}`);
      expect(out.stderrText).toContain("Would update API service with:");
    }).pipe(Effect.provide(layer));
  });

  it.effect("an api update transport failure maps to the network error", () => {
    const { layer } = setup({
      toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
      yes: true,
      postgrestPatch: "fail",
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ConfigPushApiUpdateNetworkError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("names supabase/config.toml on malformed config.toml, before any network call", () => {
    const { layer, api } = setup({ toml: "malformed", yes: true });
    return Effect.gen(function* () {
      const message = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.catchTag("ConfigPushLoadConfigError", (error) => Effect.succeed(error.message)),
      );
      expect(message).toBe(
        `failed to parse ${tempRoot.current}/supabase/config.toml: Invalid TOML document: incomplete key-value: cannot find end of key (line 1, column 1)`,
      );
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("names supabase/config.json (not config.toml) on a malformed config.json", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) => Effect.succeed(jsonResponse(request, 200, { available_addons: [] })),
    });
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        runtimeInfo: mockRuntimeInfo({ cwd: tempRoot.current }),
      }),
      mockStdin(true),
      Layer.succeed(YesFlag, true),
      Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
      cliConfigValuesTestLayer,
    );
    return Effect.gen(function* () {
      yield* writeWorkdirFile(["supabase", "config.json"], "{not valid json");
      const message = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.catchTag("ConfigPushLoadConfigError", (error) => Effect.succeed(error.message)),
      );
      expect(message).toBe(
        `failed to parse ${tempRoot.current}/supabase/config.json: Invalid symbol (line 1, column 2)`,
      );
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("merges a matching [remotes.*] block over the base and pushes it", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"
[api]
enabled = true
schemas = ["public"]

[remotes.staging]
project_id = "${REF}"
[remotes.staging.api]
schemas = ["public", "remote_schema"]
`,
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            api: { ...asJsonRecord(a["api"]), db_schema: "public" },
          }),
        }),
      },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).toContain("Loading config override: [remotes.staging]");
      expect(out.stderrText.indexOf("Loading config override: [remotes.staging]")).toBeLessThan(
        out.stderrText.indexOf("Comparison scope:"),
      );
      const update = api.requests.find((r) => r.method === "PATCH" && r.url.includes("/postgrest"));
      expect(update).toBeDefined();
      expect(update?.body).toMatchObject({ db_schema: "public,remote_schema" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("pushes the SUPABASE_API_SCHEMAS env override instead of the config.toml value", () => {
    const { layer, api } = setup({
      toml: `project_id = "test"
[api]
enabled = true
schemas = ["public"]
`,
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            api: { ...asJsonRecord(a["api"]), db_schema: "public" },
          }),
        }),
      },
    });
    return withEnvVar(
      "SUPABASE_API_SCHEMAS",
      "public,env_schema",
      Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/postgrest"),
        );
        expect(update?.body).toMatchObject({ db_schema: "public,env_schema" });
      }),
    ).pipe(Effect.provide(layer));
  });

  const schemasToml = `project_id = "test"
[api]
enabled = true
schemas = ["public"]
`;
  const remoteSchemas = {
    status: 200,
    body: v2Response({
      attributes: (a) => ({
        ...a,
        api: { ...asJsonRecord(a["api"]), db_schema: "public" },
      }),
    }),
  };

  it.effect(
    "names a value the shell environment supplied in a stderr line, even with --yes",
    () => {
      const { layer, out } = setup({ toml: schemasToml, yes: true, v2: remoteSchemas });
      return withEnvVar(
        "SUPABASE_API_SCHEMAS",
        "public,env_schema",
        Effect.gen(function* () {
          yield* configPush({ remote: Option.none(), projectRef: Option.none() });
          expect(out.stderrText).toContain(
            "Pushing 1 value set by environment variables: api.schemas (SUPABASE_API_SCHEMAS)\n",
          );
          expect(out.stderrText).toContain("(from SUPABASE_API_SCHEMAS)");
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("names the project .env file that supplied a pushed value", () => {
    const { layer, out } = setup({ toml: schemasToml, yes: true, v2: remoteSchemas });
    return Effect.gen(function* () {
      yield* writeWorkdirFile(["supabase", ".env"], "SUPABASE_API_SCHEMAS=public,env_schema\n");
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).toContain(
        "Pushing 1 value set by environment variables: api.schemas (SUPABASE_API_SCHEMAS, supabase/.env)\n",
      );
      expect(out.stderrText).toContain("(from SUPABASE_API_SCHEMAS in supabase/.env)");
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints no environment line when the config file supplies every pushed value", () => {
    const { layer, out } = setup({
      toml: schemasToml.replace('["public"]', '["public", "file_schema"]'),
      yes: true,
      v2: remoteSchemas,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).not.toContain("set by environment variables");
      expect(out.stderrText).not.toContain("(from SUPABASE_");
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints no environment line when the env value already matches the project", () => {
    const { layer, out } = setup({ toml: schemasToml, yes: true, v2: remoteSchemas });
    return withEnvVar(
      "SUPABASE_API_SCHEMAS",
      "public",
      Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).not.toContain("set by environment variables");
      }),
    ).pipe(Effect.provide(layer));
  });

  it.effect("lists env-sourced paths in the machine payload", () => {
    const { layer, out } = setup({
      toml: schemasToml,
      yes: true,
      format: "json",
      v2: remoteSchemas,
    });
    return withEnvVar(
      "SUPABASE_API_SCHEMAS",
      "public,env_schema",
      Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const success = out.messages.find((message) => message.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["env_sourced"]).toEqual([
          {
            path: ["api", "schemas"],
            origin: { source: "shell", env_variable: "SUPABASE_API_SCHEMAS" },
          },
        ]);
      }),
    ).pipe(Effect.provide(layer));
  });

  it.effect(
    "config diff shows the value config push sends when an env value overrides a matched remote",
    () => {
      const { layer, out, api } = setup({
        toml: `${schemasToml}
[remotes.staging]
project_id = "${REF}"
[remotes.staging.api]
schemas = ["public", "remote_schema"]
`,
        yes: true,
        format: "json",
        v2: remoteSchemas,
      });
      return withEnvVar(
        "SUPABASE_API_SCHEMAS",
        "public,env_schema",
        Effect.gen(function* () {
          yield* configDiff({ remote: Option.none(), projectRef: Option.none(), exitCode: false });
          yield* configPush({ remote: Option.none(), projectRef: Option.none() });

          const diff = out.messages.find(
            (message) => isJsonRecord(message.data) && "changes" in message.data,
          );
          const data = yield* decodeJsonRecord(diff?.data);
          const changes = yield* decodeChanges(data["changes"]);
          const schemasChange = changes.find((change) => change.path.join(".") === "api.schemas");
          const diffLocal = yield* decodeStrings(schemasChange?.["local"]);
          const update = api.requests.find(
            (r) => r.method === "PATCH" && r.url.includes("/postgrest"),
          );
          expect(diffLocal).toEqual(["public", "env_schema"]);
          expect(update?.body).toMatchObject({ db_schema: diffLocal.join(",") });
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("selects the [remotes.*] block named by SUPABASE_REMOTES_<NAME>_PROJECT_ID", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"
[api]
enabled = true
schemas = ["public"]

[remotes.staging]
project_id = "aaaaaaaaaaaaaaaaaaaa"
[remotes.staging.api]
schemas = ["public", "remote_schema"]
`,
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            api: { ...asJsonRecord(a["api"]), db_schema: "public" },
          }),
        }),
      },
    });
    return withEnvVar(
      "SUPABASE_REMOTES_STAGING_PROJECT_ID",
      REF,
      Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain("Loading config override: [remotes.staging]");
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/postgrest"),
        );
        expect(update?.body).toMatchObject({ db_schema: "public,remote_schema" });
      }),
    ).pipe(Effect.provide(layer));
  });

  it.effect("aborts when two [remotes.*] blocks share the target project_id", () => {
    const { layer, api } = setup({
      toml: `project_id = "test"\n[remotes.a]\nproject_id = "${REF}"\n[remotes.b]\nproject_id = "${REF}"\n`,
      yes: true,
    });
    return Effect.gen(function* () {
      const message = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.catchTag("ConfigPushLoadConfigError", (error) => Effect.succeed(error.message)),
      );
      expect(message).toContain("duplicate project_id for [remotes.");
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when listing addons returns 503", () => {
    const { layer, api } = setup({
      toml: `project_id = "test"\n`,
      yes: true,
      addons: { status: 503, body: {} },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);

      expect(api.requests.some((r) => r.url.includes("/v2/projects/"))).toBe(false);
      assertPermissionDrift({ command: "config push", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports up-to-date when declared local values equal the v2 api block", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"
[api]
enabled = true
schemas = ["public", "graphql_public"]
extra_search_path = ["public", "extensions"]
max_rows = 1000
`,
      yes: true,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      // The scope line prints on every run, not just when a block is missing.
      expect(out.stderrText).toContain(
        "Comparison scope: api, auth, database, pooler, realtime, storage",
      );
      expect(out.stderrText).toContain("Remote API config is up to date.");
      expect(api.requests.some((r) => r.method === "PATCH" && r.url.includes("/postgrest"))).toBe(
        false,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports up-to-date when the project already has the Data API disabled", () => {
    const { layer, out, api } = setup({
      toml: 'project_id = "test"\n[api]\nenabled = false\n',
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            api: {
              ...asJsonRecord(a["api"]),
              db_schema: "pg_pgrst_no_exposed_schemas",
            },
          }),
        }),
      },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).toContain("Remote API config is up to date.");
      expect(api.requests.some((r) => r.method === "PATCH" && r.url.includes("/postgrest"))).toBe(
        false,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("re-enables a disabled Data API with the default schemas", () => {
    const { layer, api } = setup({
      toml: 'project_id = "test"\n[api]\nenabled = true\n',
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            api: {
              ...asJsonRecord(a["api"]),
              db_schema: "pg_pgrst_no_exposed_schemas",
            },
          }),
        }),
      },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = api.requests.find((r) => r.method === "PATCH" && r.url.includes("/postgrest"));
      expect(update).toBeDefined();
      expect(update?.body).toMatchObject({ db_schema: "public,graphql_public" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks one default-No question naming every changed service before writing", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"\n[api]\nmax_rows = 2000\n[auth]\nminimum_password_length = 12\n`,
      confirm: [true],
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.promptConfirmCalls).toHaveLength(1);
      expect(out.promptConfirmCalls[0]?.message).toContain("Push config changes to API and Auth");
      expect(out.promptConfirmCalls[0]?.opts?.defaultValue).toBe(false);
      expect(api.requests.filter((r) => r.method === "PATCH")).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("declining the question shows the diff but writes nothing", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"\n[api]\nmax_rows = 2000\n[auth]\nminimum_password_length = 12\n`,
      confirm: [false],
    });
    return Effect.gen(function* () {
      const error = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.flip,
      );
      expect(error).toBeInstanceOf(HostedMutationDeclinedError);
      expect(out.stderrText).toContain("api.max_rows [update]");
      expect(out.stderrText).toContain("auth.minimum_password_length [update]");
      expect(api.requests.some((r) => r.method === "PATCH")).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--yes echoes the confirmation with the target and pushes", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
      yes: true,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).toContain(
        `Confirmed by --yes: Push config changes to API on project ${REF}`,
      );
      expect(api.requests.some((r) => r.method === "PATCH" && r.url.includes("/postgrest"))).toBe(
        true,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("a project that already matches needs no consent, even unattended", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"\n`,
      format: "json",
      stdinIsTty: false,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.promptConfirmCalls).toHaveLength(0);
      expect(api.requests.some((r) => r.method !== "GET")).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  describe("email provider disable", () => {
    const DISABLE_TOML = 'project_id = "test"\n[auth.email]\nenabled = false\n';
    const EMAIL_WARNING =
      "Warning: auth.email.enabled = false turns off the email provider, so existing users can no longer sign in with email";
    const authPatch = (api: ReturnType<typeof setup>["api"]) =>
      api.requests.find((r) => r.method === "PATCH" && r.url.includes("/config/auth"));

    it.effect("warns after the update block and before the confirmation, then pushes", () => {
      const { layer, out, api } = setup({ toml: DISABLE_TOML, yes: true });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const block = out.stderrText.indexOf("auth.email.enable_signup [update]");
        const warning = out.stderrText.indexOf(EMAIL_WARNING);
        const confirmed = out.stderrText.indexOf("Confirmed by --yes: Push config changes to Auth");
        expect(block).toBeGreaterThanOrEqual(0);
        expect(warning).toBeGreaterThan(block);
        expect(confirmed).toBeGreaterThan(warning);
        expect(authPatch(api)?.body).toEqual({ external_email_enabled: false });
      }).pipe(Effect.provide(layer));
    });

    it.effect("the deprecated enable_signup still pushes the disable and warns on stderr", () => {
      const { layer, out, api } = setup({
        toml: 'project_id = "test"\n[auth.email]\nenable_signup = false\n',
        yes: true,
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const deprecation =
          "WARN: auth.email.enable_signup is deprecated and will be removed in v4, use auth.email.enabled instead.\n";
        const confirmed = out.stderrText.indexOf("Confirmed by --yes: Push config changes to Auth");
        expect(out.stderrText.split(deprecation)).toHaveLength(2);
        expect(out.stderrText.indexOf(deprecation)).toBeLessThan(confirmed);
        expect(out.stderrText).toContain(EMAIL_WARNING);
        expect(authPatch(api)?.body).toEqual({ external_email_enabled: false });
      }).pipe(Effect.provide(layer));
    });

    it.effect("re-enabling the provider prints no warning", () => {
      const { layer, out, api } = setup({
        toml: 'project_id = "test"\n[auth.email]\nenabled = true\n',
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: { ...asJsonRecord(a["auth"]), external_email_enabled: false },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).not.toContain("Warning:");
        expect(authPatch(api)?.body).toEqual({ external_email_enabled: true });
      }).pipe(Effect.provide(layer));
    });
  });

  it.effect(
    "does not climb to an ancestor project's config when --workdir names a subdirectory with no config of its own",
    () =>
      Effect.gen(function* () {
        const sub = yield* makeWorkdirDirectory("nested", "dir");
        const { layer, api, telemetry } = setup({
          toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
          yes: true,
          workdir: sub,
          explicitWorkdir: true,
        });
        const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.exit,
          Effect.provide(layer),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("ConfigPushLoadConfigError");
          expect(causeText).toContain("file not found");
          expect(causeText).not.toContain("supabase init");
          expect(causeText).toContain("--workdir/SUPABASE_WORKDIR");
          expect(causeText).toContain(sub);
        }
        expect(api.requests.some((r) => r.method === "PATCH" || r.method === "PUT")).toBe(false);
        expect(api.requests).toHaveLength(0);
        expect(telemetry.flushed).toBe(true);
      }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("a defaulted workdir with no project still points at supabase init", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) => Effect.succeed(jsonResponse(request, 200, { available_addons: [] })),
    });
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        runtimeInfo: mockRuntimeInfo({ cwd: tempRoot.current }),
      }),
      mockStdin(true),
      Layer.succeed(YesFlag, true),
      Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
      cliConfigValuesTestLayer,
    );
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("ConfigPushLoadConfigError");
        expect(causeText).toContain("supabase init");
      }
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "an explicit --workdir naming a directory that does not exist at all fails before target resolution",
    () =>
      Effect.gen(function* () {
        const missing = yield* workdirPath("does-not-exist");
        const { layer, api } = setup({
          toml: `project_id = "test"\n`,
          yes: true,
          workdir: missing,
          explicitWorkdir: true,
        });
        const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.exit,
          Effect.provide(layer),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("ConfigPushWorkdirError");
          expect(causeText).toContain("failed to change workdir: chdir");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect(
    "an explicit --workdir naming a regular file fails with the workdir error, not a confusing env-file error",
    () =>
      Effect.gen(function* () {
        yield* writeWorkdirFile(["not-a-directory"], "");
        const notADirectory = yield* workdirPath("not-a-directory");
        const { layer, api, telemetry } = setup({
          toml: `project_id = "test"\n`,
          yes: true,
          workdir: notADirectory,
          explicitWorkdir: true,
        });
        const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.exit,
          Effect.provide(layer),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("ConfigPushWorkdirError");
          expect(causeText).toContain("failed to change workdir: chdir");
          expect(causeText).toContain("not a directory");
        }
        expect(api.requests).toHaveLength(0);
        expect(telemetry.flushed).toBe(true);
      }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("emits a structured summary in json mode with every payload field", () => {
    const { layer, out } = setup({
      toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
      format: "json",
      yes: true,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const success = out.messages.find((m) => m.type === "success");
      expect(success).toBeDefined();
      const data = yield* decodeJsonRecord(success?.data);
      expect(data["schema_version"]).toBe(1);
      expect(data["project_ref"]).toBe(REF);
      expect(data["services"]).toEqual([
        { service: "api", status: "updated", changes: [["api", "max_rows"]] },
        { service: "db.settings", status: "up_to_date", changes: [] },
        { service: "db.network_restrictions", status: "disabled", changes: [] },
        { service: "db.ssl_enforcement", status: "disabled", changes: [] },
        { service: "auth", status: "up_to_date", changes: [] },
        { service: "storage", status: "up_to_date", changes: [] },
        { service: "experimental.webhooks", status: "disabled", changes: [] },
      ]);
      expect(data["unsupported"]).toEqual([]);
      expect(data["unmanaged"]).toEqual([]);
      expect(data["secrets"]).toEqual({
        sent: [],
        unchanged: [],
        not_set: [],
        gated: [],
        unencodable: [],
        skipped: [],
      });
      expect(data["remote_only"]).toBe(0);
      expect(data["scope"]).toEqual({
        present: ["api", "auth", "database", "pooler", "realtime", "storage"],
        missing: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry + linked-project cache on failure", () => {
    const { layer, telemetry, linkedProjectCache } = setup({
      toml: `project_id = "test"\n`,
      yes: true,
      addons: { status: 503, body: {} },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(Effect.exit);
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("directs a missing config file to supabase init, with exit 1", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) => Effect.succeed(jsonResponse(request, 200, { available_addons: [] })),
    });
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({ workdir: tempRoot.current }),
        runtimeInfo: mockRuntimeInfo({ cwd: tempRoot.current }),
      }),
      mockStdin(true),
      Layer.succeed(YesFlag, true),
      Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
      cliConfigValuesTestLayer,
    );
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const message = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.catchTag("ConfigPushLoadConfigError", (error) => Effect.succeed(error.message)),
      );
      expect(message).toBe(
        `failed to read supabase/config.toml, config.json or config.jsonc in ${tempRoot.current} or any parent directory: file not found. Run \`supabase init\` to create one.`,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends only the changed api key, leaving an undeclared leaf hands-off", () => {
    // Uses the real typed client: only `schemas`/`db_schema` changes here, and that lone key
    // must still clear `V1UpdatePostgrestServiceConfigInput`'s schema.
    const { layer, api, out } = setup({
      toml: `project_id = "test"\n[api]\nschemas = ["public", "graphql_public", "custom_schema"]\n`,
      format: "json",
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            api: { ...asJsonRecord(a["api"]), max_rows: 5 },
          }),
        }),
      },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = api.requests.find((r) => r.method === "PATCH" && r.url.includes("/postgrest"));
      expect(update).toBeDefined();
      expect(update?.body).toEqual({
        db_schema: "public,graphql_public,custom_schema",
      });
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      const services = yield* decodeJsonRecords(data["services"]);
      expect(services.find((s) => s["service"] === "api")).toEqual({
        service: "api",
        status: "updated",
        changes: [["api", "schemas"]],
      });
      expect(data["remote_only"]).toBe(1);

      assertPermissionDrift({ command: "config push", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends only the one differing db.settings key with PATCH", () => {
    const { layer, api } = setup({
      toml: `project_id = "test"
[db.settings]
shared_buffers = "256MB"
max_connections = 100
statement_timeout = "8s"
`,
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            database: {
              ...asJsonRecord(a["database"]),
              postgres_settings: {
                shared_buffers: "256MB",
                max_connections: 100,
                statement_timeout: "4s",
              },
            },
          }),
        }),
      },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const writes = api.requests.filter((r) => r.url.includes("/config/database/postgres"));
      expect(writes.map((r) => r.method)).toEqual(["PATCH"]);
      expect(writes[0]?.body).toEqual({ statement_timeout: "8s" });

      assertPermissionDrift({ command: "config push", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "pushes site_url, sessions.timebox, mfa.phone.max_frequency, and password_requirements through the REAL typed client",
    () => {
      // The real typed client validates against `V1UpdateAuthServiceConfigInput`, pinning
      // `sessions_timebox`/`mfa_phone_max_frequency` as numbers, not the declared duration
      // strings.
      const toml = `project_id = "test"
[auth]
site_url = "https://example.com"
password_requirements = "lower_upper_letters_digits"
[auth.sessions]
timebox = "24h"
[auth.mfa.phone]
max_frequency = "10s"
`;
      const { layer, api } = setup({ toml, yes: true });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
        );
        expect(update).toBeDefined();
        expect(update?.body).toEqual({
          site_url: "https://example.com",
          password_required_characters:
            "abcdefghijklmnopqrstuvwxyz:ABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789",
          sessions_timebox: 24,
          mfa_phone_max_frequency: 10,
        });

        assertPermissionDrift({ command: "config push", requests: api.requests });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("pushes sms.otp_expiry as sms_otp_exp through the REAL typed client", () => {
    // The v2 remote reports the platform default (`sms_otp_exp: 60`, from
    // `v2ProjectConfigResponse`), so only the declared local override should ship.
    const toml = `project_id = "test"
[auth.sms]
otp_expiry = 120
`;
    const { layer, api } = setup({ toml, yes: true });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = api.requests.find(
        (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
      );
      expect(update).toBeDefined();
      expect(update?.body).toEqual({ sms_otp_exp: 120 });
    }).pipe(Effect.provide(layer));
  });

  it.effect("routes db.pooler.pool_mode to the unsupported note, never a resource", () => {
    const { layer, out } = setup({
      toml: `project_id = "test"\n[db.pooler]\npool_mode = "session"\n`,
      format: "json",
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).toContain(
        "Note: 1 declared property has no Management API field and was not pushed: db.pooler.pool_mode (change it from the dashboard).",
      );
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      expect(data["unsupported"]).toEqual([["db", "pooler", "pool_mode"]]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "401 / 403 / 404 on the config read get purpose-written messages; other statuses stay generic",
    () => {
      const cases: ReadonlyArray<{ status: number; expect: ReadonlyArray<string> }> = [
        { status: 401, expect: ["Authentication failed", "supabase login"] },
        { status: 403, expect: ["Access denied for project", REF] },
        {
          status: 404,
          expect: [
            `Could not read configuration for project ${REF} (404)`,
            "supabase projects list",
            DEFAULT_API_URL,
          ],
        },
        { status: 500, expect: [`unexpected status 500: {"message":"boom"}`] },
      ];
      return Effect.gen(function* () {
        for (const testCase of cases) {
          const { layer } = setup({
            toml: `project_id = "test"\n`,
            yes: true,
            v2: { status: testCase.status, body: { message: "boom" } },
          });
          const message = yield* configPush({
            remote: Option.none(),
            projectRef: Option.none(),
          }).pipe(
            Effect.catchTag("ConfigPushConfigReadStatusError", (error) =>
              Effect.succeed(error.message),
            ),
            Effect.provide(layer),
          );
          for (const fragment of testCase.expect) {
            expect(message).toContain(fragment);
          }
        }
      });
    },
  );

  it.effect("a config-read transport failure maps to the read network error", () => {
    const { layer, telemetry } = setup({ toml: `project_id = "test"\n`, yes: true, v2: "fail" });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ConfigPushConfigReadNetworkError");
      }
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "an out-of-domain mapped value in the response keeps its typed parse error and pushes nothing",
    () => {
      const { layer, api } = setup({
        toml: `project_id = "test"\n`,
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              storage: { ...asJsonRecord(a["storage"]), file_size_limit: -1 },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("ProjectConfigParseError");
        }
        expect(
          api.requests.some(
            (r) => r.method === "PATCH" || r.method === "PUT" || r.method === "POST",
          ),
        ).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "aborts with ConfigPushConfigEmptyError when the response carries no block at all (D2)",
    () => {
      // An entirely empty `attributes` means `scope.present` is empty; the command must never
      // treat that as "everything is a fresh write" and aborts before touching any resource.
      const { layer, out, api } = setup({
        toml: `project_id = "test"\n`,
        yes: true,
        v2: { status: 200, body: v2Response({ attributes: () => ({}) }) },
      });
      return Effect.gen(function* () {
        const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("ConfigPushConfigEmptyError");
        }
        expect(out.stderrText).toContain(
          "Comparison scope: (none) (not returned: api, auth, database, pooler, realtime, storage)",
        );
        expect(
          api.requests.some(
            (r) => r.method === "PATCH" || r.method === "PUT" || r.method === "POST",
          ),
        ).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a disabled storage.analytics's declared quota sibling surfaces as unmanaged, not pushed",
    () => {
      // `storage.analytics.enabled` matches the remote (both `false`), so it produces no change.
      // `max_namespaces` is still dropped from the local projection by `DISABLED_SENTINEL_PRUNES`
      // while the container is disabled, so it must surface as unmanaged, not vanish or get
      // force-pushed.
      const { layer, out, api } = setup({
        toml: `project_id = "test"\n[storage.analytics]\nenabled = false\nmax_namespaces = 5\n`,
        format: "json",
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              storage: {
                ...asJsonRecord(a["storage"]),
                features: {
                  ...asJsonRecord(asJsonRecord(a["storage"])["features"]),
                  iceberg_catalog: {
                    enabled: false,
                    max_namespaces: 10,
                    max_tables: 10,
                    max_catalogs: 2,
                  },
                },
              },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain(
          "Note: 1 declared property is not managed by config push and was not compared; run `supabase config diff` to list them.",
        );
        expect(
          api.requests.some((r) => r.method === "PATCH" && r.url.includes("/config/storage")),
        ).toBe(false);
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["unmanaged"]).toEqual([["storage", "analytics", "max_namespaces"]]);
        expect(data["unsupported"]).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("pushes a declared auth.email.require_current_password to the Auth config", () => {
    const { layer, api } = setup({
      toml: `project_id = "test"\n[auth.email]\nrequire_current_password = true\n`,
      format: "json",
      yes: true,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = api.requests.find(
        (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
      );
      expect(update?.body).toEqual({ security_update_password_require_current_password: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "leaves a hosted require_current_password toggle on when the file does not declare the key",
    () => {
      const { layer, api, out } = setup({
        toml: `project_id = "test"\n[auth]\nminimum_password_length = 12\n`,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: {
                ...asJsonRecord(a["auth"]),
                security_update_password_require_current_password: true,
              },
            }),
          }),
        },
        format: "json",
        yes: true,
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
        );
        expect(update?.body).toEqual({ password_min_length: 12 });
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["remote_only"]).toBe(1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a declared auth.oauth_server.enabled is pushed through the auth endpoint, no longer as unmanaged or unsupported",
    () => {
      const { layer, out, api } = setup({
        toml: `project_id = "test"\n[auth.oauth_server]\nenabled = true\n`,
        format: "json",
        yes: true,
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
        );
        expect(update).toBeDefined();
        expect(update?.body).toEqual({
          oauth_server_enabled: true,
          oauth_server_authorization_path: "/oauth/consent",
        });
        expect(out.stderrText).not.toContain("has no Management API field");
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["unsupported"]).toEqual([]);
        expect(data["unmanaged"]).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "disabling auth.oauth_server also sends the project's current authorization path the API requires with it",
    () => {
      const { layer, api } = setup({
        toml: `project_id = "test"\n[auth.oauth_server]\nenabled = false\n`,
        format: "json",
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: {
                ...asJsonRecord(a["auth"]),
                oauth_server_enabled: true,
                oauth_server_authorization_path: "/custom/consent",
              },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
        );
        expect(update?.body).toEqual({
          oauth_server_enabled: false,
          oauth_server_authorization_path: "/custom/consent",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "disabling auth.oauth_server on a project with no stored path sends the declared path and discloses it",
    () => {
      const { layer, out, api } = setup({
        toml: `project_id = "test"\n[auth.oauth_server]\nenabled = false\nauthorization_url_path = "/my/consent"\n`,
        format: "json",
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: {
                ...asJsonRecord(a["auth"]),
                oauth_server_enabled: true,
                oauth_server_authorization_path: null,
              },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
        );
        expect(update?.body).toEqual({
          oauth_server_enabled: false,
          oauth_server_authorization_path: "/my/consent",
        });
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["forced"]).toEqual([
          { path: ["auth", "oauth_server", "authorization_url_path"], value: "/my/consent" },
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "enabling auth.oauth_server keeps the custom authorization path the disabled project still stores",
    () => {
      const { layer, out, api } = setup({
        toml: `project_id = "test"\n[auth.oauth_server]\nenabled = true\n`,
        format: "json",
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: {
                ...asJsonRecord(a["auth"]),
                oauth_server_enabled: false,
                oauth_server_authorization_path: "/custom/consent",
              },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
        );
        expect(update?.body).toEqual({
          oauth_server_enabled: true,
          oauth_server_authorization_path: "/custom/consent",
        });
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["forced"]).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "enabling auth.oauth_server on a project with no authorization path sends the default path and discloses it",
    () => {
      const { layer, out, api } = setup({
        toml: `project_id = "test"\n[auth.oauth_server]\nenabled = true\n`,
        format: "json",
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: {
                ...asJsonRecord(a["auth"]),
                oauth_server_enabled: false,
                oauth_server_authorization_path: null,
              },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
        );
        expect(update?.body).toEqual({
          oauth_server_enabled: true,
          oauth_server_authorization_path: "/oauth/consent",
        });
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["forced"]).toEqual([
          { path: ["auth", "oauth_server", "authorization_url_path"], value: "/oauth/consent" },
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "changing only auth.oauth_server.authorization_url_path also sends the enabled flag the API requires with it",
    () => {
      const { layer, out, api } = setup({
        toml: `project_id = "test"\n[auth.oauth_server]\nenabled = true\nauthorization_url_path = "/new/consent"\n`,
        format: "json",
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: {
                ...asJsonRecord(a["auth"]),
                oauth_server_enabled: true,
                oauth_server_authorization_path: "/oauth/consent",
              },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = api.requests.find(
          (r) => r.method === "PATCH" && r.url.includes("/config/auth"),
        );
        expect(update?.body).toEqual({
          oauth_server_enabled: true,
          oauth_server_authorization_path: "/new/consent",
        });
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["forced"]).toEqual([]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reports the remote-only count when nothing pushable exists anywhere", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"\n`,
      format: "json",
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            database: {
              ...asJsonRecord(a["database"]),
              postgres_settings: { work_mem: "64MB" },
            },
          }),
        }),
      },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).toContain(
        `Note: 1 remote property is not declared in ${tempRoot.current}/supabase/config.toml and was left unchanged (config push no longer resets undeclared properties to their defaults; run \`supabase config diff\` to inspect).`,
      );
      expect(
        api.requests.some((r) => r.method === "PATCH" || r.method === "PUT" || r.method === "POST"),
      ).toBe(false);
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      expect(data["remote_only"]).toBe(1);
      assertPermissionDrift({ command: "config push", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });
});

// Gated services (auth / db.network_restrictions / db.ssl_enforcement / experimental) and secret
// handling mostly use the direct-service mock, since auth's typed write response requires ~200
// fields (`V1UpdateAuthServiceConfigOutput`) no test should have to hand-author. Storage's write
// goes through the real client instead, since its output schema is `Schema.Void`.

const BASE_DISABLED = `project_id = "test"\n`;

const PHONE_MFA_ADDON = {
  available_addons: [
    {
      type: "auth_mfa_phone",
      variants: [{ name: "Phone MFA", price: { description: "$75.00/ month" } }],
    },
  ],
};

function setupService(opts: {
  readonly toml: string;
  readonly v1?: Record<string, (input: unknown) => Effect.Effect<unknown, unknown>>;
  readonly v2?: { status: number; body: unknown } | "fail";
  readonly addons?: { available_addons: ReadonlyArray<unknown> };
  readonly format?: "text" | "json" | "stream-json";
  readonly yes?: boolean;
  readonly confirm?: ReadonlyArray<boolean>;
  readonly runtimeCwd?: string;
  /** cliSettings.workdir override (what `--workdir` resolves to); defaults to the temp project root. */
  readonly workdir?: string;
  /** cliSettings.explicitWorkdir override — true iff --workdir/SUPABASE_WORKDIR was set verbatim. */
  readonly explicitWorkdir?: boolean;
  /** stdin interactivity; defaults to a TTY so prompt-driven tests reach the confirm. */
  readonly stdinIsTty?: boolean;
}) {
  const out = mockOutput({
    format: opts.format ?? "text",
    promptConfirmResponses: opts.confirm,
    interactive: (opts.format ?? "text") === "text" && (opts.stdinIsTty ?? true),
  });
  const apiMock = mockCommandPlatformApiService({
    v1: {
      // Live target-detection probe — defaults to a schema-valid, unnamed project so every
      // gated-service scenario keeps working without opting in; overridable via
      // `opts.v1.getProject`.
      getProject: () => Effect.succeed(PUSH_TEST_PROJECT),
      listProjectAddons: () =>
        Effect.succeed({
          selected_addons: [],
          available_addons: opts.addons?.available_addons ?? [],
        }),
      ...opts.v1,
    },
    raw: {
      v2GetProjectConfig:
        opts.v2 === "fail" ? "fail" : (opts.v2 ?? { status: 200, body: v2Response() }),
    },
  });
  const telemetry = mockTelemetryStateTracked();
  const linkedProjectCache = mockLinkedProjectCacheTracked();
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api: { layer: apiMock.layer },
      cliSettings: mockCommandSettings({
        workdir: opts.workdir ?? tempRoot.current,
        explicitWorkdir: opts.explicitWorkdir ?? false,
      }),
      runtimeInfo: mockRuntimeInfo({ cwd: opts.runtimeCwd ?? tempRoot.current }),
      telemetry: telemetry.layer,
      linkedProjectCache: linkedProjectCache.layer,
      // Gated-service prompts model an interactive user answering via `confirm`.
      tty: mockTty({
        stdinIsTty: opts.stdinIsTty ?? true,
        stdoutIsTty: (opts.format ?? "text") === "text" && (opts.stdinIsTty ?? true),
      }),
    }),
    mockStdin(opts.stdinIsTty ?? true),
    Layer.succeed(YesFlag, opts.yes ?? false),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
    workdirFilesLayer(opts.toml),
    cliConfigProviderLayer,
    cliConfigValuesTestLayer,
  );
  return { layer, out, apiMock };
}

function methodsOf(apiMock: ReturnType<typeof setupService>["apiMock"]): Array<string> {
  return apiMock.requests.map((r) => r.method);
}

describe("config push gated services", () => {
  it.effect("pushes auth email HTML loaded from content_path", () => {
    const toml = `project_id = "test"
[auth]
site_url = "http://localhost:3000"
[auth.email.template.invite]
subject = "You are invited"
content_path = "./templates/invite.html"
[auth.email.notification.password_changed]
enabled = true
subject = "Password changed"
content_path = "./templates/password_changed.html"
`;
    const { layer, apiMock } = setupService({
      toml,
      yes: true,
      v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      yield* writeWorkdirFile(["templates", "invite.html"], "<h1>Invite</h1>");
      yield* writeWorkdirFile(["templates", "password_changed.html"], "<p>Password changed</p>");
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
      expect(update).toBeDefined();
      const input = yield* decodeJsonRecord(update?.input);
      expect(input["mailer_subjects_invite"]).toBe("You are invited");
      expect(input["mailer_templates_invite_content"]).toBe("<h1>Invite</h1>");
      expect(input["mailer_subjects_password_changed_notification"]).toBe("Password changed");
      expect(input["mailer_templates_password_changed_notification_content"]).toBe(
        "<p>Password changed</p>",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("aborts before network I/O when auth email content_path is unreadable", () => {
    const toml = `project_id = "test"
[auth]
site_url = "http://localhost:3000"
[auth.email.template.invite]
subject = "You are invited"
content_path = "./templates/missing.html"
`;
    const { layer, apiMock } = setupService({
      toml,
      yes: true,
      v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(apiMock.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("resolves auth template paths from the discovered project root", () =>
    Effect.gen(function* () {
      const nestedCwd = yield* makeWorkdirDirectory("packages", "app");
      yield* writeWorkdirFile(["templates", "invite.html"], "<h1>Nested invite</h1>");

      const toml = `project_id = "test"
[auth]
site_url = "http://localhost:3000"
[auth.email.template.invite]
subject = "Nested invite"
content_path = "./templates/invite.html"
`;
      const { layer, apiMock } = setupService({
        toml,
        yes: true,
        runtimeCwd: nestedCwd,
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.provide(layer),
      );
      const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
      expect(update).toBeDefined();
      const input = yield* decodeJsonRecord(update?.input);
      expect(input["mailer_templates_invite_content"]).toBe("<h1>Nested invite</h1>");
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect(
    "sends the raw captcha secret (not the hash) when pushing auth (security regression)",
    () => {
      const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "my-plaintext-secret"
`;
      const { layer, apiMock, out } = setupService({
        toml,
        yes: true,
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
        expect(update).toBeDefined();
        const input = yield* decodeJsonRecord(update?.input);
        expect(input["security_captcha_secret"]).toBe("my-plaintext-secret");
        expect(String(input["security_captcha_secret"])).not.toContain("hash:");
        expect(out.stderrText).toMatch(
          /\n\nauth\.captcha\.secret \[secret\]\n {2}local: {2}\(set\)\n {2}remote: \(not set\)\n\n/,
        );
        expect(out.stderrText).toContain("Confirmed by --yes: Push config changes to Auth on ");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "decrypts a dotenvx encrypted: captcha secret and pushes the plaintext (CLI-1881)",
    () => {
      const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "${DOTENVX_ENCRYPTED_VALUE}"
`;
      const { layer, apiMock } = setupService({
        toml,
        yes: true,
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      return withEnvVar(
        "DOTENV_PRIVATE_KEY",
        DOTENVX_PRIVATE_KEY,
        Effect.gen(function* () {
          yield* configPush({ remote: Option.none(), projectRef: Option.none() });
          const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
          expect(update).toBeDefined();
          const input = yield* decodeJsonRecord(update?.input);
          expect(input["security_captcha_secret"]).toBe("value");
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.effect(
    "aborts before any network call when an encrypted: secret cannot be decrypted (CLI-1881)",
    () => {
      const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "${DOTENVX_ENCRYPTED_VALUE}"
`;
      const { layer, api } = setup({ toml, yes: true });
      return withEnvVar(
        "DOTENV_PRIVATE_KEY",
        undefined,
        Effect.gen(function* () {
          const message = yield* configPush({
            remote: Option.none(),
            projectRef: Option.none(),
          }).pipe(Effect.catchTag("CliConfigValueError", (error) => Effect.succeed(error.message)));
          expect(message).toBe("failed to parse config: missing private key");
          expect(api.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.effect(
    "aborts on an undecryptable secret config push never itself reads or pushes (CLI-1881)",
    () => {
      // No encoder in `push.encoders.ts` reads `studio.*`, so this proves the pre-check is
      // document-wide.
      const toml = `project_id = "test"
[studio]
openai_api_key = "${DOTENVX_ENCRYPTED_VALUE}"
`;
      const { layer, api } = setup({ toml, yes: true });
      return withEnvVar(
        "DOTENV_PRIVATE_KEY",
        undefined,
        Effect.gen(function* () {
          const message = yield* configPush({
            remote: Option.none(),
            projectRef: Option.none(),
          }).pipe(Effect.catchTag("CliConfigValueError", (error) => Effect.succeed(error.message)));
          expect(message).toBe("failed to parse config: missing private key");
          expect(api.requests).toHaveLength(0);
        }).pipe(Effect.provide(layer)),
      );
    },
  );

  it.effect("aborts on an undecryptable secret an env() reference reads from the root .env", () => {
    const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "env(CAPTCHA_SECRET_FROM_ROOT_ENV)"
`;
    const { layer, api } = setup({ toml, yes: true });
    return withEnvVar(
      "DOTENV_PRIVATE_KEY",
      undefined,
      Effect.gen(function* () {
        yield* writeWorkdirFile(
          [".env"],
          `CAPTCHA_SECRET_FROM_ROOT_ENV="${DOTENVX_ENCRYPTED_VALUE}"\n`,
        );
        const message = yield* configPush({
          remote: Option.none(),
          projectRef: Option.none(),
        }).pipe(Effect.catchTag("CliConfigValueError", (error) => Effect.succeed(error.message)));
        expect(message).toBe("failed to parse config: missing private key");
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("aborts on an undecryptable [db.vault] secret (CLI-1881)", () => {
    const toml = `project_id = "test"
[db.vault]
my_secret = "${DOTENVX_ENCRYPTED_VALUE}"
`;
    const { layer, api } = setup({ toml, yes: true });
    return withEnvVar(
      "DOTENV_PRIVATE_KEY",
      undefined,
      Effect.gen(function* () {
        const message = yield* configPush({
          remote: Option.none(),
          projectRef: Option.none(),
        }).pipe(
          Effect.catchTag("ConfigPushLoadConfigError", (error) => Effect.succeed(error.message)),
        );
        expect(message).toBe("failed to parse config: missing private key");
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect(
    "aborts before any request when config.toml uses a removed [auth.external.slack]",
    () => {
      const toml = `project_id = "test"
[auth.external.slack]
secret = "${DOTENVX_ENCRYPTED_VALUE}"
`;
      const { layer, api } = setup({ toml, yes: true });
      return Effect.gen(function* () {
        const message = yield* configPush({
          remote: Option.none(),
          projectRef: Option.none(),
        }).pipe(
          Effect.catchTag("ConfigPushLoadConfigError", (error) => Effect.succeed(error.message)),
        );
        expect(message).toBe(
          `auth.external.slack in ${tempRoot.current}/supabase/config.toml is no longer supported. Use auth.external.slack_oidc instead.`,
        );
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("pushes storage when enabled and changed, with the features container absent", () => {
    // Uses the real client: the storage encoder omits `features` entirely here, so the sparse
    // body must clear `V1UpdateStorageConfigInput`'s schema.
    const { layer, api } = setup({
      toml: `project_id = "test"\n[storage]\nfile_size_limit = "100MiB"\n`,
      yes: true,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = api.requests.find(
        (r) => r.method === "PATCH" && r.url.includes("/config/storage"),
      );
      expect(update).toBeDefined();
      expect(update?.body).toEqual({ fileSizeLimit: 104857600 });

      assertPermissionDrift({ command: "config push", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("pushes db.network_restrictions with both CIDR arrays whenever either changes", () => {
    const toml = `${BASE_DISABLED}[db.network_restrictions]
enabled = true
allowed_cidrs = ["1.2.3.4/32"]
allowed_cidrs_v6 = ["::1/128"]
`;
    const { layer, api } = setup({ toml, yes: true });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const apply = api.requests.find(
        (r) => r.method === "POST" && r.url.includes("/network-restrictions/apply"),
      );
      expect(apply?.body).toEqual({
        dbAllowedCidrs: ["1.2.3.4/32"],
        dbAllowedCidrsV6: ["::1/128"],
      });
      assertPermissionDrift({ command: "config push", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("pushes db.ssl_enforcement only when declared in config", () => {
    const { layer, api } = setup({
      toml: `${BASE_DISABLED}[db.ssl_enforcement]\nenabled = true\n`,
      yes: true,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = api.requests.find(
        (r) => r.method === "PUT" && r.url.includes("/ssl-enforcement"),
      );
      expect(update?.body).toEqual({ requestedConfig: { database: true } });
      assertPermissionDrift({ command: "config push", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("enables database webhooks when experimental.webhooks is enabled (no diff)", () => {
    const { layer, out, api } = setup({
      toml: `${BASE_DISABLED}[experimental.webhooks]\nenabled = true\n`,
      yes: true,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).toContain("Would enable webhooks for project:");
      expect(
        api.requests.some(
          (r) =>
            r.method === "POST" && r.url.includes(`/v1/projects/${REF}/database/webhooks/enable`),
        ),
      ).toBe(true);
      assertPermissionDrift({ command: "config push", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "pushes to the project chosen in the picker and fills the real linked-project cache",
    () => {
      const { layer, out, api } = setup({
        toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
        yes: true,
        projectId: Option.none(),
        pickerAndRealCache: true,
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cachePath = yield* workdirPath("supabase", ".temp", "linked-project.json");
        expect(yield* fs.exists(cachePath)).toBe(false);

        yield* configPush({ remote: Option.none(), projectRef: Option.none() });

        expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          `GET ${API}/v1/projects`,
          `GET ${API}/v1/projects/${REF}`,
          `GET ${API}/v1/projects/${REF}/billing/addons`,
          `GET ${API}/v2/projects/${REF}/config`,
          `PATCH ${API}/v1/projects/${REF}/postgrest`,
          `GET ${API}/v1/projects/${REF}`,
        ]);
        expect(out.stderrText).toContain(`Target: project ${REF}`);
        expect(yield* decodeJsonText(yield* fs.readFileString(cachePath))).toMatchObject({
          ref: REF,
        });
        assertPermissionDrift({ command: "config push", requests: api.requests, exact: true });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a 403 on the target probe still pushes", () => {
    const { layer, out, api } = setup({
      toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
      yes: true,
      project: { status: 403, body: { message: "forbidden" } },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET ${API}/v1/projects/${REF}`,
        `GET ${API}/v1/projects/${REF}/billing/addons`,
        `GET ${API}/v2/projects/${REF}/config`,
        `PATCH ${API}/v1/projects/${REF}/postgrest`,
      ]);
      expect(out.stderrText).toContain(`Target: project ${REF}`);
      assertPermissionDrift({ command: "config push", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not touch ssl_enforcement when the section is absent (status: disabled)", () => {
    const { layer, apiMock, out } = setupService({
      toml: BASE_DISABLED,
      format: "json",
      v1: {},
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(methodsOf(apiMock)).not.toContain("updateSslEnforcementConfig");
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      const services = yield* decodeJsonRecords(data["services"]);
      expect(services.find((s) => s["service"] === "db.ssl_enforcement")).toEqual({
        service: "db.ssl_enforcement",
        status: "disabled",
        changes: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("a webhook enable failure fails the push", () => {
    const toml = `${BASE_DISABLED}[experimental.webhooks]\nenabled = true\n`;
    const { layer } = setupService({
      toml,
      yes: true,
      v1: { enableDatabaseWebhook: () => Effect.fail(statusCodeFailure(500)) },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ConfigPushEnableWebhookStatusError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("declining the question leaves webhooks disabled", () => {
    const toml = `${BASE_DISABLED}[experimental.webhooks]\nenabled = true\n`;
    const { layer, apiMock, out } = setupService({ toml, confirm: [false] });
    return Effect.gen(function* () {
      const error = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.flip,
      );
      expect(error).toBeInstanceOf(HostedMutationDeclinedError);
      expect(out.stderrText).toContain("Would enable webhooks for project:");
      expect(out.promptConfirmCalls[0]?.message).toContain("Push config changes to Webhooks");
      expect(methodsOf(apiMock)).not.toContain("enableDatabaseWebhook");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "auth disabled locally with the remote at defaults reports up to date, not disabled (CLI-2314)",
    () => {
      // `auth.enabled = false` means "don't run local GoTrue"; it doesn't gate the resource. With
      // nothing else declared and the remote at defaults, there's genuinely no diff to push.
      const { layer, out, apiMock } = setupService({
        toml: `project_id = "test"\n[auth]\nenabled = false\n`,
        format: "json",
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(methodsOf(apiMock)).not.toContain("updateAuthServiceConfig");
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        const services = yield* decodeJsonRecords(data["services"]);
        expect(services.find((s) => s["service"] === "auth")).toEqual({
          service: "auth",
          status: "up_to_date",
          changes: [],
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "storage disabled locally with the remote at defaults reports up to date, not disabled (CLI-2314)",
    () => {
      // `storage.enabled = false` is a local Docker toggle, not a hosted management opt-out.
      const { layer, out, apiMock } = setupService({
        toml: `project_id = "test"\n[storage]\nenabled = false\n`,
        format: "json",
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(methodsOf(apiMock)).not.toContain("updateStorageConfig");
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        const services = yield* decodeJsonRecords(data["services"]);
        expect(services.find((s) => s["service"] === "storage")).toEqual({
          service: "storage",
          status: "up_to_date",
          changes: [],
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "auth disabled locally still pushes an explicitly declared hosted auth change (CLI-2314)",
    () => {
      // Local GoTrue is off, but the declared hosted SMTP setting still differs from the
      // remote's, so `config push` must act on it.
      const { layer, out, apiMock } = setupService({
        toml: `project_id = "test"
[auth]
enabled = false

[auth.email.smtp]
enabled = true
host = "smtp.mine.example.com"
port = 587
user = "postmaster"
pass = "hunter2"
admin_email = "admin@mine.example.com"
sender_name = "My Project"
`,
        yes: true,
        format: "json",
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: {
                ...asJsonRecord(a["auth"]),
                smtp_host: "smtp.remote.example.com",
              },
            }),
          }),
        },
        v1: { updateAuthServiceConfig: () => Effect.succeed(authWriteResponseFixture()) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(methodsOf(apiMock)).toContain("updateAuthServiceConfig");
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        const services = yield* decodeJsonRecords(data["services"]);
        expect(services.find((s) => s["service"] === "auth")).toMatchObject({
          service: "auth",
          status: "updated",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "auth disabled locally does not push an undeclared field that merely drifted from default (CLI-2314)",
    () => {
      // Local never mentions captcha at all; the remote reports a provider configured, so this
      // drift surfaces as remote-only, unaffected by `auth.enabled`.
      const { layer, out, apiMock } = setupService({
        toml: `project_id = "test"\n[auth]\nenabled = false\n`,
        format: "json",
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: {
                ...asJsonRecord(a["auth"]),
                security_captcha_enabled: true,
                security_captcha_provider: "hcaptcha",
              },
            }),
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(methodsOf(apiMock)).not.toContain("updateAuthServiceConfig");
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["remote_only"]).toBeGreaterThan(0);
        const services = yield* decodeJsonRecords(data["services"]);
        expect(services.find((s) => s["service"] === "auth")).toEqual({
          service: "auth",
          status: "up_to_date",
          changes: [],
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a v2 response without the data envelope aborts (D2) even though the diff itself would tolerate it",
    () => {
      // `push.handler.ts`'s own `data`/`attributes` extraction (used for the scope line and
      // auth-secret comparison) doesn't replicate `fromApiProjectConfig`'s envelope-unwrapping
      // fallback, so `scope.present` comes back empty for a bare-attributes response — which is a
      // hard abort, not a silent "push everything".
      const bareAttributes = v2Response().data.attributes;
      const { layer, out, apiMock } = setupService({
        toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
        yes: true,
        v2: { status: 200, body: bareAttributes },
        v1: { updatePostgrestServiceConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("ConfigPushConfigEmptyError");
        }
        expect(out.stderrText).toContain(
          "Comparison scope: (none) (not returned: api, auth, database, pooler, realtime, storage)",
        );
        expect(methodsOf(apiMock)).not.toContain("updatePostgrestServiceConfig");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a matching secret digest produces no auth write at all", () => {
    const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "same-secret"
`;
    const { layer, apiMock, out } = setupService({
      toml,
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            auth: {
              ...asJsonRecord(a["auth"]),
              security_captcha_enabled: true,
              security_captcha_provider: "hcaptcha",
              security_captcha_secret: digestOf("same-secret"),
            },
          }),
        }),
      },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).toContain("Remote Auth config is up to date.");
      expect(methodsOf(apiMock)).not.toContain("updateAuthServiceConfig");
    }).pipe(Effect.provide(layer));
  });

  it.effect("only the secret whose digest differs is sent; the matching one is withheld", () => {
    const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "same-secret"
[auth.external.github]
enabled = true
client_id = "id"
secret = "new-secret"
`;
    const { layer, apiMock, out } = setupService({
      toml,
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            auth: {
              ...asJsonRecord(a["auth"]),
              security_captcha_secret: digestOf("same-secret"),
              external_github_secret: digestOf("old-secret"),
            },
          }),
        }),
      },
      v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
      expect(update).toBeDefined();
      const input = yield* decodeJsonRecord(update?.input);
      expect(input["security_captcha_secret"]).toBeUndefined();
      expect(input["external_github_secret"]).toBe("new-secret");
      expect(input["security_captcha_enabled"]).toBe(true);
      expect(input["security_captcha_provider"]).toBe("hcaptcha");
      expect(out.stderrText).toMatch(
        /\n\nauth\.external\.github\.secret \[secret\]\n {2}local: {2}\(set\)\n {2}remote: \(set — differs\)\n\n/,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("an empty/unresolved env() secret is never sent and is reported by name", () => {
    const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "env(MISSING_CAPTCHA_SECRET)"
`;
    const { layer, apiMock, out } = setupService({
      toml,
      format: "json",
      yes: true,
      v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
      expect(update).toBeDefined();
      const input = yield* decodeJsonRecord(update?.input);
      expect(input["security_captcha_secret"]).toBeUndefined();
      expect(out.stderrText).toContain(
        "auth.captcha.secret [secret]\n  local:  (not set — empty or unresolved env reference; will not be pushed)\n  remote: (not set)\n\n",
      );
      expect(out.stderrText).toContain(
        "Note: 1 credential value was not pushed (empty or unresolved env reference): auth.captcha.secret",
      );
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      expect(data["secrets"]).toMatchObject({
        sent: [],
        not_set: [["auth", "captcha", "secret"]],
        gated: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "an enroll-only flip (verify_enabled absent) lists the addon's price before asking",
    () => {
      const toml = `project_id = "test"\n[auth.mfa.phone]\nenroll_enabled = true\n`;
      const { layer, out } = setupService({
        toml,
        confirm: [true],
        addons: PHONE_MFA_ADDON,
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain("Enabling Phone MFA will cost you $75.00/ month.\n");
        expect(out.promptConfirmCalls).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "an enroll-only flip (verify_enabled absent) pushes mfa_phone_enroll_enabled when accepted",
    () => {
      const toml = `project_id = "test"\n[auth.mfa.phone]\nenroll_enabled = true\n`;
      const { layer, apiMock } = setupService({
        toml,
        confirm: [true],
        addons: PHONE_MFA_ADDON,
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
        expect(update).toBeDefined();
        const input = yield* decodeJsonRecord(update?.input);
        expect(input["mfa_phone_enroll_enabled"]).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "an enroll-only flip never shows a price when the remote already has verify_enabled on",
    () => {
      const toml = `project_id = "test"\n[auth.mfa.phone]\nenroll_enabled = true\n`;
      const { layer, apiMock, out } = setupService({
        toml,
        confirm: [true],
        addons: PHONE_MFA_ADDON,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              auth: { ...asJsonRecord(a["auth"]), mfa_phone_verify_enabled: true },
            }),
          }),
        },
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).not.toContain("will cost you");
        const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
        expect(update).toBeDefined();
        const input = yield* decodeJsonRecord(update?.input);
        expect(input["mfa_phone_enroll_enabled"]).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a costed MFA addon shows its price, and declining sends nothing", () => {
    const toml = `project_id = "test"\n[auth.mfa.phone]\nverify_enabled = true\n`;
    const { layer, apiMock, out } = setupService({
      toml,
      confirm: [false],
      addons: PHONE_MFA_ADDON,
      v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      const error = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.flip,
      );
      expect(error).toBeInstanceOf(HostedMutationDeclinedError);
      expect(out.stderrText).toContain("Enabling Phone MFA will cost you $75.00/ month.\n");
      expect(methodsOf(apiMock)).not.toContain("updateAuthServiceConfig");
    }).pipe(Effect.provide(layer));
  });

  it.effect("accepting pushes the costed MFA setting", () => {
    const toml = `project_id = "test"\n[auth.mfa.phone]\nverify_enabled = true\n`;
    const { layer, apiMock } = setupService({
      toml,
      confirm: [true],
      addons: PHONE_MFA_ADDON,
      v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
      const input = yield* decodeJsonRecord(update?.input);
      expect(input["mfa_phone_verify_enabled"]).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a db.settings PATCH failure fails the push", () => {
    const toml = `project_id = "test"\n[db.settings]\neffective_cache_size = "768MB"\n`;
    const { layer } = setupService({
      toml,
      yes: true,
      v1: { patchPostgresConfig: () => v1TransportFailure("boom") },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a db.network_restrictions POST failure fails the push", () => {
    const toml = `${BASE_DISABLED}[db.network_restrictions]\nenabled = true\nallowed_cidrs = ["1.2.3.4/32"]\n`;
    const { layer } = setupService({
      toml,
      yes: true,
      v1: { updateNetworkRestrictions: () => v1TransportFailure("boom") },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a db.ssl_enforcement PUT failure fails the push", () => {
    const toml = `${BASE_DISABLED}[db.ssl_enforcement]\nenabled = true\n`;
    const { layer } = setupService({
      toml,
      yes: true,
      v1: { updateSslEnforcementConfig: () => v1TransportFailure("boom") },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("an auth PATCH failure fails the push", () => {
    const toml = `project_id = "test"\n[auth]\nsite_url = "https://x.example.com"\n`;
    const { layer } = setupService({
      toml,
      yes: true,
      v1: { updateAuthServiceConfig: () => v1TransportFailure("boom") },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a storage PATCH failure fails the push", () => {
    const toml = `project_id = "test"\n[storage]\nfile_size_limit = "100MiB"\n`;
    const { layer } = setupService({
      toml,
      yes: true,
      v1: { updateStorageConfig: () => v1TransportFailure("boom") },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a webhook enable transport failure maps to the network error", () => {
    const toml = `${BASE_DISABLED}[experimental.webhooks]\nenabled = true\n`;
    const { layer } = setupService({
      toml,
      yes: true,
      v1: { enableDatabaseWebhook: () => v1TransportFailure("ECONNRESET") },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ConfigPushEnableWebhookNetworkError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "db.network_restrictions reports up to date when declared arrays match the v2 block",
    () => {
      const toml = `${BASE_DISABLED}[db.network_restrictions]
enabled = true
allowed_cidrs = ["0.0.0.0/0"]
allowed_cidrs_v6 = ["::/0"]
`;
      const { layer, apiMock, out } = setupService({ toml, yes: true });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain("Remote DB Network restrictions config is up to date.");
        expect(methodsOf(apiMock)).not.toContain("updateNetworkRestrictions");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "db.ssl_enforcement reports up to date when declared value matches the v2 block",
    () => {
      const toml = `${BASE_DISABLED}[db.ssl_enforcement]\nenabled = false\n`;
      const { layer, apiMock, out } = setupService({ toml, yes: true });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain("Remote DB SSL enforcement config is up to date.");
        expect(methodsOf(apiMock)).not.toContain("updateSslEnforcementConfig");
      }).pipe(Effect.provide(layer));
    },
  );
});

describe("config push fix-pass scenarios", () => {
  it.effect(
    "D1: an undeclared allowed_cidrs_v6 keeps the REMOTE v6 list, not a schema default",
    () => {
      const toml = `${BASE_DISABLED}[db.network_restrictions]
enabled = true
allowed_cidrs = ["9.9.9.9/32"]
`;
      const { layer, apiMock } = setupService({
        toml,
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => ({
              ...a,
              database: {
                ...asJsonRecord(a["database"]),
                network_restrictions: {
                  ...asJsonRecord(asJsonRecord(a["database"])["network_restrictions"]),
                  allowed_cidrs: [
                    { address: "9.9.9.8/32", type: "v4" },
                    { address: "2001:db8::/32", type: "v6" },
                  ],
                },
              },
            }),
          }),
        },
        v1: { updateNetworkRestrictions: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = apiMock.requests.find((r) => r.method === "updateNetworkRestrictions");
        expect(update).toBeDefined();
        const input = yield* decodeJsonRecord(update?.input);
        expect(input["dbAllowedCidrs"]).toEqual(["9.9.9.9/32"]);
        expect(input["dbAllowedCidrsV6"]).toEqual(["2001:db8::/32"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "D1: an undeclared storage.vector.max_indexes keeps the REMOTE value, not the schema default",
    () => {
      const toml = `project_id = "test"
[storage]
enabled = true
[storage.vector]
enabled = true
max_buckets = 20
`;
      const { layer, apiMock } = setupService({
        toml,
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => {
              const storage = asJsonRecord(a["storage"]);
              const features = asJsonRecord(storage["features"]);
              return {
                ...a,
                storage: {
                  ...storage,
                  features: {
                    ...features,
                    vector_buckets: { enabled: true, max_buckets: 10, max_indexes: 7 },
                  },
                },
              };
            },
          }),
        },
        v1: { updateStorageConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = apiMock.requests.find((r) => r.method === "updateStorageConfig");
        expect(update).toBeDefined();
        const input = yield* decodeJsonRecord(update?.input);
        expect(input["features"]).toEqual({
          vectorBuckets: { enabled: true, maxBuckets: 20, maxIndexes: 7 },
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("D1: an undeclared external_<id>_email_optional keeps the REMOTE value", () => {
    const toml = `project_id = "test"
[auth.external.github]
enabled = true
client_id = "new-client-id"
secret = "gh-secret"
`;
    const { layer, apiMock } = setupService({
      toml,
      yes: true,
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => ({
            ...a,
            auth: {
              ...asJsonRecord(a["auth"]),
              external_github_enabled: true,
              external_github_client_id: "old-client-id",
              external_github_email_optional: true,
            },
          }),
        }),
      },
      v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
      expect(update).toBeDefined();
      const input = yield* decodeJsonRecord(update?.input);
      expect(input["external_github_client_id"]).toBe("new-client-id");
      expect(input["external_github_email_optional"]).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "D1: a group member the remote never reported is sent at its default and disclosed as [group-write]",
    () => {
      const toml = `project_id = "test"
[storage]
enabled = true
[storage.vector]
enabled = true
max_buckets = 99
`;
      const { layer, apiMock, out } = setupService({
        toml,
        format: "json",
        yes: true,
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => {
              const storage = asJsonRecord(a["storage"]);
              const features = asJsonRecord(storage["features"]);
              const { vector_buckets: _vectorBuckets, ...restFeatures } = features;
              return { ...a, storage: { ...storage, features: restFeatures } };
            },
          }),
        },
        v1: { updateStorageConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = apiMock.requests.find((r) => r.method === "updateStorageConfig");
        expect(update).toBeDefined();
        const input = yield* decodeJsonRecord(update?.input);
        expect(input["features"]).toEqual({
          vectorBuckets: { enabled: true, maxBuckets: 99, maxIndexes: 5 },
        });
        expect(out.stderrText).toContain(
          "storage.vector.max_indexes [group-write]\n  local:  5 (schema default — not declared in config.toml)\n  remote: (not returned)\n\n",
        );
        expect(out.stderrText).toContain(
          "Note: 1 undeclared property had to be sent alongside a declared change and was written at its config default: storage.vector.max_indexes",
        );
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["forced"]).toEqual([{ path: ["storage", "vector", "max_indexes"], value: 5 }]);
        expect(data["remote_only"]).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "D2/S5: a missing auth block leaves auth unavailable — zero writes, no prompt, credentials withheld",
    () => {
      const toml = `project_id = "test"
[auth]
site_url = "https://example.com"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "super-secret"
`;
      const { layer, apiMock, out } = setupService({
        toml,
        format: "json",
        v2: {
          status: 200,
          body: v2Response({
            attributes: (a) => {
              const { auth: _auth, ...rest } = a;
              return rest;
            },
          }),
        },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain(
          "Comparison scope: api, database, pooler, realtime, storage (not returned: auth)",
        );
        expect(out.stderrText).not.toContain("Would update Auth service with:");
        expect(out.promptConfirmCalls).toHaveLength(0);
        expect(methodsOf(apiMock)).not.toContain("updateAuthServiceConfig");
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        const services = yield* decodeJsonRecords(data["services"]);
        expect(services.find((s) => s["service"] === "auth")).toEqual({
          service: "auth",
          status: "unavailable",
          changes: [],
        });
        expect(data["secrets"]).toMatchObject({
          sent: [],
          skipped: [["auth", "captcha", "secret"]],
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("the not-set credential note is suppressed when auth itself is unavailable", () => {
    // Same missing-auth-block shape as the D2/S5 test above, but with a credential that would
    // otherwise be reported `not_set` rather than `send`.
    const toml = `project_id = "test"
[auth]
site_url = "https://example.com"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "env(MISSING_CAPTCHA_SECRET)"
`;
    const { layer, apiMock, out } = setupService({
      toml,
      format: "json",
      v2: {
        status: 200,
        body: v2Response({
          attributes: (a) => {
            const { auth: _auth, ...rest } = a;
            return rest;
          },
        }),
      },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).not.toContain("credential value was not pushed");
      expect(methodsOf(apiMock)).not.toContain("updateAuthServiceConfig");
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      const services = yield* decodeJsonRecords(data["services"]);
      expect(services.find((s) => s["service"] === "auth")).toEqual({
        service: "auth",
        status: "unavailable",
        changes: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "not_pushable status renders correctly for a genuinely reachable unencodable case (an invalid byte size)",
    () => {
      // `storage.file_size_limit` is schema-typed as a plain string, so an invalid byte-size
      // expression survives config loading and only fails inside the encoder's own `ramInBytes`
      // call, making this case reachable end to end.
      const toml = `project_id = "test"\n[storage]\nfile_size_limit = "not-a-size"\n`;
      const { layer, apiMock, out } = setupService({ toml, format: "json" });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain(
          "Remote Storage config has 1 difference config push cannot write (see notes below).",
        );
        expect(out.stderrText).toContain(
          "Note: 1 declared property could not be encoded and was not pushed: storage.file_size_limit (the declared value is not a valid byte size)",
        );
        expect(methodsOf(apiMock)).not.toContain("updateStorageConfig");
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        const services = yield* decodeJsonRecords(data["services"]);
        expect(services.find((s) => s["service"] === "storage")).toEqual({
          service: "storage",
          status: "not_pushable",
          changes: [],
        });
        expect(data["unencodable"]).toEqual([
          {
            path: ["storage", "file_size_limit"],
            reason: "the declared value is not a valid byte size",
          },
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a declined push discloses the secret block and sends nothing", () => {
    const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "new-secret"
`;
    const { layer, apiMock, out } = setupService({ toml, confirm: [false] });
    return Effect.gen(function* () {
      const error = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.flip,
      );
      expect(error).toBeInstanceOf(HostedMutationDeclinedError);
      expect(methodsOf(apiMock)).not.toContain("updateAuthServiceConfig");
      expect(out.stderrText).toContain("auth.captcha.secret [secret]");
    }).pipe(Effect.provide(layer));
  });

  it.effect("S1/D9: a declared secret under a disabled container is gated, never sent", () => {
    const toml = `project_id = "test"
[auth.captcha]
enabled = false
secret = "irrelevant"
`;
    const { layer, apiMock, out } = setupService({
      toml,
      format: "json",
      yes: true,
      v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      // Declaring `enabled = false` is itself a routed `local_only` change, so the write still
      // runs even though the gated secret must never ride along inside it.
      const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
      expect(update).toBeDefined();
      const input = yield* decodeJsonRecord(update?.input);
      expect(input["security_captcha_enabled"]).toBe(false);
      expect(input["security_captcha_secret"]).toBeUndefined();
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      expect(data["secrets"]).toMatchObject({
        sent: [],
        skipped: [],
        gated: [["auth", "captcha", "secret"]],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "S4: sanitizes a hostile [remotes.*] name before printing the config-override line",
    () => {
      const { layer, out } = setup({
        toml: [
          'project_id = "test"',
          '[remotes."evil\\u001B[31m\\nred"]',
          `project_id = "${REF}"`,
          "",
        ].join("\n"),
        yes: true,
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain("Loading config override: [remotes.evil[31m red]");
        expect(out.stderrText).not.toContain("\u001b");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "A5/D8: a content-only auth push prints a [content] block and PATCHes only the template content key",
    () => {
      const toml = `project_id = "test"
[auth.email.template.invite]
content_path = "./templates-content-only/invite.html"
`;
      const { layer, apiMock, out } = setupService({
        toml,
        format: "json",
        yes: true,
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* writeWorkdirFile(["templates-content-only", "invite.html"], "<h1>Invite</h1>");
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain(
          "Would update Auth service with:\nauth.email.template.invite.content [content]\n  local:  (file content from content_path)\n  remote: (differs)\n\n",
        );
        const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
        expect(update).toBeDefined();
        expect(update?.input).toEqual({
          ref: REF,
          mailer_templates_invite_content: "<h1>Invite</h1>",
        });
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        const services = yield* decodeJsonRecords(data["services"]);
        expect(services.find((s) => s["service"] === "auth")).toEqual({
          service: "auth",
          status: "updated",
          changes: [["auth", "email", "template", "invite", "content"]],
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "D8: services[].changes includes the secret path once its write actually sends it",
    () => {
      const toml = `project_id = "test"
[auth.captcha]
enabled = true
provider = "hcaptcha"
secret = "new-secret"
`;
      const { layer, out } = setupService({
        toml,
        format: "json",
        yes: true,
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        const services = yield* decodeJsonRecords(data["services"]);
        expect(services.find((s) => s["service"] === "auth")).toEqual({
          service: "auth",
          status: "updated",
          changes: [
            ["auth", "captcha", "enabled"],
            ["auth", "captcha", "provider"],
            ["auth", "captcha", "secret"],
          ],
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a container whose companion is unresolvable never lets its secret ride the write silently: the secret lands in unencodable, never sent",
    () => {
      // `auth.hook.send_email.uri` is undeclared and the remote fixture never reports
      // `hook_send_email_uri` either, so the hook's required-together group is incomplete — but
      // `auth.site_url` is independently encodable, so the auth write still runs.
      const toml = `project_id = "test"
[auth]
site_url = "http://localhost:3000"
[auth.hook.send_email]
enabled = true
secrets = "v1,whsec_abc"
`;
      const { layer, apiMock, out } = setupService({
        toml,
        format: "json",
        yes: true,
        v1: { updateAuthServiceConfig: () => Effect.succeed({}) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const update = apiMock.requests.find((r) => r.method === "updateAuthServiceConfig");
        expect(update).toBeDefined();
        const input = yield* decodeJsonRecord(update?.input);
        expect(input["site_url"]).toBe("http://localhost:3000");
        expect(input["hook_send_email_secrets"]).toBeUndefined();
        expect(input["hook_send_email_enabled"]).toBeUndefined();
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["secrets"]).toMatchObject({ sent: [], skipped: [] });
        expect(data["unencodable"]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["auth", "hook", "send_email", "secrets"] }),
          ]),
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a v2 response with a non-object body maps to the read network error", () => {
    const { layer } = setup({
      toml: `project_id = "test"\n`,
      yes: true,
      v2: { status: 200, body: [] },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ConfigPushConfigReadNetworkError");
        expect(Cause.pretty(exit.cause)).toContain("response body is not a JSON object");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "an undecodable v2 response body maps to the read network error with decode: true",
    () => {
      const { layer } = setup({
        toml: `project_id = "test"\n`,
        yes: true,
        v2: { status: 200, malformedJson: true },
      });
      return Effect.gen(function* () {
        const exit = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("ConfigPushConfigReadNetworkError");
          expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
            decode: true,
          });
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("D11: the json message field is a non-empty summary, not an empty string", () => {
    const { layer, out } = setup({
      toml: `project_id = "test"\n[api]\nmax_rows = 2000\n`,
      format: "json",
      yes: true,
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const success = out.messages.find((m) => m.type === "success");
      expect(success?.message).toBe(`1 property pushed to ${REF}.`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a webhook-only push counts as 1 property pushed, not 0 (finding 5)", () => {
    // Every managed resource matches the fixture's schema-default remote (`BASE_DISABLED`
    // declares nothing else), so `experimental.webhooks` is the only service that ends up
    // `updated`.
    const { layer, out } = setupService({
      toml: `${BASE_DISABLED}[experimental.webhooks]\nenabled = true\n`,
      format: "json",
      yes: true,
      v1: { enableDatabaseWebhook: () => Effect.succeed({}) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const success = out.messages.find((m) => m.type === "success");
      expect(success?.message).toBe(`1 property pushed to ${REF}.`);
      const data = yield* decodeJsonRecord(success?.data);
      const services = yield* decodeJsonRecords(data["services"]);
      expect(services.find((s) => s["service"] === "experimental.webhooks")).toEqual({
        service: "experimental.webhooks",
        status: "updated",
        changes: [["experimental", "webhooks", "enabled"]],
      });
    }).pipe(Effect.provide(layer));
  });
});

// A config declaring a real `api` diff (matches the fixture's remote `max_rows: 1000`), used by
// the branch/project target-detection scenarios below to prove a push actually proceeded.
const BRANCH_PUSH_TOML = `project_id = "test"\n[api]\nmax_rows = 2000\n`;

/** Mirrors `supabase link <branch>`: `project-ref` holds the branch, the cache its parent. */
function setupLinkedBranchPush(
  opts: {
    readonly format?: "text" | "json" | "stream-json";
    readonly yes?: boolean;
    readonly confirm?: ReadonlyArray<boolean>;
  } = {},
) {
  return setup({
    seed: Effect.all([
      writeLinkedProjectRefFile(BRANCH_REF),
      writeLinkedProjectCacheFile({ ref: PARENT_REF, name: "My App" }),
    ]),
    toml: BRANCH_PUSH_TOML,
    projectId: Option.none(),
    format: opts.format,
    yes: opts.yes,
    confirm: opts.confirm,
    project: { status: 404, body: {} },
    branchList: { status: 200, body: [BRANCH_LIST_ITEM] },
    v2: { status: 200, body: v2Response({ ref: BRANCH_REF }) },
  });
}

describe("config push branch/project target detection (CLI-2168)", () => {
  it.effect(
    "the realistic 'link <branch>' then flag-less push flow proceeds without inferring a branch from the cache",
    () => {
      const { layer, out, api } = setupLinkedBranchPush({ yes: true });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain(`Target: project ${BRANCH_REF}\n`);
        expect(out.stderrText).not.toContain("· branch");
        expect(
          api.requests.some((r) => r.url.includes(`/v1/projects/${PARENT_REF}/branches`)),
        ).toBe(true);
        expect(api.requests.some((r) => r.method === "PATCH" && r.url.includes("/postgrest"))).toBe(
          true,
        );

        assertPermissionDrift({ command: "config push", requests: api.requests });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a branch push with no branch-list match still reports a just-linked parent in the payload",
    () => {
      const { layer, out, api } = setup({
        seed: Effect.all([
          writeLinkedProjectRefFile(BRANCH_REF),
          writeLinkedProjectCacheFile({ ref: PARENT_REF }),
        ]),
        toml: BRANCH_PUSH_TOML,
        yes: true,
        format: "json",
        projectId: Option.none(),
        project: { status: 404, body: {} },
        v2: { status: 200, body: v2Response({ ref: BRANCH_REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const data = yield* decodeJsonRecord(out.messages.find((m) => m.type === "success")?.data);
        expect(data["target"]).toEqual({
          kind: "linked",
          project_ref: BRANCH_REF,
          environment: "branch",
          parent_project_ref: PARENT_REF,
        });
        expect(out.stderrText).not.toContain("My App");
        expect(api.requests.some((r) => r.method === "PATCH" && r.url.includes("/postgrest"))).toBe(
          true,
        );

        assertPermissionDrift({ command: "config push", requests: api.requests });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a live 404 with nothing cached makes no branch lookups", () => {
    const { layer, out, api } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      projectId: Option.some(PROBE_REF),
      project: { status: 404, body: {} },
      v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).not.toContain("· branch (");
      expect(api.requests.some((r) => r.url.includes("/branches"))).toBe(false);

      assertPermissionDrift({ command: "config push", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "declining a branch-linked push fails before any write and still flushes telemetry",
    () => {
      const { layer, out, api, telemetry, linkedProjectCache } = setupLinkedBranchPush({
        confirm: [false],
      });
      return Effect.gen(function* () {
        const error = yield* configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
          Effect.flip,
        );
        expect(error).toBeInstanceOf(HostedMutationDeclinedError);
        expect(out.promptConfirmCalls[0]?.message).toContain(`on project ${BRANCH_REF}?`);
        expect(api.requests.some((r) => ["PATCH", "PUT", "POST"].includes(r.method))).toBe(false);
        expect(telemetry.flushed).toBe(true);
        expect(linkedProjectCache.cached).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "--yes confirms a branch-linked push and echoes the confirmation with the project ref",
    () => {
      const { layer, out, api } = setupLinkedBranchPush({ yes: true });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain(
          `Confirmed by --yes: Push config changes to API on project ${BRANCH_REF}`,
        );
        expect(api.requests.some((r) => r.method === "PATCH" && r.url.includes("/postgrest"))).toBe(
          true,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("json output mode with --yes reports the branch target in the machine payload", () => {
    const { layer, out } = setupLinkedBranchPush({ format: "json", yes: true });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      expect(data["project_ref"]).toBe(BRANCH_REF);
      expect(data["is_branch"]).toBe(true);
      expect(data["branch"]).toBe("feat-x");
      expect(data["parent_project_ref"]).toBe(PARENT_REF);
      expect(data["target"]).toEqual({
        kind: "linked",
        project_ref: BRANCH_REF,
        environment: "branch",
        parent_project_ref: PARENT_REF,
      });
      expect(Array.isArray(data["services"])).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "an unrelated cached parent does not get credited without a confirming branch-list match",
    () => {
      const { layer, out, api } = setup({
        seed: writeLinkedProjectCacheFile({ ref: PARENT_REF }),
        toml: BRANCH_PUSH_TOML,
        yes: true,
        projectId: Option.some(PROBE_REF),
        project: { status: 404, body: {} },
        v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).not.toContain(PARENT_REF);
        expect(
          api.requests.some((r) => r.url.includes(`/v1/projects/${PARENT_REF}/branches`)),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a self-referential cached parent is dropped without any branch-list lookup", () => {
    const { layer, out, api } = setup({
      seed: writeLinkedProjectCacheFile({ ref: PROBE_REF }),
      toml: BRANCH_PUSH_TOML,
      yes: true,
      projectId: Option.some(PROBE_REF),
      project: { status: 404, body: {} },
      v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).not.toContain("· branch (");
      expect(api.requests.some((r) => r.url.includes("/branches"))).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a non-ref-shaped cached parent is dropped without any branch-list lookup", () => {
    const { layer, out, api } = setup({
      seed: writeLinkedProjectCacheFile({ ref: "not-a-real-ref" }),
      toml: BRANCH_PUSH_TOML,
      yes: true,
      projectId: Option.some(PROBE_REF),
      project: { status: 404, body: {} },
      v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stderrText).not.toContain("not-a-real-ref");
      expect(api.requests.some((r) => r.url.includes("/branches"))).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "a transport failure probing the live target degrades to unknown rather than aborting the push",
    () => {
      // The target-detection probe is diagnostic-only: a transport failure must never abort a
      // push that would otherwise succeed. It degrades to "unknown" and the push proceeds.
      const { layer, out, api } = setup({
        toml: BRANCH_PUSH_TOML,
        yes: true,
        projectId: Option.some(PROBE_REF),
        project: "fail",
        v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain(`Target: project ${PROBE_REF}`);
        expect(api.requests.some((r) => r.url.includes("/branches"))).toBe(false);
        expect(api.requests.some((r) => r.method === "PATCH" && r.url.includes("/postgrest"))).toBe(
          true,
        );

        assertPermissionDrift({ command: "config push", requests: api.requests });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a broken .temp/project-ref (a directory, not a file) degrades gracefully instead of failing",
    () => {
      // Mirrors the established `readLegacyProjectRef` EISDIR regression
      // technique — the target-detection recovery's own best-effort read
      // must swallow a real read failure (not just a missing file), not
      // propagate it. A cache candidate (with a branch-list response that
      // does NOT confirm this ref) is required so recovery actually reaches
      // the `.temp/project-ref` read at all.
      const { layer, out, api } = setup({
        seed: Effect.all([
          makeWorkdirDirectory("supabase", ".temp", "project-ref"),
          writeLinkedProjectCacheFile({ ref: PARENT_REF }),
        ]),
        toml: BRANCH_PUSH_TOML,
        yes: true,
        projectId: Option.some(PROBE_REF),
        project: { status: 404, body: {} },
        branchList: { status: 200, body: [] },
        v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(
          api.requests.some((r) => r.url.includes(`/v1/projects/${PARENT_REF}/branches`)),
        ).toBe(true);
        expect(out.stderrText).not.toContain("· branch (");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a 500 probing the live target degrades to unknown rather than aborting the push",
    () => {
      const { layer, out, api } = setup({
        toml: BRANCH_PUSH_TOML,
        yes: true,
        projectId: Option.some(PROBE_REF),
        project: { status: 500, body: { message: "boom" } },
        v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        expect(out.stderrText).toContain(`Target: project ${PROBE_REF}`);
        expect(api.requests.some((r) => r.method === "PATCH" && r.url.includes("/postgrest"))).toBe(
          true,
        );

        assertPermissionDrift({ command: "config push", requests: api.requests });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "an unknown target (a live probe failure) never carries is_branch in the machine payload",
    () => {
      const { layer, out } = setup({
        toml: BRANCH_PUSH_TOML,
        yes: true,
        format: "json",
        projectId: Option.some(PROBE_REF),
        project: { status: 500, body: {} },
        v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush({ remote: Option.none(), projectRef: Option.none() });
        const success = out.messages.find((m) => m.type === "success");
        const data = yield* decodeJsonRecord(success?.data);
        expect(data["project_ref"]).toBe(PROBE_REF);
        expect("is_branch" in data).toBe(false);
        expect(data["target"]).toEqual({
          kind: "linked",
          project_ref: PROBE_REF,
          environment: "unverified",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a live probe that finds the project reports it as production in the target", () => {
    const { layer, out } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      format: "json",
      projectId: Option.some(PROBE_REF),
      v2: { status: 200, body: v2Response({ ref: PROBE_REF }) },
    });
    return Effect.gen(function* () {
      yield* configPush({ remote: Option.none(), projectRef: Option.none() });
      const data = yield* decodeJsonRecord(out.messages.find((m) => m.type === "success")?.data);
      expect(data["target"]).toEqual({
        kind: "linked",
        project_ref: PROBE_REF,
        environment: "production",
      });
    }).pipe(Effect.provide(layer));
  });

  // The tests above cover "unknown" for a genuine probe error; the timeout-specific sub-case
  // remains untested. A `TestClock`-driven proof wasn't added: `configPush` does real, unmocked
  // filesystem I/O before it reaches the probe's `Effect.timeoutOrElse`, and that I/O settles on
  // a real macrotask a virtual `TestClock` can't drive — forcing it through would need a real
  // wall-clock wait (banned by this repo's flake-resistance policy) or a diverging in-memory
  // `FileSystem` fake.
});

const pushRemoteBranch = (name: string) => ({
  remote: Option.some<RemoteValue>({ _tag: "Branch", name }),
  projectRef: Option.none<string>(),
});

describe("config push --remote branch name/UUID resolution (CLI-2289)", () => {
  it.effect(
    "--remote=<branch-name> resolves via the already-known parent, no extra live probe",
    () => {
      const { layer, api } = setup({
        toml: BRANCH_PUSH_TOML,
        yes: true,
        branchList: { status: 200, body: [BRANCH_BY_NAME] },
        v2: { status: 200, body: v2Response({ ref: BRANCH_REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush(pushRemoteBranch("staging"));
        expect(
          api.requests.some(
            (r) => r.method === "GET" && new URL(r.url).pathname === `/v1/projects/${BRANCH_REF}`,
          ),
        ).toBe(false);

        assertPermissionDrift({
          command: "config push",
          requests: api.requests,
          activeFlags: { remote: "staging" },
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("--remote=<branch-name> resolution works without a spinner in json output mode", () => {
    const { layer, out } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      format: "json",
      branchList: { status: 200, body: [BRANCH_BY_NAME] },
      v2: { status: 200, body: v2Response({ ref: BRANCH_REF }) },
    });
    return Effect.gen(function* () {
      yield* configPush(pushRemoteBranch("staging"));
      const success = out.messages.find((m) => m.type === "success");
      const data = yield* decodeJsonRecord(success?.data);
      expect(data["is_branch"]).toBe(true);
      expect(data["branch"]).toBe("staging");
      expect(data["parent_project_ref"]).toBe(REF);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--remote=<uuid> resolves without any linked project (CLI-2289 regression)", () => {
    const { layer, out, api } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      projectId: Option.none(),
      project: { status: 404, body: {} },
      branchById: { status: 200, body: BRANCH_CONFIG },
      v2: { status: 200, body: v2Response({ ref: UUID_TARGET_REF }) },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush(pushRemoteBranch(BRANCH_UUID)).pipe(Effect.exit);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(out.stderrText).toContain(`Target: project ${UUID_TARGET_REF}\n`);
      expect(out.stderrText).not.toContain(BRANCH_UUID);
      const branchRequests = api.requests.filter((r) => r.url.includes("/branches"));
      expect(branchRequests).toHaveLength(1);
      expect(branchRequests[0]?.url).toContain(`/v1/branches/${BRANCH_UUID}`);

      assertPermissionDrift({
        command: "config push",
        requests: api.requests,
        activeFlags: { remote: BRANCH_UUID },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("--remote=<uuid> is confirmed like any target: unattended without --yes fails", () => {
    const { layer, out, api } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: false,
      stdinIsTty: false,
      projectId: Option.none(),
      project: { status: 404, body: {} },
      branchById: { status: 200, body: BRANCH_CONFIG },
      v2: { status: 200, body: v2Response({ ref: UUID_TARGET_REF }) },
    });
    return Effect.gen(function* () {
      const error = yield* configPush(pushRemoteBranch(BRANCH_UUID)).pipe(Effect.flip);
      expect(error).toBeInstanceOf(HostedMutationConsentRequiredError);
      expect(out.stderrText).toContain(`Target: project ${UUID_TARGET_REF}`);
      expect(api.requests.some((r) => r.method === "PATCH")).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { label: "name", value: DEFAULT_BRANCH.name },
    { label: "UUID", value: DEFAULT_BRANCH.id },
  ])(
    "--remote=<default-branch $label> reports the production project, not a branch",
    ({ value }) => {
      const { layer, out, api } = setup({
        toml: BRANCH_PUSH_TOML,
        yes: true,
        format: "json",
        branchList: { status: 200, body: [DEFAULT_BRANCH] },
        v2: { status: 200, body: v2Response({ ref: REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush(pushRemoteBranch(value));
        const data = yield* decodeJsonRecord(out.messages.find((m) => m.type === "success")?.data);
        expect(data["is_branch"]).toBe(false);
        expect("branch" in data).toBe(false);
        expect("parent_project_ref" in data).toBe(false);
        expect(data["target"]).toEqual({
          kind: "linked",
          project_ref: REF,
          environment: "production",
        });
        expect(api.requests.some((r) => new URL(r.url).pathname === `/v1/projects/${REF}`)).toBe(
          false,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "--remote=<uuid> with no linked project reports an unverified target, not a branch",
    () => {
      const { layer, out, api } = setup({
        toml: BRANCH_PUSH_TOML,
        yes: true,
        format: "json",
        projectId: Option.none(),
        project: { status: 404, body: {} },
        branchById: { status: 200, body: BRANCH_CONFIG },
        v2: { status: 200, body: v2Response({ ref: UUID_TARGET_REF }) },
      });
      return Effect.gen(function* () {
        yield* configPush(pushRemoteBranch(BRANCH_UUID));
        const data = yield* decodeJsonRecord(out.messages.find((m) => m.type === "success")?.data);
        expect(data["project_ref"]).toBe(UUID_TARGET_REF);
        expect("is_branch" in data).toBe(false);
        expect(data["target"]).toEqual({
          kind: "linked",
          project_ref: UUID_TARGET_REF,
          environment: "unverified",
        });
        expect(
          api.requests.some((r) => new URL(r.url).pathname === `/v1/projects/${UUID_TARGET_REF}`),
        ).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("--remote=<unknown-branch-name> fails listing the available branches", () => {
    const { layer, api, telemetry, linkedProjectCache } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      branchList: { status: 200, body: [BRANCH_BY_NAME] },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush(pushRemoteBranch("ghost")).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("LinkBranchNotFoundError");
        expect(causeText).toContain(
          `Branch "ghost" not found for project ${REF}. Available branches: staging`,
        );
      }
      expect(api.requests.some((r) => r.url.includes("/billing/addons"))).toBe(false);
      // Telemetry flushes even though ref resolution failed; the linked-project cache stays
      // untouched since no ref was ever resolved.
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cachedRef).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("--remote=<branch-name> in an unlinked directory fails naming the value", () => {
    const { layer, api, telemetry, linkedProjectCache } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      projectId: Option.none(),
    });
    return Effect.gen(function* () {
      const exit = yield* configPush(pushRemoteBranch("somebranch")).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("LinkBranchNotLinkedError");
        expect(causeText).toContain('"somebranch"');
      }
      expect(api.requests).toHaveLength(0);
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cachedRef).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("--remote=<branch-name> with a corrupt linked ref reports it as invalid", () => {
    const { layer, api, telemetry, linkedProjectCache } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      projectId: Option.some("not-a-valid-ref"),
    });
    return Effect.gen(function* () {
      const exit = yield* configPush(pushRemoteBranch("somebranch")).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("LinkParentRefInvalidError");
        expect(causeText).toContain('"somebranch"');
      }
      expect(api.requests).toHaveLength(0);
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cachedRef).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("a resolved branch with no project ref yet fails with a not-ready error", () => {
    const { layer, api, telemetry, linkedProjectCache } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      branchList: { status: 200, body: [{ ...BRANCH_BY_NAME, project_ref: "" }] },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush(pushRemoteBranch("staging")).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("LinkBranchNotReadyError");
        expect(causeText).toContain("has no project ref yet");
      }
      expect(api.requests.some((r) => r.url.includes("/billing/addons"))).toBe(false);
      // Fails inside `resolveConfigTarget` before a ref is ever assigned, so the cache write is
      // still a no-op.
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cachedRef).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("a transport failure listing branches maps to the branch list network error", () => {
    const { layer, telemetry, linkedProjectCache } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      branchList: "fail",
    });
    return Effect.gen(function* () {
      const exit = yield* configPush(pushRemoteBranch("staging")).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("LinkBranchListNetworkError");
      }
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cachedRef).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("a non-404 branch-name lookup failure keeps its status error", () => {
    const { layer, telemetry, linkedProjectCache } = setup({
      toml: BRANCH_PUSH_TOML,
      yes: true,
      branchList: { status: 500, body: { message: "boom" } },
    });
    return Effect.gen(function* () {
      const exit = yield* configPush(pushRemoteBranch("staging")).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("LinkBranchListStatusError");
      }
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cachedRef).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });
});

describeHostedTargetSelection("config push", {
  files: { "supabase/config.toml": BRANCH_PUSH_TOML },
  respond: (request, ref) =>
    pushApiHandler({ v2: { status: 200, body: v2Response({ ref }) } })(request),
  run: (flags) => configPush(flags).pipe(Effect.provide(cliConfigValuesTestLayer)),
});

describeHostedConsent("config push", {
  api: { handler: pushApiHandler({}) },
  setup: (workdir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.join(workdir, "supabase"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workdir, "supabase", "config.toml"),
        `project_id = "test"\n[api]\nmax_rows = 2000\n`,
      );
    }).pipe(Effect.provide(Platform.layer)),
  invoke: () => ({
    run: configPush({ remote: Option.none(), projectRef: Option.none() }).pipe(
      Effect.provide(cliConfigValuesTestLayer),
    ),
  }),
});
