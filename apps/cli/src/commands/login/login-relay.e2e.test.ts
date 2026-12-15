import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Data, Effect, FileSystem, Path } from "effect";
import { createCipheriv, createECDH, randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";

import { makeTempHome, runSupabaseEffect, stripAnsi } from "../../../tests/helpers/cli.ts";

const E2E_TIMEOUT_MS = 60_000;
const TOKEN = "sbp_" + "b".repeat(40);
const CODE = "a3f91c07";
const MISSING_TOKEN = "Cannot use automatic login flow";

class RelayServerError extends Data.TaggedError("RelayServerError")<{
  readonly cause: unknown;
}> {}

function encryptFor(cliPublicKeyHex: string) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const nonce = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    ecdh.computeSecret(Buffer.from(cliPublicKeyHex, "hex")),
    nonce,
  );
  const ciphertext = Buffer.concat([cipher.update(TOKEN, "utf-8"), cipher.final()]);
  return {
    access_token: Buffer.concat([ciphertext, cipher.getAuthTag()]).toString("hex"),
    public_key: ecdh.getPublicKey("hex", "uncompressed"),
    nonce: nonce.toString("hex"),
  };
}

interface SentEvent {
  readonly event: string;
  readonly properties: Record<string, unknown>;
}

const relayEnvironment = (flags: () => Response) =>
  Effect.gen(function* () {
    const state = {
      flagRequests: 0,
      otherPosthogRequests: 0,
      events: [] as SentEvent[],
      cliPublicKey: "",
      codes: [] as string[],
    };
    const takeEvents = () => state.events.splice(0);
    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(incoming) {
              const url = new URL(incoming.url);
              if (url.pathname.startsWith("/flags")) {
                state.flagRequests += 1;
                return flags();
              }
              if (url.pathname.startsWith("/platform/cli/login/")) {
                const code = url.searchParams.get("device_code") ?? "";
                state.codes.push(code);
                if (code !== CODE) return new Response("not found", { status: 404 });
                return Response.json(encryptFor(state.cliPublicKey));
              }
              if (url.pathname === "/v1/profile") return new Response("nope", { status: 404 });
              state.otherPosthogRequests += 1;
              const body = new Uint8Array(await incoming.arrayBuffer());
              const text = new TextDecoder().decode(
                incoming.headers.get("content-encoding") === "gzip" ? gunzipSync(body) : body,
              );
              const payload: { batch?: SentEvent[] } = text.length === 0 ? {} : JSON.parse(text);
              state.events.push(...(payload.batch ?? []));
              return Response.json({ status: 1 });
            },
          }),
        catch: (cause) => new RelayServerError({ cause }),
      }),
      (running) => Effect.promise(() => running.stop(true)),
    );
    const home = yield* makeTempHome;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profilePath = path.join(home.dir, "relay-profile.yaml");
    yield* fs.writeFileString(
      profilePath,
      [
        "name: relay-e2e",
        `api_url: "${server.url.origin}"`,
        'dashboard_url: "https://dashboard.relay-e2e.invalid/dashboard"',
        'project_host: "example.invalid"',
        "",
      ].join("\n"),
    );
    const run = (args: string[], env: Record<string, string | undefined> = {}) =>
      runSupabaseEffect(args, {
        cwd: home.dir,
        home: home.dir,
        env: {
          HOME: home.dir,
          SUPABASE_ACCESS_TOKEN: undefined,
          SUPABASE_PROFILE: profilePath,
          SUPABASE_TELEMETRY_DISABLED: "0",
          DO_NOT_TRACK: "0",
          SUPABASE_TELEMETRY_POSTHOG_KEY: "phc_e2e_relay_test",
          SUPABASE_TELEMETRY_POSTHOG_HOST: server.url.origin,
          // CI runs never read the flag, so the runner's own CI markers must not leak in.
          CI: undefined,
          GITHUB_ACTIONS: undefined,
          GITLAB_CI: undefined,
          CIRCLECI: undefined,
          JENKINS_URL: undefined,
          BUILDKITE: undefined,
          ...env,
        },
      });
    return { state, home, run, takeEvents };
  });

const eventNamed = (events: ReadonlyArray<SentEvent>, name: string) =>
  events.filter(({ event }) => event === name).map(({ properties }) => properties);

const relay = () => Response.json({ featureFlags: { "relay-login-link": "relay" } });
const AGENT = { CLAUDECODE: "1", SUPABASE_EXPERIMENTAL_RELAY_LOGIN: "1" };

describe("relay login", () => {
  it.live(
    "a second process finishes the login with the key the first one saved",
    () =>
      Effect.gen(function* () {
        const { state, home, run, takeEvents } = yield* relayEnvironment(relay);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const first = yield* run(["login", "--output-format", "json"], AGENT);
        expect(first.exitCode, first.stderr).toBe(0);
        const link: { login_url: string; session_id: string; next_command: string } = JSON.parse(
          first.stdout,
        );
        const loginUrl = new URL(link.login_url);
        expect(loginUrl.origin).toBe("https://dashboard.relay-e2e.invalid");
        expect(loginUrl.pathname).toBe("/dashboard/cli/login");
        expect(loginUrl.searchParams.get("session_id")).toBe(link.session_id);
        expect(link.next_command).toMatch(/^supabase login --profile \S+relay-profile\.yaml /);
        expect(link.next_command).toContain(` --session ${link.session_id} --code <code>`);
        expect(state.flagRequests).toBe(1);
        expect(yield* fs.exists(path.join(home.dir, "access-token"))).toBe(false);
        state.cliPublicKey = loginUrl.searchParams.get("public_key") ?? "";
        const atWall = takeEvents();
        expect(eventNamed(atWall, "$feature_flag_called")).toMatchObject([
          {
            $feature_flag: "relay-login-link",
            $feature_flag_response: "relay",
            source: "network",
            entry_point: "login_error",
            relay_login_arm: "relay",
            command: "login",
          },
        ]);
        expect(eventNamed(atWall, "cli_command_executed")).toMatchObject([
          {
            command: "login",
            exit_code: 0,
            relay_login_arm: "relay",
            login_session_id: link.session_id,
          },
        ]);

        const wrongCode = yield* run(
          ["login", "--session", link.session_id, "--code", "a3f91c08", "--output-format", "text"],
          AGENT,
        );
        expect(wrongCode.exitCode).toBe(1);
        const afterWrongCode = takeEvents();
        expect(eventNamed(afterWrongCode, "cli_login_completed")).toEqual([]);
        expect(eventNamed(afterWrongCode, "cli_command_executed")).toMatchObject([
          { command: "login", exit_code: 1, login_session_id: link.session_id },
        ]);
        const saved: { private_key: string } = JSON.parse(
          yield* fs.readFileString(
            path.join(home.dir, "login-sessions", `${link.session_id}.json`),
          ),
        );
        const sent = JSON.stringify([...atWall, ...afterWrongCode]);
        expect(sent).not.toContain("a3f91c08");
        expect(sent).not.toContain(saved.private_key);

        const second = yield* run(
          ["login", "--session", link.session_id, "--code", CODE, "--output-format", "text"],
          AGENT,
        );
        expect(second.exitCode, second.stderr).toBe(0);
        expect(second.stdout).toContain("You are now logged in. Happy coding!");
        expect(state.codes).toEqual(["a3f91c08", CODE]);
        expect(yield* fs.readFileString(path.join(home.dir, "access-token"))).toBe(TOKEN);
        expect(yield* fs.readDirectory(path.join(home.dir, "login-sessions"))).toEqual([]);
        expect(state.flagRequests).toBe(1);
        const afterLogin = takeEvents();
        expect(eventNamed(afterLogin, "$feature_flag_called")).toEqual([]);
        expect(eventNamed(afterLogin, "cli_login_completed")).toMatchObject([
          { login_method: "relay", relay_login_arm: "relay", login_session_id: link.session_id },
        ]);
        expect(eventNamed(afterLogin, "cli_command_executed")).toMatchObject([
          {
            command: "login",
            exit_code: 0,
            relay_login_arm: "relay",
            login_session_id: link.session_id,
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "prints the link as text, and a retry reuses the cached arm",
    () =>
      Effect.gen(function* () {
        const { state, run, takeEvents } = yield* relayEnvironment(relay);
        const first = yield* run(["login", "--output-format", "text"], AGENT);
        expect(first.exitCode, first.stderr).toBe(0);
        expect(stripAnsi(first.stdout)).toMatch(
          /^Give your human this link\. It works for logging in and for creating an account:\n {2}https:\/\/dashboard\.relay-e2e\.invalid\/dashboard\/cli\/login\?session_id=\S+\nThey'll get an 8-character code that expires a few minutes after it's shown\. Then run:\n {2}supabase login --profile \S+ --session \S+ --code <code>\n$/,
        );
        const retry = yield* run(["login", "--output-format", "text"], AGENT);
        expect(retry.exitCode).toBe(0);
        expect(state.flagRequests).toBe(1);
        expect(
          eventNamed(takeEvents(), "$feature_flag_called").map(({ source }) => source),
        ).toEqual(["network", "cache"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "a successful command with telemetry on never asks for a flag",
    () =>
      Effect.gen(function* () {
        const { state, run, takeEvents } = yield* relayEnvironment(relay);
        const status = yield* run(["telemetry", "status"], AGENT);
        expect(status.exitCode, status.stderr).toBe(0);
        const login = yield* run(["login", "--token", TOKEN], AGENT);
        expect(login.exitCode, login.stderr).toBe(0);
        expect(state.otherPosthogRequests).toBeGreaterThan(0);
        expect(state.flagRequests).toBe(0);
        const events = takeEvents();
        expect(eventNamed(events, "$feature_flag_called")).toEqual([]);
        expect(eventNamed(events, "cli_login_completed")).toMatchObject([
          { login_method: "token" },
        ]);
        expect(events.length).toBeGreaterThan(0);
        for (const { properties } of events) {
          expect(properties).not.toHaveProperty("relay_login_arm");
          expect(properties).not.toHaveProperty("login_session_id");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    E2E_TIMEOUT_MS,
  );

  it.live.each([
    {
      name: "the control arm",
      flags: () => Response.json({ featureFlags: { "relay-login-link": "control" } }),
      env: AGENT,
      flagRequests: 1,
    },
    {
      name: "a failed flag request",
      flags: () => new Response("unavailable", { status: 503 }),
      env: AGENT,
      flagRequests: 1,
    },
    { name: "a person's shell", flags: relay, env: {}, flagRequests: 0 },
    {
      name: "an agent without the relay switch",
      flags: relay,
      env: { CLAUDECODE: "1" },
      flagRequests: 0,
    },
    { name: "CI", flags: relay, env: { ...AGENT, CI: "true" }, flagRequests: 0 },
    {
      name: "telemetry off",
      flags: relay,
      env: { ...AGENT, SUPABASE_TELEMETRY_DISABLED: "1" },
      flagRequests: 0,
    },
  ])(
    "keeps today's error in $name",
    ({ flags, env, flagRequests }) =>
      Effect.gen(function* () {
        const { state, home, run } = yield* relayEnvironment(flags);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { exitCode, stdout, stderr } = yield* run(["login", "--output-format", "text"], env);
        expect(exitCode).not.toBe(0);
        expect(`${stdout}${stderr}`).toContain(MISSING_TOKEN);
        expect(`${stdout}${stderr}`).not.toContain("Give your human");
        expect(state.flagRequests).toBe(flagRequests);
        expect(yield* fs.exists(path.join(home.dir, "login-sessions"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "changes step 2 of the sign-up hint only in the relay arm",
    () =>
      Effect.gen(function* () {
        const inRelay = yield* relayEnvironment(relay);
        const hinted = yield* inRelay.run(["projects", "list", "--output-format", "text"], AGENT);
        expect(hinted.exitCode).toBe(1);
        expect(stripAnsi(hinted.stderr)).toContain(
          "2. Run `supabase login` with the same profile as your command",
        );
        expect(stripAnsi(hinted.stderr)).toContain("and give your human the link it prints");
        expect(inRelay.state.flagRequests).toBe(1);
        const atWall = inRelay.takeEvents();
        expect(atWall).toMatchObject([
          {
            event: "$feature_flag_called",
            properties: {
              $feature_flag_response: "relay",
              source: "network",
              entry_point: "hint",
              relay_login_arm: "relay",
            },
          },
          { event: "cli_command_executed", properties: { relay_login_arm: "relay" } },
        ]);

        const inControl = yield* relayEnvironment(() =>
          Response.json({ featureFlags: { "relay-login-link": "control" } }),
        );
        const today = yield* inControl.run(["projects", "list", "--output-format", "text"], AGENT);
        expect(stripAnsi(today.stderr)).toContain("in their own terminal");
        expect(stripAnsi(today.stderr)).not.toContain("give your human the link");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    E2E_TIMEOUT_MS,
  );

  it.live(
    "a not-logged-in error from a command's handler carries the arm and names the command",
    () =>
      Effect.gen(function* () {
        const { state, run, takeEvents } = yield* relayEnvironment(relay);
        const query = ["db", "query", "select 1", "--linked", "--project-ref", "a".repeat(20)];
        const failed = yield* run([...query, "--output-format", "text"], AGENT);
        expect(failed.exitCode).toBe(1);
        expect(stripAnsi(failed.stderr)).toContain("give your human the link it prints");
        expect(state.flagRequests).toBe(1);
        expect(
          takeEvents().map(({ event, properties }) => ({
            event,
            command: properties["command"],
            arm: properties["relay_login_arm"],
            source: properties["source"],
            entryPoint: properties["entry_point"],
          })),
        ).toEqual([
          {
            event: "$feature_flag_called",
            command: "db query",
            arm: "relay",
            source: "network",
            entryPoint: "hint",
          },
          {
            event: "cli_command_executed",
            command: "db query",
            arm: "relay",
            source: undefined,
            entryPoint: undefined,
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    E2E_TIMEOUT_MS,
  );
});
