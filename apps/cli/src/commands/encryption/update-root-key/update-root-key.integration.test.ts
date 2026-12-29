import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Schema } from "effect";

import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { mockOutput, mockStdin, mockTty } from "../../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  jsonResponse,
  VALID_REF,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
  unverifiedTargetBanner,
} from "../../../../tests/helpers/command-mocks.ts";
import { YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import {
  encryptionUpdateRootKeyDelivery,
  type EncryptionUpdateRootKeyFlags,
} from "./update-root-key.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";

const encryptionUpdateRootKey = (flags: EncryptionUpdateRootKeyFlags) =>
  CommandExecutor.use((executor) =>
    executor.run(encryptionUpdateRootKeyDelivery, flags, Layer.empty),
  ).pipe(
    Effect.provide([
      commandExecutorLayer,
      commandProjectLayer,
      commandRuntimeLayer(["encryption", "update-root-key"]),
    ]),
  );

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const ROOT_KEY_RESPONSE = { root_key: "new-key" };
const ACTION = "Replace the project's root encryption key";

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly status?: number;
  readonly network?: "fail";
  readonly projectId?: Option.Option<string>;
  readonly stdinIsTty?: boolean;
  readonly pipedInput?: string;
  readonly promptPasswordResponses?: ReadonlyArray<string>;
}

const tempRoot = useTempWorkdir("supabase-encryption-update-int-");

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({
    format: opts.format ?? "text",
    promptPasswordResponses: opts.promptPasswordResponses,
  });
  const api = mockCommandPlatformApi({
    response: { status: opts.status ?? 200, body: ROOT_KEY_RESPONSE },
    network: opts.network,
  });
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    projectId: opts.projectId ?? Option.some(VALID_REF),
  });
  const telemetry = mockTelemetryStateTracked();
  const linkedProjectCache = mockLinkedProjectCacheTracked();
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api,
      cliSettings,
      telemetry: telemetry.layer,
      linkedProjectCache: linkedProjectCache.layer,
    }),
    mockStdin(opts.stdinIsTty ?? false, opts.pipedInput),
    Layer.succeed(YesFlag, true),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
  );
  return { layer, out, api, telemetry, linkedProjectCache };
}

const baseFlags = { remote: Option.none(), projectRef: Option.none<string>() };

describe("encryption update-root-key integration", () => {
  it.effect("reads a piped root key and PUTs it, printing the finished message to stderr", () => {
    const { layer, out, api } = setup({ pipedInput: "new-key" });
    return Effect.gen(function* () {
      yield* encryptionUpdateRootKey(baseFlags);
      const put = api.requests.find((r) => r.method === "PUT");
      expect(put?.url).toContain(`/v1/projects/${VALID_REF}/pgsodium`);
      expect(put?.body).toEqual({ root_key: "new-key" });
      expect(out.stderrText).toContain("Enter a new root key: ");
      // ANSI wraps the command path in colour-capable environments, so assert on
      // the surrounding tokens instead of the full string.
      expect(out.stderrText).toContain("Finished ");
      expect(out.stderrText).toContain("supabase root-key update");
      expect(out.stdoutText).toBe("\n");
      assertPermissionDrift({
        command: "encryption update-root-key",
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists projects for the picker and fills the real linked-project cache", () => {
    const out = mockOutput({ promptSelectResponses: [VALID_REF] });
    const api = mockCommandPlatformApi({
      handler: (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/v1/projects") {
          return Effect.succeed(jsonResponse(request, 200, [projectResponse(VALID_REF)]));
        }
        if (path === `/v1/projects/${VALID_REF}`) {
          return Effect.succeed(jsonResponse(request, 200, projectResponse(VALID_REF)));
        }
        if (path === `/v1/projects/${VALID_REF}/pgsodium`) {
          return Effect.succeed(jsonResponse(request, 200, ROOT_KEY_RESPONSE));
        }
        return Effect.succeed(jsonResponse(request, 404, { message: "unexpected request" }));
      },
    });
    const cliSettings = mockCommandSettings({
      workdir: tempRoot.current,
      projectId: Option.none(),
    });
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings,
        tty: mockTty({ stdinIsTty: true }),
        stdin: mockStdin(false, "new-key"),
        linkedProjectCache: realLinkedProjectCache({
          httpClient: api.httpClientLayer,
          cliSettings,
        }),
      }),
      Layer.succeed(YesFlag, true),
      Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* encryptionUpdateRootKey(baseFlags);
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        "GET https://api.supabase.com/v1/projects",
        `PUT https://api.supabase.com/v1/projects/${VALID_REF}/pgsodium`,
        `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
      ]);
      expect(api.requests[1]?.body).toEqual({ root_key: "new-key" });
      expect(out.stderrText).toContain("Finished ");
      const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
      expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
        ref: VALID_REF,
      });
      assertPermissionDrift({
        command: "encryption update-root-key",
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("prompts for a masked root key when stdin is a TTY", () => {
    const { layer, api } = setup({
      stdinIsTty: true,
      promptPasswordResponses: ["tty-key"],
    });
    return Effect.gen(function* () {
      yield* encryptionUpdateRootKey(baseFlags);
      const put = api.requests.find((r) => r.method === "PUT");
      expect(put?.body).toEqual({ root_key: "tty-key" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not cache or mutate when the password prompt is interrupted", () => {
    const { layer, api, linkedProjectCache, out } = setup({ stdinIsTty: true });
    return Effect.gen(function* () {
      let prompts = 0;
      const exit = yield* encryptionUpdateRootKey(baseFlags).pipe(
        Effect.updateService(Output, (output) => ({
          ...output,
          promptPassword: () => {
            prompts++;
            return Effect.interrupt;
          },
        })),
        Effect.exit,
      );
      expect(prompts).toBe(1);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(linkedProjectCache.cached).toBe(false);
      expect(api.requests).toEqual([]);
      expect(out.stderrText).not.toContain("Finished");
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends an empty root key when piped stdin is empty", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* encryptionUpdateRootKey(baseFlags);
      const put = api.requests.find((r) => r.method === "PUT");
      expect(put?.body).toEqual({ root_key: "" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits the updated config as a structured result in json mode", () => {
    const { layer, out } = setup({ format: "json", pipedInput: "new-key" });
    return Effect.gen(function* () {
      yield* encryptionUpdateRootKey(baseFlags);
      expect(yield* decodeJson(out.stdoutText)).toMatchObject({ root_key: "new-key", message: "" });
      expect(out.stderrText).toBe(
        unverifiedTargetBanner() + `Confirmed by --yes: ${ACTION} on project ${VALID_REF}\n`,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a result event in stream-json mode", () => {
    const { layer, out } = setup({ format: "stream-json", pipedInput: "new-key" });
    return Effect.gen(function* () {
      yield* encryptionUpdateRootKey(baseFlags);
      expect(out.events).toMatchObject([
        {
          type: "result",
          data: { root_key: "new-key", message: "" },
        },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with a transport error when the network is down", () => {
    const { layer } = setup({ network: "fail", pipedInput: "new-key" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(encryptionUpdateRootKey(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("EncryptionNetworkError");
        expect(causeText).toContain("failed to update pgsodium config");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with an unexpected-status error on a 503", () => {
    const { layer } = setup({ status: 503, pipedInput: "new-key" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(encryptionUpdateRootKey(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("EncryptionUnexpectedStatusError");
        expect(causeText).toContain("unexpected update pgsodium config status 503");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not start a spinner in json mode on failure", () => {
    const { layer, out } = setup({ format: "json", status: 503, pipedInput: "new-key" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(encryptionUpdateRootKey(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.progressEvents).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails when no project ref can be resolved", () => {
    const { layer } = setup({ projectId: Option.none(), pipedInput: "new-key" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(encryptionUpdateRootKey(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("ProjectRefNotLinkedError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes the linked-project cache and flushes telemetry on success", () => {
    const { layer, telemetry, linkedProjectCache } = setup({ pipedInput: "new-key" });
    return Effect.gen(function* () {
      yield* encryptionUpdateRootKey(baseFlags);
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("writes the linked-project cache and flushes telemetry on failure", () => {
    const { layer, telemetry, linkedProjectCache } = setup({
      status: 503,
      pipedInput: "new-key",
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(encryptionUpdateRootKey(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(telemetry.flushed).toBe(true);
      expect(linkedProjectCache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });
});

describeHostedConsent("encryption update-root-key", {
  api: { response: { status: 200, body: ROOT_KEY_RESPONSE } },
  invoke: () => ({
    run: encryptionUpdateRootKey({
      remote: Option.some({ _tag: "Ref", ref: VALID_REF }),
      projectRef: Option.none(),
    }).pipe(Effect.provide(mockStdin(false, "new-key"))),
  }),
});

describeHostedTargetSelection("encryption update-root-key", {
  respond: (request) => Effect.succeed(jsonResponse(request, 200, ROOT_KEY_RESPONSE)),
  run: (flags) => encryptionUpdateRootKey(flags).pipe(Effect.provide(mockStdin(false, "new-key"))),
});
