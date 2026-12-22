import * as Platform from "../../../shared/runtime/platform.ts";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Redacted,
  Schema,
  Stdio,
} from "effect";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { vi } from "vitest";

import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import {
  mockAnalytics,
  mockOutput,
  mockRuntimeInfo,
  mockTty,
} from "../../../../tests/helpers/mocks.ts";
import {
  buildTestRuntime,
  DEFAULT_API_URL,
  VALID_REF,
  mockCommandSettings,
  mockLinkedProjectCacheTracked,
  mockCommandPlatformApi,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withEmptyConfigEnv,
} from "../../../../tests/helpers/command-mocks.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { rootCommandForFeatures } from "../../../cli/root.ts";
import { ProfileFlag, YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { CliArgs } from "../../../shared/cli/cli-args.service.ts";
import { prepareCliArgs } from "../../../shared/cli/run.ts";
import { classifyCliCauseActionability } from "../../../shared/telemetry/error-actionability.ts";
import { ssoUpdateDelivery, type SsoUpdateFlags } from "./update.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
const ssoUpdate = (flags: SsoUpdateFlags) =>
  CommandExecutor.use((executor) => executor.run(ssoUpdateDelivery, flags, Layer.empty)).pipe(
    Effect.provide([
      commandExecutorLayer,
      commandRuntimeLayer(["sso", "update"]),
      commandProjectLayer,
    ]),
  );

const VALID_PROVIDER_ID = "b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8";

const EXISTING_PROVIDER = {
  id: VALID_PROVIDER_ID,
  saml: { entity_id: "https://example.com" },
  domains: [{ domain: "old1.com" }, { domain: "old2.com" }],
};

const RESPONSE_PROVIDER = {
  id: VALID_PROVIDER_ID,
  saml: { entity_id: "https://example.com" },
  domains: [{ domain: "new.com" }],
};

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

/* When set, Keychain reads wait for approval, like a pending macOS Keychain dialog. */
let heldKeychain:
  | {
      reads: number;
      signal?: AbortSignal;
      readonly started: PromiseWithResolvers<void>;
      readonly approved: PromiseWithResolvers<void>;
    }
  | undefined;

vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    async getPassword(signal?: AbortSignal): Promise<string | null> {
      if (heldKeychain === undefined) return null;
      heldKeychain.reads++;
      heldKeychain.signal = signal;
      heldKeychain.started.resolve();
      await heldKeychain.approved.promise;
      return null;
    }
  },
}));

/* A timed-out held read must not leave later tests' Keychain reads waiting. */
afterEach(() => {
  heldKeychain?.approved.resolve();
  heldKeychain = undefined;
});

/* Reports a non-WSL host, so the Keychain read runs on every host. */
const nonWslFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (real) =>
    FileSystem.FileSystem.of({
      ...real,
      exists: (file) =>
        file === "/proc/sys/kernel/osrelease" ? Effect.succeed(false) : real.exists(file),
    }),
  ),
).pipe(Layer.provide(Platform.layer));

const tempRoot = useTempWorkdir("supabase-sso-update-int-");

const OTHER_REF = "qrstuvwxyzabcdefghij";

const providerRequestUrls = (requests: ReadonlyArray<{ readonly url: string }>) =>
  requests
    .map((request) => request.url)
    .filter((url) => url.includes("/config/auth/sso/providers/"));

interface SetupOpts {
  readonly onCache?: Effect.Effect<void>;
  format?: "text" | "json" | "stream-json";
  outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml";
  getStatus?: number;
  getBody?: unknown;
  putStatus?: number;
  putBody?: unknown;
  /**
   * Raw argv the handler sees via `Stdio.Stdio`, driving the raw-argv
   * scan behind the arity, mutex, and value-reconciliation checks. Keep in
   * sync with the flags passed to `ssoUpdate` (usually via `cliArgsFor`).
   */
  cliArgs?: ReadonlyArray<string>;
  /**
   * The Effect-parsed `--profile` value. Must be set whenever `cliArgs`
   * carries a `--profile` the parser would have consumed.
   */
  profileFlag?: string;
  /**
   * Overrides the config layer's env-shaped access token. `Option.none()`
   * models a machine with no SUPABASE_ACCESS_TOKEN — with a reconciled
   * profile and no keyring/file token, the token gate aborts.
   */
  accessToken?: Option.Option<Redacted.Redacted<string>>;
}

function jsonResponse(
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  status: number,
  body: unknown,
) {
  return HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const analytics = mockAnalytics();
  const telemetry = mockTelemetryStateTracked();
  const cache = mockLinkedProjectCacheTracked(opts.onCache);

  const getStatus = opts.getStatus ?? 200;
  const getBody = opts.getBody ?? EXISTING_PROVIDER;
  const putStatus = opts.putStatus ?? 200;
  const putBody = opts.putBody ?? RESPONSE_PROVIDER;

  const api = mockCommandPlatformApi({
    handler: (request) => {
      const url = request.url;
      if (url.includes("/config/auth/sso/providers/")) {
        if (request.method === "GET") {
          return Effect.succeed(jsonResponse(request, getStatus, getBody));
        }
        if (request.method === "PUT")
          return Effect.succeed(jsonResponse(request, putStatus, putBody));
      }
      return Effect.succeed(jsonResponse(request, 404, {}));
    },
  });

  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    ...(opts.accessToken !== undefined ? { accessToken: opts.accessToken } : {}),
  });
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api: { layer: api.layer, httpClientLayer: api.httpClientLayer },
      cliSettings,
      telemetry: telemetry.layer,
      linkedProjectCache: cache.layer,
      analytics,
      outputFlag: opts.outputFlag === undefined ? Option.none() : Option.some(opts.outputFlag),
      runtimeInfo: mockRuntimeInfo({ homeDir: tempRoot.current }),
    }),
    Stdio.layerTest({
      args: Effect.succeed(opts.cliArgs ?? ["sso", "update", VALID_PROVIDER_ID]),
    }),
    Layer.succeed(YesFlag, true),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
    opts.profileFlag === undefined ? Layer.empty : Layer.succeed(ProfileFlag, opts.profileFlag),
    ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({ SUPABASE_NO_KEYRING: "1" }, { preserveEmptyStrings: true }),
    ),
  );

  return {
    layer,
    out,
    api,
    analytics,
    telemetry,
    cache,
  };
}

const decodePutDomains = Schema.decodeUnknownEffect(
  Schema.Struct({ domains: Schema.Array(Schema.String) }),
);

const defaultFlags: SsoUpdateFlags = {
  remote: Option.none(),
  projectRef: Option.none(),
  domains: [],
  addDomains: [],
  removeDomains: [],
  metadataFile: Option.none(),
  metadataUrl: Option.none(),
  skipUrlValidation: false,
  attributeMappingFile: Option.none(),
  nameIdFormat: Option.none(),
  providerId: VALID_PROVIDER_ID,
};

/**
 * Serializes a flags record into matching raw argv, since the handler
 * reconciles the values it acts on against a scan of argv, not the flags
 * record itself.
 */
function cliArgsFor(flags: SsoUpdateFlags): ReadonlyArray<string> {
  const argv: string[] = ["sso", "update", flags.providerId];
  if (Option.isSome(flags.projectRef)) {
    argv.push("--project-ref", flags.projectRef.value);
  }
  for (const domain of flags.domains) {
    argv.push("--domains", domain);
  }
  for (const domain of flags.addDomains) {
    argv.push("--add-domains", domain);
  }
  for (const domain of flags.removeDomains) {
    argv.push("--remove-domains", domain);
  }
  if (Option.isSome(flags.metadataFile)) {
    argv.push("--metadata-file", flags.metadataFile.value);
  }
  if (Option.isSome(flags.metadataUrl)) {
    argv.push("--metadata-url", flags.metadataUrl.value);
  }
  if (flags.skipUrlValidation) {
    argv.push("--skip-url-validation");
  }
  if (Option.isSome(flags.attributeMappingFile)) {
    argv.push("--attribute-mapping-file", flags.attributeMappingFile.value);
  }
  if (Option.isSome(flags.nameIdFormat)) {
    argv.push("--name-id-format", flags.nameIdFormat.value);
  }
  return argv;
}

describe("sso update integration", () => {
  it.effect("delivers PUT success before interruption during cache fill", () => {
    const started = Promise.withResolvers<void>();
    const { layer, out, cache } = setup({
      format: "json",
      onCache: Effect.sync(started.resolve).pipe(
        Effect.andThen(Effect.interruptible(Effect.never)),
      ),
    });
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(ssoUpdate(defaultFlags));
      yield* Effect.promise(() => started.promise);
      const delivered = out.stdoutText;
      yield* Fiber.interrupt(fiber);
      expect(delivered).toContain(RESPONSE_PROVIDER.id);
      expect(out.stdoutText).toBe(delivered);
      expect(cache.cacheCount).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects bad UUID", () => {
    const { layer } = setup();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate({ ...defaultFlags, providerId: "not-a-uuid" }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("SsoInvalidUuidError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("always GETs before PUTting", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      const methods = api.requests.map((r) => r.method);
      expect(methods.indexOf("GET")).toBeLessThan(methods.indexOf("PUT"));
      assertPermissionDrift({ command: "sso update", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists the projects for the picker and fills the linked-project cache", () => {
    const out = mockOutput({ promptSelectResponses: [VALID_REF] });
    const projectsUrl = `${DEFAULT_API_URL}/v1/projects`;
    const api = mockCommandPlatformApi({
      handler: (request) => {
        if (request.method === "GET" && request.url === projectsUrl) {
          return Effect.succeed(jsonResponse(request, 200, [projectResponse(VALID_REF)]));
        }
        if (request.method === "GET" && request.url === `${projectsUrl}/${VALID_REF}`) {
          return Effect.succeed(jsonResponse(request, 200, projectResponse(VALID_REF)));
        }
        if (request.method === "GET") {
          return Effect.succeed(jsonResponse(request, 200, EXISTING_PROVIDER));
        }
        return Effect.succeed(jsonResponse(request, 200, RESPONSE_PROVIDER));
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
      Layer.succeed(YesFlag, true),
      Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
      Stdio.layerTest({ args: Effect.succeed(["sso", "update", VALID_PROVIDER_ID]) }),
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
      expect(yield* fs.exists(cachePath)).toBe(false);
      yield* ssoUpdate(defaultFlags);
      const providerUrl = `${projectsUrl}/${VALID_REF}/config/auth/sso/providers/${VALID_PROVIDER_ID}`;
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET ${projectsUrl}`,
        `GET ${providerUrl}`,
        `PUT ${providerUrl}`,
        `GET ${projectsUrl}/${VALID_REF}`,
      ]);
      expect(out.stdoutText).toContain(VALID_PROVIDER_ID);
      expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
        ref: VALID_REF,
      });
      assertPermissionDrift({ command: "sso update", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("GET 404 → NotFound error", () => {
    const { layer, api } = setup({ getStatus: 404, getBody: {} });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("SsoUpdateNotFoundError");
      }
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET ${DEFAULT_API_URL}/v1/projects/${VALID_REF}/config/auth/sso/providers/${VALID_PROVIDER_ID}`,
      ]);
      assertPermissionDrift({ command: "sso update", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("GET 500 → unexpected-status error", () => {
    const { layer } = setup({ getStatus: 500, getBody: { error: "boom" } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoUpdateUnexpectedStatusError");
        expect(dump).toContain("unexpected error fetching identity provider");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("mutex check: --domains + --add-domains fails with the exact error text", () => {
    const { layer } = setup({
      cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--domains", "a.com", "--add-domains", "b.com"],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({ ...defaultFlags, domains: ["a.com"], addDomains: ["b.com"] }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoMutexFlagError");
        expect(dump).toContain(
          "if any flags in the group [domains add-domains] are set none of the others can be; [add-domains domains] were all set",
        );
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("mutex check: --domains + --remove-domains fails with the exact error text", () => {
    const { layer } = setup({
      cliArgs: [
        "sso",
        "update",
        VALID_PROVIDER_ID,
        "--domains",
        "a.com",
        "--remove-domains",
        "b.com",
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({ ...defaultFlags, domains: ["a.com"], removeDomains: ["b.com"] }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoMutexFlagError");
        expect(dump).toContain(
          "if any flags in the group [domains remove-domains] are set none of the others can be; [domains remove-domains] were all set",
        );
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "mutex check: an explicit but empty --domains= still conflicts with --add-domains (changed, not truthy)",
    () => {
      const { layer } = setup({
        cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--domains=", "--add-domains", "b.com"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({ ...defaultFlags, domains: [], addDomains: ["b.com"] }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("SsoMutexFlagError");
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "mutex check: --add-domains and --remove-domains together are not mutually exclusive",
    () => {
      const { layer } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--add-domains",
          "b.com",
          "--remove-domains",
          "c.com",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({ ...defaultFlags, addDomains: ["b.com"], removeDomains: ["c.com"] }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("mutex check: all three domain flags set reports the --add-domains group first", () => {
    const { layer } = setup({
      cliArgs: [
        "sso",
        "update",
        VALID_PROVIDER_ID,
        "--domains",
        "a.com",
        "--add-domains",
        "b.com",
        "--remove-domains",
        "c.com",
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({
          ...defaultFlags,
          domains: ["a.com"],
          addDomains: ["b.com"],
          removeDomains: ["c.com"],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain(
          "if any flags in the group [domains add-domains] are set none of the others can be; [add-domains domains] were all set",
        );
        expect(dump).not.toContain("remove-domains");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("mutex check: a flag-group violation wins over an invalid provider ID", () => {
    const { layer } = setup({
      cliArgs: ["sso", "update", "not-a-uuid", "--domains", "a.com", "--add-domains", "b.com"],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({
          ...defaultFlags,
          providerId: "not-a-uuid",
          domains: ["a.com"],
          addDomains: ["b.com"],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoMutexFlagError");
        expect(
          exit.cause.reasons
            .filter(Cause.isFailReason)
            .some((reason) => Predicate.isTagged(reason.error, "SsoInvalidUuidError")),
        ).toBe(false);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("mutex check: --metadata-file + --metadata-url fails with the exact error text", () => {
    const { layer } = setup({
      cliArgs: [
        "sso",
        "update",
        VALID_PROVIDER_ID,
        "--metadata-file",
        "/tmp/x.xml",
        "--metadata-url",
        "https://idp.example.com/m",
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({
          ...defaultFlags,
          metadataFile: Option.some("/tmp/x.xml"),
          metadataUrl: Option.some("https://idp.example.com/m"),
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoMutexFlagError");
        expect(dump).toContain(
          "if any flags in the group [metadata-file metadata-url] are set none of the others can be; [metadata-file metadata-url] were all set",
        );
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "mutex check: a bare --metadata-file followed by --metadata-url is not a violation, and the consumed token is the file",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--metadata-file", "--metadata-url"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoUpdateMetadataFileError");
          expect(dump).toContain("failed to open metadata file");
        }
        expect(api.requests.some((r) => r.method === "PUT")).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "mutex check: a bare --add-domains followed by --domains=... is not a violation, and the consumed token is the domain",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--add-domains", "--domains=x.com"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
        expect(Exit.isSuccess(exit)).toBe(true);
        const putReq = api.requests.find((r) => r.method === "PUT");
        const { domains } = yield* decodePutDomains(putReq?.body);
        expect([...domains].sort()).toEqual(["--domains=x.com", "old1.com", "old2.com"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("selects the project from a --remote the argv scan sees", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "update", VALID_PROVIDER_ID, `--remote=${OTHER_REF}`],
    });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      expect(providerRequestUrls(api.requests)).toEqual([
        expect.stringContaining(`/v1/projects/${OTHER_REF}/`),
        expect.stringContaining(`/v1/projects/${OTHER_REF}/`),
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails before any API call when --remote is given twice with different values", () => {
    const cliArgs = ["sso", "update", VALID_PROVIDER_ID, `--remote=${OTHER_REF}`, "--remote"];
    const { layer, api } = setup({ cliArgs });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "TargetSelectorConflictError",
          message: "--remote is given more than once with different values; pass it once.",
        });
      }
      expect(api.requests).toEqual([]);
    }).pipe(
      Effect.provideService(CliArgs, prepareCliArgs(rootCommandForFeatures(), cliArgs)),
      Effect.provide(layer),
    );
  });

  it.effect(
    "ignores a --remote token a bare --domains consumed as its value, as it does for --project-ref",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--domains", `--remote=${OTHER_REF}`],
      });
      return Effect.gen(function* () {
        yield* ssoUpdate({
          ...defaultFlags,
          remote: Option.some({ _tag: "Ref", ref: OTHER_REF }),
        });
        expect(providerRequestUrls(api.requests)).toEqual([
          expect.stringContaining(`/v1/projects/${VALID_REF}/`),
          expect.stringContaining(`/v1/projects/${VALID_REF}/`),
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "arity emulation: project-ref consuming --metadata-file orphans x.xml — fails the arity check, no API calls",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--project-ref",
          "--metadata-file",
          "x.xml",
          "--metadata-url",
          "https://idp.example.com/m",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({
            ...defaultFlags,
            metadataFile: Option.some("x.xml"),
            metadataUrl: Option.some("https://idp.example.com/m"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoUpdateArityError");
          expect(dump).toContain("accepts 1 arg(s), received 2");
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "arity emulation: a bare --domains consuming --metadata-url orphans the URL — fails the arity check, no GET/PUT",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          "--domains",
          "--metadata-url",
          "https://idp.example.com/m",
          VALID_PROVIDER_ID,
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({
            ...defaultFlags,
            metadataUrl: Option.some("https://idp.example.com/m"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoUpdateArityError");
          expect(dump).toContain("accepts 1 arg(s), received 2");
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "arity emulation: a bare --domains consuming a persistent global flag orphans its value",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "update", "--domains", "--profile", "staging", VALID_PROVIDER_ID],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoUpdateArityError");
          expect(dump).toContain("accepts 1 arg(s), received 2");
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "arity emulation: persistent global value flags and -o do not miscount positionals",
    () => {
      const argvVariants: ReadonlyArray<ReadonlyArray<string>> = [
        ["sso", "update", "--workdir", ".", VALID_PROVIDER_ID],
        ["sso", "update", "--output-format", "json", VALID_PROVIDER_ID],
        ["sso", "update", "-o", "json", VALID_PROVIDER_ID],
        ["sso", "update", "--log-level", "error", VALID_PROVIDER_ID],
        ["--log-level", "error", "sso", "update", VALID_PROVIDER_ID],
      ];
      return Effect.gen(function* () {
        for (const cliArgs of argvVariants) {
          const { layer, api } = setup({ cliArgs });
          yield* ssoUpdate(defaultFlags).pipe(Effect.provide(layer));
          expect(api.requests.some((r) => r.method === "PUT")).toBe(true);
        }
      });
    },
  );

  it.effect("arity emulation: the arity error wins over a mutex violation", () => {
    const { layer, api } = setup({
      cliArgs: [
        "sso",
        "update",
        "--domains",
        "a.com",
        "--add-domains",
        "b.com",
        "--metadata-file",
        "--metadata-url",
        "u",
        VALID_PROVIDER_ID,
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({
          ...defaultFlags,
          domains: ["a.com"],
          addDomains: ["b.com"],
          metadataUrl: Option.some("u"),
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoUpdateArityError");
        expect(
          exit.cause.reasons
            .filter(Cause.isFailReason)
            .some((reason) => Predicate.isTagged(reason.error, "SsoMutexFlagError")),
        ).toBe(false);
      }
      expect(api.requests.length).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "workdir emulation: --workdir consuming a trailing --metadata-file fails at chdir, no GET/PUT",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--project-ref",
          VALID_REF,
          "--workdir",
          "--metadata-file",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({ ...defaultFlags, projectRef: Option.some(VALID_REF) }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("PflagWorkdirError");
          expect(dump).toContain(
            "failed to change workdir: chdir --metadata-file: no such file or directory",
          );
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "workdir emulation: the chdir failure loses to an arity violation but wins over a mutex violation",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--workdir",
          "/nonexistent-sso-update-workdir",
          "--domains",
          "a.com",
          "--add-domains",
          "b.com",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({ ...defaultFlags, domains: ["a.com"], addDomains: ["b.com"] }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("PflagWorkdirError");
          expect(dump).toContain(
            "failed to change workdir: chdir /nonexistent-sso-update-workdir: no such file or directory",
          );
          expect(
            exit.cause.reasons
              .filter(Cause.isFailReason)
              .some((reason) => Predicate.isTagged(reason.error, "SsoMutexFlagError")),
          ).toBe(false);
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("workdir emulation: the arity error wins over the chdir failure", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "update", "a", "b", "--workdir", "/nonexistent-sso-update-workdir"],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate({ ...defaultFlags, providerId: "a" }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoUpdateArityError");
        expect(dump).toContain("accepts 1 arg(s), received 2");
        expect(
          exit.cause.reasons
            .filter(Cause.isFailReason)
            .some((reason) => Predicate.isTagged(reason.error, "PflagWorkdirError")),
        ).toBe(false);
      }
      expect(api.requests.length).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("arity emulation: the arity error wins over an invalid provider ID", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "update", "--domains", "--metadata-url", "u", "not-a-uuid"],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({
          ...defaultFlags,
          providerId: "not-a-uuid",
          metadataUrl: Option.some("u"),
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoUpdateArityError");
        expect(
          exit.cause.reasons
            .filter(Cause.isFailReason)
            .some((reason) => Predicate.isTagged(reason.error, "SsoInvalidUuidError")),
        ).toBe(false);
      }
      expect(api.requests.length).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("arity emulation: a consumed boolean global keeps the count at 1 and PUTs", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "update", "--domains", "--yes", VALID_PROVIDER_ID],
    });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      const putReq = api.requests.find((r) => r.method === "PUT");
      expect(putReq?.body).toHaveProperty("domains", ["--yes"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "missing-value emulation: a trailing bare --domains fails flag parsing, no GET/PUT",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--domains"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoFlagNeedsArgumentError");
          expect(dump).toContain("flag needs an argument: --domains");
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("missing-value emulation: the parse error wins over an arity violation", () => {
    const { layer, api } = setup({
      cliArgs: [
        "sso",
        "update",
        "--domains",
        "--metadata-url",
        "https://idp.example.com/m",
        VALID_PROVIDER_ID,
        "--add-domains",
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({
          ...defaultFlags,
          metadataUrl: Option.some("https://idp.example.com/m"),
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoFlagNeedsArgumentError");
        expect(dump).toContain("flag needs an argument: --add-domains");
        expect(
          exit.cause.reasons
            .filter(Cause.isFailReason)
            .some((reason) => Predicate.isTagged(reason.error, "SsoUpdateArityError")),
        ).toBe(false);
      }
      expect(api.requests.length).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("anchoring: a persistent flag between sso and update still enforces arity", () => {
    const { layer, api } = setup({
      cliArgs: [
        "sso",
        "--profile",
        "supabase",
        "update",
        "--domains",
        "--metadata-url",
        "https://idp.example.com/m",
        VALID_PROVIDER_ID,
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoUpdate({
          ...defaultFlags,
          metadataUrl: Option.some("https://idp.example.com/m"),
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoUpdateArityError");
        expect(dump).toContain("accepts 1 arg(s), received 2");
      }
      expect(api.requests.length).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("anchoring: a persistent flag between sso and update sails through to the PUT", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "--profile", "supabase", "update", VALID_PROVIDER_ID],
    });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      expect(api.requests.some((r) => r.method === "PUT")).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "value reconciliation: repeated --skip-url-validation resolves last-wins (=false then bare ends true, skips validation, PUTs)",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--skip-url-validation=false",
          "--skip-url-validation",
          "--metadata-url",
          "http://insecure.example.com/md",
        ],
      });
      return Effect.gen(function* () {
        yield* ssoUpdate({
          ...defaultFlags,
          skipUrlValidation: false, // Effect's first-wins parse
          metadataUrl: Option.some("http://insecure.example.com/md"),
        });
        const putReq = api.requests.find((r) => r.method === "PUT");
        expect(putReq?.body).toHaveProperty("metadata_url", "http://insecure.example.com/md");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "value reconciliation: bare then =false ends false — URL validation runs and rejects, no PUT",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--skip-url-validation",
          "--skip-url-validation=false",
          "--metadata-url",
          "http://insecure.example.com/md",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({
            ...defaultFlags,
            skipUrlValidation: true, // Effect's first-wins parse
            metadataUrl: Option.some("http://insecure.example.com/md"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoUpdateMetadataFileError");
          expect(dump).toContain("only HTTPS Metadata URLs are supported");
        }
        expect(api.requests.some((r) => r.method === "PUT")).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "value reconciliation: --domains consuming one --name-id-format leaves the other as the effective value in the PUT",
    () => {
      const transient = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" as const;
      const persistent = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--skip-url-validation",
          "--domains",
          `--name-id-format=${transient}`,
          "--name-id-format",
          persistent,
          "--metadata-url",
          "http://insecure.example.com/md",
        ],
      });
      return Effect.gen(function* () {
        yield* ssoUpdate({
          ...defaultFlags,
          skipUrlValidation: true,
          nameIdFormat: Option.some(transient), // Effect's first-wins parse
          metadataUrl: Option.some("http://insecure.example.com/md"),
        });
        const putReq = api.requests.find((r) => r.method === "PUT");
        expect(putReq?.body).toMatchObject({
          name_id_format: persistent,
          domains: [`--name-id-format=${transient}`],
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "invalid-value emulation: --skip-url-validation=yes fails with the boolean parse error, no API calls",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--skip-url-validation=yes",
          "--metadata-url",
          "https://idp.example.com/m",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({
            ...defaultFlags,
            skipUrlValidation: true, // the Effect parser reads yes as true
            metadataUrl: Option.some("https://idp.example.com/m"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoInvalidFlagValueError");
          expect(dump).toContain(
            'invalid argument "yes" for "--skip-url-validation" flag: expected a boolean',
          );
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "invalid-value emulation: a later inline-empty --skip-url-validation= fails, no API calls",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--skip-url-validation=false",
          "--skip-url-validation=",
          "--metadata-url",
          "https://idp.example.com/m",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({
            ...defaultFlags,
            skipUrlValidation: false, // Effect's first-wins parse
            metadataUrl: Option.some("https://idp.example.com/m"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoInvalidFlagValueError");
          expect(dump).toContain(
            'invalid argument "" for "--skip-url-validation" flag: expected a boolean',
          );
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "invalid-value emulation: a later invalid --name-id-format occurrence fails, no API calls",
    () => {
      const persistent = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent" as const;
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          `--name-id-format=${persistent}`,
          "--name-id-format=bogus",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({
            ...defaultFlags,
            nameIdFormat: Option.some(persistent), // Effect's first-wins parse
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoInvalidFlagValueError");
          expect(dump).toContain(
            'invalid argument "bogus" for "--name-id-format" flag: must be one of [ urn:oasis',
          );
          expect(dump).toContain("nameid-format:transient ]");
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("invalid-value emulation: an invalid occurrence beats a trailing missing value", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--skip-url-validation=yes", "--domains"],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate({ ...defaultFlags, skipUrlValidation: true }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoInvalidFlagValueError");
        expect(
          exit.cause.reasons
            .filter(Cause.isFailReason)
            .some((reason) => Predicate.isTagged(reason.error, "SsoFlagNeedsArgumentError")),
        ).toBe(false);
      }
      expect(api.requests.length).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--domains replaces domains verbatim", () => {
    const flags = { ...defaultFlags, domains: ["new.com"] };
    const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      yield* ssoUpdate(flags);
      const putReq = api.requests.find((r) => r.method === "PUT");
      expect(putReq?.body).toHaveProperty("domains", ["new.com"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--add-domains merges with existing GET domains", () => {
    const flags = { ...defaultFlags, addDomains: ["new.com"] };
    const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      yield* ssoUpdate(flags);
      const putReq = api.requests.find((r) => r.method === "PUT");
      const { domains } = yield* decodePutDomains(putReq?.body);
      // Order is unspecified; sort before asserting.
      expect([...domains].sort()).toEqual(["new.com", "old1.com", "old2.com"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--remove-domains strips from existing GET domains", () => {
    const flags = { ...defaultFlags, removeDomains: ["old1.com"] };
    const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      yield* ssoUpdate(flags);
      const putReq = api.requests.find((r) => r.method === "PUT");
      const { domains } = yield* decodePutDomains(putReq?.body);
      expect([...domains].sort()).toEqual(["old2.com"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("no domain flag set → PUT still sends the recomputed existing domain set", () => {
    // `--add-domains`/`--remove-domains` default to an empty array, so every
    // update enters the merge and sends `domains`, even with no domain flag.
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      const putReq = api.requests.find((r) => r.method === "PUT");
      const { domains } = yield* decodePutDomains(putReq?.body);
      // Order is unspecified; sort before asserting.
      expect([...domains].sort()).toEqual(["old1.com", "old2.com"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "no domain flags + provider with no domains → PUT sends domains: [] (not omitted)",
    () => {
      // `domains` is always populated, never omitted, even when empty.
      const { layer, api } = setup({ getBody: { ...EXISTING_PROVIDER, domains: [] } });
      return Effect.gen(function* () {
        yield* ssoUpdate(defaultFlags);
        const putReq = api.requests.find((r) => r.method === "PUT");
        expect(putReq?.body).toHaveProperty("domains", []);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "no domain flags + GET response missing domains entirely → PUT sends domains: []",
    () => {
      // The seed loop is skipped when the GET response has no domains,
      // leaving the merged set empty.
      const { domains: _omitted, ...providerWithoutDomains } = EXISTING_PROVIDER;
      const { layer, api } = setup({ getBody: providerWithoutDomains });
      return Effect.gen(function* () {
        yield* ssoUpdate(defaultFlags);
        const putReq = api.requests.find((r) => r.method === "PUT");
        expect(putReq?.body).toHaveProperty("domains", []);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("explicit empty --domains= falls into the merge and resends the existing set", () => {
    // `--domains=` parses to an empty slice, so the replace gate is false and
    // the merge branch resends the existing domains instead of replacing them.
    const { layer, api } = setup({
      cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--domains="],
    });
    return Effect.gen(function* () {
      yield* ssoUpdate({ ...defaultFlags, domains: [] });
      const putReq = api.requests.find((r) => r.method === "PUT");
      const { domains } = yield* decodePutDomains(putReq?.body);
      expect([...domains].sort()).toEqual(["old1.com", "old2.com"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("merge keeps empty-string domains and skips entries without a domain field", () => {
    // The seed check is nil-ness only: an empty-string domain stays in the
    // merged set, while an entry missing the field entirely is skipped.
    const { layer, api } = setup({
      getBody: {
        ...EXISTING_PROVIDER,
        domains: [{ domain: "" }, { domain: "old1.com" }, {}],
      },
    });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      const putReq = api.requests.find((r) => r.method === "PUT");
      const { domains } = yield* decodePutDomains(putReq?.body);
      expect([...domains].sort()).toEqual(["", "old1.com"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads metadata file and sends as metadata_xml on PUT", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "good.xml");
      yield* fs.writeFileString(path, '<?xml version="1.0"?><md/>');
      const flags = { ...defaultFlags, metadataFile: Option.some(path) };
      const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        yield* ssoUpdate(flags);
        const putReq = api.requests.find((r) => r.method === "PUT");
        expect(putReq?.body).toHaveProperty("metadata_xml", expect.stringContaining("<md/>"));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("preserves attribute_mapping `default` field in PUT body", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "map.json");
      yield* fs.writeFileString(path, '{ "keys": { "a": { "default": 3 } } }');
      const flags = { ...defaultFlags, attributeMappingFile: Option.some(path) };
      const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        yield* ssoUpdate(flags);
        const putReq = api.requests.find((r) => r.method === "PUT");
        expect(putReq?.body).toHaveProperty("attribute_mapping.keys.a.default", 3);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("PUT 200 → renders single-provider markdown in text mode", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      expect(out.stdoutText).toContain(VALID_PROVIDER_ID);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "renders the dedicated-scope URLs taken from the provider fetched before the PUT",
    () => {
      const { layer, out } = setup({
        getBody: {
          ...EXISTING_PROVIDER,
          saml: { entity_id: "https://example.com", dedicated_scope: true },
        },
      });
      return Effect.gen(function* () {
        yield* ssoUpdate(defaultFlags);
        expect(out.stdoutText).toContain(`/auth/v1/sso/${VALID_PROVIDER_ID}/saml/acs`);
        expect(out.stdoutText).toContain(`/auth/v1/sso/${VALID_PROVIDER_ID}/saml/metadata`);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("a GET body that fails the provider schema aborts before the PUT", () => {
    const { layer, api } = setup({
      getBody: { id: VALID_PROVIDER_ID, domains: ["not-an-object"] },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoUpdateNetworkError");
        expect(dump).toContain("failed to get sso provider:");
        const classified = classifyCliCauseActionability(exit.cause);
        expect(classified.error_fingerprint).toBe("tag:SsoUpdateNetworkError:api_response");
      }
      expect(api.requests.some((r) => r.method === "PUT")).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with the plan-gate entitlement on an enveloped 402 from the PUT", () => {
    const { layer, api } = setup({
      putStatus: 402,
      putBody: {
        message: "This feature requires the Pro, Team, or Enterprise organization plan.",
        error: {
          code: "entitlement_required",
          feature: "auth.saml_2",
          upgrade_url: "https://supabase.com/dashboard/org/acme/billing",
        },
      },
    });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(ssoUpdate(defaultFlags));
      expect(error).toMatchObject({
        entitlement: {
          feature: "auth.saml_2",
          upgrade_url:
            "https://supabase.com/dashboard/org/acme/billing?panel=subscriptionPlan&source=cli",
        },
      });
      expect(api.requests.map(({ method }) => method)).toEqual(["GET", "PUT"]);
      assertPermissionDrift({ command: "sso update", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=env emits nothing", () => {
    const { layer, out } = setup({ outputFlag: "env" });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  for (const mode of ["--output", "--output-format"] as const) {
    it.effect(
      `${mode}=json returns the PUT data without inheriting dedicated_scope from GET`,
      () => {
        const { layer, out } = setup({
          ...(mode === "--output" ? { outputFlag: "json" } : { format: "json" }),
          getBody: {
            ...EXISTING_PROVIDER,
            saml: { ...EXISTING_PROVIDER.saml, dedicated_scope: true },
          },
          putBody: RESPONSE_PROVIDER,
        });
        return Effect.gen(function* () {
          yield* ssoUpdate(defaultFlags);
          expect(yield* decodeJson(out.stdoutText)).toEqual(
            mode === "--output" ? RESPONSE_PROVIDER : { ...RESPONSE_PROVIDER, message: "" },
          );
        }).pipe(Effect.provide(layer));
      },
    );
  }

  it.effect("Go --output=json keeps response keys outside the OpenAPI schema", () => {
    const { layer, out } = setup({
      outputFlag: "json",
      putBody: { ...RESPONSE_PROVIDER, resource_id: "res-123" },
    });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      expect(out.stdoutText).toMatch(/"resource_id":\s*"res-123"/);
    }).pipe(Effect.provide(layer));
  });

  it.effect("TS --output-format=json emits success", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      expect(yield* decodeJson(out.stdoutText)).toMatchObject({
        message: "",
        id: expect.any(String),
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry even on GET failure", () => {
    const { layer, telemetry } = setup({ getStatus: 500, getBody: {} });
    return Effect.gen(function* () {
      yield* Effect.exit(ssoUpdate(defaultFlags));
      expect(telemetry.flushed).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=yaml encodes response verbatim", () => {
    const { layer, out } = setup({ outputFlag: "yaml" });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      expect(out.stdoutText).toContain(VALID_PROVIDER_ID);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=toml encodes response verbatim", () => {
    const { layer, out } = setup({ outputFlag: "toml" });
    return Effect.gen(function* () {
      yield* ssoUpdate(defaultFlags);
      expect(out.stdoutText).toContain(VALID_PROVIDER_ID);
    }).pipe(Effect.provide(layer));
  });

  it.effect("nameIdFormat is forwarded in PUT body when provided", () => {
    const flags = {
      ...defaultFlags,
      nameIdFormat: Option.some("urn:oasis:names:tc:SAML:2.0:nameid-format:persistent" as const),
    };
    const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      yield* ssoUpdate(flags);
      const putReq = api.requests.find((r) => r.method === "PUT");
      expect(putReq?.body).toHaveProperty(
        "name_id_format",
        "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("malformed metadata URL surfaces as update metadata file error", () => {
    const flags = {
      ...defaultFlags,
      metadataUrl: Option.some("::::not a url::::"),
      skipUrlValidation: false,
    };
    const { layer } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate(flags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoUpdateMetadataFileError");
        expect(dump).toContain("Use --skip-url-validation to suppress this error.");
        expect(classifyCliCauseActionability(exit.cause)).toMatchObject({
          error_category: "invalid_input",
          suggestion_type: "provide_flags",
          error_fingerprint: "tag:SsoUpdateMetadataFileError:invalid_url",
        });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("malformed attribute-mapping JSON surfaces a tagged error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "malformed.json");
      yield* fs.writeFileString(path, "{not json}");
      const flags = { ...defaultFlags, attributeMappingFile: Option.some(path) };
      const { layer } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoUpdate(flags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("SsoUpdateAttributeMappingFileError");
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("an attribute mapping with an unknown key fails before the PUT", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "unknown-key.json");
      yield* fs.writeFileString(path, '{"keys":{"email":{"nam":"email"}}}');
      const flags = { ...defaultFlags, attributeMappingFile: Option.some(path) };
      const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoUpdate(flags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoUpdateAttributeMappingFileError");
          expect(dump).toContain("failed to parse attribute mapping: Expected no excess property");
        }
        expect(api.requests.some((r) => r.method === "PUT")).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("--add-domains + --remove-domains combined apply remove then add", () => {
    const flags = { ...defaultFlags, addDomains: ["new.com"], removeDomains: ["old1.com"] };
    const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      yield* ssoUpdate(flags);
      const putReq = api.requests.find((r) => r.method === "PUT");
      const { domains } = yield* decodePutDomains(putReq?.body);
      // Order is unspecified; sort before asserting.
      expect([...domains].sort()).toEqual(["new.com", "old2.com"]);
    }).pipe(Effect.provide(layer));
  });

  const writeProfileYaml = Effect.fnUntraced(function* (name: string, apiUrl: string) {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const path = pathService.join(tempRoot.current, name);
    yield* fs.writeFileString(
      path,
      [
        `name: ${name.replace(/\.[^.]*$/, "")}`,
        `api_url: ${apiUrl}`,
        `dashboard_url: ${apiUrl}/dashboard`,
        "project_host: supabase.co",
      ].join("\n"),
    );
    return path;
  });

  it.effect(
    "profile emulation: repeated --profile resolves last-wins — GET and PUT both target the last file's host",
    () =>
      Effect.gen(function* () {
        const first = yield* writeProfileYaml("first.yml", "http://first.example");
        const second = yield* writeProfileYaml("second.yml", "http://second.example");
        const { layer, api, cache } = setup({
          cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--profile", first, "--profile", second],
          profileFlag: first,
        });
        return yield* Effect.gen(function* () {
          yield* ssoUpdate(defaultFlags);
          const providerUrl = `http://second.example/v1/projects/${VALID_REF}/config/auth/sso/providers/${VALID_PROVIDER_ID}`;
          const get = api.requests.find((r) => r.method === "GET");
          const put = api.requests.find((r) => r.method === "PUT");
          expect(get?.url).toBe(providerUrl);
          expect(put?.url).toBe(providerUrl);
          const { domains } = yield* decodePutDomains(put?.body);
          expect([...domains].sort()).toEqual(["old1.com", "old2.com"]);
          expect(api.requests.some((r) => r.url.startsWith("http://first.example/"))).toBe(false);
          expect(get?.headers["authorization"]).toMatch(/^Bearer sbp_/);
          expect(put?.headers["authorization"]).toMatch(/^Bearer sbp_/);
          expect(cache.cacheCount).toBe(1);
          expect(cache.cachedApiUrl).toBe("http://second.example");
          expect(
            `Bearer ${Redacted.value(Option.getOrThrow(cache.cachedAccessToken ?? Option.none()))}`,
          ).toBe(put?.headers["authorization"]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("profile emulation: a reconciled profile with no resolvable token aborts", () =>
    Effect.gen(function* () {
      const first = yield* writeProfileYaml("first-notoken.yml", "http://first.example");
      const second = yield* writeProfileYaml("second-notoken.yml", "http://second.example");
      const order: string[] = [];
      const { layer, api, cache } = setup({
        format: "json",
        onCache: Effect.sync(() => {
          order.push("cache");
        }),
        accessToken: Option.none(),
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--add-domains",
          "new.com",
          "--profile",
          first,
          "--profile",
          second,
        ],
        profileFlag: first,
      });
      return yield* Effect.gen(function* () {
        const exit = yield* ssoUpdate({ ...defaultFlags, addDomains: ["new.com"] }).pipe(
          Effect.updateService(Output, (writer) => ({
            ...writer,
            fail: (error) =>
              Effect.sync(() => order.push("error")).pipe(Effect.andThen(writer.fail(error))),
          })),
          Effect.exit,
        );
        expect(order).toEqual(["cache", "error"]);
        expect(cache.cacheCount).toBe(1);
        expect(cache.cachedAccessToken).toEqual(Option.none());
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoAccessTokenError");
          expect(dump).toContain("Access token not provided. Supply an access token by running");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  /* Without `Effect.interruptible`, the cache fill waits on the Keychain read and this hangs. */
  it.effect(
    "profile emulation: Ctrl-C during the reconciled Keychain read skips the cache fill",
    () =>
      Effect.gen(function* () {
        const first = yield* writeProfileYaml("first-ctrlc.yml", "http://first.example");
        const second = yield* writeProfileYaml("second-ctrlc.yml", "http://second.example");
        const { layer, api, cache } = setup({
          accessToken: Option.none(),
          cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--profile", first, "--profile", second],
          profileFlag: first,
        });
        const held: NonNullable<typeof heldKeychain> = {
          reads: 0,
          started: Promise.withResolvers<void>(),
          approved: Promise.withResolvers<void>(),
        };
        heldKeychain = held;
        return yield* Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            withEmptyConfigEnv(ssoUpdate(defaultFlags)).pipe(Effect.provide(nonWslFileSystem)),
          );
          yield* Effect.promise(() => held.started.promise);
          yield* Fiber.interrupt(fiber);
          expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
          expect(held.signal?.aborted).toBe(true);
          expect(held.reads).toBe(1);
          expect(cache.cacheCount).toBe(0);
          expect(api.requests).toHaveLength(0);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              held.approved.resolve();
              heldKeychain = undefined;
            }),
          ),
          Effect.provide(layer),
        );
      }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("profile emulation: the missing-token gate fires AFTER the mutex check", () =>
    Effect.gen(function* () {
      const first = yield* writeProfileYaml("first-order.yml", "http://first.example");
      const second = yield* writeProfileYaml("second-order.yml", "http://second.example");
      const { layer, api } = setup({
        accessToken: Option.none(),
        cliArgs: [
          "sso",
          "update",
          VALID_PROVIDER_ID,
          "--domains",
          "a.com",
          "--add-domains",
          "new.com",
          "--profile",
          first,
          "--profile",
          second,
        ],
        profileFlag: first,
      });
      return yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoUpdate({ ...defaultFlags, domains: ["a.com"], addDomains: ["new.com"] }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("[add-domains domains] were all set");
          expect(dump).not.toContain("Access token not provided");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect(
    "profile emulation: --profile consuming a trailing flag token fails LoadProfile, never GETs",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "update", VALID_PROVIDER_ID, "--profile", "--add-domains"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoUpdate(defaultFlags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("ProfileLoadError");
          expect(dump).toContain(`failed to read profile: unsupported config file type ""`);
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("profile emulation: the LoadProfile failure loses to the arity check", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "update", "a", "b", "--profile", "--metadata-url", "u"],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoUpdate({ ...defaultFlags, providerId: "a" }));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoUpdateArityError");
        expect(
          exit.cause.reasons
            .filter(Cause.isFailReason)
            .some((reason) => Predicate.isTagged(reason.error, "ProfileLoadError")),
        ).toBe(false);
      }
      expect(api.requests.length).toBe(0);
    }).pipe(Effect.provide(layer));
  });
});

describeHostedConsent("sso update", {
  api: {
    byMethod: {
      GET: { status: 200, body: EXISTING_PROVIDER },
      PUT: { status: 200, body: RESPONSE_PROVIDER },
    },
  },
  invoke: () => ({
    run: ssoUpdate({
      ...defaultFlags,
      remote: Option.some({ _tag: "Ref", ref: VALID_REF }),
    }).pipe(
      Effect.provide(
        Stdio.layerTest({
          args: Effect.succeed(["sso", "update", VALID_PROVIDER_ID, `--remote=${VALID_REF}`]),
        }),
      ),
    ),
  }),
});

describeHostedTargetSelection("sso update", {
  operands: [VALID_PROVIDER_ID],
  respond: (request) =>
    Effect.succeed(
      jsonResponse(request, 200, request.method === "GET" ? EXISTING_PROVIDER : RESPONSE_PROVIDER),
    ),
  run: (flags) => ssoUpdate({ ...defaultFlags, ...flags }),
});
