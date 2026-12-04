import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  RemoteJwksKidCollisionError,
  resolveRemoteJwks,
  resolveRemoteJwksSources,
  skippedRemoteJwksWarning,
} from "./jwks.ts";

const issuer = "https://issuer.example";

describe("remote signing keys", () => {
  it.effect("discovers the key URL and preserves the provider's key payload", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const keys = [{ kty: "RSA", kid: "key-1", custom: true }];
      const client = HttpClient.make((request) => {
        requested.push(request.url);
        const body = request.url.endsWith("openid-configuration")
          ? { jwks_uri: `${issuer}/keys` }
          : { keys };
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
      });
      expect(
        yield* resolveRemoteJwks(issuer).pipe(Effect.provideService(HttpClient.HttpClient, client)),
      ).toEqual(keys);
      expect(requested).toEqual([`${issuer}/.well-known/openid-configuration`, `${issuer}/keys`]);
    }),
  );

  it.effect("accepts an issuer that ends with slashes", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const client = HttpClient.make((request) => {
        requested.push(request.url);
        const body = request.url.endsWith("openid-configuration")
          ? { jwks_uri: `${issuer}/keys` }
          : { keys: [{ kty: "RSA", kid: "key-1" }] };
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
      });
      yield* resolveRemoteJwks(`${issuer}//`).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(requested[0]).toBe(`${issuer}/.well-known/openid-configuration`);
    }),
  );

  for (const response of [
    { name: "unsuccessful discovery", status: 503, body: {} },
    { name: "missing discovery key URL", status: 200, body: {} },
    { name: "empty key document", status: 200, body: { keys: [] } },
  ]) {
    it.effect(`rejects ${response.name}`, () =>
      Effect.gen(function* () {
        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              response.name === "empty key document" && request.url.endsWith("openid-configuration")
                ? Response.json({ jwks_uri: `${issuer}/keys` })
                : Response.json(response.body, { status: response.status }),
            ),
          ),
        );
        const error = yield* resolveRemoteJwks(issuer).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.flip,
        );
        expect(error.reason).toBe("response");
      }),
    );
  }

  it.effect("bounds a stalled response body and aborts its request", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal>();
      const client = HttpClient.make((request, _url, signal) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, signal);
          return HttpClientResponse.fromWeb(request, new Response(new ReadableStream()));
        }),
      );
      const fiber = yield* resolveRemoteJwks(issuer).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.flip,
        Effect.forkChild,
      );
      const signal = yield* Deferred.await(started);
      yield* TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(fiber)).reason).toBe("timeout");
      expect(signal.aborted).toBe(true);
    }),
  );

  it.effect("caller interruption aborts the owned request without becoming a remote error", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal>();
      const client = HttpClient.make((_request, _url, signal) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, signal);
          return yield* Effect.never;
        }),
      );
      const fiber = yield* resolveRemoteJwks(issuer).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.forkChild,
      );
      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal.aborted).toBe(true);
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
    }),
  );
});

describe("remote signing keys from several issuers", () => {
  /* Each issuer publishes its keys at `<issuer>/keys`. */
  const issuersClient = (keysByIssuer: Readonly<Record<string, ReadonlyArray<unknown>>>) =>
    HttpClient.make((request) => {
      const discovery = request.url.endsWith("/.well-known/openid-configuration");
      const base = discovery
        ? request.url.slice(0, -"/.well-known/openid-configuration".length)
        : request.url.slice(0, -"/keys".length);
      const keys = keysByIssuer[base];
      const response =
        keys === undefined
          ? Response.json({}, { status: 503 })
          : Response.json(discovery ? { jwks_uri: `${base}/keys` } : { keys });
      return Effect.succeed(HttpClientResponse.fromWeb(request, response));
    });

  it.effect("keeps every issuer's keys in order; kid-less keys skip the collision check", () =>
    Effect.gen(function* () {
      const client = issuersClient({
        "https://workos.example": [
          { kty: "RSA", kid: "workos", n: "a" },
          { kty: "RSA", kid: "workos", n: "b" },
          { kty: "oct" },
        ],
        "http://localhost:8080/realms/demo": [{ kty: "RSA", kid: "keycloak" }, { kty: "oct" }],
      });
      const keys = yield* resolveRemoteJwksSources([
        { configPath: "auth.third_party.workos", issuerUrl: "https://workos.example" },
        {
          configPath: "auth.third_party.custom.keycloak",
          issuerUrl: "http://localhost:8080/realms/demo",
        },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(keys).toEqual([
        { kty: "RSA", kid: "workos", n: "a" },
        { kty: "RSA", kid: "workos", n: "b" },
        { kty: "oct" },
        { kty: "RSA", kid: "keycloak" },
        { kty: "oct" },
      ]);
    }),
  );

  it.effect("fetches at most four issuers at a time", () =>
    Effect.gen(function* () {
      const discoveries: string[] = [];
      const fourStarted = yield* Deferred.make<void>();
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          discoveries.push(request.url);
          if (discoveries.length === 4) yield* Deferred.succeed(fourStarted, undefined);
          return yield* Effect.never;
        }),
      );
      const sources = ["a", "b", "c", "d", "e"].map((name) => ({
        configPath: `auth.third_party.custom.${name}`,
        issuerUrl: `https://${name}.example`,
      }));
      const fiber = yield* resolveRemoteJwksSources(sources).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.flip,
        Effect.forkChild,
      );
      yield* Deferred.await(fourStarted);
      yield* TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(fiber)).message).toContain("Timed out fetching");
      expect(discoveries).toHaveLength(4);
    }),
  );

  it.effect("fails naming both config paths for one kid with different keys", () =>
    Effect.gen(function* () {
      const client = issuersClient({
        "https://workos.example": [{ kty: "RSA", kid: "shared\nkid", n: "a" }],
        "https://keycloak.example": [{ kty: "RSA", kid: "shared\nkid", n: "b" }],
      });
      const error = yield* resolveRemoteJwksSources([
        { configPath: "auth.third_party.workos", issuerUrl: "https://workos.example" },
        { configPath: "auth.third_party.custom.keycloak", issuerUrl: "https://keycloak.example" },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      expect(error).toBeInstanceOf(RemoteJwksKidCollisionError);
      expect(error.message).toBe(
        'Invalid config: auth.third_party.workos and auth.third_party.custom.keycloak both publish a signing key with kid "shared\\u000akid". Disable one of them.',
      );
    }),
  );

  it.effect(
    "an identical copy does not hide a different key under the same kid, in either order",
    () =>
      Effect.gen(function* () {
        const keyA = { kty: "RSA", kid: "shared", n: "a" };
        const keyB = { kty: "RSA", kid: "shared", n: "b" };
        const client = issuersClient({
          "https://workos.example": [keyA, keyB],
          "https://keycloak.example": [{ ...keyA }],
        });
        const workos = {
          configPath: "auth.third_party.workos",
          issuerUrl: "https://workos.example",
        };
        const keycloak = {
          configPath: "auth.third_party.custom.keycloak",
          issuerUrl: "https://keycloak.example",
        };
        for (const sources of [
          [workos, keycloak],
          [keycloak, workos],
        ]) {
          const error = yield* resolveRemoteJwksSources(sources).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.flip,
          );
          expect(error).toBeInstanceOf(RemoteJwksKidCollisionError);
          expect(error.message).toBe(
            `Invalid config: ${sources[0]?.configPath} and ${sources[1]?.configPath} both publish a signing key with kid "shared". Disable one of them.`,
          );
        }
      }),
  );

  it.effect("keeps one copy of a key two issuers publish identically", () =>
    Effect.gen(function* () {
      const shared = { kty: "RSA", kid: "shared", n: "a", e: "AQAB" };
      const client = issuersClient({
        "https://securetoken.google.com/demo-a": [shared],
        "https://securetoken.google.com/demo-b": [{ ...shared }, { kty: "RSA", kid: "other" }],
      });
      const keys = yield* resolveRemoteJwksSources([
        {
          configPath: "auth.third_party.firebase",
          issuerUrl: "https://securetoken.google.com/demo-a",
        },
        {
          configPath: "auth.third_party.custom.firebase_b",
          issuerUrl: "https://securetoken.google.com/demo-b",
        },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(keys).toEqual([shared, { kty: "RSA", kid: "other" }]);
    }),
  );

  it.effect("keeps one copy of a shared kid an issuer lists twice, in either order", () =>
    Effect.gen(function* () {
      const keyA = { kty: "RSA", kid: "shared", n: "a" };
      const client = issuersClient({
        "https://workos.example": [keyA, { ...keyA }],
        "https://keycloak.example": [{ ...keyA }],
      });
      const workos = { configPath: "auth.third_party.workos", issuerUrl: "https://workos.example" };
      const keycloak = {
        configPath: "auth.third_party.custom.keycloak",
        issuerUrl: "https://keycloak.example",
      };
      for (const sources of [
        [workos, keycloak],
        [keycloak, workos],
      ]) {
        const keys = yield* resolveRemoteJwksSources(sources).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(keys).toEqual([keyA]);
      }
    }),
  );

  it.effect("keeps one copy of a kid an issuer repeats thousands of times", () =>
    Effect.gen(function* () {
      const keyA = { kty: "RSA", kid: "shared", n: "a" };
      const client = issuersClient({
        "https://workos.example": Array.from({ length: 5000 }, () => keyA),
        "https://keycloak.example": [keyA],
      });
      const keys = yield* resolveRemoteJwksSources([
        { configPath: "auth.third_party.workos", issuerUrl: "https://workos.example" },
        { configPath: "auth.third_party.custom.keycloak", issuerUrl: "https://keycloak.example" },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(keys).toEqual([keyA]);
    }),
  );

  it.effect("names a failing custom issuer and keeps a named provider's message as is", () =>
    Effect.gen(function* () {
      const client = issuersClient({});
      const custom = yield* resolveRemoteJwksSources([
        { configPath: "auth.third_party.custom.keycloak", issuerUrl: "https://keycloak.example" },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      expect(custom.message).toBe(
        "auth.third_party.custom.keycloak: Failed to fetch https://keycloak.example/.well-known/openid-configuration",
      );
      const named = yield* resolveRemoteJwksSources([
        { configPath: "auth.third_party.workos", issuerUrl: "https://workos.example" },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      expect(named.message).toBe(
        "Failed to fetch https://workos.example/.well-known/openid-configuration",
      );
    }),
  );

  it.effect("labels a malformed custom issuer response once and escapes the issuer's text", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              request.url.endsWith("openid-configuration")
                ? { jwks_uri: "https://k.example/keys\nfake line" }
                : { keys: [] },
            ),
          ),
        ),
      );
      const custom = yield* resolveRemoteJwksSources([
        { configPath: "auth.third_party.custom.keycloak", issuerUrl: issuer },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      expect(custom.message).toBe(
        `auth.third_party.custom.keycloak: JWKS at URL "https://k.example/keys\\u000afake line" as discovered from "${issuer}/.well-known/openid-configuration" does not contain any JWK keys`,
      );
      const named = yield* resolveRemoteJwksSources([
        { configPath: "auth.third_party.workos", issuerUrl: issuer },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      expect(named.message).toBe(
        `auth.third_party: JWKS at URL "https://k.example/keys\nfake line" as discovered from "${issuer}/.well-known/openid-configuration" does not contain any JWK keys`,
      );
    }),
  );

  it.effect("fails naming a custom issuer whose JWKS holds a non-object key", () =>
    Effect.gen(function* () {
      const client = issuersClient({
        "https://workos.example": [{ kty: "RSA", kid: "workos" }],
        "https://keycloak.example": [null, 7],
      });
      const error = yield* resolveRemoteJwksSources([
        { configPath: "auth.third_party.workos", issuerUrl: "https://workos.example" },
        { configPath: "auth.third_party.custom.keycloak", issuerUrl: "https://keycloak.example" },
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      expect(error.message).toBe(
        'auth.third_party.custom.keycloak: JWKS of issuer "https://keycloak.example" contains a key that is not a JSON object',
      );
    }),
  );

  it.effect("escapes control characters an issuer puts into a skipped-source warning", () =>
    Effect.gen(function* () {
      const source = { configPath: "auth.third_party.custom.keycloak", issuerUrl: issuer };
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("openid-configuration")
              ? Response.json({ jwks_uri: "https://k.example/keys\nfake line\u001b[31m" })
              : new Response("unavailable", { status: 503 }),
          ),
        ),
      );
      const warnings: string[] = [];
      yield* resolveRemoteJwksSources([source], (error, failed) =>
        Effect.sync(() => {
          warnings.push(skippedRemoteJwksWarning(error, failed));
        }),
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.split("\n")).toEqual([expect.stringContaining("fake line"), ""]);
      expect(warnings[0]).not.toContain("\u001b");
    }),
  );
});
