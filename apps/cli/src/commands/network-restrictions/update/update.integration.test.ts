import { BunServices } from "@effect/platform-bun";
import {
  type V1PatchNetworkRestrictionsOutput,
  type V1UpdateNetworkRestrictionsOutput,
} from "@supabase/api/effect";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Option, FileSystem, Schema } from "effect";
import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import { mockOutput, mockTty } from "../../../../tests/helpers/mocks.ts";
import {
  VALID_REF,
  buildTestRuntime,
  jsonResponse,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  type MockCommandPlatformApiOpts,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import { YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import {
  type NetworkRestrictionsUpdateFlags,
  networkRestrictionsUpdateDbAllowCidrFlag,
} from "./update.command.ts";
import { networkRestrictionsUpdateDelivery } from "./update.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
const networkRestrictionsUpdate = (flags: NetworkRestrictionsUpdateFlags) =>
  CommandExecutor.use((executor) =>
    executor.run(networkRestrictionsUpdateDelivery, flags, Layer.empty),
  ).pipe(
    Effect.provide([
      commandExecutorLayer,
      commandRuntimeLayer(["network-restrictions", "update"]),
      commandProjectLayer,
    ]),
  );

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

// Runs the real --db-allow-cidr flag pipeline so these scenarios cover raw CLI values
// through to the request body.
const parseDbAllowCidr = (rawValues: ReadonlyArray<string>) =>
  networkRestrictionsUpdateDbAllowCidrFlag
    .parse({ flags: { "db-allow-cidr": rawValues }, arguments: [] })
    .pipe(
      Effect.map(([, values]) => values),
      Effect.provide(BunServices.layer),
    );

const POST_APPLIED: typeof V1UpdateNetworkRestrictionsOutput.Type = {
  entitlement: "allowed",
  config: {
    dbAllowedCidrs: ["12.3.4.5/32", "1.2.3.1/24"],
    dbAllowedCidrsV6: ["2001:db8:abcd:0012::0/64"],
  },
  status: "applied",
};

const POST_EMPTY_APPLIED: typeof V1UpdateNetworkRestrictionsOutput.Type = {
  entitlement: "allowed",
  config: { dbAllowedCidrs: [], dbAllowedCidrsV6: [] },
  status: "applied",
};

const POST_STORED: typeof V1UpdateNetworkRestrictionsOutput.Type = {
  entitlement: "allowed",
  config: { dbAllowedCidrs: ["1.2.3.0/24"], dbAllowedCidrsV6: [] },
  status: "stored",
};

const PATCH_APPLIED: typeof V1PatchNetworkRestrictionsOutput.Type = {
  entitlement: "allowed",
  config: {
    dbAllowedCidrs: [
      { address: "12.3.4.5/32", type: "v4" },
      { address: "2001:db8:abcd:0012::0/64", type: "v6" },
      { address: "1.2.3.1/24", type: "v4" },
    ],
  },
  status: "applied",
};

const consentApproved = Layer.mergeAll(
  Layer.succeed(YesFlag, true),
  Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
);

interface SetupOpts {
  format?: "text" | "json" | "stream-json";
  outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml";
  postResponse?: typeof V1UpdateNetworkRestrictionsOutput.Type;
  postStatus?: number;
  patchResponse?: typeof V1PatchNetworkRestrictionsOutput.Type;
  patchStatus?: number;
  network?: "fail";
}

const tempRoot = useTempWorkdir("supabase-network-restrictions-update-int-");

function apiOpts(opts: SetupOpts): MockCommandPlatformApiOpts {
  return {
    byMethod: {
      POST: { status: opts.postStatus ?? 201, body: opts.postResponse ?? POST_APPLIED },
      PATCH: { status: opts.patchStatus ?? 200, body: opts.patchResponse ?? PATCH_APPLIED },
    },
    network: opts.network,
  };
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi(apiOpts(opts));
  const cliSettings = mockCommandSettings({ workdir: tempRoot.current });
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api,
      cliSettings,
      outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
    }),
    consentApproved,
  );
  return { layer, out, api };
}

function setupTracked(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const api = mockCommandPlatformApi(apiOpts(opts));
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
    consentApproved,
  );
  return { layer, out, api, telemetry, cache };
}

const baseFlags: NetworkRestrictionsUpdateFlags = {
  remote: Option.none(),
  projectRef: Option.none(),
  dbAllowCidr: [],
  bypassCidrChecks: false,
  append: false,
};

describe("network-restrictions update integration", () => {
  // Replace mode (POST /apply)

  it.effect("POSTs /apply with partitioned v4/v6 lists and prints the formatted block", () => {
    const { layer, out, api } = setup({ postResponse: POST_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({
        ...baseFlags,
        dbAllowCidr: ["12.3.4.5/32", "2001:db8:abcd:0012::0/64", "1.2.3.1/24"],
      });
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.method).toBe("POST");
      expect(api.requests[0]?.url).toContain(
        `/v1/projects/${VALID_REF}/network-restrictions/apply`,
      );
      expect(api.requests[0]?.body).toEqual({
        dbAllowedCidrs: ["12.3.4.5/32", "1.2.3.1/24"],
        dbAllowedCidrsV6: ["2001:db8:abcd:0012::0/64"],
      });
      expect(out.stdoutText).toBe(
        "DB Allowed IPv4 CIDRs: &[12.3.4.5/32 1.2.3.1/24]\n" +
          "DB Allowed IPv6 CIDRs: &[2001:db8:abcd:0012::0/64]\n" +
          "Restrictions applied successfully: true\n",
      );
      assertPermissionDrift({
        command: "network-restrictions update",
        activeFlags: { append: false },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("declares POST /apply only when --append is off", () => {
    const { layer, api } = setup({ postResponse: POST_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({ ...baseFlags, dbAllowCidr: ["12.3.4.5/32"] });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `POST https://api.supabase.com/v1/projects/${VALID_REF}/network-restrictions/apply`,
      ]);
      expect(() =>
        assertPermissionDrift({
          command: "network-restrictions update",
          activeFlags: { append: true },
          requests: api.requests,
        }),
      ).toThrow(/condition doesn't hold/);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "lists the picker's projects, applies the restrictions and fills the real cache",
    () => {
      const out = mockOutput({ promptSelectResponses: [VALID_REF] });
      const api = mockCommandPlatformApi({
        handler: (request) => {
          if (request.url === "https://api.supabase.com/v1/projects") {
            return Effect.succeed(jsonResponse(request, 200, [projectResponse(VALID_REF)]));
          }
          if (request.url === `https://api.supabase.com/v1/projects/${VALID_REF}`) {
            return Effect.succeed(jsonResponse(request, 200, projectResponse(VALID_REF)));
          }
          return Effect.succeed(jsonResponse(request, 201, POST_APPLIED));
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
          linkedProjectCache: realLinkedProjectCache({
            httpClient: api.httpClientLayer,
            cliSettings,
          }),
        }),
        consentApproved,
      );
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
        expect(yield* fs.exists(cachePath)).toBe(false);
        yield* networkRestrictionsUpdate({
          ...baseFlags,
          dbAllowCidr: ["12.3.4.5/32", "2001:db8:abcd:0012::0/64", "1.2.3.1/24"],
        });
        expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          "GET https://api.supabase.com/v1/projects",
          `POST https://api.supabase.com/v1/projects/${VALID_REF}/network-restrictions/apply`,
          `GET https://api.supabase.com/v1/projects/${VALID_REF}`,
        ]);
        expect(out.stdoutText).toBe(
          "DB Allowed IPv4 CIDRs: &[12.3.4.5/32 1.2.3.1/24]\n" +
            "DB Allowed IPv6 CIDRs: &[2001:db8:abcd:0012::0/64]\n" +
            "Restrictions applied successfully: true\n",
        );
        expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
          ref: VALID_REF,
        });
        assertPermissionDrift({
          command: "network-restrictions update",
          activeFlags: { append: false },
          requests: api.requests,
          exact: true,
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("sends empty arrays when no --db-allow-cidr is provided", () => {
    const { layer, api } = setup({ postResponse: POST_EMPTY_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(api.requests[0]?.body).toEqual({ dbAllowedCidrs: [], dbAllowedCidrsV6: [] });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "treats `applied successfully` as false when the POST response status is `stored`",
    () => {
      const { layer, out } = setup({ postResponse: POST_STORED });
      return Effect.gen(function* () {
        yield* networkRestrictionsUpdate({ ...baseFlags, dbAllowCidr: ["1.2.3.0/24"] });
        expect(out.stdoutText).toBe(
          "DB Allowed IPv4 CIDRs: &[1.2.3.0/24]\n" +
            "DB Allowed IPv6 CIDRs: &[]\n" +
            "Restrictions applied successfully: false\n",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("routes an IPv4-mapped IPv6 input into the v4 request bucket", () => {
    const { layer, api } = setup({
      postResponse: {
        ...POST_EMPTY_APPLIED,
        config: { dbAllowedCidrs: ["::ffff:1.2.3.4/128"], dbAllowedCidrsV6: [] },
      },
    });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({
        ...baseFlags,
        dbAllowCidr: ["::ffff:1.2.3.4/128"],
      });
      expect(api.requests[0]?.body).toEqual({
        dbAllowedCidrs: ["::ffff:1.2.3.4/128"],
        dbAllowedCidrsV6: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("allows every CIDR in a comma-separated --db-allow-cidr value", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const dbAllowCidr = yield* parseDbAllowCidr(["1.2.3.0/24,5.6.7.0/24"]);
      yield* networkRestrictionsUpdate({ ...baseFlags, dbAllowCidr });
      expect(api.requests[0]?.body).toEqual({
        dbAllowedCidrs: ["1.2.3.0/24", "5.6.7.0/24"],
        dbAllowedCidrsV6: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("appends CIDRs across repeated --db-allow-cidr flags", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const dbAllowCidr = yield* parseDbAllowCidr(["1.2.3.0/24", "5.6.7.0/24"]);
      yield* networkRestrictionsUpdate({ ...baseFlags, dbAllowCidr });
      expect(api.requests[0]?.body).toEqual({
        dbAllowedCidrs: ["1.2.3.0/24", "5.6.7.0/24"],
        dbAllowedCidrsV6: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("combines comma-separated and repeated --db-allow-cidr occurrences", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const dbAllowCidr = yield* parseDbAllowCidr(["1.2.3.0/24,5.6.7.0/24", "9.9.9.0/24"]);
      yield* networkRestrictionsUpdate({ ...baseFlags, dbAllowCidr });
      expect(api.requests[0]?.body).toEqual({
        dbAllowedCidrs: ["1.2.3.0/24", "5.6.7.0/24", "9.9.9.0/24"],
        dbAllowedCidrsV6: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("still allows a single --db-allow-cidr value", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const dbAllowCidr = yield* parseDbAllowCidr(["1.2.3.0/24"]);
      yield* networkRestrictionsUpdate({ ...baseFlags, dbAllowCidr });
      expect(api.requests[0]?.body).toEqual({
        dbAllowedCidrs: ["1.2.3.0/24"],
        dbAllowedCidrsV6: [],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects an invalid CIDR produced by a comma split before any API call", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      const dbAllowCidr = yield* parseDbAllowCidr(["1.2.3.0/24,notacidr"]);
      const exit = yield* Effect.exit(networkRestrictionsUpdate({ ...baseFlags, dbAllowCidr }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(api.requests).toHaveLength(0);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("failed to parse IP: notacidr");
      }
    }).pipe(Effect.provide(layer));
  });

  // Append mode (PATCH /network-restrictions)

  it.effect("PATCHes when --append=true with `add` payload and partitions the V2 response", () => {
    const { layer, out, api } = setup({ patchResponse: PATCH_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({
        ...baseFlags,
        append: true,
        dbAllowCidr: ["12.3.4.5/32", "1.2.3.1/24", "2001:db8:abcd:0012::0/64"],
      });
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.method).toBe("PATCH");
      expect(api.requests[0]?.url).toContain(`/v1/projects/${VALID_REF}/network-restrictions`);
      expect(api.requests[0]?.url).not.toContain("/apply");
      expect(api.requests[0]?.body).toEqual({
        add: {
          dbAllowedCidrs: ["12.3.4.5/32", "1.2.3.1/24"],
          dbAllowedCidrsV6: ["2001:db8:abcd:0012::0/64"],
        },
      });
      expect(out.stdoutText).toBe(
        "DB Allowed IPv4 CIDRs: &[12.3.4.5/32 1.2.3.1/24]\n" +
          "DB Allowed IPv6 CIDRs: &[2001:db8:abcd:0012::0/64]\n" +
          "Restrictions applied successfully: true\n",
      );
      assertPermissionDrift({
        command: "network-restrictions update",
        activeFlags: { append: true },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("declares PATCH only when --append is on", () => {
    const { layer, api } = setup({ patchResponse: PATCH_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({
        ...baseFlags,
        append: true,
        dbAllowCidr: ["12.3.4.5/32"],
      });
      expect(api.requests.map(({ method }) => method)).toEqual(["PATCH"]);
      expect(() =>
        assertPermissionDrift({
          command: "network-restrictions update",
          activeFlags: { append: false },
          requests: api.requests,
        }),
      ).toThrow(/condition doesn't hold/);
    }).pipe(Effect.provide(layer));
  });

  it.effect("prints `&[]` for both arrays when the PATCH response has no matching items", () => {
    const empty: typeof V1PatchNetworkRestrictionsOutput.Type = {
      entitlement: "allowed",
      config: {},
      status: "applied",
    };
    const { layer, out } = setup({ patchResponse: empty });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({ ...baseFlags, append: true });
      expect(out.stdoutText).toBe(
        "DB Allowed IPv4 CIDRs: &[]\n" +
          "DB Allowed IPv6 CIDRs: &[]\n" +
          "Restrictions applied successfully: true\n",
      );
    }).pipe(Effect.provide(layer));
  });

  // CIDR validation

  it.effect("rejects an input missing the /mask suffix with the verbatim message", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        networkRestrictionsUpdate({
          ...baseFlags,
          dbAllowCidr: ["12.3.4.5", "10.0.0.0/8", "1.2.3.1/24"],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("NetworkRestrictionsInvalidCidrError");
        expect(causeText).toContain("failed to parse IP: 12.3.4.5");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects an RFC-1918 private IPv4 input with the verbatim message", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        networkRestrictionsUpdate({
          ...baseFlags,
          dbAllowCidr: ["12.3.4.5/32", "10.0.0.0/8", "1.2.3.1/24"],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("NetworkRestrictionsPrivateIpError");
        expect(causeText).toContain("private IP provided: 10.0.0.0/8");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects an IPv4-mapped private IPv6 input (security regression guard)", () => {
    // Without IPv4-mapped detection, ::ffff:10.0.0.0/104 would slip past the private check
    // (its IPv6 first byte is 0, not 0xfc); parseCidr reclassifies it as v4 so the v4 path
    // catches 10.0.0.0/8.
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        networkRestrictionsUpdate({
          ...baseFlags,
          dbAllowCidr: ["::ffff:10.0.0.0/104"],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("NetworkRestrictionsPrivateIpError");
        expect(causeText).toContain("private IP provided: ::ffff:10.0.0.0/104");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("does NOT call the API when CIDR validation fails", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* Effect.exit(
        networkRestrictionsUpdate({
          ...baseFlags,
          dbAllowCidr: ["12.3.4.5"],
        }),
      );
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("passes private inputs through to the API when --bypass-cidr-checks=true", () => {
    const { layer, api } = setup({
      postResponse: {
        ...POST_EMPTY_APPLIED,
        config: { dbAllowedCidrs: ["10.0.0.0/8"], dbAllowedCidrsV6: [] },
      },
    });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({
        ...baseFlags,
        bypassCidrChecks: true,
        dbAllowCidr: ["10.0.0.0/8"],
      });
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.body).toEqual({
        dbAllowedCidrs: ["10.0.0.0/8"],
        dbAllowedCidrsV6: [],
      });
      assertPermissionDrift({
        command: "network-restrictions update",
        activeFlags: { append: false, "bypass-cidr-checks": true },
        requests: api.requests,
        exact: true,
      });
    }).pipe(Effect.provide(layer));
  });

  // HTTP error mapping

  it.effect("reports an error message when the POST network is unreachable", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(networkRestrictionsUpdate(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("NetworkRestrictionsUpdateNetworkError");
        expect(causeText).toContain("failed to apply network restrictions:");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports an error message when the POST returns 503", () => {
    const { layer } = setup({ postStatus: 503, postResponse: POST_EMPTY_APPLIED });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(networkRestrictionsUpdate(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("NetworkRestrictionsUpdateUnexpectedStatusError");
        expect(causeText).toContain("failed to apply network restrictions:");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports an error message when the PATCH network is unreachable", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(networkRestrictionsUpdate({ ...baseFlags, append: true }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("NetworkRestrictionsUpdateNetworkError");
        expect(causeText).toContain("failed to apply network restrictions:");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports an error message when the PATCH returns a non-200 status", () => {
    const { layer } = setup({ patchStatus: 500, patchResponse: PATCH_APPLIED });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(networkRestrictionsUpdate({ ...baseFlags, append: true }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("NetworkRestrictionsUpdateUnexpectedStatusError");
        expect(causeText).toContain("failed to apply network restrictions:");
      }
    }).pipe(Effect.provide(layer));
  });

  // Output modes — POST

  it.effect("emits a structured JSON success payload via --output-format=json after POST", () => {
    const { layer, out } = setup({ format: "json", postResponse: POST_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({
        ...baseFlags,
        dbAllowCidr: ["12.3.4.5/32"],
      });
      expect(yield* decodeJson(out.stdoutText)).toMatchObject({ status: "applied" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits a result event via --output-format=stream-json", () => {
    const { layer, out } = setup({ format: "stream-json", postResponse: POST_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(out.events.filter((event) => event.type === "result")).toMatchObject([
        { data: { status: "applied" } },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits JSON when --output=json after POST", () => {
    const { layer, out } = setup({ outputFlag: "json", postResponse: POST_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(out.stdoutText.startsWith("{")).toBe(true);
      expect(out.stdoutText).toContain('"status": "applied"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits YAML when --output=yaml after POST", () => {
    const { layer, out } = setup({ outputFlag: "yaml", postResponse: POST_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(out.stdoutText).toContain("status: applied");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits TOML when --output=toml after POST", () => {
    const { layer, out } = setup({ outputFlag: "toml", postResponse: POST_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(out.stdoutText).toContain("status = ");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits env output when --output=env after POST", () => {
    const { layer, out } = setup({ outputFlag: "env", postResponse: POST_EMPTY_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(out.stdoutText).toContain('STATUS="applied"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats --output pretty identically to text mode", () => {
    const { layer, out } = setup({ outputFlag: "pretty", postResponse: POST_EMPTY_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(out.stdoutText).toBe(
        "DB Allowed IPv4 CIDRs: &[]\n" +
          "DB Allowed IPv6 CIDRs: &[]\n" +
          "Restrictions applied successfully: true\n",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output wins over --output-format after POST when both are set", () => {
    const { layer, out } = setup({
      format: "json",
      outputFlag: "yaml",
      postResponse: POST_APPLIED,
    });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(out.stdoutText.startsWith("{")).toBe(false);
      expect(out.stdoutText).toContain("status: applied");
    }).pipe(Effect.provide(layer));
  });

  // Output modes — PATCH

  it.effect("emits a structured JSON success payload via --output-format=json after PATCH", () => {
    const { layer, out } = setup({ format: "json", patchResponse: PATCH_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({
        ...baseFlags,
        append: true,
        dbAllowCidr: ["12.3.4.5/32"],
      });
      expect(yield* decodeJson(out.stdoutText)).toMatchObject({ status: "applied" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits JSON when --output=json after PATCH", () => {
    const { layer, out } = setup({ outputFlag: "json", patchResponse: PATCH_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({ ...baseFlags, append: true });
      expect(out.stdoutText.startsWith("{")).toBe(true);
      expect(out.stdoutText).toContain('"status": "applied"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits YAML when --output=yaml after PATCH", () => {
    const { layer, out } = setup({ outputFlag: "yaml", patchResponse: PATCH_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({ ...baseFlags, append: true });
      expect(out.stdoutText).toContain("status: applied");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits TOML when --output=toml after PATCH", () => {
    const { layer, out } = setup({ outputFlag: "toml", patchResponse: PATCH_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({ ...baseFlags, append: true });
      expect(out.stdoutText).toContain("status = ");
    }).pipe(Effect.provide(layer));
  });

  it.effect("emits env output when --output=env after PATCH", () => {
    const { layer, out } = setup({
      outputFlag: "env",
      patchResponse: {
        entitlement: "allowed",
        config: {},
        status: "applied",
      },
    });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({ ...baseFlags, append: true });
      expect(out.stdoutText).toContain('STATUS="applied"');
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output wins over --output-format after PATCH when both are set", () => {
    const { layer, out } = setup({
      format: "json",
      outputFlag: "yaml",
      patchResponse: PATCH_APPLIED,
    });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({ ...baseFlags, append: true });
      expect(out.stdoutText.startsWith("{")).toBe(false);
      expect(out.stdoutText).toContain("status: applied");
    }).pipe(Effect.provide(layer));
  });

  // Project ref resolution

  it.effect("uses the --remote=<ref> value over CommandSettings.projectId", () => {
    const flagRef = "zzzzzzzzzzzzzzzzzzzz";
    const { layer, api } = setup({ postResponse: POST_EMPTY_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate({
        ...baseFlags,
        remote: Option.some({ _tag: "Ref", ref: flagRef }),
      });
      expect(api.requests[0]?.url).toContain(`/v1/projects/${flagRef}/`);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a malformed resolved project ref before issuing any HTTP call", () => {
    const out = mockOutput({ format: "text" });
    const api = mockCommandPlatformApi(apiOpts({ postResponse: POST_EMPTY_APPLIED }));
    const layer = Layer.mergeAll(
      buildTestRuntime({
        out,
        api,
        cliSettings: mockCommandSettings({
          workdir: tempRoot.current,
          projectId: Option.some("BADREF"),
        }),
      }),
      consentApproved,
    );
    return Effect.gen(function* () {
      const error = yield* networkRestrictionsUpdate(baseFlags).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "InvalidProjectRefError" });
      expect(api.requests).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  // withJsonErrorHandling

  it.effect("emits a fail event for a managed JSON-mode error", () => {
    const { layer, out } = setup({
      format: "json",
      postStatus: 503,
      postResponse: POST_EMPTY_APPLIED,
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(networkRestrictionsUpdate(baseFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(out.failures).toMatchObject([
        { code: "NetworkRestrictionsUpdateUnexpectedStatusError" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  // Telemetry and linked-project cache

  it.effect("flushes telemetry and writes linked-project cache on success", () => {
    const { layer, telemetry, cache } = setupTracked({ postResponse: POST_APPLIED });
    return Effect.gen(function* () {
      yield* networkRestrictionsUpdate(baseFlags);
      expect(telemetry.flushed).toBe(true);
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry on CIDR validation failure (before any HTTP call)", () => {
    const { layer, telemetry, cache, api } = setupTracked();
    return Effect.gen(function* () {
      yield* Effect.exit(networkRestrictionsUpdate({ ...baseFlags, dbAllowCidr: ["bad"] }));
      // Telemetry is the outermost ensuring, so it always fires.
      expect(telemetry.flushed).toBe(true);
      // Linked-project cache is inside the ref-resolved scope; CIDR validation
      // short-circuits before the ref is resolved, so it must not fire.
      expect(cache.cached).toBe(false);
      expect(api.requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry on API failure", () => {
    const { layer, telemetry, cache } = setupTracked({
      postStatus: 500,
      postResponse: POST_EMPTY_APPLIED,
    });
    return Effect.gen(function* () {
      yield* Effect.exit(networkRestrictionsUpdate(baseFlags));
      expect(telemetry.flushed).toBe(true);
      // Ref resolved successfully, so cache fires even though the API failed.
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });
});

describeHostedTargetSelection("network-restrictions update", {
  operands: ["--db-allow-cidr", "12.3.4.5/32"],
  respond: (request) => Effect.succeed(jsonResponse(request, 201, POST_APPLIED)),
  activeFlags: { append: false },
  run: (flags) =>
    networkRestrictionsUpdate({ ...baseFlags, ...flags, dbAllowCidr: ["12.3.4.5/32"] }),
});

describeHostedConsent("network-restrictions update", {
  api: { byMethod: { POST: { status: 201, body: POST_APPLIED } } },
  invoke: () => ({
    run: networkRestrictionsUpdate({
      ...baseFlags,
      remote: Option.some({ _tag: "Ref", ref: VALID_REF }),
      dbAllowCidr: ["12.3.4.5/32"],
    }),
  }),
});
