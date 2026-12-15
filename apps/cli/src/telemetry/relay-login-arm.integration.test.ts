import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { useTempWorkdir } from "../../tests/helpers/command-mocks.ts";
import { mockRuntimeInfo, mockTty, processEnvLayer } from "../../tests/helpers/mocks.ts";
import { CliSettings } from "../shared/config/cli-settings.service.ts";
import { Analytics } from "../shared/telemetry/analytics.service.ts";
import {
  readRelayLoginArm,
  reportRelayLoginSession,
} from "../shared/telemetry/relay-login-arm.service.ts";
import { analyticsLayer } from "./analytics.layer.ts";

const tempRoot = useTempWorkdir("supabase-relay-login-arm-");
const DAY_MILLIS = 24 * 60 * 60 * 1000;
const SWITCH_ON = { SUPABASE_EXPERIMENTAL_RELAY_LOGIN: "1" };
const AGENT = { CLAUDECODE: "1", ...SWITCH_ON };

interface SentEvent {
  readonly event: string;
  readonly properties: Record<string, unknown>;
}

const posthog = (answer: () => Response) => {
  const flagRequests: string[] = [];
  const events: SentEvent[] = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      if (!url.pathname.startsWith("/flags")) {
        if (request.body._tag === "Raw" && request.body.body instanceof Uint8Array) {
          const bytes =
            request.headers["content-encoding"] === "gzip"
              ? gunzipSync(request.body.body)
              : request.body.body;
          const payload: { batch?: SentEvent[] } = JSON.parse(new TextDecoder().decode(bytes));
          events.push(...(payload.batch ?? []));
        }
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
  const exposures = () => events.filter(({ event }) => event === "$feature_flag_called");
  return { flagRequests, events, exposures, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const readAtHint = readRelayLoginArm({ entryPoint: "hint" });
const sendCommandEvent = Analytics.use((analytics) => analytics.capture("cli_command_executed"));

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
    const read = inProcess(readAtHint, { http: server.layer, env: AGENT });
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
      const arms = yield* inProcess(Effect.all([readAtHint, readAtHint]), {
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
      expect(yield* inProcess(readAtHint, { http: server.layer, env: AGENT })).toBe("control");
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
      const arm = yield* inProcess(readAtHint, {
        http: server.layer,
        env,
        telemetryDisabled,
      });
      expect(arm).toBeUndefined();
      expect(server.flagRequests).toEqual([]);
      expect(server.exposures()).toEqual([]);
      expect(Option.isNone(yield* readCache)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live("makes no request when a command only sends events", () => {
    const server = posthog(variant("relay"));
    return Effect.gen(function* () {
      yield* inProcess(sendCommandEvent, { http: server.layer, env: AGENT });
      expect(server.flagRequests).toEqual([]);
      expect(server.exposures()).toEqual([]);
      expect(server.events).toHaveLength(1);
      expect(server.events[0]?.properties).not.toHaveProperty("relay_login_arm");
    });
  });

  it.live("sends one exposure event per process, saying where the answer came from", () => {
    const server = posthog(variant("relay"));
    return Effect.gen(function* () {
      yield* inProcess(Effect.all([readAtHint, readAtHint]), { http: server.layer, env: AGENT });
      yield* inProcess(readRelayLoginArm({ entryPoint: "login_error" }), {
        http: server.layer,
        env: AGENT,
      });
      expect(server.flagRequests).toHaveLength(1);
      expect(server.exposures().map(({ properties }) => properties)).toMatchObject([
        {
          $feature_flag: "relay-login-link",
          $feature_flag_response: "relay",
          "$feature/relay-login-link": "relay",
          source: "network",
          entry_point: "hint",
          relay_login_arm: "relay",
          is_agent: true,
        },
        {
          $feature_flag: "relay-login-link",
          $feature_flag_response: "relay",
          source: "cache",
          entry_point: "login_error",
          relay_login_arm: "relay",
        },
      ]);
    });
  });

  it.live("puts the arm on the events of a run that read it", () => {
    const server = posthog(variant("control"));
    return Effect.gen(function* () {
      yield* inProcess(
        Effect.gen(function* () {
          yield* sendCommandEvent;
          yield* readAtHint;
          yield* sendCommandEvent;
        }),
        { http: server.layer, env: AGENT },
      );
      expect(
        server.events.map(({ event, properties }) => [event, properties["relay_login_arm"]]),
      ).toEqual([
        ["cli_command_executed", undefined],
        ["$feature_flag_called", "control"],
        ["cli_command_executed", "control"],
      ]);
    });
  });

  it.live("puts the cached arm on later runs without a request, whoever runs them", () => {
    const server = posthog(variant("relay"));
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* inProcess(readAtHint, { http: server.layer, env: AGENT });
      server.events.length = 0;

      yield* inProcess(sendCommandEvent, { http: server.layer, env: SWITCH_ON });
      yield* inProcess(sendCommandEvent, { http: server.layer, env: AGENT });
      expect(server.events.map(({ properties }) => properties["relay_login_arm"])).toEqual([
        "relay",
        "relay",
      ]);

      const cached = Option.getOrThrow(yield* readCache);
      yield* fs.writeFileString(
        yield* cacheFile,
        JSON.stringify({ ...cached, fetched_at: cached.fetched_at - DAY_MILLIS - 1 }),
      );
      yield* inProcess(sendCommandEvent, { http: server.layer, env: AGENT });
      expect(server.events[2]?.properties).not.toHaveProperty("relay_login_arm");
      expect(server.exposures()).toEqual([]);
      expect(server.flagRequests).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live("leaves a fresh cached arm off events while the relay switch is off", () => {
    const server = posthog(variant("relay"));
    return Effect.gen(function* () {
      yield* inProcess(readAtHint, { http: server.layer, env: AGENT });
      server.events.length = 0;

      yield* inProcess(sendCommandEvent, { http: server.layer, env: { CLAUDECODE: "1" } });
      expect(server.events).toHaveLength(1);
      expect(server.events[0]?.properties).not.toHaveProperty("relay_login_arm");
      expect(server.flagRequests).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live("leaves the login session off events while the relay switch is off", () => {
    const server = posthog(variant("relay"));
    return Effect.gen(function* () {
      yield* inProcess(
        Effect.gen(function* () {
          yield* reportRelayLoginSession({ sessionId: "0b8e6c1e-7f0a-4b7e-9f39-2d0c5a1e4b11" });
          yield* Analytics.use((analytics) => analytics.capture("cli_login_completed"));
        }),
        { http: server.layer },
      );
      expect(server.events).toHaveLength(1);
      expect(server.events[0]?.properties).not.toHaveProperty("login_session_id");
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live(
    "puts the login session on the events sent after it is reported, in that run only",
    () => {
      const server = posthog(variant("relay"));
      const sessionId = "0b8e6c1e-7f0a-4b7e-9f39-2d0c5a1e4b11";
      return Effect.gen(function* () {
        yield* inProcess(
          Effect.gen(function* () {
            yield* sendCommandEvent;
            yield* reportRelayLoginSession({ sessionId });
            yield* Analytics.use((analytics) => analytics.capture("cli_login_completed"));
            yield* sendCommandEvent;
          }),
          { http: server.layer, env: SWITCH_ON },
        );
        yield* inProcess(sendCommandEvent, { http: server.layer, env: SWITCH_ON });
        expect(
          server.events.map(({ event, properties }) => [event, properties["login_session_id"]]),
        ).toEqual([
          ["cli_command_executed", undefined],
          ["cli_login_completed", sessionId],
          ["cli_command_executed", sessionId],
          ["cli_command_executed", undefined],
        ]);
        expect(server.events[1]?.properties["$session_id"]).not.toBe(sessionId);
        expect(server.flagRequests).toEqual([]);
      });
    },
  );

  it.live("gives up on a PostHog that never answers after 2 seconds, without a retry", () => {
    const requests: string[] = [];
    const hanging = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((_request, url) =>
        Effect.sync(() => requests.push(url.pathname)).pipe(Effect.andThen(Effect.never)),
      ),
    );
    return Effect.gen(function* () {
      const [elapsed, arm] = yield* inProcess(
        Effect.gen(function* () {
          const startedAt = performance.now();
          const arm = yield* readAtHint;
          return [performance.now() - startedAt, arm] as const;
        }),
        { http: hanging, env: AGENT },
      );
      expect(arm).toBeUndefined();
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
    const read = inProcess(readAtHint, { http: server.layer, env: AGENT });
    return Effect.gen(function* () {
      expect(yield* read).toBeUndefined();
      expect(Option.isNone(yield* readCache)).toBe(true);
      expect(yield* read).toBeUndefined();
      expect(server.flagRequests).toHaveLength(2);
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.live("counts a network read that got no arm, as unassigned", () => {
    const server = posthog(() => new Response("unavailable", { status: 503 }));
    return Effect.gen(function* () {
      yield* inProcess(readAtHint.pipe(Effect.andThen(sendCommandEvent)), {
        http: server.layer,
        env: AGENT,
      });
      const [exposure, command] = server.events;
      expect(exposure).toMatchObject({
        event: "$feature_flag_called",
        properties: {
          $feature_flag: "relay-login-link",
          source: "network",
          entry_point: "hint",
          relay_login_arm: "unassigned",
        },
      });
      expect(exposure?.properties).not.toHaveProperty("$feature_flag_response");
      expect(command?.properties["relay_login_arm"]).toBe("unassigned");

      server.events.length = 0;
      yield* inProcess(sendCommandEvent, { http: server.layer, env: AGENT });
      expect(server.events[0]?.properties).not.toHaveProperty("relay_login_arm");
    });
  });
});
