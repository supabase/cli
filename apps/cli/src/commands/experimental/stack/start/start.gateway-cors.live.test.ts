import { randomUUID } from "node:crypto";

import * as Platform from "../../../../shared/runtime/platform.ts";
import {
  Cause,
  Data,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { describe, expect } from "vitest";

import { parseJsonc } from "@supabase/config/internal";
import { overrideStackPorts } from "../../../../../tests/helpers/cli.ts";
import { type LiveFixtures, test } from "../../../../../tests/helpers/live.ts";

const STACK_TIMEOUT_MS = 15 * 60_000;
const ALLOWED_ORIGIN = "https://app.example.com";
const BLOCKED_ORIGIN = "https://evil.example.com";

class GatewayCorsLiveError extends Data.TaggedError("GatewayCorsLiveError")<{
  readonly message: string;
}> {}

const functionSource = `const allowedOrigin = ${JSON.stringify(ALLOWED_ORIGIN)};
Deno.serve((req) => {
  const allowed = req.headers.get("Origin") === allowedOrigin;
  const headers = new Headers({ "Access-Control-Allow-Credentials": "true", Vary: "Origin" });
  if (allowed) headers.set("Access-Control-Allow-Origin", allowedOrigin);
  if (req.method === "OPTIONS") return new Response(null, { status: allowed ? 204 : 403, headers });
  return new Response("ok", { headers });
});
`;

const encodeConfig = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeConfig = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));

const ApiKeysSchema = Schema.Array(
  Schema.Struct({ api_key: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
);
const StackStartSchema = Schema.Struct({
  id: Schema.String,
  env: Schema.Struct({ API_URL: Schema.String, PUBLISHABLE_KEY: Schema.String }),
});

const recordedHeaders = [
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
] as const;

interface Probe {
  readonly name: string;
  readonly method: "GET" | "OPTIONS" | "POST";
  readonly path: string;
  readonly headers: Record<string, string>;
}

function gatewayProbes(slug: string, jwtSlug: string, key: string): ReadonlyArray<Probe> {
  const preflight = {
    "Access-Control-Request-Method": "POST",
    "Access-Control-Request-Headers": "authorization, content-type",
  };
  const auth = { apikey: key, Authorization: `Bearer ${key}` };
  return [
    {
      name: "OPTIONS function, blocked origin",
      method: "OPTIONS",
      path: `/functions/v1/${slug}`,
      headers: { Origin: BLOCKED_ORIGIN, ...preflight },
    },
    {
      name: "OPTIONS function, allowed origin",
      method: "OPTIONS",
      path: `/functions/v1/${slug}`,
      headers: { Origin: ALLOWED_ORIGIN, ...preflight },
    },
    {
      name: "POST function, blocked origin",
      method: "POST",
      path: `/functions/v1/${slug}`,
      headers: { Origin: BLOCKED_ORIGIN, ...auth },
    },
    {
      name: "POST function, allowed origin",
      method: "POST",
      path: `/functions/v1/${slug}`,
      headers: { Origin: ALLOWED_ORIGIN, ...auth },
    },
    {
      name: "POST missing function",
      method: "POST",
      path: `/functions/v1/${slug}-missing`,
      headers: { Origin: BLOCKED_ORIGIN, ...auth },
    },
    {
      name: "OPTIONS missing function",
      method: "OPTIONS",
      path: `/functions/v1/${slug}-missing`,
      headers: { Origin: BLOCKED_ORIGIN, ...preflight },
    },
    {
      name: "POST verify_jwt function, invalid Bearer",
      method: "POST",
      path: `/functions/v1/${jwtSlug}`,
      headers: { Origin: BLOCKED_ORIGIN, apikey: key, Authorization: "Bearer invalid" },
    },
    {
      name: "OPTIONS /rest/v1/, foreign origin",
      method: "OPTIONS",
      path: "/rest/v1/",
      headers: { Origin: BLOCKED_ORIGIN, "Access-Control-Request-Method": "GET" },
    },
    {
      name: "OPTIONS /rest/v1/ with request headers, foreign origin",
      method: "OPTIONS",
      path: "/rest/v1/cors_probe_missing",
      headers: {
        Origin: BLOCKED_ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, x-custom-header",
      },
    },
    {
      name: "GET missing table, foreign origin",
      method: "GET",
      path: "/rest/v1/cors_probe_missing",
      headers: { Origin: BLOCKED_ORIGIN, ...auth },
    },
  ];
}

const runProbes = (baseUrl: string, probes: ReadonlyArray<Probe>) =>
  Effect.forEach(probes, (probe) =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        HttpClientRequest.make(probe.method)(`${baseUrl}${probe.path}`).pipe(
          HttpClientRequest.setHeaders(probe.headers),
        ),
      );
      yield* response.text;
      return {
        probe: probe.name,
        status: response.status,
        ...Object.fromEntries(
          recordedHeaders
            // PostgREST, not the gateway, sets expose-headers on REST responses.
            .filter(
              (name) =>
                !(probe.path.startsWith("/rest/") && name === "access-control-expose-headers"),
            )
            .map((name) => [name, response.headers[name] ?? null]),
        ),
      };
    }),
  );

const requireSuccess = (
  result: { exitCode: number; stdout: string; stderr: string },
  step: string,
) =>
  result.exitCode === 0
    ? Effect.succeed(result.stdout)
    : Effect.fail(
        new GatewayCorsLiveError({
          message: `${step} failed (exit ${result.exitCode}):\n${result.stdout}\n${result.stderr}`,
        }),
      );

const stackEnv = { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "1" };

function startStack(cliEffect: LiveFixtures["cliEffect"]) {
  return Effect.acquireRelease(
    cliEffect(["stack", "start", "--runtime", "docker", "--eager", "--output-format", "json"], {
      env: stackEnv,
      exitTimeoutMs: STACK_TIMEOUT_MS,
    }).pipe(
      Effect.flatMap((result) => requireSuccess(result, "stack start")),
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(StackStartSchema))),
    ),
    (stack) =>
      cliEffect(["stack", "destroy", "--stack", stack.id, "--yes"], { env: stackEnv }).pipe(
        Effect.flatMap((result) => requireSuccess(result, "stack destroy")),
        Effect.orDie,
      ),
  );
}

function deployFunctions(cliEffect: LiveFixtures["cliEffect"], ref: string, slugs: string[]) {
  const deleteAll = Effect.forEach(slugs, (slug) =>
    cliEffect(["functions", "delete", slug, "--yes", `--remote=${ref}`]).pipe(
      Effect.flatMap((result) =>
        /not found|does not exist/iu.test(`${result.stdout}\n${result.stderr}`)
          ? Effect.void
          : requireSuccess(result, `functions delete ${slug}`),
      ),
      Effect.exit,
    ),
  ).pipe(
    Effect.flatMap((exits) => {
      const failures = exits.filter(Exit.isFailure);
      return failures.length === 0
        ? Effect.void
        : Effect.die(new AggregateError(failures.map((exit) => Cause.squash(exit.cause))));
    }),
  );
  return Effect.acquireRelease(Effect.void, () => deleteAll).pipe(
    Effect.andThen(
      cliEffect(["functions", "deploy", "--yes", `--remote=${ref}`]).pipe(
        Effect.flatMap((result) => requireSuccess(result, "functions deploy")),
        // A fresh project's permissions can take a moment to reach the Management API.
        Effect.retry({
          schedule: Schedule.spaced("5 seconds"),
          times: 12,
          while: (error) =>
            error instanceof GatewayCorsLiveError && /status 403/u.test(error.message),
        }),
      ),
    ),
  );
}

describe("stack gateway CORS (live)", () => {
  test(
    "answers function and REST probes like the platform gateway",
    { timeout: STACK_TIMEOUT_MS * 2 },
    ({ cliEffect, project, workspace }) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const suffix = randomUUID().slice(0, 8);
            const slug = `cors-probe-${suffix}`;
            const jwtSlug = `cors-probe-jwt-${suffix}`;
            for (const name of [slug, jwtSlug]) {
              const directory = path.join(workspace.path, "supabase", "functions", name);
              yield* fs.makeDirectory(directory, { recursive: true });
              yield* fs.writeFileString(path.join(directory, "index.ts"), functionSource);
            }
            const configPath = path.join(workspace.path, "supabase", "config.jsonc");
            yield* Effect.promise(() => overrideStackPorts(workspace.path));
            const config = yield* decodeConfig(parseJsonc(yield* fs.readFileString(configPath)));
            const updated = yield* encodeConfig({
              ...config,
              experimental: {
                ...(Predicate.isObject(config.experimental) ? config.experimental : {}),
                stack: true,
              },
              functions: {
                [slug]: { verify_jwt: false },
                [jwtSlug]: { verify_jwt: true },
              },
            });
            yield* fs.writeFileString(configPath, `${updated}\n`);

            const keys = yield* cliEffect([
              "projects",
              "api-keys",
              "--output",
              "json",
              `--remote=${project.ref}`,
            ]).pipe(
              Effect.flatMap((result) => requireSuccess(result, "projects api-keys")),
              Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ApiKeysSchema))),
            );
            const publishableKey = keys
              .map((key) => key.api_key)
              .find((key) => key?.startsWith("sb_publishable_"));
            if (publishableKey == null) {
              return yield* new GatewayCorsLiveError({ message: "no publishable key on project" });
            }
            const stagingUrl = project.functionsUrl.replace(/\/functions\/v1$/u, "");

            yield* deployFunctions(cliEffect, project.ref, [slug, jwtSlug]);
            const probes = gatewayProbes(slug, jwtSlug, publishableKey);
            const readiness = probes.filter(
              (probe) =>
                probe.name === "POST function, allowed origin" ||
                probe.name === "POST verify_jwt function, invalid Bearer" ||
                probe.name.startsWith("OPTIONS /rest/v1/"),
            );
            // A fresh deploy can briefly answer 404, and a fresh project's REST edge 403, before
            // the gateway serves it.
            yield* runProbes(stagingUrl, readiness).pipe(
              Effect.filterOrFail(
                ([plain, jwt, ...rest]) =>
                  plain?.status === 200 &&
                  jwt !== undefined &&
                  jwt.status !== 404 &&
                  rest.length === 2 &&
                  rest.every((row) => row.status !== 403),
                (rows) =>
                  new GatewayCorsLiveError({
                    message: `functions not ready: ${JSON.stringify(rows)}`,
                  }),
              ),
              Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 24 }),
            );
            const staging = yield* runProbes(stagingUrl, probes);

            const stack = yield* startStack(cliEffect);
            const local = yield* runProbes(
              stack.env.API_URL,
              gatewayProbes(slug, jwtSlug, stack.env.PUBLISHABLE_KEY),
            );

            const normalize = (rows: typeof staging) =>
              rows.map((row) => {
                const probe = probes.find((candidate) => candidate.name === row.probe);
                return Object.fromEntries(
                  Object.entries(row).map(([name, value]) => {
                    if (
                      name === "access-control-allow-headers" &&
                      probe?.method === "OPTIONS" &&
                      probe.path.startsWith("/rest/") &&
                      !new Headers(probe.headers).has("Access-Control-Request-Headers")
                    ) {
                      // Gateways may omit allowed headers when the preflight requests none.
                      expect(
                        [null, "accept-profile,apikey,authorization,x-client-info"],
                        `${probe.name}: ${name}`,
                      ).toContain(value);
                      return [name, null];
                    }
                    return [name, value];
                  }),
                );
              });
            expect(normalize(local)).toEqual(normalize(staging));
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Platform.layer,
              FetchHttpClient.layer,
              Layer.succeed(HttpClient.TracerPropagationEnabled, false),
            ),
          ),
        ),
      ),
  );
});
