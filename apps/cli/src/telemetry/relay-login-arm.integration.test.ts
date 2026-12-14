import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { useTempWorkdir } from "../../tests/helpers/command-mocks.ts";
import { mockRuntimeInfo, mockTty, processEnvLayer } from "../../tests/helpers/mocks.ts";
import { CliSettings } from "../shared/config/cli-settings.service.ts";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import { readRelayLoginArm } from "../shared/telemetry/relay-login-arm.service.ts";
import { analyticsLayer } from "./analytics.layer.ts";

const tempRoot = useTempWorkdir("supabase-relay-login-arm-");
const DAY_MILLIS = 24 * 60 * 60 * 1000;
const AGENT = { CLAUDECODE: "1", SUPABASE_EXPERIMENTAL_RELAY_LOGIN: "1" };

const posthog = (answer: () => Response) => {
  const flagRequests: string[] = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      if (!url.pathname.startsWith("/flags")) {
        return HttpClientResponse.fromWeb(request, Response.json({ status: 1 }));
      }
      flagRequests.push(
        request.body._tag === "Raw" && typeof request.body.body === "string"
          ? request.body.body
          : "",
      );
      return HttpClientResponse.fromWeb(request, answer());
    }),
  );
  return { flagRequests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const variant = (value: unknown) => () =>
  Response.json({ featureFlags: { "relay-login-link": value } });

const inProcess = <A, E>(
  effect: Effect.Effect<A, E, Analytics>,
  options: {
    readonly http: Layer.Layer<HttpClient.HttpClient>;
    readonly env?: Record<string, string>;
    readonly telemetryDisabled?: boolean;
  },
) =>
  effect.pipe(
    Effect.provide(
      analyticsLayer.pipe(
        Layer.provide(
          Layer.succeed(CliSettings, {
            apiUrl: "https://api.supabase.com",
            dashboardUrl: "https://supabase.com/dashboard",
            projectHost: "supabase.co",
            telemetryPosthogHost: "https://project-telemetry.invalid",
            telemetryPosthogKey: Option.none(),
            accessToken: Option.none(),
            noKeyring: Option.none(),
            supabaseHome: tempRoot.current,
            debug: Option.none(),
            telemetryDebug: Option.none(),
            telemetryDisabled: options.telemetryDisabled ? Option.some("1") : Option.none(),
            doNotTrack: Option.none(),
          }),
        ),
        Layer.provide(mockRuntimeInfo({ homeDir: tempRoot.current, cwd: tempRoot.current })),
        Layer.provide(mockTty({ stdoutIsTty: false })),
        Layer.provide([NodeServices.layer, NodeCrypto.layer]),
        Layer.provide(options.http),
        Layer.provide(
          processEnvLayer({
            SUPABASE_TELEMETRY_POSTHOG_HOST: "https://ambient-telemetry.invalid",
            SUPABASE_TELEMETRY_POSTHOG_KEY: "ambient-key",
            ...options.env,
          }),
        ),
      ),
    ),
  );

const cacheFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join(tempRoot.current, "relay-login-arm.json");
});

const readCache = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(yield* cacheFile).pipe(
    Effect.map((content): { device_id: string; variant: string; fetched_at: number } =>
      JSON.parse(content),
    ),
    Effect.option,
  );
});

describe("relay login arm", () => {
  it.live("asks PostHog once per device per 24 hours", () => {
    const server = posthog(variant("relay"));
    const read = inProcess(readRelayLoginArm, { http: server.layer, env: AGENT });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      expect(yield* read).toBe("relay");
      expect(server.flagRequests).toHaveLength(1);
      const cached = Option.getOrThrow(yield* readCache);
      expect(JSON.parse(server.flagRequests[0] ?? "{}")).toMatchObject({
        distinct_id: cached.device_id,
        flag_keys_to_evaluate: ["relay-login-link"],
      });
      expect(((yield* fs.stat(yield* cacheFile)).mode & 0o777).toString(8)).toBe("600");

      expect(yield* read).toBe("relay");
      expect(yield* read).toBe("relay");
      expect(server.flagRequests).toHaveLength(1);

      yield* fs.writeFileString(
        yield* cacheFile,
        JSON.stringify({ ...cached, fetched_at: cached.fetched_at - DAY_MILLIS - 1 }),
      );
      expect(yield* read).toBe("relay");
      expect(server.flagRequests).toHaveLength(2);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  // An unknown variant is not cached on disk, so only the in-process memo prevents a second request.
  it.live("reads once in a process, however often it is asked", () => {
    const server = posthog(variant("beta"));
    return Effect.gen(function* () {
      const arms = yield* inProcess(Effect.all([readRelayLoginArm, readRelayLoginArm]), {
        http: server.layer,
        env: AGENT,
      });
      expect(arms).toEqual([undefined, undefined]);
      expect(server.flagRequests).toHaveLength(1);
    });
  });

  it.live("ignores a cache written for another device", () => {
    const server = posthog(variant("control"));
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        yield* cacheFile,
        JSON.stringify({ device_id: "another-device", variant: "relay", fetched_at: Date.now() }),
      );
      expect(yield* inProcess(readRelayLoginArm, { http: server.layer, env: AGENT })).toBe(
        "control",
      );
      expect(server.flagRequests).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live.each([
    { name: "a person's shell", env: {} as Record<string, string> },
    { name: "an agent without the relay switch", env: { CLAUDECODE: "1" } },
    { name: "CI", env: { ...AGENT, CI: "true" } },
    { name: "telemetry off", env: AGENT, telemetryDisabled: true },
    { name: "a build with no PostHog key", env: { ...AGENT, SUPABASE_TELEMETRY_POSTHOG_KEY: "" } },
  ])("makes no request from $name", ({ env, telemetryDisabled }) => {
    const server = posthog(variant("relay"));
    return Effect.gen(function* () {
      const arm = yield* inProcess(readRelayLoginArm, {
        http: server.layer,
        env,
        telemetryDisabled,
      });
      expect(arm).toBeUndefined();
      expect(server.flagRequests).toEqual([]);
      expect(Option.isNone(yield* readCache)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live("makes no request when a command only sends events", () => {
    const server = posthog(variant("relay"));
    return Effect.gen(function* () {
      yield* inProcess(
        Analytics.use((analytics) => analytics.capture("cli_command_executed")),
        { http: server.layer, env: AGENT },
      );
      expect(server.flagRequests).toEqual([]);
    });
  });

  it.live("gives up on a PostHog that never answers after 2 seconds, without a retry", () => {
    const requests: string[] = [];
    const hanging = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((_request, url) =>
        Effect.sync(() => requests.push(url.pathname)).pipe(Effect.andThen(Effect.never)),
      ),
    );
    return Effect.gen(function* () {
      const startedAt = performance.now();
      expect(yield* inProcess(readRelayLoginArm, { http: hanging, env: AGENT })).toBeUndefined();
      const elapsed = performance.now() - startedAt;
      expect(elapsed).toBeGreaterThan(1_900);
      expect(elapsed).toBeLessThan(3_500);
      expect(requests.filter((pathname) => pathname.startsWith("/flags"))).toHaveLength(1);
      expect(Option.isNone(yield* readCache)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live.each([
    { name: "a failed request", answer: () => new Response("unavailable", { status: 503 }) },
    { name: "a flag that is off", answer: () => Response.json({ featureFlags: {} }) },
    { name: "an unknown variant", answer: variant("holdout") },
    { name: "a boolean flag", answer: variant(true) },
  ])("falls back to today's behavior on $name and caches nothing", ({ answer }) => {
    const server = posthog(answer);
    const read = inProcess(readRelayLoginArm, { http: server.layer, env: AGENT });
    return Effect.gen(function* () {
      expect(yield* read).toBeUndefined();
      expect(Option.isNone(yield* readCache)).toBe(true);
      expect(yield* read).toBeUndefined();
      expect(server.flagRequests).toHaveLength(2);
    }).pipe(Effect.provide(NodeServices.layer));
  });
});
