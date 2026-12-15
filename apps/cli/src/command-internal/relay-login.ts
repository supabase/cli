import { Clock, Effect, FileSystem, Option, Path, Schema } from "effect";
import { SecureRandom } from "effect/crypto";

import { CommandCredentials } from "../auth/command-credentials.service.ts";
import { LoginApi } from "../commands/login/login-api.service.ts";
import { LoginCrypto } from "../commands/login/login-crypto.service.ts";
import { LoginFailedError, LoginRelaySessionError } from "../commands/login/login.errors.ts";
import { CommandSettings } from "../config/command-settings.service.ts";
import { Output } from "../shared/output/output.service.ts";
import { reportRelayLoginSession } from "../shared/telemetry/relay-login-arm.service.ts";
import { cliLoginUrl, postLoginTelemetry } from "./ensure-login.ts";

const SESSIONS_DIR = "login-sessions";
const SESSION_TTL_MILLIS = 60 * 60 * 1000;
export const RELAY_LINK_MESSAGE =
  "Give your human the link in login_url. It works for logging in and for creating an account. " +
  "They'll get an 8-character code that expires a few minutes after it's shown. " +
  "Then run next_command with that code.";
const NEW_LINK = "Run `supabase login` again for a new link.";
const RUN_AGAIN = "Run the same command again.";
const CHECK_CODE =
  "Check the code and run the same command again. A code expires a few minutes after it's " +
  "shown, so if it keeps failing, run `supabase login` for a new link.";

// The session ID names a file, so it must not carry path separators.
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SESSION_FILE_PATTERN = new RegExp(`^${UUID}\\.json(\\.tmp\\.${UUID})?$`);

const SessionSchema = Schema.fromJsonString(
  Schema.Struct({
    private_key: Schema.String,
    token_name: Schema.String,
    api_url: Schema.String,
    created_at: Schema.Finite,
  }),
);

const sessionsDir = Effect.gen(function* () {
  const path = yield* Path.Path;
  const settings = yield* CommandSettings;
  return path.join(settings.supabaseHome, SESSIONS_DIR);
});

export const startRelayLogin = Effect.fn("Login.relayStart")(function* (options: {
  readonly tokenName: Option.Option<string>;
}) {
  const crypto = yield* LoginCrypto;
  const settings = yield* CommandSettings;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* sessionsDir;
  const now = yield* Clock.currentTimeMillis;

  return yield* Effect.gen(function* () {
    const { publicKeyHex, privateKeyHex } = yield* crypto.generateKeyPair;
    const sessionId = yield* crypto.generateSessionId;
    const tokenName = Option.isSome(options.tokenName)
      ? options.tokenName.value
      : yield* crypto.defaultTokenName;

    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    const isSymlink = yield* fs.readLink(dir).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isSymlink) {
      return yield* new LoginRelaySessionError({ message: `${dir} is a symlink` });
    }
    // `mode` applies only when the directory is created, so tighten one that already exists.
    yield* fs.chmod(dir, 0o700);
    for (const entry of yield* fs.readDirectory(dir)) {
      if (!SESSION_FILE_PATTERN.test(entry)) continue;
      const stale = yield* fs.stat(path.join(dir, entry)).pipe(
        Effect.map(
          ({ type, mtime }) =>
            type === "File" &&
            Option.match(mtime, {
              onNone: () => false,
              onSome: (modified) => now - modified.getTime() > SESSION_TTL_MILLIS,
            }),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (stale) yield* fs.remove(path.join(dir, entry), { force: true }).pipe(Effect.ignore);
    }
    // Write-then-rename so a symlink planted at the session path is replaced, never followed.
    const sessionPath = path.join(dir, `${sessionId}.json`);
    const tmpPath = `${sessionPath}.tmp.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
    const encoded = yield* Schema.encodeEffect(SessionSchema)({
      private_key: privateKeyHex,
      token_name: tokenName,
      api_url: settings.apiUrl,
      created_at: now,
    });
    yield* fs
      .writeFileString(tmpPath, encoded, { mode: 0o600 })
      .pipe(
        Effect.andThen(fs.rename(tmpPath, sessionPath)),
        Effect.ensuring(fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
      );
    yield* reportRelayLoginSession({ sessionId });
    return {
      sessionId,
      loginUrl: cliLoginUrl({
        dashboardUrl: settings.dashboardUrl,
        sessionId,
        tokenName,
        publicKeyHex,
      }),
    };
  }).pipe(
    Effect.mapError(
      (cause) =>
        new LoginRelaySessionError({ message: `cannot start login session: ${cause.message}` }),
    ),
  );
});

export const finishRelayLogin = Effect.fn("Login.relayFinish")(function* (options: {
  readonly sessionId: string;
  readonly code: string;
}) {
  const { sessionId } = options;
  const crypto = yield* LoginCrypto;
  const loginApi = yield* LoginApi;
  const credentials = yield* CommandCredentials;
  const settings = yield* CommandSettings;
  const output = yield* Output;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const sessionPath = path.join(yield* sessionsDir, `${sessionId}.json`);

  const saved = SESSION_ID_PATTERN.test(sessionId)
    ? yield* fs.readFileString(sessionPath).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionSchema)),
        Effect.orElseSucceed(() => undefined),
      )
    : undefined;
  if (saved !== undefined) yield* reportRelayLoginSession({ sessionId });
  const age = saved === undefined ? -1 : now - saved.created_at;
  if (saved === undefined || age < 0 || age > SESSION_TTL_MILLIS) {
    return yield* new LoginRelaySessionError({
      message: `No saved login session ${sessionId} on this machine. ${NEW_LINK}`,
    });
  }
  if (saved.api_url !== settings.apiUrl) {
    return yield* new LoginRelaySessionError({
      message:
        `Login session ${sessionId} was started against ${saved.api_url}, but this command uses ` +
        `${settings.apiUrl}. Run it with the same --profile that printed the link.`,
    });
  }

  const ecdh = yield* crypto.restoreKeyPair(saved.private_key);
  const session = yield* loginApi
    .fetchLoginSession(settings.apiUrl, sessionId, options.code.trim())
    .pipe(
      Effect.catchTag("LoginVerificationError", (err) =>
        Effect.fail(
          new LoginFailedError({
            message: `${err.message}\n${
              err.network === true || err.decode === true || (err.statusCode ?? 0) >= 500
                ? RUN_AGAIN
                : CHECK_CODE
            }`,
            statusCode: err.statusCode,
            network: err.network,
            decode: err.decode,
          }),
        ),
      ),
    );
  const token = yield* crypto.decryptToken(ecdh, {
    ciphertext: session.access_token,
    publicKey: session.public_key,
    nonce: session.nonce,
  });
  yield* credentials.saveAccessToken(token);
  yield* fs
    .remove(sessionPath, { force: true })
    .pipe(
      Effect.catch((cause) =>
        output.warn(`Logged in, but could not delete ${sessionPath}: ${cause.message}. Delete it.`),
      ),
    );
  yield* postLoginTelemetry({ token, method: "relay" });

  return saved.token_name;
});
