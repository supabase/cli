import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import {
  classifyPublishFailure,
  NpmPackagesNotInstallable,
  NpmPublishedVersionMismatch,
  NpmRegistryRejected,
  verifyPublishedIntegrity,
  waitUntilInstallable,
  type PackageVersion,
} from "./npm-registry.ts";

const REGISTRY_URL = "https://registry.test";
const VERSION = "3.0.0";
const DARWIN: PackageVersion = { name: "@supabase/cli-darwin-arm64", version: VERSION };
const WINDOWS: PackageVersion = { name: "@supabase/cli-windows-x64", version: VERSION };

const notFound = () => new Response("{}", { status: 404 });
const forbidden = () => new Response("{}", { status: 403 });
const packument = (versions: ReadonlyArray<string>) =>
  new Response(
    JSON.stringify({ versions: Object.fromEntries(versions.map((v) => [v, { version: v }])) }),
    { status: 200 },
  );

/** `respond` receives the request URL and how many times that URL was requested before. */
const stubRegistry = (respond: (url: string, attempt: number) => Response) => {
  const requests: Array<{ url: string; accept: string | undefined }> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const attempt = requests.filter((r) => r.url === request.url).length;
        requests.push({ url: request.url, accept: request.headers.accept });
        return HttpClientResponse.fromWeb(request, respond(request.url, attempt));
      }),
    ),
  );
  return { layer, requests };
};

describe("waitUntilInstallable", () => {
  it.effect("resolves once the install packument lists the version", () => {
    const registry = stubRegistry((_url, attempt) =>
      attempt === 0
        ? notFound()
        : attempt === 1
          ? packument(["2.9.0"])
          : packument(["2.9.0", VERSION]),
    );
    return Effect.gen(function* () {
      const installable: Array<string> = [];
      const fiber = yield* waitUntilInstallable({
        registryUrl: REGISTRY_URL,
        packages: [DARWIN],
        onInstallable: (pkg) => Effect.sync(() => void installable.push(pkg.name)),
      }).pipe(Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("10 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(installable).toEqual([]);

      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(fiber);

      expect(installable).toEqual([DARWIN.name]);
      expect(registry.requests).toEqual(
        Array.from({ length: 3 }, () => ({
          url: "https://registry.test/@supabase%2Fcli-darwin-arm64",
          accept: "application/vnd.npm.install-v1+json",
        })),
      );
    }).pipe(Effect.provide(registry.layer));
  });

  it.effect("abandons a hung probe and keeps polling", () => {
    let attempts = 0;
    const layer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        attempts++ === 0
          ? Effect.never
          : Effect.succeed(HttpClientResponse.fromWeb(request, packument([VERSION]))),
      ),
    );
    return Effect.gen(function* () {
      const fiber = yield* waitUntilInstallable({
        registryUrl: REGISTRY_URL,
        packages: [DARWIN],
        onInstallable: () => Effect.void,
      }).pipe(Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(fiber);

      expect(attempts).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails naming only the packages that never became installable", () => {
    const registry = stubRegistry((url) =>
      packument(url.includes("darwin") ? [VERSION] : ["2.9.0"]),
    );
    return Effect.gen(function* () {
      const installable: Array<string> = [];
      const fiber = yield* waitUntilInstallable({
        registryUrl: REGISTRY_URL,
        packages: [DARWIN, WINDOWS],
        onInstallable: (pkg) => Effect.sync(() => void installable.push(pkg.name)),
      }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("29 minutes");
      expect(fiber.pollUnsafe()).toBeUndefined();

      yield* TestClock.adjust("2 minutes");
      const error = yield* Fiber.join(fiber);

      expect(error).toBeInstanceOf(NpmPackagesNotInstallable);
      expect(error.message).toContain(
        `${WINDOWS.name}@${VERSION} (last probe: ${VERSION} not listed yet)`,
      );
      expect(error.message).not.toContain(DARWIN.name);
      expect(installable).toEqual([DARWIN.name]);
    }).pipe(Effect.provide(registry.layer));
  });

  it.effect("keeps polling through request timeouts and throttling", () => {
    const registry = stubRegistry((_url, attempt) =>
      attempt === 0
        ? new Response("{}", { status: 408 })
        : attempt === 1
          ? new Response("{}", { status: 429 })
          : packument([VERSION]),
    );
    return Effect.gen(function* () {
      const fiber = yield* waitUntilInstallable({
        registryUrl: REGISTRY_URL,
        packages: [DARWIN],
        onInstallable: () => Effect.void,
      }).pipe(Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("20 seconds");
      yield* Fiber.join(fiber);

      expect(registry.requests).toHaveLength(3);
    }).pipe(Effect.provide(registry.layer));
  });

  it.effect("fails immediately on a client error other than 404, 408 or 429", () => {
    const registry = stubRegistry(() => forbidden());
    return Effect.gen(function* () {
      const fiber = yield* waitUntilInstallable({
        registryUrl: REGISTRY_URL,
        packages: [DARWIN],
        onInstallable: () => Effect.void,
      }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("1 minute");
      expect(registry.requests).toHaveLength(1);
      const error = yield* Fiber.join(fiber);

      expect(error).toBeInstanceOf(NpmRegistryRejected);
      expect(error.message).toContain("HTTP 403");
    }).pipe(Effect.provide(registry.layer));
  });
});

describe("classifyPublishFailure", () => {
  it.each([
    // Captured from release runs 47795170846 and 41814081115; pnpm wraps the second one.
    [
      'Failed to publish package @supabase/cli-windows-x64@3.6.0-beta.23 (status 503 Service Unavailable): {"error":"Service Unavailable"}',
      "transient",
    ],
    [
      'Failed to publish package @supabase/cli-darwin-arm64@3.6.0-beta.23 (status 409 Conflict): {"success":false,"error":"Cannot publish over previously staged version \\"3.6.0-beta.23\\"."}',
      "already-on-registry",
    ],
    [
      '× Failed to publish package @supabase/cli-linux-x64-musl@3.1.0-beta.12\n  │ (status 409 Conflict): {"success":false,"error":"Cannot publish over\n  │ previously staged version \\"3.1.0-beta.12\\"."}',
      "already-on-registry",
    ],
    [
      "npm error code E403\nnpm error 403 You cannot publish over the previously published versions: 3.0.0.",
      "already-on-registry",
    ],
    [
      "the publish request failed: error sending request for url (https://registry.npmjs.org/x)",
      "transient",
    ],
    ["\u001b[31mCannot publish over\u001b[39m previously staged version", "already-on-registry"],
    [
      "Failed to publish package @supabase/cli-darwin-arm64@3.0.0 (status 408 Request Timeout)",
      "transient",
    ],
    [
      "Failed token exchange request with body message: Service Unavailable (status code 503)",
      "transient",
    ],
    // Captured from release run 49379061287.
    [
      "GET https://run-actions-1-azure-eastus.actions.githubusercontent.com/0//idtoken/7868fa39/f5474954?api-version=2.0&audience=sigstore 503 10055ms\nError: ERR_PNPM_ID_TOKEN_GITHUB_INVALID_RESPONSE\n\n  × Failed to fetch sigstore idToken from GitHub: received an invalid response",
      "transient",
    ],
    [
      "GET https://run-actions-1-azure-eastus.actions.githubusercontent.com/0//idtoken/7868fa39/f5474954?api-version=2.0&audience=sigstore 403 120ms\nError: ERR_PNPM_ID_TOKEN_GITHUB_INVALID_RESPONSE",
      "other",
    ],
    ["npm error code E404\nnpm error 404 Not Found - PUT https://registry.npmjs.org/x", "other"],
    ["npm error code E422\nnpm error 422 Unprocessable Entity - provenance", "other"],
  ] as const)("classifies %j as %s", (output, kind) => {
    expect(classifyPublishFailure(output)).toBe(kind);
  });
});

describe("verifyPublishedIntegrity", () => {
  const withIntegrity = (integrity: string) =>
    new Response(JSON.stringify({ versions: { [VERSION]: { dist: { integrity } } } }), {
      status: 200,
    });

  it.effect("accepts a registry tarball with the local integrity", () => {
    const registry = stubRegistry(() => withIntegrity("sha512-local"));
    return verifyPublishedIntegrity({
      registryUrl: REGISTRY_URL,
      pkg: DARWIN,
      localIntegrity: "sha512-local",
    }).pipe(Effect.provide(registry.layer));
  });

  it.effect("re-reads through a failed or stale packument before comparing", () => {
    const registry = stubRegistry((_url, attempt) =>
      attempt === 0
        ? new Response("{}", { status: 503 })
        : attempt === 1
          ? packument(["2.9.0"])
          : withIntegrity("sha512-local"),
    );
    return Effect.gen(function* () {
      const fiber = yield* verifyPublishedIntegrity({
        registryUrl: REGISTRY_URL,
        pkg: DARWIN,
        localIntegrity: "sha512-local",
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("20 seconds");
      yield* Fiber.join(fiber);
      expect(registry.requests).toHaveLength(3);
    }).pipe(Effect.provide(registry.layer));
  });

  it.effect("fails at once when the registry rejects the read", () => {
    const registry = stubRegistry(() => forbidden());
    return Effect.gen(function* () {
      const error = yield* verifyPublishedIntegrity({
        registryUrl: REGISTRY_URL,
        pkg: DARWIN,
        localIntegrity: "sha512-local",
      }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(NpmRegistryRejected);
      expect(registry.requests).toHaveLength(1);
    }).pipe(Effect.provide(registry.layer));
  });

  it.effect("fails when the registry holds different bytes", () => {
    const registry = stubRegistry(() => withIntegrity("sha512-other"));
    return Effect.gen(function* () {
      const error = yield* verifyPublishedIntegrity({
        registryUrl: REGISTRY_URL,
        pkg: DARWIN,
        localIntegrity: "sha512-local",
      }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(NpmPublishedVersionMismatch);
      expect(error.message).toContain("sha512-other");
    }).pipe(Effect.provide(registry.layer));
  });
});
