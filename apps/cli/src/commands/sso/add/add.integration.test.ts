import { ProfileLoadError } from "../../../command-internal/profile-load.ts";
import * as Platform from "../../../shared/runtime/platform.ts";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  Cause,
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
import { describeHostedConsent } from "../../../../tests/helpers/hosted-consent.ts";
import { describeHostedTargetSelection } from "../../../../tests/helpers/hosted-target-selection.ts";
import { mockAnalytics, mockOutput, mockTty } from "../../../../tests/helpers/mocks.ts";
import { assertPermissionDrift } from "../../../../tests/helpers/permission-drift.ts";
import {
  projectResponse,
  realLinkedProjectCache,
} from "../../../../tests/helpers/permission-real-layers.ts";
import { ProfileFlag, YesFlag } from "../../../command-internal/global-flags.ts";
import { TargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { classifyCliCauseActionability } from "../../../shared/telemetry/error-actionability.ts";
import { EventCommandExecuted } from "../../../shared/telemetry/event-catalog.ts";
import { ssoAddDelivery, type SsoAddFlags } from "./add.command.ts";
import {
  CommandExecutor,
  commandExecutorLayer,
} from "../../../command-internal/command-executor.ts";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
const ssoAdd = (flags: SsoAddFlags) =>
  CommandExecutor.use((executor) => executor.run(ssoAddDelivery, flags, Layer.empty)).pipe(
    Effect.provide([
      commandExecutorLayer,
      commandRuntimeLayer(["sso", "add"]),
      commandProjectLayer,
    ]),
  );

const OTHER_REF = "qrstuvwxyzabcdefghij";

const RESPONSE_PROVIDER = {
  id: "b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8",
  saml: {
    entity_id: "https://example.com",
    attribute_mapping: { keys: { a: { name: "xyz", default: 3 } } },
  },
  domains: [{ domain: "example.com" }],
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

const tempRoot = useTempWorkdir("supabase-sso-add-int-");

interface SetupOpts {
  readonly onCache?: Effect.Effect<void>;
  format?: "text" | "json" | "stream-json";
  outputFlag?: "env" | "pretty" | "json" | "toml" | "yaml";
  status?: number;
  body?: unknown;
  network?: "fail";
  // Metadata-URL fetch responses keyed by URL prefix.
  metadataUrlResponse?: { status: number; body: string };
  /**
   * Raw argv the handler sees via `Stdio.Stdio`, driving the raw-argv
   * scan behind the required-flag, mutex, and value-reconciliation checks.
   * Keep in sync with the flags passed to `ssoAdd` (usually via `cliArgsFor`).
   */
  cliArgs?: ReadonlyArray<string>;
  /**
   * The Effect-parsed `--profile` value. Must be set whenever `cliArgs`
   * carries a `--profile` the parser would have consumed.
   */
  profileFlag?: string;
  /** The `SUPABASE_PROFILE` value `CommandSettings` captured. */
  profileEnv?: string;
  /** Overrides the env-shaped access token; `Option.none()` models no SUPABASE_ACCESS_TOKEN. */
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

function textResponse(
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  status: number,
  body: string,
) {
  return HttpClientResponse.fromWeb(
    request,
    new Response(body, {
      status,
      headers: { "content-type": "application/xml" },
    }),
  );
}

function setup(opts: SetupOpts = {}) {
  const out = mockOutput({ format: opts.format ?? "text" });
  const analytics = mockAnalytics();
  const telemetry = mockTelemetryStateTracked();
  const cache = mockLinkedProjectCacheTracked(opts.onCache);

  const status = opts.status ?? 201;
  const body = opts.body ?? RESPONSE_PROVIDER;
  const metadataUrlResponse = opts.metadataUrlResponse;

  const api = mockCommandPlatformApi({
    network: opts.network,
    handler: (request) => {
      const url = request.url;
      if (url.includes("/config/auth/sso/providers") && request.method === "POST") {
        return Effect.succeed(jsonResponse(request, status, body));
      }
      if (metadataUrlResponse !== undefined && url.startsWith("https://idp.example.com")) {
        return Effect.succeed(
          textResponse(request, metadataUrlResponse.status, metadataUrlResponse.body),
        );
      }
      return Effect.succeed(jsonResponse(request, 404, {}));
    },
  });

  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    profileEnvValue: Option.fromUndefinedOr(opts.profileEnv),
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
    }),
    Stdio.layerTest({
      args: Effect.succeed(opts.cliArgs ?? ["sso", "add", "--type", "saml"]),
    }),
    opts.profileFlag === undefined ? Layer.empty : Layer.succeed(ProfileFlag, opts.profileFlag),
    Layer.succeed(YesFlag, true),
    Layer.succeed(TargetPolicy, { group: "hosted", consent: "no" }),
  );

  return { layer, out, api, analytics, telemetry, cache };
}

const defaultFlags: SsoAddFlags = {
  remote: Option.none(),
  projectRef: Option.none(),
  type: "saml",
  domains: [],
  metadataFile: Option.none(),
  metadataUrl: Option.none(),
  skipUrlValidation: false,
  attributeMappingFile: Option.none(),
  nameIdFormat: Option.none(),
  dedicatedScope: false,
};

/**
 * Serializes a flags record into matching raw argv, since the handler
 * reconciles the values it acts on against a scan of argv, not the flags
 * record itself.
 */
function cliArgsFor(flags: SsoAddFlags): ReadonlyArray<string> {
  const argv: string[] = ["sso", "add", "--type", flags.type];
  if (Option.isSome(flags.projectRef)) {
    argv.push("--project-ref", flags.projectRef.value);
  }
  for (const domain of flags.domains) {
    argv.push("--domains", domain);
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
  if (flags.dedicatedScope) {
    argv.push("--dedicated-scope");
  }
  return argv;
}

describe("sso add integration", () => {
  it.effect("delivers POST success before interruption during cache fill", () => {
    const started = Promise.withResolvers<void>();
    const { layer, out, cache } = setup({
      format: "json",
      onCache: Effect.sync(started.resolve).pipe(
        Effect.andThen(Effect.interruptible(Effect.never)),
      ),
    });
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(ssoAdd(defaultFlags));
      yield* Effect.promise(() => started.promise);
      const delivered = out.stdoutText;
      yield* Fiber.interrupt(fiber);
      expect(delivered).toContain(RESPONSE_PROVIDER.id);
      expect(out.stdoutText).toBe(delivered);
      expect(cache.cacheCount).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("POSTs to /v1/projects/{ref}/config/auth/sso/providers with type=saml", () => {
    const { layer, api } = setup();
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req).toBeDefined();
      expect(req?.url).toContain(`/v1/projects/${VALID_REF}/config/auth/sso/providers`);
      expect(req?.body).toHaveProperty("type", "saml");
      assertPermissionDrift({ command: "sso add", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("selects the project from a --remote the argv scan sees", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "add", "--type", "saml", `--remote=${OTHER_REF}`],
    });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      expect(api.requests.find((r) => r.method === "POST")?.url).toContain(
        `/v1/projects/${OTHER_REF}/config/auth/sso/providers`,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "ignores a --remote token a bare --domains consumed as its value, as it does for --project-ref",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--type", "saml", "--domains", `--remote=${OTHER_REF}`],
      });
      return Effect.gen(function* () {
        yield* ssoAdd({ ...defaultFlags, remote: Option.some({ _tag: "Ref", ref: OTHER_REF }) });
        expect(api.requests.find((r) => r.method === "POST")?.url).toContain(
          `/v1/projects/${VALID_REF}/config/auth/sso/providers`,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("lists the projects for the picker and fills the linked-project cache", () => {
    const out = mockOutput({ promptSelectResponses: [VALID_REF] });
    const api = mockCommandPlatformApi({
      handler: (request) => {
        if (request.method === "GET" && request.url === `${DEFAULT_API_URL}/v1/projects`) {
          return Effect.succeed(jsonResponse(request, 200, [projectResponse(VALID_REF)]));
        }
        if (
          request.method === "GET" &&
          request.url === `${DEFAULT_API_URL}/v1/projects/${VALID_REF}`
        ) {
          return Effect.succeed(jsonResponse(request, 200, projectResponse(VALID_REF)));
        }
        return Effect.succeed(jsonResponse(request, 201, RESPONSE_PROVIDER));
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
      Stdio.layerTest({ args: Effect.succeed(["sso", "add", "--type", "saml"]) }),
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cachePath = `${tempRoot.current}/supabase/.temp/linked-project.json`;
      expect(yield* fs.exists(cachePath)).toBe(false);
      yield* ssoAdd(defaultFlags);
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET ${DEFAULT_API_URL}/v1/projects`,
        `POST ${DEFAULT_API_URL}/v1/projects/${VALID_REF}/config/auth/sso/providers`,
        `GET ${DEFAULT_API_URL}/v1/projects/${VALID_REF}`,
      ]);
      expect(out.stdoutText).toContain(RESPONSE_PROVIDER.id);
      expect(yield* decodeJson(yield* fs.readFileString(cachePath))).toMatchObject({
        ref: VALID_REF,
      });
      assertPermissionDrift({ command: "sso add", requests: api.requests, exact: true });
    }).pipe(Effect.provide(layer));
  });

  it.effect("mutex check: --metadata-file + --metadata-url fails with the exact error text", () => {
    const { layer } = setup({
      cliArgs: [
        "sso",
        "add",
        "--type",
        "saml",
        "--metadata-file",
        "/tmp/missing.xml",
        "--metadata-url",
        "https://idp.example.com/m",
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoAdd({
          ...defaultFlags,
          metadataFile: Option.some("/tmp/missing.xml"),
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
    "mutex check: an explicit but empty --metadata-file= still conflicts with --metadata-url (changed, not truthy)",
    () => {
      const { layer } = setup({
        cliArgs: [
          "sso",
          "add",
          "--type",
          "saml",
          "--metadata-file=",
          "--metadata-url",
          "https://idp.example.com/m",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoAdd({
            ...defaultFlags,
            metadataFile: Option.some(""),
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
    },
  );

  it.effect(
    "mutex check: a bare --metadata-file followed by --metadata-url is not a violation, and the consumed token is the file",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--type", "saml", "--metadata-file", "--metadata-url"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoAdd(defaultFlags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoAddMetadataFileError");
          expect(dump).toContain("failed to open metadata file");
        }
        expect(api.requests.some((r) => r.method === "POST")).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "reconciles project-ref consuming --metadata-file: looks the value up as a branch, never reads metadata",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--type",
          "saml",
          "--project-ref",
          "--metadata-file",
          "file.xml",
          "--metadata-url",
          "https://idp.example.com/m",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoAdd({
            ...defaultFlags,
            metadataFile: Option.some("file.xml"),
            metadataUrl: Option.some("https://idp.example.com/m"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("LinkBranchListStatusError");
          expect(dump).not.toContain("SsoAddMetadataFileError");
        }
        expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          `GET ${DEFAULT_API_URL}/v1/projects/${VALID_REF}/branches`,
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "required emulation: a bare --domains consuming --type fails the required-flag check, no POST",
    () => {
      const { layer, api, analytics, telemetry } = setup({
        cliArgs: ["sso", "add", "--domains", "--type", "saml"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoAdd(defaultFlags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoAddRequiredFlagError");
          expect(dump).toContain('required flag(s) "type" not set');
        }
        expect(api.requests.length).toBe(0);
        expect(
          analytics.captured.filter(({ event }) => event === EventCommandExecuted),
        ).toHaveLength(1);
        expect(telemetry.flushed).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("required emulation: the required-flag error wins over a mutex violation", () => {
    const { layer, api } = setup({
      cliArgs: [
        "sso",
        "add",
        "--domains",
        "--type",
        "saml",
        "--metadata-file",
        "a.xml",
        "--metadata-url",
        "https://idp.example.com/m",
      ],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        ssoAdd({
          ...defaultFlags,
          metadataFile: Option.some("a.xml"),
          metadataUrl: Option.some("https://idp.example.com/m"),
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoAddRequiredFlagError");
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
    "workdir emulation: --workdir consuming --metadata-file fails at chdir, never POSTs",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--type",
          "saml",
          "--project-ref",
          VALID_REF,
          "--workdir",
          "--metadata-file",
          "missing.xml",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoAdd({
            ...defaultFlags,
            projectRef: Option.some(VALID_REF),
            metadataFile: Option.some("missing.xml"),
          }),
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
    "workdir emulation: the chdir failure wins over required-type and mutex violations",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--workdir",
          "/nonexistent-sso-add-workdir",
          "--metadata-file",
          "a.xml",
          "--metadata-url",
          "https://idp.example.com/m",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoAdd({
            ...defaultFlags,
            metadataFile: Option.some("a.xml"),
            metadataUrl: Option.some("https://idp.example.com/m"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("PflagWorkdirError");
          expect(dump).toContain(
            "failed to change workdir: chdir /nonexistent-sso-add-workdir: no such file or directory",
          );
          expect(
            exit.cause.reasons
              .filter(Cause.isFailReason)
              .some((reason) => Predicate.isTagged(reason.error, "SsoAddRequiredFlagError")),
          ).toBe(false);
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

  it.effect("workdir emulation: an existing --workdir directory proceeds to the POST", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "add", "--type", "saml", "--workdir", tempRoot.current],
    });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("type", "saml");
    }).pipe(Effect.provide(layer));
  });

  it.effect("required emulation: a -t shorthand invocation POSTs normally", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "add", "-t", "saml"],
    });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("type", "saml");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "required emulation: -t saml plus a consumed --type still POSTs (type IS changed)",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "-t", "saml", "--domains", "--type", "saml"],
      });
      return Effect.gen(function* () {
        yield* ssoAdd(defaultFlags);
        const req = api.requests.find((r) => r.method === "POST");
        expect(req).toBeDefined();
        expect(req?.body).toMatchObject({ type: "saml", domains: ["--type"] });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "required emulation: a bare --domains consuming -t fails the required-flag check, no POST",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--domains", "-t", "saml"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoAdd(defaultFlags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoAddRequiredFlagError");
          expect(dump).toContain('required flag(s) "type" not set');
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "invalid-value emulation: a later invalid --type occurrence fails with the shorthand-labelled error, no POST",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--type", "saml", "--type", "bogus"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoAdd(defaultFlags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoInvalidFlagValueError");
          expect(dump).toContain(
            'invalid argument "bogus" for "-t, --type" flag: must be one of [ saml ]',
          );
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "invalid-value emulation: a later inline-empty --skip-url-validation= fails, no POST",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--type",
          "saml",
          "--skip-url-validation=false",
          "--skip-url-validation=",
          "--metadata-url",
          "https://idp.example.com/m",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoAdd({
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
    "value reconciliation: repeated --skip-url-validation resolves last-wins and skips validation",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--type",
          "saml",
          "--skip-url-validation=false",
          "--skip-url-validation",
          "--metadata-url",
          "http://insecure.example.com/md",
        ],
      });
      return Effect.gen(function* () {
        yield* ssoAdd({
          ...defaultFlags,
          skipUrlValidation: false, // Effect's first-wins parse
          metadataUrl: Option.some("http://insecure.example.com/md"),
        });
        const req = api.requests.find((r) => r.method === "POST");
        expect(req?.body).toHaveProperty("metadata_url", "http://insecure.example.com/md");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "value reconciliation: repeated --name-id-format resolves last-wins in the POST body",
    () => {
      const transient = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" as const;
      const persistent = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--type",
          "saml",
          `--name-id-format=${transient}`,
          `--name-id-format=${persistent}`,
        ],
      });
      return Effect.gen(function* () {
        yield* ssoAdd({
          ...defaultFlags,
          nameIdFormat: Option.some(transient), // Effect's first-wins parse
        });
        const req = api.requests.find((r) => r.method === "POST");
        expect(req?.body).toHaveProperty("name_id_format", persistent);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "missing-value emulation: a trailing bare --domains fails flag parsing, no POST",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--type", "saml", "--domains"],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoAdd(defaultFlags));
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

  it.effect(
    "reconciles a bare --domains consuming --metadata-file: POSTs the domain the scan saw, no metadata",
    () => {
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--type", "saml", "--domains", "--metadata-file", "x.xml"],
      });
      return Effect.gen(function* () {
        yield* ssoAdd({ ...defaultFlags, metadataFile: Option.some("x.xml") });
        const req = api.requests.find((r) => r.method === "POST");
        expect(req).toBeDefined();
        expect(req?.body).toHaveProperty("domains", ["--metadata-file"]);
        expect(req?.body).not.toHaveProperty("metadata_xml");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "reconciles a bare --metadata-url consuming --name-id-format: validates the consumed token as the URL",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--type",
          "saml",
          "--metadata-url",
          "--name-id-format",
          "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoAdd({
            ...defaultFlags,
            nameIdFormat: Option.some("urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoAddMetadataFileError");
          expect(dump).toContain("Use --skip-url-validation to suppress this error");
        }
        expect(api.requests.some((r) => r.method === "POST")).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("falls back to the parsed domains when the scan's raw values are malformed CSV", () => {
    // Unreachable via the real CLI; only tests that reconciliation doesn't crash on malformed input.
    const { layer, api } = setup({
      cliArgs: ["sso", "add", "--type", "saml", "--domains", '--x"y'],
    });
    return Effect.gen(function* () {
      yield* ssoAdd({ ...defaultFlags, domains: ["fallback.example.com"] });
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("domains", ["fallback.example.com"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads metadata file and sends as metadata_xml", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "good.xml");
      yield* fs.writeFileString(path, '<?xml version="1.0"?><md/>');
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--type", "saml", "--metadata-file", path],
      });
      return yield* Effect.gen(function* () {
        yield* ssoAdd({ ...defaultFlags, metadataFile: Option.some(path) });
        const req = api.requests.find((r) => r.method === "POST");
        expect(req?.body).toHaveProperty("metadata_xml", expect.stringContaining("<md/>"));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("rejects non-UTF8 metadata file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "bad.xml");
      yield* fs.writeFile(path, Buffer.from([0xff, 0xfe, 0xfd]));
      const flags = { ...defaultFlags, metadataFile: Option.some(path) };
      const { layer } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoAdd(flags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("SsoAddMetadataFileError");
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("sends metadata_url verbatim when --skip-url-validation", () => {
    const { layer, api } = setup({
      cliArgs: [
        "sso",
        "add",
        "--type",
        "saml",
        "--metadata-url",
        "https://idp.example.com/m",
        "--skip-url-validation",
      ],
    });
    return Effect.gen(function* () {
      yield* ssoAdd({
        ...defaultFlags,
        metadataUrl: Option.some("https://idp.example.com/m"),
        skipUrlValidation: true,
      });
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("metadata_url", "https://idp.example.com/m");
    }).pipe(Effect.provide(layer));
  });

  it.effect("validates HTTPS metadata URL when not skipped — success path", () => {
    const flags = {
      ...defaultFlags,
      metadataUrl: Option.some("https://idp.example.com/m"),
      skipUrlValidation: false,
    };
    const { layer, api } = setup({
      metadataUrlResponse: { status: 200, body: '<?xml version="1.0"?><md/>' },
      cliArgs: cliArgsFor(flags),
    });
    return Effect.gen(function* () {
      yield* ssoAdd(flags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("metadata_url", "https://idp.example.com/m");
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects non-HTTPS metadata URL with the formatted message", () => {
    const flags = {
      ...defaultFlags,
      metadataUrl: Option.some("http://idp.example.com/m"),
      skipUrlValidation: false,
    };
    const { layer } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoAdd(flags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("only HTTPS Metadata URLs are supported");
        expect(dump).toContain("Use --skip-url-validation to suppress this error");
        expect(classifyCliCauseActionability(exit.cause)).toMatchObject({
          error_category: "invalid_input",
          suggestion_type: "provide_flags",
          error_fingerprint: "tag:SsoAddMetadataFileError:invalid_url",
        });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads attribute mapping JSON and preserves user-defined `default` field", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "mapping.json");
      yield* fs.writeFileString(path, '{ "keys": { "a": { "default": 3 } } }');
      const flags = { ...defaultFlags, attributeMappingFile: Option.some(path) };
      const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        yield* ssoAdd(flags);
        const req = api.requests.find((r) => r.method === "POST");
        expect(req?.body).toHaveProperty("attribute_mapping.keys.a.default", 3);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("sends domains array verbatim", () => {
    const flags = { ...defaultFlags, domains: ["a.com", "b.com"] };
    const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      yield* ssoAdd(flags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("domains", ["a.com", "b.com"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("renders single-provider markdown in text mode", () => {
    const { layer, out } = setup();
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      expect(out.stdoutText).toContain("IDENTITY PROVIDER ID");
      expect(out.stdoutText).toContain(RESPONSE_PROVIDER.id);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=env returns no output", () => {
    const { layer, out } = setup({ outputFlag: "env" });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      expect(out.stdoutText).toBe("");
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=json encodes response verbatim", () => {
    const { layer, out } = setup({ outputFlag: "json" });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      expect(out.stdoutText).toContain(RESPONSE_PROVIDER.id);
    }).pipe(Effect.provide(layer));
  });

  it.effect("Go --output=json keeps response keys outside the OpenAPI schema", () => {
    const { layer, out } = setup({
      outputFlag: "json",
      body: { ...RESPONSE_PROVIDER, resource_id: "res-123" },
    });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      expect(out.stdoutText).toMatch(/"resource_id":\s*"res-123"/);
    }).pipe(Effect.provide(layer));
  });

  it.effect("TS --output-format=json emits success", () => {
    const { layer, out } = setup({ format: "json" });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      expect(yield* decodeJson(out.stdoutText)).toMatchObject({
        message: "",
        id: expect.any(String),
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports the API error on 404 with no further requests", () => {
    const { layer, api } = setup({ status: 404, body: { message: "Project not found" } });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(ssoAdd(defaultFlags));
      expect(error).toMatchObject({ _tag: "SsoAddUnexpectedStatusError", status: 404 });
      expect(error.message).toContain("Project not found");
      expect(classifyCliCauseActionability(Cause.fail(error))).toMatchObject({
        error_category: "invalid_input",
        error_fingerprint: "tag:SsoAddUnexpectedStatusError:not_found",
      });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `POST ${DEFAULT_API_URL}/v1/projects/${VALID_REF}/config/auth/sso/providers`,
      ]);
      assertPermissionDrift({ command: "sso add", requests: api.requests });
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with the plan-gate entitlement on an enveloped 402", () => {
    const { layer, api } = setup({
      status: 402,
      body: {
        message: "This feature requires the Pro, Team, or Enterprise organization plan.",
        error: {
          code: "entitlement_required",
          feature: "auth.saml_2",
          upgrade_url: "https://supabase.com/dashboard/org/acme/billing",
        },
      },
    });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(ssoAdd(defaultFlags));
      expect(error).toMatchObject({
        entitlement: {
          feature: "auth.saml_2",
          upgrade_url:
            "https://supabase.com/dashboard/org/acme/billing?panel=subscriptionPlan&source=cli",
        },
      });
      expect(api.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `POST ${DEFAULT_API_URL}/v1/projects/${VALID_REF}/config/auth/sso/providers`,
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports unexpected-status error on 500", () => {
    const { layer } = setup({ status: 500, body: { error: "boom" } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoAdd(defaultFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoAddUnexpectedStatusError");
        expect(dump).toContain('Unexpected error adding identity provider: {"error":"boom"}');
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("flushes telemetry + linked-project cache on success and failure", () => {
    const { layer, telemetry, cache } = setup({ status: 500, body: {} });
    return Effect.gen(function* () {
      yield* Effect.exit(ssoAdd(defaultFlags));
      expect(telemetry.flushed).toBe(true);
      expect(cache.cached).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=yaml encodes response verbatim", () => {
    const { layer, out } = setup({ outputFlag: "yaml" });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      expect(out.stdoutText).toContain(RESPONSE_PROVIDER.id);
    }).pipe(Effect.provide(layer));
  });

  it.effect("--output=toml encodes response verbatim", () => {
    const { layer, out } = setup({ outputFlag: "toml" });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      expect(out.stdoutText).toContain(RESPONSE_PROVIDER.id);
    }).pipe(Effect.provide(layer));
  });

  it.effect("preserves attribute_mapping `default` field in POST body", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "mapping.json");
      yield* fs.writeFileString(path, '{ "keys": { "a": { "default": 42 } } }');
      const flags = { ...defaultFlags, attributeMappingFile: Option.some(path) };
      const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        yield* ssoAdd(flags);
        const req = api.requests.find((r) => r.method === "POST");
        expect(req?.body).toHaveProperty("attribute_mapping.keys.a.default", 42);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("metadata URL fetch failure surfaces as add metadata file error", () => {
    const flags = {
      ...defaultFlags,
      metadataUrl: Option.some("https://idp.example.com/m"),
      skipUrlValidation: false,
    };
    const { layer } = setup({
      metadataUrlResponse: { status: 503, body: "<x/>" },
      cliArgs: cliArgsFor(flags),
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoAdd(flags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoAddMetadataFileError");
        expect(dump).toContain("Use --skip-url-validation to suppress this error");
      }
    }).pipe(Effect.provide(layer));
  });

  // Non-UTF-8 body coverage lives in `sso.saml.unit.test.ts`: this runtime's
  // `Response` constructor always emits valid UTF-8, so that case can't be
  // expressed here.

  it.effect("malformed metadata URL surfaces invalid URI error", () => {
    const flags = {
      ...defaultFlags,
      metadataUrl: Option.some("::::not a url::::"),
      skipUrlValidation: false,
    };
    const { layer } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoAdd(flags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("SsoAddMetadataFileError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("dedicated_scope is sent as true when --dedicated-scope is passed", () => {
    const flags = { ...defaultFlags, dedicatedScope: true };
    const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      yield* ssoAdd(flags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("dedicated_scope", true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("dedicated_scope: --dedicated-scope=false is forwarded as false", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "add", "--type", "saml", `--dedicated-scope=false`],
    });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("dedicated_scope", false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("dedicated_scope: an invalid boolean value fails before any request", () => {
    const { layer, api } = setup({
      cliArgs: ["sso", "add", "--type", "saml", `--dedicated-scope=yes`],
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoAdd(defaultFlags));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoInvalidFlagValueError");
        expect(dump).toContain(
          'invalid argument "yes" for "--dedicated-scope" flag: expected a boolean',
        );
      }
      expect(api.requests.length).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("dedicated_scope: repeated --dedicated-scope resolves last-wins", () => {
    const { layer, api } = setup({
      cliArgs: [
        "sso",
        "add",
        "--type",
        "saml",
        `--dedicated-scope=true`,
        `--dedicated-scope=false`,
      ],
    });
    return Effect.gen(function* () {
      yield* ssoAdd({ ...defaultFlags, dedicatedScope: true });
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty("dedicated_scope", false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("dedicated_scope is omitted from the request body when the flag is absent", () => {
    const { layer, api } = setup({ cliArgs: cliArgsFor(defaultFlags) });
    return Effect.gen(function* () {
      yield* ssoAdd(defaultFlags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).not.toHaveProperty("dedicated_scope");
    }).pipe(Effect.provide(layer));
  });

  it.effect("nameIdFormat is forwarded in the request body when provided", () => {
    const flags = {
      ...defaultFlags,
      nameIdFormat: Option.some("urn:oasis:names:tc:SAML:2.0:nameid-format:persistent" as const),
    };
    const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
    return Effect.gen(function* () {
      yield* ssoAdd(flags);
      const req = api.requests.find((r) => r.method === "POST");
      expect(req?.body).toHaveProperty(
        "name_id_format",
        "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("attribute mapping parse failure surfaces a tagged error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "malformed.json");
      yield* fs.writeFileString(path, "{not json}");
      const flags = { ...defaultFlags, attributeMappingFile: Option.some(path) };
      const { layer } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoAdd(flags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("SsoAddAttributeMappingFileError");
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("an attribute mapping with an unknown key fails before the POST", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const path = pathService.join(tempRoot.current, "unknown-key.json");
      yield* fs.writeFileString(path, '{"keys":{"email":{"nam":"email"}}}');
      const flags = { ...defaultFlags, attributeMappingFile: Option.some(path) };
      const { layer, api } = setup({ cliArgs: cliArgsFor(flags) });
      return yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(ssoAdd(flags));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("SsoAddAttributeMappingFileError");
          expect(dump).toContain("failed to parse attribute mapping: Expected no excess property");
        }
        expect(api.requests).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("a transport failure surfaces as a network error naming the operation", () => {
    const { layer } = setup({ network: "fail" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoAdd(defaultFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const dump = Cause.pretty(exit.cause);
        expect(dump).toContain("SsoAddNetworkError");
        expect(dump).toContain("failed to create sso provider:");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("a 201 body that fails the provider schema surfaces as an API response error", () => {
    const { layer } = setup({ body: { saml: {} } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(ssoAdd(defaultFlags));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const classified = classifyCliCauseActionability(exit.cause);
        expect(classified.error_fingerprint).toBe("tag:SsoAddNetworkError:api_response");
      }
    }).pipe(Effect.provide(layer));
  });

  const writeProfileYaml = Effect.fnUntraced(function* (
    name: string,
    apiUrl: string,
    projectHost = "supabase.co",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const path = pathService.join(tempRoot.current, name);
    yield* fs.writeFileString(
      path,
      [
        `name: ${name.replace(/\.[^.]*$/, "")}`,
        `api_url: ${apiUrl}`,
        `dashboard_url: ${apiUrl}/dashboard`,
        `project_host: ${projectHost}`,
      ].join("\n"),
    );
    return path;
  });

  it.effect(
    "profile emulation: --domains consuming --profile POSTs to the env profile's host, not the parsed file's",
    () =>
      Effect.gen(function* () {
        const envProfile = yield* writeProfileYaml("env-profile.yml", "http://reconciled.example");
        const alternate = yield* writeProfileYaml("alternate.yml", "http://alternate.example");
        const { layer, api, cache } = setup({
          cliArgs: ["sso", "add", "--type", "saml", "--domains", "--profile", alternate],
          profileFlag: alternate,
          profileEnv: envProfile,
        });
        return yield* Effect.gen(function* () {
          yield* ssoAdd(defaultFlags);
          const posts = api.requests.filter((r) => r.method === "POST");
          expect(posts.length).toBe(1);
          expect(posts[0]?.url).toBe(
            `http://reconciled.example/v1/projects/${VALID_REF}/config/auth/sso/providers`,
          );
          expect(posts[0]?.body).toHaveProperty("domains", ["--profile"]);
          expect(cache.cacheCount).toBe(1);
          expect(cache.cachedApiUrl).toBe("http://reconciled.example");
          expect(
            `Bearer ${Redacted.value(Option.getOrThrow(cache.cachedAccessToken ?? Option.none()))}`,
          ).toBe(posts[0]?.headers["authorization"]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect(
    "profile emulation: --profile consuming a flag-shaped token fails LoadProfile, never POSTs",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--type",
          "saml",
          "--profile",
          "--metadata-url",
          "https://idp.example.com/m",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoAdd({
            ...defaultFlags,
            metadataUrl: Option.some("https://idp.example.com/m"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("ProfileLoadError");
          expect(dump).toContain(`unknown profile "--metadata-url"`);
        }
        expect(api.requests.length).toBe(0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("profile emulation: repeated --profile resolves last-wins", () =>
    Effect.gen(function* () {
      const first = yield* writeProfileYaml("first.yml", "http://first.example");
      const second = yield* writeProfileYaml("second.yml", "http://second.example");
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--type", "saml", "--profile", first, "--profile", second],
        profileFlag: first,
      });
      return yield* Effect.gen(function* () {
        yield* ssoAdd(defaultFlags);
        const posts = api.requests.filter((r) => r.method === "POST");
        expect(posts.length).toBe(1);
        expect(posts[0]?.url).toBe(
          `http://second.example/v1/projects/${VALID_REF}/config/auth/sso/providers`,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect(
    "profile emulation: dedicated-scope URLs use the reconciled profile's project host",
    () =>
      Effect.gen(function* () {
        const first = yield* writeProfileYaml(
          "first-host.yml",
          "http://first.example",
          "first.test",
        );
        const second = yield* writeProfileYaml(
          "second-host.yml",
          "http://second.example",
          "second.test",
        );
        const { layer, out } = setup({
          cliArgs: ["sso", "add", "--type", "saml", "--profile", first, "--profile", second],
          profileFlag: first,
          body: {
            ...RESPONSE_PROVIDER,
            saml: { ...RESPONSE_PROVIDER.saml, dedicated_scope: true },
          },
        });
        return yield* Effect.gen(function* () {
          yield* ssoAdd(defaultFlags);
          expect(out.stdoutText).toContain(
            `https://${VALID_REF}.second.test/auth/v1/sso/${RESPONSE_PROVIDER.id}/saml/acs`,
          );
          expect(out.stdoutText).not.toContain("supabase.co/auth");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("profile emulation: a removed key in the reconciled profile fails, never POSTs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const first = yield* writeProfileYaml("first-removed.yml", "http://first.example");
      const second = yield* writeProfileYaml("second-removed.yml", "http://second.example");
      yield* fs.writeFileString(
        second,
        `${yield* fs.readFileString(second)}\nstudio_image: studio:latest\n`,
      );
      const { layer, api } = setup({
        cliArgs: ["sso", "add", "--type", "saml", "--profile", first, "--profile", second],
        profileFlag: first,
      });
      return yield* Effect.gen(function* () {
        const error = yield* Effect.flip(ssoAdd(defaultFlags));
        expect(error).toBeInstanceOf(ProfileLoadError);
        if (error instanceof ProfileLoadError) {
          expect(error.message).toBe("failed to parse profile:\nunknown keys: studio_image");
          expect(error.suggestion).toBe(
            `studio_image was removed in v4. Delete it from ${second}. Check the --profile value.`,
          );
        }
        expect(api.requests.length).toBe(0);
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
          cliArgs: ["sso", "add", "--type", "saml", "--profile", first, "--profile", second],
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
            withEmptyConfigEnv(ssoAdd(defaultFlags)).pipe(Effect.provide(nonWslFileSystem)),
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

  it.effect(
    "profile emulation: the LoadProfile failure wins over the workdir, required-type, and mutex checks",
    () => {
      const { layer, api } = setup({
        cliArgs: [
          "sso",
          "add",
          "--profile",
          "--metadata-url",
          "https://idp.example.com/m",
          "--metadata-file",
          "a.xml",
          "--workdir",
          "/nonexistent-sso-add-workdir",
        ],
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          ssoAdd({
            ...defaultFlags,
            metadataUrl: Option.some("https://idp.example.com/m"),
            metadataFile: Option.some("a.xml"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const dump = Cause.pretty(exit.cause);
          expect(dump).toContain("ProfileLoadError");
          expect(
            exit.cause.reasons
              .filter(Cause.isFailReason)
              .some((reason) => Predicate.isTagged(reason.error, "PflagWorkdirError")),
          ).toBe(false);
          expect(
            exit.cause.reasons
              .filter(Cause.isFailReason)
              .some((reason) => Predicate.isTagged(reason.error, "SsoAddRequiredFlagError")),
          ).toBe(false);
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

  it.effect(
    "profile emulation: an agreeing --profile keeps the config layer's resolution (no override)",
    () =>
      Effect.gen(function* () {
        const agreed = yield* writeProfileYaml("agreed.yml", "http://agreed.example");
        const { layer, api } = setup({
          cliArgs: ["sso", "add", "--type", "saml", "--profile", agreed],
          profileFlag: agreed,
        });
        return yield* Effect.gen(function* () {
          yield* ssoAdd(defaultFlags);
          const posts = api.requests.filter((r) => r.method === "POST");
          expect(posts.length).toBe(1);
          expect(posts[0]?.url).toBe(
            `${DEFAULT_API_URL}/v1/projects/${VALID_REF}/config/auth/sso/providers`,
          );
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(Platform.layer)),
  );
});

describeHostedConsent("sso add", {
  api: { response: { status: 201, body: RESPONSE_PROVIDER } },
  invoke: () => ({
    run: ssoAdd({ ...defaultFlags, remote: Option.some({ _tag: "Ref", ref: VALID_REF }) }).pipe(
      Effect.provide(
        Stdio.layerTest({
          args: Effect.succeed(["sso", "add", "--type", "saml", `--remote=${VALID_REF}`]),
        }),
      ),
    ),
  }),
});

describeHostedTargetSelection("sso add", {
  operands: ["--type", "saml"],
  respond: (request) => Effect.succeed(jsonResponse(request, 201, RESPONSE_PROVIDER)),
  run: (flags) => ssoAdd({ ...defaultFlags, ...flags }),
});
