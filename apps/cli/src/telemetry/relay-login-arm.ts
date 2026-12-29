import { Clock, Effect, FileSystem, Path, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import type { PostHog } from "posthog-node";

import type { RelayLoginArmValue } from "../shared/telemetry/relay-login-arm.service.ts";

export const RELAY_LOGIN_FLAG_KEY = "relay-login-link";
const CACHE_FILE = "relay-login-arm.json";
const CACHE_TTL_MILLIS = 24 * 60 * 60 * 1000;

const ArmSchema = Schema.Literals(["control", "relay"] as const);
const isArm = Schema.is(ArmSchema);
const CacheSchema = Schema.fromJsonString(
  Schema.Struct({ device_id: Schema.String, variant: ArmSchema, fetched_at: Schema.Finite }),
);

export const cachedRelayLoginArmFor = Effect.fnUntraced(function* (options: {
  readonly deviceId: string;
  readonly configDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const cached = yield* fs.readFileString(path.join(options.configDir, CACHE_FILE)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(CacheSchema)),
    Effect.orElseSucceed(() => undefined),
  );
  const fresh =
    cached !== undefined &&
    cached.device_id === options.deviceId &&
    now - cached.fetched_at >= 0 &&
    now - cached.fetched_at < CACHE_TTL_MILLIS;
  return fresh ? cached.variant : undefined;
});

/**
 * Only `control` or `relay` is cached: the fetch wrapper reports a failed request as a success
 * with no flags, and caching that would leave the device out of both arms for a day.
 */
export const readRelayLoginArmFor = Effect.fn("RelayLoginArm.read")(function* (options: {
  readonly client: PostHog;
  readonly deviceId: string;
  readonly configDir: string;
}) {
  const { client, deviceId, configDir } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cachePath = path.join(configDir, CACHE_FILE);
  const now = yield* Clock.currentTimeMillis;

  const cached = yield* cachedRelayLoginArmFor({ deviceId, configDir });
  yield* Effect.annotateCurrentSpan({ "relay_login_arm.cache_hit": cached !== undefined });
  if (cached !== undefined) return { variant: cached, source: "cache" } as const;

  const variant = yield* Effect.tryPromise(() =>
    client.evaluateFlags(deviceId, { flagKeys: [RELAY_LOGIN_FLAG_KEY] }),
  ).pipe(
    Effect.map((flags) => flags.getFlag(RELAY_LOGIN_FLAG_KEY, { sendFeatureFlagEvents: false })),
    Effect.orElseSucceed(() => undefined),
  );
  if (!isArm(variant)) return { variant: undefined, source: "network" } as const;

  // Write-then-rename so a symlink planted at the cache path is replaced, never followed.
  const tmpPath = `${cachePath}.tmp.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
  yield* Effect.gen(function* () {
    const encoded = yield* Schema.encodeEffect(CacheSchema)({
      device_id: deviceId,
      variant,
      fetched_at: now,
    });
    yield* fs.makeDirectory(configDir, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(tmpPath, encoded, { mode: 0o600 });
    yield* fs.rename(tmpPath, cachePath);
  }).pipe(Effect.ensuring(fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)), Effect.ignore);
  return { variant: variant satisfies RelayLoginArmValue, source: "network" } as const;
});
