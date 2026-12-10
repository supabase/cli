import type { V1ListAllFunctionsOutput } from "@supabase/api/effect";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Schema } from "effect";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  VALID_REF,
  buildTestRuntime,
  jsonResponse,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { ProjectRefNotLinkedError } from "../../../config/project-ref.errors.ts";
import { ProjectRefResolver } from "../../../config/project-ref.service.ts";
import { mockOutput, mockTty } from "../../../../tests/helpers/mocks.ts";
import { functionsListDelivery, type FunctionsListFlags } from "./list.command.ts";

const functionsList = (flags: FunctionsListFlags) =>
  CommandExecutor.use((executor) =>
    executor.run({ owner: "executor", ...functionsListDelivery }, flags, Layer.empty),
  ).pipe(
    Effect.provide([
      commandProjectLayer,
      commandExecutorLayer,
      commandRuntimeLayer(["functions", "list"]),
    ]),
  );

type Functions = typeof V1ListAllFunctionsOutput.Type;

const SAMPLE_FUNCTION: Functions[number] = {
  id: "11111111-2222-3333-4444-555555555555",
  slug: "hello-world",
  name: "Hello World",
  status: "ACTIVE",
  version: 2,
  created_at: 1_687_423_025_152,
  updated_at: 1_687_423_025_152,
  verify_jwt: true,
  import_map: false,
  entrypoint_path: "functions/hello-world/index.ts",
};

const PIPE_FUNCTION: Functions[number] = {
  ...SAMPLE_FUNCTION,
  name: "Hello|World",
  slug: "hello|world",
};

const INVALID_OPTIONAL_FUNCTION = {
  ...SAMPLE_FUNCTION,
  verify_jwt: "true",
};

const NON_INTEGER_FUNCTION = {
  ...SAMPLE_FUNCTION,
  version: 1.5,
};

const UNKNOWN_STATUS_FUNCTION = {
  ...SAMPLE_FUNCTION,
  status: "PAUSED_FOR_REBALANCE",
};

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const tempRoot = useTempWorkdir("supabase-functions-list-int-");

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml";
  readonly response?: unknown;
  readonly status?: number;
  readonly network?: "fail";
  readonly respond?: NonNullable<Parameters<typeof mockCommandPlatformApi>[0]>["handler"];
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: {
      status: opts.status ?? 200,
      body: Object.hasOwn(opts, "response") ? opts.response : [SAMPLE_FUNCTION],
    },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
  });
  return { layer, out, api };
}

function setupTracked(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi({
    response: {
      status: opts.status ?? 200,
      body: Object.hasOwn(opts, "response") ? opts.response : [SAMPLE_FUNCTION],
    },
    network: opts.network,
    handler: opts.respond,
  });
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const telemetry = mockTelemetryStateTracked();
  const cache = mockLinkedProjectCacheTracked();
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    telemetry: telemetry.layer,
    linkedProjectCache: cache.layer,
    outputFlag: Option.fromUndefinedOr(opts.outputFlag),
  });
  return { layer, out, api, telemetry, cache };
}

describe("functions list integration", () => {
  it.effect("caches the registered ref and flushes once when the fetch is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { layer, out, telemetry, cache } = setupTracked({
        format: "json",
        respond: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const fiber = yield* functionsList({ remote: Option.none(), projectRef: Option.none() }).pipe(
        Effect.provide(layer),
        Effect.forkScoped,
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(out.stdoutText).toBe("");
      expect(cache.cachedRef).toBe(VALID_REF);
      expect(cache.cacheCount).toBe(1);
      expect(telemetry.flushCount).toBe(1);
    }),
  );
  it.effect("renders a Glamour table with all 6 columns in text mode", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("ID");
      expect(out.stdoutText).toContain("NAME");
      expect(out.stdoutText).toContain("SLUG");
      expect(out.stdoutText).toContain("STATUS");
      expect(out.stdoutText).toContain("VERSION");
      expect(out.stdoutText).toContain("UPDATED_AT (UTC)");
      expect(out.stdoutText).toContain("Hello World");
      expect(out.stdoutText).toContain("2023-06-22 08:37:05");
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders literal `|` characters in table cells", () => {
    const { layer, out } = setup({ response: [PIPE_FUNCTION] });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("Hello|World");
      expect(out.stdoutText).toContain("hello|world");
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders an empty table when the API returns []", () => {
    const { layer, out } = setup({ response: [] });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("UPDATED_AT (UTC)");
      expect(out.stdoutText).not.toContain("Hello World");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event with { functions } for --output-format=json", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(JSON.parse(out.stdoutText)).toEqual({
        functions: [expect.objectContaining(SAMPLE_FUNCTION)],
        message: "",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a success event for --output-format=stream-json", () => {
    const { layer, out } = setup({ format: "stream-json" });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.events.filter((event) => event.type === "result")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits byte-exact indented JSON for --output json", () => {
    const { layer, out } = setup({ outputFlag: "json" });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText.startsWith("[\n  {\n")).toBe(true);
      expect(out.stdoutText.endsWith("]\n")).toBe(true);
      expect(out.stdoutText).toContain('"created_at": 1687423025152');
      expect(out.stdoutText).not.toContain('"import_map_path": null');
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a YAML array for --output yaml", () => {
    const { layer, out } = setup({ outputFlag: "yaml" });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("createdat: 1687423025152");
      expect(out.stdoutText).toContain("entrypointpath: functions/hello-world/index.ts");
      expect(out.stdoutText).toContain("verifyjwt: true");
      expect(out.stdoutText).not.toContain("created_at:");
      expect(out.stdoutText).not.toContain("entrypoint_path:");
    }).pipe(Effect.provide(layer));
  });

  it.effect("wraps the result as { functions = [...] } for --output toml", () => {
    const { layer, out } = setup({ outputFlag: "toml" });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      // Array-of-table keys are indented by 2 spaces.
      expect(out.stdoutText).toContain(`[[functions]]
  CreatedAt = 1687423025152
  EntrypointPath = "functions/hello-world/index.ts"
  Id = "11111111-2222-3333-4444-555555555555"
  ImportMap = false
  Name = "Hello World"`);
      expect(out.stdoutText).not.toContain("created_at");
      expect(out.stdoutText).not.toContain("entrypoint_path");
      expect(out.stdoutText.endsWith("\n\n")).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with FunctionsEnvNotSupportedError for --output env", () => {
    const { layer } = setup({ outputFlag: "env" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        functionsList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("FunctionsEnvNotSupportedError");
        expect(causeText).toContain("--output env flag is not supported");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats --output pretty as identical to text mode (table render)", () => {
    const { layer, out } = setup({ outputFlag: "pretty" });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("Hello World");
      expect(out.stdoutText).toContain("UPDATED_AT (UTC)");
    }).pipe(Effect.provide(layer));
  });

  it.effect("lets --output pretty win over --output-format json", () => {
    const { layer, out } = setup({ format: "json", outputFlag: "pretty" });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("Hello World");
      expect(out.stdoutText).toContain("UPDATED_AT (UTC)");
      expect(out.messages.find((message) => message.type === "success")).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output flag wins over --output-format", () => {
    const { layer, out } = setup({ format: "json", outputFlag: "yaml" });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("name: Hello World");
      expect(out.stdoutText.startsWith("{")).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("passes the resolved project ref to listAllFunctions", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.url).toContain(`/v1/projects/${VALID_REF}/functions`);
      assertPermissionDrift({ command: "functions list", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("picks a project interactively and fills the linked-project cache", () => {
    const out = mockOutput({ promptSelectResponses: [VALID_REF] });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        Effect.succeed(
          request.url === "https://api.supabase.com/v1/projects"
            ? jsonResponse(request, 200, [projectResponse(VALID_REF)])
            : request.url === `https://api.supabase.com/v1/projects/${VALID_REF}`
              ? jsonResponse(request, 200, projectResponse(VALID_REF))
              : jsonResponse(request, 200, [SAMPLE_FUNCTION]),
        ),
    });
    const cliSettings = mockCommandSettings({
      workdir: tempRoot.current,
      projectId: Option.none(),
    });
    const layer = buildTestRuntime({
      out,
      api,
      cliSettings,
      tty: mockTty({ stdinIsTty: true, stdoutIsTty: true }),
      linkedProjectCache: realLinkedProjectCache({ httpClient: api.httpClientLayer, cliSettings }),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
      expect(yield* fs.exists(cachePath)).toBe(false);
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        "GET https://api.supabase.com/v1/projects",
        `GET https://api.supabase.com/v1/projects/${VALID_REF}/functions`,
        `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
      ]);
      expect(out.stdoutText).toContain("Hello World");
      expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
        ref: VALID_REF,
      });
      assertPermissionDrift({ command: "functions list", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("skips the project picker for a bare --remote when a ref file exists", () => {
    const savedRef = "qrstuvwxyzabcdefghij";
    const out = mockOutput();
    const api = mockCommandPlatformApi({ response: { status: 200, body: [SAMPLE_FUNCTION] } });
    const layer = buildTestRuntime({
      out,
      api,
      cliSettings: mockCommandSettings({ workdir: tempRoot.current, projectId: Option.none() }),
      tty: mockTty({ stdinIsTty: true, stdoutIsTty: true }),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${tempRoot.current}/supabase/.temp`, { recursive: true });
      yield* fs.writeFileString(`${tempRoot.current}/supabase/.temp/project-ref`, savedRef);
      yield* functionsList({ remote: Option.some({ _tag: "Linked" }), projectRef: Option.none() });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${savedRef}/functions`,
      ]);
      assertPermissionDrift({
        command: "functions list",
        activeFlags: { remote: true },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects an empty --project-ref before any request", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const error = yield* functionsList({
        remote: Option.none(),
        projectRef: Option.some(""),
      }).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "TargetEmptyValueError", flag: "--project-ref" });
      expect(api.requests).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("accepts unknown future function status strings", () => {
    const { layer, out } = setup({ response: [UNKNOWN_STATUS_FUNCTION] });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(out.stdoutText).toContain("PAUSED_FOR_REBALANCE");
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses --remote=<ref> over the linked project default", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* functionsList({
        remote: Option.some({ _tag: "Ref", ref: "qrstuvwxyzabcdefghij" }),
        projectRef: Option.none(),
      });
      expect(api.requests[0]?.url).toContain("/v1/projects/qrstuvwxyzabcdefghij/functions");
      assertPermissionDrift({
        command: "functions list",
        activeFlags: { remote: "qrstuvwxyzabcdefghij" },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with FunctionsListUnexpectedStatusError on HTTP 503", () => {
    const { layer, api } = setup({ status: 503, response: [] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        functionsList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("FunctionsListUnexpectedStatusError");
        expect(causeText).toContain("unexpected list functions status 503");
      }
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${VALID_REF}/functions`,
      ]);
      assertPermissionDrift({ command: "functions list", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with FunctionsListNetworkError on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        functionsList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("FunctionsListNetworkError");
        expect(causeText).toContain("failed to list functions");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("surfaces malformed 200 JSON bodies as failed to list functions", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("{", {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
    });
    const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
    const layer = buildTestRuntime({ out, api, cliSettings });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        functionsList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("FunctionsListNetworkError");
        expect(causeText).toContain("failed to list functions:");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats 200 non-json responses as unexpected status", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi({
      handler: (request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify([SAMPLE_FUNCTION]), {
              status: 200,
              headers: { "content-type": "text/plain" },
            }),
          ),
        ),
    });
    const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
    const layer = buildTestRuntime({ out, api, cliSettings });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        functionsList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("FunctionsListUnexpectedStatusError");
        expect(causeText).toContain("unexpected list functions status 200");
        expect(causeText).toContain("Hello World");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails on invalid optional field types", () => {
    const { layer } = setup({ response: [INVALID_OPTIONAL_FUNCTION] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        functionsList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("FunctionsListNetworkError");
        expect(causeText).toContain("failed to list functions");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails on non-integer numeric fields", () => {
    const { layer } = setup({ response: [NON_INTEGER_FUNCTION] });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        functionsList({ remote: Option.none(), projectRef: Option.none() }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("FunctionsListNetworkError");
        expect(causeText).toContain("failed to list functions");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes linked-project cache + telemetry state on success", () => {
    const { layer, telemetry, cache } = setupTracked();
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() });
      expect(telemetry.flushed).toBe(true);
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes linked-project cache + telemetry state on failure", () => {
    const { layer, telemetry, cache } = setupTracked({ status: 503, response: [] });
    return Effect.gen(function* () {
      yield* Effect.exit(functionsList({ remote: Option.none(), projectRef: Option.none() }));
      expect(telemetry.flushed).toBe(true);
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry when project ref resolution fails before the API call", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi();
    const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
    const telemetry = mockTelemetryStateTracked();
    const cache = mockLinkedProjectCacheTracked();
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings,
        telemetry: telemetry.layer,
        linkedProjectCache: cache.layer,
      }),
      Layer.succeed(ProjectRefResolver, {
        resolve: () =>
          Effect.fail(
            new ProjectRefNotLinkedError({
              message: "Cannot find project ref. Have you run supabase link?",
            }),
          ),
        resolveForLink: () => Effect.die("not used in functions list test"),
        resolveRef: () => Effect.die("not used in functions list test"),
        resolveOptional: () => Effect.die("not used in functions list test"),
        promptProjectRef: () => Effect.die("not used in functions list test"),
      }),
    );
    return Effect.gen(function* () {
      yield* Effect.exit(functionsList({ remote: Option.none(), projectRef: Option.none() }));
      expect(telemetry.flushed).toBe(true);
      expect(cache.cached).toBe(false);
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a fail event once for a JSON-mode error", () => {
    const { layer, out } = setup({ format: "json", status: 503, response: [] });
    return Effect.gen(function* () {
      yield* functionsList({ remote: Option.none(), projectRef: Option.none() }).pipe(Effect.exit);
      expect(out.messages.filter((message) => message.type === "fail")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });
});

describeHostedTargetSelection("functions list", {
  respond: (request) => Effect.succeed(jsonResponse(request, 200, [SAMPLE_FUNCTION])),
  run: (flags) => functionsList(flags),
});
