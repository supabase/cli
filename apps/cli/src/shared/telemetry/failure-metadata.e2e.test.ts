import { describe, expect, it } from "@effect/vitest";
import { Data, Effect, Schema } from "effect";
import { gunzipSync } from "node:zlib";
import { runSupabaseEffect } from "../../../tests/helpers/cli.ts";

type CapturedEvent = {
  readonly event: unknown;
  readonly properties: unknown;
};

class TelemetryReceiverError extends Data.TaggedError("TelemetryReceiverError")<{
  readonly cause: unknown;
}> {}

const telemetryReceiver = Effect.gen(function* () {
  const capturedEvents: CapturedEvent[] = [];
  const server = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request) {
            return request.arrayBuffer().then((buffer) => {
              const body = new Uint8Array(buffer);
              const decoded =
                request.headers.get("content-encoding") === "gzip" ? gunzipSync(body) : body;
              const payload: unknown = JSON.parse(new TextDecoder().decode(decoded));
              if (typeof payload === "object" && payload !== null) {
                const batch = Reflect.get(payload, "batch");
                if (Array.isArray(batch)) capturedEvents.push(...batch);
              }
              return Response.json({});
            });
          },
        }),
      catch: (cause) => new TelemetryReceiverError({ cause }),
    }),
    (running) => Effect.promise(() => running.stop(true)),
  );
  return { capturedEvents, server };
});

describe("failed command telemetry", () => {
  // `branches list` needs a syntactically valid access token so the auth gate builds and the
  // failure happens during project-ref resolution instead of at the auth gate itself.
  // `undefined` removes the token, so the command fails while its runtime layer is acquired.
  const missingToken = {
    accessToken: undefined,
    expected: { error_fingerprint: "tag:AccessTokenRequiredError" },
    rawErrors: ["Access token not provided"],
  };
  it.live.each([
    { args: ["projects", "list"], command: "projects list", ...missingToken },
    { args: ["snippets", "list"], command: "snippets list", ...missingToken },
    {
      args: ["branches", "list"],
      command: "branches list",
      accessToken: "sbp_0000000000000000000000000000000000000000",
      expected: {
        error_kind: "user_actionable",
        error_category: "project_not_linked",
        error_fingerprint: "tag:ProjectRefNotLinkedError",
        has_suggestion: true,
        suggestion_type: "link_project",
        suggested_command: "supabase link",
      },
      rawErrors: ["Cannot find project ref. Have you run supabase link?"],
    },
    {
      args: [
        "db",
        "query",
        "select 1",
        "--yes",
        "--remote=postgres://postgres:postgres@127.0.0.1:1/postgres",
      ],
      command: "db query",
      accessToken: "",
      expected: {
        error_kind: "user_actionable",
        error_category: "db_connection",
        error_fingerprint: "tag:DbConnectError",
        has_suggestion: true,
        suggestion_type: "update_config",
      },
      rawErrors: ["failed to connect", "127.0.0.1", "select 1"],
    },
    {
      args: [
        "db",
        "query",
        "select 1",
        "--remote=postgres://postgres:postgres@127.0.0.1:1/postgres",
      ],
      command: "db query",
      accessToken: "",
      expected: {
        error_kind: "user_actionable",
        error_category: "consent_required",
        error_fingerprint: "tag:HostedMutationConsentRequiredError",
        has_suggestion: true,
        suggestion_type: "provide_flags",
      },
      rawErrors: ["127.0.0.1", "select 1"],
    },
  ])("emits sanitized metadata from the compiled CLI ($command)", (testCase) =>
    Effect.gen(function* () {
      const { capturedEvents, server } = yield* telemetryReceiver;

      const result = yield* runSupabaseEffect(testCase.args, {
        env: {
          SUPABASE_ACCESS_TOKEN: testCase.accessToken,
          SUPABASE_TELEMETRY_DISABLED: "0",
          DO_NOT_TRACK: "0",
          SUPABASE_TELEMETRY_POSTHOG_KEY: "phc_failure_metadata_e2e",
          SUPABASE_TELEMETRY_POSTHOG_HOST: server.url.origin,
        },
      });

      expect(result.exitCode).toBe(1);
      const events = capturedEvents.filter(({ event }) => event === "cli_command_executed");
      expect(events).toHaveLength(1);
      const event = events[0];
      expect(event?.properties).toMatchObject({
        command: testCase.command,
        command_run_id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        ),
        exit_code: 1,
        ...testCase.expected,
      });
      expect(event?.properties).not.toHaveProperty("workflow");
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(event);
      for (const rawError of testCase.rawErrors) expect(encoded).not.toContain(rawError);
    }),
  );

  it.live.each([
    { command: "projects list", args: ["projects", "list"] },
    { command: "snippets list", args: ["snippets", "list"] },
  ])("sends nothing for a missing token with telemetry off ($command)", ({ args }) =>
    Effect.gen(function* () {
      const { capturedEvents, server } = yield* telemetryReceiver;
      const result = yield* runSupabaseEffect(args, {
        env: {
          SUPABASE_ACCESS_TOKEN: undefined,
          SUPABASE_TELEMETRY_DISABLED: "1",
          DO_NOT_TRACK: "0",
          SUPABASE_TELEMETRY_POSTHOG_KEY: "phc_failure_metadata_e2e",
          SUPABASE_TELEMETRY_POSTHOG_HOST: server.url.origin,
        },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Access token not provided");
      expect(capturedEvents).toEqual([]);
    }),
  );
});
