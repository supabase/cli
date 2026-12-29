import * as Platform from "../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
} from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { TestClock } from "effect/testing";

import {
  mockAnalytics,
  mockBrowser,
  mockOutput,
  mockRuntimeInfo,
  mockStdin,
  mockTty,
} from "../../../tests/helpers/mocks.ts";
import { CommandExecutor, commandExecutorLayer } from "../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../shared/runtime/command-runtime.layer.ts";
import { CliArgs } from "../../shared/cli/cli-args.service.ts";
import { TerminalResponse } from "../../shared/cli/terminal-response.service.ts";
import { normalizeCliError } from "../../shared/output/normalize-error.ts";
import { AgentFlag, ProfileFlag } from "../../command-internal/global-flags.ts";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import { loginApiLayer } from "../../command-internal/login-api.layer.ts";
import { loginCryptoLayer } from "../../command-internal/login-crypto.layer.ts";
import { assertPermissionDrift } from "../../../tests/helpers/permission-drift.ts";
import {
  VALID_TOKEN,
  buildTestRuntime,
  jsonResponse,
  mockCommandPlatformApi,
  mockCommandSettings,
  DEFAULT_API_URL,
  mockCommandCredentialsTracked,
  mockLoginApi,
  mockLoginCrypto,
  mockCommandPlatformApiService,
  mockTelemetryStateTracked,
  useTempWorkdir,
  withEnvVar,
} from "../../../tests/helpers/command-mocks.ts";
import { AiTool } from "../../shared/telemetry/ai-tool.service.ts";
import { EventLoginCompleted } from "../../shared/telemetry/event-catalog.ts";
import {
  RelayLoginArm,
  type RelayLoginArmValue,
} from "../../shared/telemetry/relay-login-arm.service.ts";
import { LoginCrypto } from "./login-crypto.service.ts";
import { LoginVerificationError } from "./login.errors.ts";
import { login } from "./login.handler.ts";
import { loginExecution, type LoginFlags } from "./login.command.ts";

const loggedIn = "You are now logged in. Happy coding!\n";
const claudeHint =
  '<claude-code-hint v="1" type="plugin" value="supabase@claude-plugins-official" />\n';
const openBrowserBanner =
  "Hello from Supabase! Press Enter to open browser and login automatically.\n";
const loginUrl = (name: string, dashboard = "https://supabase.com/dashboard") =>
  `${dashboard}/cli/login?session_id=test-session-id&token_name=${encodeURIComponent(name)}&public_key=04abcd`;

const runLogin = (input: LoginFlags) =>
  CommandExecutor.use((executor) => executor.run(loginExecution, input, Layer.empty)).pipe(
    Effect.provide([commandExecutorLayer, commandRuntimeLayer(["login"])]),
  );

const tempRoot = useTempWorkdir("supabase-login-int-");

const noopHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("unexpected HttpClient.execute in login test")),
);

interface SetupOpts {
  readonly format?: "text" | "json" | "stream-json";
  readonly isTTY?: boolean;
  readonly stdoutIsTty?: boolean;
  readonly accessTokenEnv?: string;
  readonly pipedStdin?: string;
  readonly gotrueId?: string;
  readonly profileFails?: boolean;
  /** Runs the real login API layer against this recorded HTTP mock instead of the service-level mock. */
  readonly httpApi?: Parameters<typeof mockCommandPlatformApi>[0];
  readonly failTimes?: number;
  readonly failure?: LoginVerificationError;
  readonly decryptFails?: boolean;
  readonly keygenFails?: boolean;
  readonly tokenName?: string;
  readonly saveFails?: boolean;
  readonly profileFlag?: string;
  readonly profileEnvValue?: Option.Option<string>;
  readonly homeDir?: string;
  /** Raw argv for explicit `--profile` detection. */
  readonly argv?: ReadonlyArray<string>;
  readonly aiTool?: string;
  readonly relayArm?: RelayLoginArmValue;
  /** `SUPABASE_EXPERIMENTAL_RELAY_LOGIN`; on unless set to false. */
  readonly relaySwitch?: boolean;
  readonly apiUrl?: string;
  readonly dashboardUrl?: string;
}

function flags(overrides: Partial<LoginFlags> = {}): LoginFlags {
  return {
    token: Option.none(),
    name: Option.none(),
    noBrowser: false,
    session: Option.none(),
    code: Option.none(),
    ...overrides,
  };
}

function setupLogin(opts: SetupOpts = {}) {
  const isTTY = opts.isTTY ?? false;
  const out = mockOutput({ format: opts.format ?? "text" });
  const telemetry = mockTelemetryStateTracked();
  const credentials = mockCommandCredentialsTracked({ saveFails: opts.saveFails });
  const crypto = mockLoginCrypto({
    decryptFails: opts.decryptFails,
    keygenFails: opts.keygenFails,
    tokenName: opts.tokenName,
  });
  const loginApi = mockLoginApi({
    failTimes: opts.failTimes,
    failure: opts.failure,
    gotrueId: opts.gotrueId,
    profileFails: opts.profileFails,
  });
  const analytics = mockAnalytics();
  const httpApi = opts.httpApi === undefined ? undefined : mockCommandPlatformApi(opts.httpApi);
  const cliSettings = mockCommandSettings({
    workdir: tempRoot.current,
    profileEnvValue: opts.profileEnvValue,
    ...(opts.apiUrl !== undefined ? { apiUrl: opts.apiUrl } : {}),
    ...(opts.dashboardUrl !== undefined ? { dashboardUrl: opts.dashboardUrl } : {}),
    accessToken:
      opts.accessTokenEnv !== undefined
        ? Option.some(Redacted.make(opts.accessTokenEnv))
        : Option.none(),
  });
  const tty = mockTty({ stdinIsTty: isTTY, stdoutIsTty: opts.stdoutIsTty ?? false });
  const relayArm = { reads: 0, entryPoints: [] as string[], sessions: [] as string[] };
  const layer = Layer.mergeAll(
    buildTestRuntime({
      out,
      api: {
        layer: mockCommandPlatformApiService({ v1: {} }).layer,
        httpClientLayer: noopHttpClient,
      },
      cliSettings,
      analytics,
      telemetry: telemetry.layer,
      tty,
      ...(opts.homeDir !== undefined
        ? { runtimeInfo: mockRuntimeInfo({ homeDir: opts.homeDir }) }
        : {}),
    }),
    credentials.layer,
    crypto.layer,
    httpApi === undefined
      ? loginApi.layer
      : loginApiLayer.pipe(Layer.provide(httpApi.httpClientLayer), Layer.provide(cliSettings)),
    mockStdin(isTTY, opts.pipedStdin),
    mockBrowser,
    Layer.succeed(ProfileFlag, opts.profileFlag ?? "supabase"),
    Layer.succeed(AiTool, { name: Option.fromUndefinedOr(opts.aiTool) }),
    Layer.succeed(RelayLoginArm, {
      read: ({ entryPoint }) =>
        Effect.sync(() => {
          relayArm.reads += 1;
          relayArm.entryPoints.push(entryPoint);
          return opts.relayArm;
        }),
      reportSession: ({ sessionId }) => Effect.sync(() => relayArm.sessions.push(sessionId)),
    }),
    Layer.succeed(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord(
        opts.relaySwitch === false ? {} : { SUPABASE_EXPERIMENTAL_RELAY_LOGIN: "1" },
      ),
    ),
    ...(opts.argv !== undefined ? [Layer.succeed(CliArgs, { args: opts.argv })] : []),
  );
  return { layer, out, credentials, crypto, loginApi, telemetry, analytics, httpApi, relayArm };
}

const OLD_ID = "11111111-1111-4111-8111-111111111111";
const RECENT_ID = "22222222-2222-4222-8222-222222222222";

describe("login integration", () => {
  it.effect("saves the token from --token and reports logged in", () => {
    const { layer, out, credentials, analytics } = setupLogin();
    return Effect.gen(function* () {
      yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
      expect(credentials.savedToken).toBe(VALID_TOKEN);
      expect(out.stdoutText).toBe(loggedIn);
      expect(out.stderrText).toBe("");
      expect(analytics.captured.filter((c) => c.event === EventLoginCompleted)).toEqual([
        { event: EventLoginCompleted, properties: { login_method: "token" } },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("leaves login_method off cli_login_completed while the relay switch is off", () => {
    const { layer, analytics } = setupLogin({ relaySwitch: false });
    return Effect.gen(function* () {
      yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
      expect(analytics.captured.filter((c) => c.event === EventLoginCompleted)).toEqual([
        { event: EventLoginCompleted, properties: {} },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("saves the token from SUPABASE_ACCESS_TOKEN env when no flag is given", () => {
    const { layer, credentials, analytics } = setupLogin({ accessTokenEnv: VALID_TOKEN });
    return Effect.gen(function* () {
      yield* login(flags());
      expect(credentials.savedToken).toBe(VALID_TOKEN);
      expect(analytics.captured[0]?.properties).toEqual({ login_method: "token" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("saves the token piped via stdin in non-TTY", () => {
    const { layer, credentials, analytics } = setupLogin({
      isTTY: false,
      pipedStdin: VALID_TOKEN,
    });
    return Effect.gen(function* () {
      yield* login(flags());
      expect(credentials.savedToken).toBe(VALID_TOKEN);
      expect(analytics.captured[0]?.properties).toEqual({ login_method: "token" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects an invalid --token with 'cannot save provided token:'", () => {
    const { layer } = setupLogin({ saveFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(login(flags({ token: Option.some("not-a-token") })));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("LoginSaveTokenError");
        expect(causeText).toContain("cannot save provided token:");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails in non-TTY with no token", () => {
    const { layer } = setupLogin({ isTTY: false });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(login(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("LoginMissingTokenError");
        expect(causeText).toContain("Cannot use automatic login flow inside non-TTY environments");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("browser flow: generates link, opens browser, decrypts, saves, prints created", () => {
    const { layer, out, credentials, analytics } = setupLogin({ isTTY: true, stdoutIsTty: true });
    return withEnvVar(
      "CLAUDECODE",
      "1",
      Effect.gen(function* () {
        yield* runLogin(flags({ name: Option.some("my-machine") }));
        expect(out.stdoutText).toBe(
          `${openBrowserBanner}Here is your login link in case browser did not open ${loginUrl("my-machine")}\n\n` +
            `Token my-machine created successfully.\n\n${loggedIn}`,
        );
        expect(out.stderrText).toBe(claudeHint);
        expect(out.promptTextCalls.map(({ message }) => message)).toEqual([
          "",
          "Enter your verification code: ",
        ]);
        expect(credentials.savedToken).toBe(VALID_TOKEN);
        expect(analytics.captured.filter((c) => c.event === EventLoginCompleted)).toEqual([
          { event: EventLoginCompleted, properties: { login_method: "browser" } },
        ]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect(
    "browser flow with --no-browser prints the link without the open-browser banner",
    () => {
      const { layer, out } = setupLogin({ isTTY: true });
      return Effect.gen(function* () {
        yield* runLogin(flags({ noBrowser: true }));
        expect(out.stdoutText).toBe(
          `Here is your login link, open it in the browser ${loginUrl("cli_test@host_123")}\n\n` +
            `Token cli_test@host_123 created successfully.\n\n${loggedIn}`,
        );
        expect(out.promptTextCalls.map(({ message }) => message)).toEqual([
          "Enter your verification code: ",
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("browser login links to the profile's dashboard with an encoded token name", () => {
    const dashboard = "https://dashboard.example.test";
    const { layer, out } = setupLogin({ isTTY: true, dashboardUrl: dashboard });
    return Effect.gen(function* () {
      yield* runLogin(flags({ noBrowser: true, name: Option.some("my token@laptop") }));
      expect(out.stdoutText).toContain(
        `${dashboard}/cli/login?session_id=test-session-id&token_name=my+token%40laptop&public_key=04abcd`,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("a restored key pair has the public key of the generated one", () =>
    Effect.gen(function* () {
      const crypto = yield* LoginCrypto;
      const { publicKeyHex, privateKeyHex } = yield* crypto.generateKeyPair;
      const restored = yield* crypto.restoreKeyPair(privateKeyHex);
      expect(restored.getPublicKey("hex", "uncompressed")).toBe(publicKeyHex);
      const error = yield* Effect.flip(crypto.restoreKeyPair("not-hex"));
      expect(error._tag).toBe("LoginCryptoError");
    }).pipe(Effect.provide(loginCryptoLayer)),
  );

  it.effect("the default token name ends in unix seconds from the clock", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_700_000_000_500);
      const crypto = yield* LoginCrypto;
      expect(yield* crypto.defaultTokenName).toMatch(/^cli_(.+@.+_)?1700000000$/);
    }).pipe(Effect.provide(loginCryptoLayer)),
  );

  it.effect("retries verification on poll failure then succeeds", () => {
    const { layer, out, loginApi } = setupLogin({ isTTY: true, failTimes: 2 });
    return Effect.gen(function* () {
      yield* runLogin(flags());
      expect(out.stderrText).toBe(
        "Error status 404: not found\nRetry (1/2): Error status 404: not found\nRetry (2/2): ",
      );
      expect(loginApi.loginCallCount).toBe(3);
      expect(out.stdoutText).toContain("You are now logged in. Happy coding!");
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails after 2 retries are exhausted", () => {
    const { layer, out } = setupLogin({ isTTY: true, failTimes: 3 });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(login(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("LoginFailedError");
      }
      expect(out.stderrText).toContain("Retry (2/2): ");
      expect(out.stderrText).not.toContain("Retry (3/2): ");
    }).pipe(Effect.provide(layer));
  });

  it.effect("decrypt failure surfaces 'cannot decrypt access token'", () => {
    const { layer } = setupLogin({ isTTY: true, decryptFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(login(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const causeText = Cause.pretty(exit.cause);
        expect(causeText).toContain("LoginDecryptError");
        expect(causeText).toContain("cannot decrypt access token");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("telemetry: successful profile fetch stitches the gotrue_id", () => {
    const { layer, telemetry, analytics } = setupLogin({ gotrueId: "gotrue-abc" });
    return Effect.gen(function* () {
      yield* login(flags({ token: Option.some(VALID_TOKEN) }));
      expect(telemetry.stitchedDistinctId).toBe("gotrue-abc");
      expect(telemetry.clearedDistinctId).toBe(false);
      expect(analytics.captured.map((c) => c.event)).toContain(EventLoginCompleted);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "telemetry: profile fetch failure clears distinct_id but login still succeeds + still captures",
    () => {
      const { layer, out, telemetry, analytics } = setupLogin({ profileFails: true });
      return Effect.gen(function* () {
        yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
        expect(telemetry.clearedDistinctId).toBe(true);
        expect(telemetry.stitchedDistinctId).toBeUndefined();
        expect(analytics.captured.filter((c) => c.event === EventLoginCompleted)).toEqual([
          { event: EventLoginCompleted, properties: { login_method: "token" } },
        ]);
        expect(out.stdoutText).toContain("You are now logged in. Happy coding!");
      }).pipe(Effect.provide(layer));
    },
  );

  describe("profile lookup over the real login API", () => {
    const PROFILE = { gotrue_id: "gotrue-abc", primary_email: "a@b.co", username: "ab" };
    const SESSION = {
      access_token: "656e6372797074656420746f6b656e",
      public_key: "04abcd",
      nonce: "0102030405060708090a0b0c",
    };

    it.effect("looks up the profile once with the new token after a --token login", () => {
      const { layer, out, credentials, telemetry, httpApi } = setupLogin({
        httpApi: { response: { status: 200, body: PROFILE } },
      });
      return Effect.gen(function* () {
        yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
        const requests = httpApi?.requests ?? [];

        expect(credentials.savedToken).toBe(VALID_TOKEN);
        expect(out.stdoutText).toContain("You are now logged in. Happy coding!");
        expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          "GET https://api.supabase.com/v1/profile",
        ]);
        expect(requests[0]?.headers["authorization"]).toBe(`Bearer ${VALID_TOKEN}`);
        expect(telemetry.stitchedDistinctId).toBe("gotrue-abc");
        assertPermissionDrift({ command: "login", activeFlags: { token: true }, requests });
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "still logs in and clears the distinct id when the profile lookup is forbidden",
      () => {
        const { layer, out, credentials, telemetry, analytics, httpApi } = setupLogin({
          httpApi: { response: { status: 403, body: { message: "Forbidden" } } },
        });
        return Effect.gen(function* () {
          yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
          const requests = httpApi?.requests ?? [];

          expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
            "GET https://api.supabase.com/v1/profile",
          ]);
          expect(credentials.savedToken).toBe(VALID_TOKEN);
          expect(out.stdoutText).toContain("You are now logged in. Happy coding!");
          expect(telemetry.clearedDistinctId).toBe(true);
          expect(telemetry.stitchedDistinctId).toBeUndefined();
          expect(analytics.captured.map((c) => c.event)).toContain(EventLoginCompleted);
          assertPermissionDrift({ command: "login", activeFlags: { token: true }, requests });
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("polls the login session, then looks up the profile in the browser flow", () => {
      const { layer, credentials, httpApi } = setupLogin({
        isTTY: true,
        httpApi: {
          handler: (request) =>
            Effect.succeed(
              request.url.includes("/platform/cli/login/")
                ? jsonResponse(request, 200, SESSION)
                : jsonResponse(request, 200, PROFILE),
            ),
        },
      });
      return Effect.gen(function* () {
        yield* login(flags());
        const requests = httpApi?.requests ?? [];

        expect(credentials.savedToken).toBe(VALID_TOKEN);
        expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
          "GET https://api.supabase.com/platform/cli/login/test-session-id?device_code=123456",
          "GET https://api.supabase.com/v1/profile",
        ]);
        expect(requests[1]?.headers["authorization"]).toBe(`Bearer ${VALID_TOKEN}`);
        assertPermissionDrift({ command: "login", requests });
      }).pipe(Effect.provide(layer));
    });
  });

  it.effect("flushes telemetry once on token save failure without lookup or success", () => {
    const { layer, out, telemetry, loginApi, analytics } = setupLogin({
      saveFails: true,
      format: "json",
    });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(runLogin(flags({ token: Option.some(VALID_TOKEN) })));
      expect(error._tag).toBe("LoginSaveTokenError");
      expect(out.failures).toEqual([normalizeCliError(error)]);
      expect(out.rawChunks).toEqual([]);
      expect(loginApi.gotrueCallCount).toBe(0);
      expect(analytics.captured.filter((c) => c.event === EventLoginCompleted)).toHaveLength(0);
      expect(telemetry.flushCount).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("saves production without announcing it", () => {
    const { layer, out } = setupLogin({ profileEnvValue: Option.some("SUPABASE") });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
      expect(yield* fs.readFileString(path.join(tempRoot.current, ".supabase", "profile"))).toBe(
        "SUPABASE",
      );
      expect(out.messages).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("saves a relative profile file path as an absolute path", () => {
    const { layer, out } = setupLogin({ profileFlag: "profiles/dev.yaml" });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { cwd } = yield* RuntimeInfo;
      const saved = `${cwd}${path.sep}profiles/dev.yaml`;
      yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
      expect(yield* fs.readFileString(path.join(tempRoot.current, ".supabase", "profile"))).toBe(
        saved,
      );
      expect(out.messages).toEqual([
        {
          type: "info",
          message: `Saved profile ${JSON.stringify(saved)} as the default for future commands.`,
        },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "keeps `..` in a saved relative path so a symlinked folder resolves the same way",
    () => {
      const { layer } = setupLogin({ profileFlag: "link/../dev.yaml" });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { cwd } = yield* RuntimeInfo;
        yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
        expect(yield* fs.readFileString(path.join(tempRoot.current, ".supabase", "profile"))).toBe(
          `${cwd}${path.sep}link/../dev.yaml`,
        );
      }).pipe(Effect.provide(layer));
    },
  );

  for (const format of ["json", "stream-json", "text"] as const) {
    for (const browser of [false, true]) {
      if (browser && format !== "text") continue;
      const flow = browser ? "browser" : "token";
      const input = browser ? flags() : flags({ token: Option.some(VALID_TOKEN) });
      const browserLink = `${openBrowserBanner}Here is your login link in case browser did not open ${loginUrl("my-machine")}\n\n`;

      it.effect(`${format} ${flow}: emits final success only after persisting the profile`, () => {
        const { layer, out, credentials, loginApi, telemetry, analytics } = setupLogin({
          format,
          isTTY: browser,
          stdoutIsTty: true,
          tokenName: "my-machine",
          profileFlag: "supabase-staging",
        });
        return withEnvVar(
          "CLAUDECODE",
          "1",
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* runLogin(input);
            expect(
              yield* fs.readFileString(path.join(tempRoot.current, ".supabase", "profile")),
            ).toBe("supabase-staging");
            expect(credentials.savedToken).toBe(VALID_TOKEN);
            expect(loginApi.gotrueCallCount).toBe(1);
            expect(telemetry.stitchedDistinctId).toBe("gotrue-user-123");
            expect(analytics.captured.filter((c) => c.event === EventLoginCompleted)).toHaveLength(
              1,
            );
            expect(telemetry.flushCount).toBe(1);
            expect(out.messages).toEqual(
              format === "text"
                ? [
                    {
                      type: "info",
                      message:
                        'Saved profile "supabase-staging" as the default for future commands.',
                    },
                  ]
                : [],
            );

            const payload = browser
              ? '{"token_name":"my-machine","message":"You are now logged in."}'
              : '{"message":"You are now logged in."}';
            if (format === "text") {
              expect(out.stdoutText).toBe(
                browser
                  ? `${browserLink}Token my-machine created successfully.\n\n${loggedIn}`
                  : loggedIn,
              );
              expect(out.stderrText).toBe(claudeHint);
            } else if (format === "json") {
              expect(out.stdoutText).toBe(`${payload}\n`);
              expect(out.stderrText).toBe("");
            } else {
              expect(out.events).toHaveLength(1);
              const event = out.events[0];
              expect(event?.type).toBe("result");
              if (event?.type === "result") expect(JSON.stringify(event.data)).toBe(payload);
              expect(out.rawChunks).toEqual([]);
            }
          }).pipe(Effect.provide(layer)),
        );
      });

      it.effect(
        `${format} ${flow}: reports only profile save failure and retains the saved credential`,
        () => {
          const { layer, out, credentials, loginApi, telemetry, analytics } = setupLogin({
            format,
            isTTY: browser,
            stdoutIsTty: true,
            tokenName: "my-machine",
            profileFlag: "supabase-staging",
          });
          const reported: unknown[] = [];
          return withEnvVar(
            "CLAUDECODE",
            "1",
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const profilePath = path.join(tempRoot.current, ".supabase", "profile");
              yield* fs.makeDirectory(profilePath, { recursive: true });
              const error = yield* Effect.flip(runLogin(input));
              expect(error._tag).toBe("ProfileSaveError");
              expect(out.failures).toEqual(format === "text" ? [] : [normalizeCliError(error)]);
              expect(reported).toEqual(format === "text" ? [error] : []);
              expect(out.stdoutText).toBe(format === "text" && browser ? browserLink : "");
              expect(out.stderrText).toBe("");
              expect(out.events).toEqual([]);
              expect(out.messages.map((m) => m.type)).toEqual(format === "text" ? [] : ["fail"]);
              expect((yield* fs.stat(profilePath)).type).toBe("Directory");
              expect(credentials.savedToken).toBe(VALID_TOKEN);
              expect(loginApi.gotrueCallCount).toBe(1);
              expect(telemetry.stitchedDistinctId).toBe("gotrue-user-123");
              expect(
                analytics.captured.filter((c) => c.event === EventLoginCompleted),
              ).toHaveLength(1);
              expect(telemetry.flushCount).toBe(1);
            }).pipe(
              Effect.provideService(TerminalResponse, {
                markAttempt: Effect.void,
                markWriterDefect: Effect.void,
                reportFailure: (cause) =>
                  Effect.sync(() =>
                    reported.push(Option.getOrUndefined(Cause.findErrorOption(cause))),
                  ).pipe(Effect.asVoid),
              }),
              Effect.provide(layer),
            ),
          );
        },
      );
    }
  }

  it.effect("browser flow: keygen failure exits with LoginCryptoError", () => {
    const { layer } = setupLogin({ isTTY: true, keygenFails: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(login(flags()));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.pretty(exit.cause)).toContain("LoginCryptoError");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("suppresses the Claude Code hint when stdout is not a TTY", () => {
    const { layer, out } = setupLogin();
    return withEnvVar(
      "CLAUDECODE",
      "1",
      Effect.gen(function* () {
        yield* runLogin(flags({ token: Option.some(VALID_TOKEN) }));
        expect(out.stdoutText).toBe(loggedIn);
        expect(out.stderrText).toBe("");
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("persists ~/.supabase/profile on success when --profile is set", () => {
    const { layer } = setupLogin({
      profileFlag: "supabase-staging",
      homeDir: tempRoot.current,
    });
    // An ambient SUPABASE_HOME would win over the mocked homeDir and write the real
    // profile file, so the persistence tests unset it for their duration.
    return withEnvVar(
      "SUPABASE_HOME",
      undefined,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* login(flags({ token: Option.some(VALID_TOKEN) }));
        const profilePath = path.join(tempRoot.current, ".supabase", "profile");
        const exists = yield* fs.exists(profilePath);
        expect(exists).toBe(true);
        const persisted = yield* fs.readFileString(profilePath);
        expect(persisted).toBe("supabase-staging");
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("persists SUPABASE_PROFILE verbatim when neither --profile nor argv names one", () => {
    const { layer } = setupLogin({
      argv: ["login", "--token", VALID_TOKEN],
      homeDir: tempRoot.current,
      profileEnvValue: Option.some("supabase-staging"),
    });
    return withEnvVar(
      "SUPABASE_HOME",
      undefined,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* login(flags({ token: Option.some(VALID_TOKEN) }));
        const persisted = yield* fs.readFileString(
          path.join(tempRoot.current, ".supabase", "profile"),
        );
        expect(persisted).toBe("supabase-staging");
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("explicit --profile supabase persists 'supabase', shadowing SUPABASE_PROFILE", () => {
    const { layer } = setupLogin({
      argv: ["login", "--profile", "supabase", "--token", VALID_TOKEN],
      homeDir: tempRoot.current,
      profileEnvValue: Option.some("rogue-profile"),
    });
    return withEnvVar(
      "SUPABASE_HOME",
      undefined,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* login(flags({ token: Option.some(VALID_TOKEN) }));
        const profilePath = path.join(tempRoot.current, ".supabase", "profile");
        const persisted = yield* fs.readFileString(profilePath);
        expect(persisted).toBe("supabase");
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("persists the raw YAML path selected by SUPABASE_PROFILE", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const profilePath = path.join(tempRoot.current, "profile.yaml");
      const { layer } = setupLogin({
        homeDir: tempRoot.current,
        profileEnvValue: Option.some(profilePath),
      });
      yield* login(flags({ token: Option.some(VALID_TOKEN) })).pipe(Effect.provide(layer));
      expect(yield* fs.readFileString(path.join(tempRoot.current, ".supabase", "profile"))).toBe(
        profilePath,
      );
    }).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("explicit --profile supabase heals a stale persisted profile file", () => {
    const { layer } = setupLogin({
      argv: ["login", "--profile=supabase"],
      homeDir: tempRoot.current,
    });
    return withEnvVar(
      "SUPABASE_HOME",
      undefined,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profilePath = path.join(tempRoot.current, ".supabase", "profile");
        yield* fs.makeDirectory(path.join(tempRoot.current, ".supabase"), { recursive: true });
        yield* fs.writeFileString(profilePath, "resms");

        yield* login(flags({ token: Option.some(VALID_TOKEN) }));
        const healed = yield* fs.readFileString(profilePath);
        expect(healed).toBe("supabase");
      }).pipe(Effect.provide(layer)),
    );
  });

  for (const format of ["json", "stream-json"] as const) {
    it.effect(`${format}: fails in a TTY with no token before any prompt`, () => {
      const { layer, out } = setupLogin({ format, isTTY: true });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(login(flags()));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const causeText = Cause.pretty(exit.cause);
          expect(causeText).toContain("LoginMissingTokenError");
          expect(causeText).toContain("Cannot use automatic login flow with machine-readable");
        }
        expect(out.promptTextCalls).toEqual([]);
      }).pipe(Effect.provide(layer));
    });
  }

  it.effect("hands the login to the human before the error when an agent has no token", () => {
    const { layer, out } = setupLogin({ format: "stream-json" });
    return Effect.gen(function* () {
      yield* Effect.exit(runLogin(flags()));
      expect(out.messages.map((message) => message.type)).toEqual(["info", "fail"]);
      expect(out.messages[0]?.message).toContain(
        "  1. Ask them to run `supabase login` in their own terminal",
      );
      expect(out.failures[0]?.code).toBe("LoginMissingTokenError");
    }).pipe(Effect.provide([layer, Layer.succeed(AgentFlag, "yes")]));
  });

  describe("relay arm", () => {
    const relayUrl = loginUrl("cli_test@host_123");
    const nextCommand = "supabase login --session test-session-id --code <code>";
    const missingToken = "Cannot use automatic login flow inside non-TTY environments";

    it.effect("prints the login link in place of the no-terminal error", () => {
      const { layer, out, credentials } = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      return Effect.gen(function* () {
        yield* runLogin(flags());
        expect(out.stdoutText).toBe(
          "Give your human this link. It works for logging in and for creating an account:\n" +
            `  ${relayUrl}\n` +
            "They'll get an 8-character code that expires a few minutes after it's shown. " +
            "Then run:\n" +
            `  ${nextCommand}\n`,
        );
        expect(out.stderrText).toBe("");
        expect(credentials.savedToken).toBeUndefined();
      }).pipe(Effect.provide(layer));
    });

    it.effect("returns the login link as the JSON result", () => {
      const { layer, out } = setupLogin({
        format: "json",
        aiTool: "claude-code",
        relayArm: "relay",
      });
      return Effect.gen(function* () {
        yield* runLogin(flags());
        expect(out.failures).toEqual([]);
        expect(out.stderrText).toBe("");
        expect(JSON.parse(out.stdoutText)).toEqual({
          message: expect.stringContaining("Give your human the link in login_url"),
          login_url: relayUrl,
          session_id: "test-session-id",
          next_command: nextCommand,
        });
      }).pipe(Effect.provide(layer));
    });

    it.effect("names the profile in the command that finishes the login", () => {
      const { layer, out } = setupLogin({
        aiTool: "claude-code",
        relayArm: "relay",
        argv: ["login", "--profile", "supabase-staging"],
      });
      return Effect.gen(function* () {
        yield* runLogin(flags());
        expect(out.stdoutText).toContain(
          "supabase login --profile supabase-staging --session test-session-id --code <code>",
        );
      }).pipe(Effect.provide(layer));
    });

    for (const format of ["text", "json"] as const) {
      it.effect(`keeps today's error in the control arm (${format})`, () => {
        const { layer, out } = setupLogin({ format, aiTool: "claude-code", relayArm: "control" });
        return Effect.gen(function* () {
          const error = yield* Effect.flip(login(flags()));
          expect(error._tag).toBe("LoginMissingTokenError");
          expect(error.message).toContain(missingToken);
          expect(out.rawChunks).toEqual([]);
        }).pipe(Effect.provide(layer));
      });
    }

    it.effect("keeps today's error when the flag read gives no arm", () => {
      const { layer, relayArm } = setupLogin({ aiTool: "claude-code" });
      return Effect.gen(function* () {
        const error = yield* Effect.flip(login(flags()));
        expect(error._tag).toBe("LoginMissingTokenError");
        expect(relayArm.entryPoints).toEqual(["login_error"]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("does not read the flag for a person, or when a token is supplied", () => {
      const person = setupLogin({ relayArm: "relay" });
      const withToken = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      return Effect.gen(function* () {
        const error = yield* Effect.flip(login(flags()).pipe(Effect.provide(person.layer)));
        expect(error._tag).toBe("LoginMissingTokenError");
        expect(person.relayArm.reads).toBe(0);

        yield* login(flags({ token: Option.some(VALID_TOKEN) })).pipe(
          Effect.provide(withToken.layer),
        );
        expect(withToken.relayArm.reads).toBe(0);
      });
    });

    it.effect("--session --code finishes the login a relay link started", () => {
      const started = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      const finished = setupLogin({ aiTool: "claude-code", gotrueId: "gotrue-user-123" });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sessionPath = path.join(
          tempRoot.current,
          ".supabase",
          "login-sessions",
          "test-session-id.json",
        );
        yield* runLogin(flags()).pipe(Effect.provide(started.layer));
        expect((yield* fs.stat(sessionPath)).mode & 0o777).toBe(0o600);
        expect(started.relayArm.sessions).toEqual(["test-session-id"]);

        yield* runLogin(
          flags({ session: Option.some("test-session-id"), code: Option.some(" a3f91c07 ") }),
        ).pipe(Effect.provide(finished.layer));
        expect(finished.credentials.savedToken).toBe(VALID_TOKEN);
        expect(finished.out.stdoutText).toBe(
          `Token cli_test@host_123 created successfully.\n\n${loggedIn}`,
        );
        expect(finished.out.promptTextCalls).toEqual([]);
        expect(finished.relayArm.reads).toBe(0);
        expect(finished.relayArm.sessions).toEqual(["test-session-id"]);
        expect(finished.analytics.captured.filter((c) => c.event === EventLoginCompleted)).toEqual([
          { event: EventLoginCompleted, properties: { login_method: "relay" } },
        ]);
        expect(yield* fs.exists(sessionPath)).toBe(false);
      }).pipe(Effect.provide(Platform.layer));
    });

    it.effect("keeps today's error when the session key cannot be saved", () => {
      const { layer } = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = path.join(tempRoot.current, ".supabase");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.writeFileString(path.join(home, "login-sessions"), "");
        const error = yield* Effect.flip(login(flags()).pipe(Effect.provide(layer)));
        expect(error._tag).toBe("LoginMissingTokenError");
        expect(error.message).toContain(missingToken);
        expect(error.message).toContain(
          "Could not create a login link: cannot start login session",
        );
      }).pipe(Effect.provide(Platform.layer));
    });

    it.effect("keeps today's error when the key pair cannot be generated", () => {
      const { layer } = setupLogin({ aiTool: "claude-code", relayArm: "relay", keygenFails: true });
      return Effect.gen(function* () {
        const error = yield* Effect.flip(login(flags()).pipe(Effect.provide(layer)));
        expect(error._tag).toBe("LoginMissingTokenError");
        expect(error.message).toContain("Could not create a login link");
      });
    });

    it.effect("the link uses the profile's dashboard URL", () => {
      const dashboard = "https://dashboard.example.test";
      const { layer, out } = setupLogin({
        aiTool: "claude-code",
        relayArm: "relay",
        format: "json",
        dashboardUrl: dashboard,
      });
      return Effect.gen(function* () {
        const result = yield* login(flags());
        expect(result.output).toMatchObject({
          login_url: loginUrl("cli_test@host_123", dashboard),
        });
        expect(out.promptTextCalls).toEqual([]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("tightens an existing sessions directory to 0700", () => {
      const { layer } = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = path.join(tempRoot.current, ".supabase", "login-sessions");
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o755 });
        yield* fs.chmod(dir, 0o755);
        yield* runLogin(flags()).pipe(Effect.provide(layer));
        expect((yield* fs.stat(dir)).mode & 0o777).toBe(0o700);
      }).pipe(Effect.provide(Platform.layer));
    });

    it.effect("a new link removes session files older than an hour", () => {
      const { layer } = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = path.join(tempRoot.current, ".supabase", "login-sessions");
        const now = Date.now();
        yield* TestClock.setTime(now);
        yield* fs.makeDirectory(dir, { recursive: true });
        for (const [name, ageMillis] of [
          [`${OLD_ID}.json`, 61 * 60 * 1000],
          [`${OLD_ID}.json.tmp.${RECENT_ID}`, 61 * 60 * 1000],
          [`${RECENT_ID}.json`, 59 * 60 * 1000],
          ["old.json", 61 * 60 * 1000],
        ] as const) {
          yield* fs.writeFileString(path.join(dir, name), "{}");
          const modified = new Date(now - ageMillis);
          yield* fs.utimes(path.join(dir, name), modified, modified);
        }
        yield* runLogin(flags()).pipe(Effect.provide(layer));
        expect((yield* fs.readDirectory(dir)).toSorted()).toEqual([
          `${RECENT_ID}.json`,
          "old.json",
          "test-session-id.json",
        ]);
      }).pipe(Effect.provide(Platform.layer));
    });

    it.effect("refuses a sessions directory that is a symlink, and leaves its target alone", () => {
      const { layer } = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = path.join(tempRoot.current, ".supabase");
        const target = path.join(tempRoot.current, "elsewhere");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(target, { mode: 0o755 });
        yield* fs.chmod(target, 0o755);
        yield* fs.writeFileString(path.join(target, `${OLD_ID}.json`), "{}");
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
        yield* fs.utimes(path.join(target, `${OLD_ID}.json`), old, old);
        yield* fs.symlink(target, path.join(home, "login-sessions"));
        const error = yield* Effect.flip(login(flags()).pipe(Effect.provide(layer)));
        expect(error._tag).toBe("LoginMissingTokenError");
        expect(error.message).toContain("is a symlink");
        expect(yield* fs.readDirectory(target)).toEqual([`${OLD_ID}.json`]);
        expect((yield* fs.stat(target)).mode & 0o777).toBe(0o755);
      }).pipe(Effect.provide(Platform.layer));
    });

    it.effect("a saved key works for an hour and no longer", () => {
      const started = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      const late = setupLogin({ aiTool: "claude-code" });
      const inTime = setupLogin({ aiTool: "claude-code" });
      const finish = flags({
        session: Option.some("test-session-id"),
        code: Option.some("a3f91c07"),
      });
      return Effect.gen(function* () {
        yield* runLogin(flags()).pipe(Effect.provide(started.layer));
        yield* TestClock.adjust("61 minutes");
        const error = yield* Effect.flip(login(finish).pipe(Effect.provide(late.layer)));
        expect(error._tag).toBe("LoginRelaySessionError");
        expect(late.loginApi.loginCallCount).toBe(0);

        yield* TestClock.adjust("-2 minutes");
        yield* login(finish).pipe(Effect.provide(inTime.layer));
        expect(inTime.credentials.savedToken).toBe(VALID_TOKEN);
      }).pipe(Effect.provide(Platform.layer));
    });

    it.effect("a key dated in the future is rejected", () => {
      const started = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      const finished = setupLogin({ aiTool: "claude-code" });
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.now());
        yield* runLogin(flags()).pipe(Effect.provide(started.layer));
        yield* TestClock.adjust("-1 minute");
        const error = yield* Effect.flip(
          login(
            flags({ session: Option.some("test-session-id"), code: Option.some("a3f91c07") }),
          ).pipe(Effect.provide(finished.layer)),
        );
        expect(error._tag).toBe("LoginRelaySessionError");
        expect(finished.loginApi.loginCallCount).toBe(0);
      });
    });

    it.effect("finishing against another API URL is rejected before the code is sent", () => {
      const started = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      const finished = setupLogin({ aiTool: "claude-code", apiUrl: "https://api.example.test" });
      return Effect.gen(function* () {
        yield* runLogin(flags()).pipe(Effect.provide(started.layer));
        const error = yield* Effect.flip(
          login(
            flags({ session: Option.some("test-session-id"), code: Option.some("a3f91c07") }),
          ).pipe(Effect.provide(finished.layer)),
        );
        expect(error._tag).toBe("LoginRelaySessionError");
        expect(error.message).toContain("https://api.example.test");
        expect(finished.loginApi.loginCallCount).toBe(0);
      });
    });

    it.effect("warns when the finished session file cannot be deleted", () => {
      const started = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      const finished = setupLogin({ aiTool: "claude-code" });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = path.join(tempRoot.current, ".supabase", "login-sessions");
        yield* runLogin(flags()).pipe(Effect.provide(started.layer));
        yield* fs.chmod(dir, 0o500);
        yield* login(
          flags({ session: Option.some("test-session-id"), code: Option.some("a3f91c07") }),
        ).pipe(
          Effect.provide(finished.layer),
          Effect.ensuring(fs.chmod(dir, 0o700).pipe(Effect.orDie)),
        );
        expect(finished.credentials.savedToken).toBe(VALID_TOKEN);
        expect(finished.out.messages).toContainEqual({
          type: "warn",
          message: expect.stringContaining("could not delete"),
        });
      }).pipe(Effect.provide(Platform.layer));
    });

    it.effect("--session cannot name a key file outside the sessions directory", () => {
      const { layer, loginApi, relayArm } = setupLogin({ aiTool: "claude-code" });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = path.join(tempRoot.current, ".supabase");
        yield* fs.makeDirectory(path.join(home, "login-sessions"), { recursive: true });
        const record = JSON.stringify({
          private_key: "0badc0de",
          token_name: "t",
          api_url: DEFAULT_API_URL,
          created_at: 0,
        });
        yield* fs.writeFileString(path.join(home, "escape.json"), record);
        const error = yield* Effect.flip(
          login(flags({ session: Option.some("../escape"), code: Option.some("a3f91c07") })).pipe(
            Effect.provide(layer),
          ),
        );
        expect(error._tag).toBe("LoginRelaySessionError");
        expect(loginApi.loginCallCount).toBe(0);
        expect(relayArm.sessions).toEqual([]);
        expect(yield* fs.readFileString(path.join(home, "escape.json"))).toBe(record);

        // The same record inside the directory is accepted, so the rejection above is the path.
        yield* fs.writeFileString(path.join(home, "login-sessions", "escape.json"), record);
        yield* login(flags({ session: Option.some("escape"), code: Option.some("a3f91c07") })).pipe(
          Effect.provide(layer),
        );
        expect(loginApi.loginCallCount).toBe(1);
      }).pipe(Effect.provide(Platform.layer));
    });

    it.effect("--session with no saved key says to start over, without prompting", () => {
      const { layer, out, loginApi, relayArm } = setupLogin({ aiTool: "claude-code" });
      return Effect.gen(function* () {
        for (const session of ["unknown-session", "../access-token"]) {
          const error = yield* Effect.flip(
            login(flags({ session: Option.some(session), code: Option.some("a3f91c07") })),
          );
          expect(error._tag).toBe("LoginRelaySessionError");
          expect(error.message).toContain("Run `supabase login` again for a new link.");
        }
        expect(loginApi.loginCallCount).toBe(0);
        expect(out.promptTextCalls).toEqual([]);
        expect(relayArm.sessions).toEqual([]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("a rejected code can be corrected on the same session, without prompting", () => {
      const started = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      const finished = setupLogin({ aiTool: "claude-code", failTimes: 1 });
      const finish = (code: string) =>
        login(flags({ session: Option.some("test-session-id"), code: Option.some(code) })).pipe(
          Effect.provide(finished.layer),
        );
      return Effect.gen(function* () {
        yield* runLogin(flags()).pipe(Effect.provide(started.layer));
        const error = yield* Effect.flip(finish("a3f91c08"));
        expect(error._tag).toBe("LoginFailedError");
        expect(error.message).toBe(
          "Error status 404: not found\nCheck the code and run the same command again. " +
            "A code expires a few minutes after it's shown, so if it keeps failing, run " +
            "`supabase login` for a new link.",
        );
        expect(finished.out.promptTextCalls).toEqual([]);
        expect(finished.credentials.savedToken).toBeUndefined();
        expect(finished.relayArm.sessions).toEqual(["test-session-id"]);

        yield* finish("a3f91c07");
        expect(finished.credentials.savedToken).toBe(VALID_TOKEN);
      });
    });

    it.effect.each([
      new LoginVerificationError({ message: "request timed out", network: true }),
      new LoginVerificationError({ message: "bad body", decode: true }),
      new LoginVerificationError({ message: "Error status 503: ", statusCode: 503 }),
    ])("a failed request says to run the same command again ($message)", (failure) => {
      const started = setupLogin({ aiTool: "claude-code", relayArm: "relay" });
      const finished = setupLogin({ aiTool: "claude-code", failTimes: 1, failure });
      return Effect.gen(function* () {
        yield* runLogin(flags()).pipe(Effect.provide(started.layer));
        const error = yield* Effect.flip(
          login(
            flags({ session: Option.some("test-session-id"), code: Option.some("a3f91c07") }),
          ).pipe(Effect.provide(finished.layer)),
        );
        expect(error.message).toBe(`${failure.message}\nRun the same command again.`);
      });
    });

    it.effect("--session without --code is rejected", () => {
      const { layer } = setupLogin();
      return Effect.gen(function* () {
        const error = yield* Effect.flip(login(flags({ session: Option.some("abc") })));
        expect(error._tag).toBe("LoginRelaySessionError");
        expect(error.message).toBe("--session and --code must be used together.");
      }).pipe(Effect.provide(layer));
    });

    it.effect.each([{ token: Option.some(VALID_TOKEN) }, { name: Option.some("my-token") }])(
      "--session --code rejects --token and --name (%#)",
      (extra) => {
        const { layer, loginApi } = setupLogin();
        return Effect.gen(function* () {
          const error = yield* Effect.flip(
            login(flags({ session: Option.some("abc"), code: Option.some("a3f91c07"), ...extra })),
          );
          expect(error._tag).toBe("LoginRelaySessionError");
          expect(error.message).toContain("cannot be used with --session and --code");
          expect(loginApi.loginCallCount).toBe(0);
        }).pipe(Effect.provide(layer));
      },
    );
  });
});
