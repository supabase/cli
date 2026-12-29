import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, FileSystem, Layer, Option, Schema } from "effect";

import { mockAnalytics, mockOutput, mockTty } from "../../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  VALID_REF,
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
import { EventUpgradeSuggested } from "../../../shared/telemetry/event-catalog.ts";
import { ssoShowDelivery, type SsoShowFlags } from "./show.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
const ssoShow = (flags: SsoShowFlags) =>
  CommandExecutor.use((executor) => executor.run(ssoShowDelivery, flags, Layer.empty)).pipe(
    Effect.provide([
      commandExecutorLayer,
      commandRuntimeLayer(["sso", "show"]),
      commandProjectLayer,
    ]),
  );

const VALID_PROVIDER_ID = "b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8";

const PROVIDER = {
  id: VALID_PROVIDER_ID,
  saml: {
    entity_id: "https://example.com",
    metadata_url: "https://example.com",
    metadata_xml: '<?xml version="2.0"?>',
  },
  domains: [{ domain: "example.com" }],
  created_at: "2023-03-28T13:50:14.464Z",
  updated_at: "2023-03-28T13:50:14.464Z",
};

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const tempRoot = useTempWorkdir("supabase-sso-show-int-");

interface SetupOpts {
  format?: "text" | "json" | "stream-json";
  outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml";
  status?: number;
  body?: unknown;
  network?: "fail";
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const analytics = mockAnalytics();
  const telemetry = mockTelemetryStateTracked();
  const cache = mockLinkedProjectCacheTracked();

  const api = mockCommandPlatformApi({
    network: opts.network,
    response: { status: opts.status ?? 200, body: opts.body ?? PROVIDER },
  });

  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    apiMaxRetries: Option.some(0),
  });
  const layer = buildTestRuntime({
    out,
    api,
    cliSettings,
    telemetry: telemetry.layer,
    linkedProjectCache: cache.layer,
    analytics,
    outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
  });

  return { layer, out, api, analytics, telemetry, cache };
}

describe("sso show integration", () => {
  it.effect("rejects bad UUID with the formatted message", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoShow({
          remote: Option.none(),
          projectRef: Option.none(),
          providerId: "not-a-uuid",
          metadata: false,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoInvalidUuidError");
        expect(dump).toContain('identity provider ID "not-a-uuid" is not a UUID');
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders single-provider markdown for valid UUID + 200", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      expect(out.stdoutText).toContain("IDENTITY PROVIDER ID");
      expect(out.stdoutText).toContain(VALID_PROVIDER_ID);
      expect(out.stdoutText).toContain("https://example.com");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with NotFound on 404", () => {
    const { layer } = setup({ status: 404, body: {} });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoShow({
          remote: Option.none(),
          projectRef: Option.none(),
          providerId: VALID_PROVIDER_ID,
          metadata: false,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoShowNotFoundError");
        expect(dump).toContain("An identity provider with ID");
        expect(dump).toContain("could not be found");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with Unexpected on 500", () => {
    const { layer } = setup({ status: 500, body: { error: "boom" } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoShow({
          remote: Option.none(),
          projectRef: Option.none(),
          providerId: VALID_PROVIDER_ID,
          metadata: false,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoShowUnexpectedStatusError");
        expect(dump).toContain("Unexpected error fetching identity provider");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with network error on transport failure", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoShow({
          remote: Option.none(),
          projectRef: Option.none(),
          providerId: VALID_PROVIDER_ID,
          metadata: false,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("SsoShowNetworkError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=env returns env-not-supported error with the formatted message", () => {
    const { layer } = setup({ outputFlag: "env" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoShow({
          remote: Option.none(),
          projectRef: Option.none(),
          providerId: VALID_PROVIDER_ID,
          metadata: false,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoShowEnvNotSupportedError");
        expect(dump).toContain("--output env flag is not supported");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=json encodes response with HTML escaping", () => {
    const { layer, out } = setup({ outputFlag: "json" });
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      expect(out.stdoutText.startsWith("{")).toBe(true);
      expect(out.stdoutText).toContain(VALID_PROVIDER_ID);
      expect(out.stdoutText).toContain('"metadata_xml": "\\u003c?xml version=\\"2.0\\"?\\u003e"');
      expect(out.stdoutText).not.toContain('"metadata_xml": "<?xml');
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=yaml encodes the provider with the established byte shape", () => {
    const { layer, out } = setup({ outputFlag: "yaml" });
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      expect(out.stdoutText).toBe(`createdat: "2023-03-28T13:50:14.464Z"
domains:
    - createdat: null
      domain: example.com
      updatedat: null
id: ${VALID_PROVIDER_ID}
saml:
    attributemapping: null
    dedicatedscope: null
    entityid: https://example.com
    metadataurl: https://example.com
    metadataxml: <?xml version="2.0"?>
    nameidformat: null
updatedat: "2023-03-28T13:50:14.464Z"
`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=toml encodes the provider with the established byte shape", () => {
    const { layer, out } = setup({ outputFlag: "toml" });
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      expect(out.stdoutText).toBe(`CreatedAt = "2023-03-28T13:50:14.464Z"
Id = "${VALID_PROVIDER_ID}"
UpdatedAt = "2023-03-28T13:50:14.464Z"

[[Domains]]
  Domain = "example.com"

[Saml]
  EntityId = "https://example.com"
  MetadataUrl = "https://example.com"
  MetadataXml = "<?xml version=\\"2.0\\"?>"
`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("TS --output-format=json emits success", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      expect(yield* decodeJson(out.stdoutText)).toMatchObject({
        id: VALID_PROVIDER_ID,
        message: "",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=pretty matches text mode", () => {
    const { layer, out } = setup({ outputFlag: "pretty" });
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      expect(out.stdoutText).toContain(VALID_PROVIDER_ID);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--metadata short-circuits and prints raw XML", () => {
    const { layer, out, api } = setup();
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: true,
      });
      expect(out.stdoutText).toBe('<?xml version="2.0"?>\n');
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET https://api.supabase.com/v1/projects/${VALID_REF}/config/auth/sso/providers/${VALID_PROVIDER_ID}`,
      ]);
      assertPermissionDrift({
        command: "sso show",
        activeFlags: { metadata: true },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  for (const outputFlag of ["json", "yaml", "toml"] as const) {
    it.effect(`--metadata overrides -o ${outputFlag} and prints only XML`, () => {
      const { layer, out } = setup({ outputFlag });
      return Effect.gen(function* () {
        yield* ssoShow({
          remote: Option.none(),
          projectRef: Option.none(),
          providerId: VALID_PROVIDER_ID,
          metadata: true,
        });
        expect(out.stdoutText).toBe('<?xml version="2.0"?>\n');
      }).pipe(Effect.provide(layer));
    });
  }

  it.effect("--metadata prints empty string + newline when metadata_xml absent", () => {
    const { layer, out } = setup({ body: { id: VALID_PROVIDER_ID } });
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: true,
      });
      expect(out.stdoutText).toBe("\n");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does NOT fire cli_upgrade_suggested on 404", () => {
    const { layer, analytics } = setup({ status: 404, body: {} });
    return Effect.gen(function* () {
      yield* Effect.exit(
        ssoShow({
          remote: Option.none(),
          projectRef: Option.none(),
          providerId: VALID_PROVIDER_ID,
          metadata: false,
        }),
      );
      expect(analytics.captured.some((c) => c.event === EventUpgradeSuggested)).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry + linked-project cache on success", () => {
    const { layer, telemetry, cache } = setup();
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      expect(telemetry.flushed).toBe(true);
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("hits GET /v1/projects/{ref}/config/auth/sso/providers/{id}", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      const req = api.requests.find((r) => r.url.includes(VALID_PROVIDER_ID));
      expect(req?.method).toBe("GET");
      expect(req?.url).toContain(
        `/v1/projects/${VALID_REF}/config/auth/sso/providers/${VALID_PROVIDER_ID}`,
      );
      assertPermissionDrift({ command: "sso show", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists the picker's projects, shows the provider and fills the real cache", () => {
    const out = mockOutput({ promptSelectResponses: [VALID_REF] });
    const api = mockCommandPlatformApi({
      handler: (request) => {
        if (request.url === "https://api.supabase.com/v1/projects") {
          return Effect.succeed(jsonResponse(request, 200, [projectResponse(VALID_REF)]));
        }
        if (request.url === `https://api.supabase.com/v1/projects/${VALID_REF}`) {
          return Effect.succeed(jsonResponse(request, 200, projectResponse(VALID_REF)));
        }
        return Effect.succeed(jsonResponse(request, 200, PROVIDER));
      },
    });
    const cliSettings = mockCommandSettings({
      workdir: tempRoot.current,
      projectId: Option.none(),
      apiMaxRetries: Option.some(0),
    });
    const layer = buildTestRuntime({
      out,
      api,
      cliSettings,
      tty: mockTty({ stdinIsTty: true }),
      linkedProjectCache: realLinkedProjectCache({ httpClient: api.httpClientLayer, cliSettings }),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
      expect(yield* fs.exists(cachePath)).toBe(false);
      yield* ssoShow({
        remote: Option.none(),
        projectRef: Option.none(),
        providerId: VALID_PROVIDER_ID,
        metadata: false,
      });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        "GET https://api.supabase.com/v1/projects",
        `GET https://api.supabase.com/v1/projects/${VALID_REF}/config/auth/sso/providers/${VALID_PROVIDER_ID}`,
        `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
      ]);
      expect(out.stdoutText).toContain(VALID_PROVIDER_ID);
      expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
        ref: VALID_REF,
      });
      assertPermissionDrift({ command: "sso show", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });
});

describeHostedTargetSelection("sso show", {
  operands: [VALID_PROVIDER_ID],
  respond: (request) => Effect.succeed(jsonResponse(request, 200, PROVIDER)),
  run: (flags) => ssoShow({ ...flags, providerId: VALID_PROVIDER_ID, metadata: false }),
});
