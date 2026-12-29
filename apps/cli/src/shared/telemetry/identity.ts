import { Clock, Effect, Option, Stdio } from "effect";
import { SecureRandom } from "effect/crypto";
import { escapeControlCharacters } from "../output/escape-control-characters.ts";
import { writeStdio } from "../output/output.layer.ts";
import { readTelemetryConfig, writeTelemetryConfig } from "./consent.ts";
import type { ConsentState, TelemetryConfig } from "./types.ts";

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

const saveBestEffort = (config: TelemetryConfig, configDir: string) =>
  writeTelemetryConfig(config, configDir).pipe(
    Effect.as(true),
    Effect.catchTag("PlatformError", () =>
      Effect.flatMap(Stdio.Stdio, (stdio) =>
        writeStdio(
          stdio,
          "stderr",
          `Warning: could not save telemetry state in ${escapeControlCharacters(configDir)}; set SUPABASE_TELEMETRY_DISABLED=1 to opt out\n`,
        ).pipe(Effect.ignore, Effect.as(false)),
      ),
    ),
    Effect.orDie,
  );

export const resolveIdentity = Effect.fnUntraced(function* (configDir: string) {
  const crypto = yield* SecureRandom.SecureRandom;
  const config = yield* readTelemetryConfig(configDir);
  const now = yield* Clock.currentTimeMillis;

  if (Option.isNone(config)) {
    const newConfig: TelemetryConfig = {
      consent: "granted",
      device_id: yield* crypto.uuidV4(),
      session_id: yield* crypto.uuidV4(),
      session_last_active: now,
    };
    const saved = yield* saveBestEffort(newConfig, configDir);
    return {
      deviceId: newConfig.device_id,
      sessionId: newConfig.session_id,
      distinctId: undefined,
      isFirstRun: true,
      saved,
    };
  }

  const currentConfig = config.value;
  const isSessionExpired = now - currentConfig.session_last_active > SESSION_TIMEOUT_MS;
  const sessionId = isSessionExpired ? yield* crypto.uuidV4() : currentConfig.session_id;

  const saved = yield* saveBestEffort(
    { ...currentConfig, session_id: sessionId, session_last_active: now },
    configDir,
  );
  return {
    deviceId: currentConfig.device_id,
    sessionId,
    distinctId: currentConfig.distinct_id,
    isFirstRun: false,
    saved,
  };
});

/**
 * True when `~/.supabase/` will not survive this invocation (CI runners,
 * Docker, `npx supabase`), detected heuristically. Identity stitching
 * ($create_alias + persisted distinct_id) is wasted in these environments;
 * only in-memory stamping applies.
 * See docs/adr/0013-hybrid-stitch-stamp-identity-attribution.md.
 */
export function isEphemeralIdentityRuntime(runtime: {
  readonly isCi: boolean;
  readonly isFirstRun: boolean;
  readonly isTty: boolean;
}): boolean {
  return runtime.isCi || (runtime.isFirstRun && !runtime.isTty);
}

/** False on the run that prints the first-run notice: sending starts with the next one. */
export function telemetrySendsThisRun(runtime: {
  readonly consent: ConsentState;
  readonly isFirstRun: boolean;
  readonly isTty: boolean;
}): boolean {
  const noticeShownThisRun = runtime.isFirstRun && runtime.isTty;
  return runtime.consent === "granted" && !noticeShownThisRun;
}

/**
 * In-process identity for telemetry capture events: the persisted distinct_id
 * snapshot at startup, overridden when the process learns the authenticated
 * user ("stamping"), emptied on logout. The single source of truth consulted
 * at capture time — see docs/adr/0013-hybrid-stitch-stamp-identity-attribution.md.
 */
export interface TelemetryIdentity {
  readonly current: () => string | undefined;
  readonly stamp: (distinctId: string) => void;
  readonly clear: () => void;
}

export function makeTelemetryIdentity(persisted: string | undefined): TelemetryIdentity {
  let value = persisted;
  return {
    current: () => value,
    stamp: (distinctId: string) => {
      value = distinctId;
    },
    clear: () => {
      value = undefined;
    },
  };
}

/**
 * Logout-only: forgets the user and rotates the device id, severing the link between this
 * device and the logged-out user's person graph. A later login as a different account then
 * aliases a fresh device.
 */
export const resetIdentity = Effect.fnUntraced(function* (configDir: string) {
  const crypto = yield* SecureRandom.SecureRandom;
  const identity = yield* resolveIdentity(configDir);
  const config = yield* readTelemetryConfig(configDir);
  const nextConfig: TelemetryConfig = {
    consent: Option.match(config, {
      onNone: () => "granted",
      onSome: (value) => value.consent,
    }),
    device_id: yield* crypto.uuidV4(),
    session_id: identity.sessionId,
    session_last_active: yield* Clock.currentTimeMillis,
  };
  yield* writeTelemetryConfig(nextConfig, configDir);
});
