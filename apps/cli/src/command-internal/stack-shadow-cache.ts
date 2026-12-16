import { createHash } from "node:crypto";
import { Effect, Option, Schema } from "effect";
import type { ArtifactPin, ArtifactSelection } from "@supabase/stack/internal/artifacts";
import type { ShadowSetupInput } from "./db-bootstrap/shadow-database.ts";
import {
  SHADOW_CACHE_ENV,
  shadowCacheKey,
  type ShadowCacheKeyInputs,
} from "./db-bootstrap/shadow-cache.ts";
import { resolveSetupWebhooksEnabled, type SetupDatabaseOptions } from "./db-bootstrap/db-setup.ts";
import { supabaseEnvBoolWithProjectFallback } from "./supabase-env.ts";
import { stackPreloadOptions } from "./stack-config.ts";
import { listLocalMigrationPaths, sortMigrationPathsByVersion } from "./migration-history.ts";
import { CLI_VERSION } from "../shared/cli/version.ts";
import { envValue } from "../shared/config/env-option.ts";

const encodeKeyParts = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

interface StackShadowCacheEntry {
  readonly key: string;
  readonly rolesSql: string;
}

/** Identifies the exact artifact build, so a version or revision bump never reuses a baseline. */
const pinKey = (pin: ArtifactPin) =>
  encodeKeyParts([pin.upstreamVersion, String(pin.revision), pin.image]);

const readRoles = (input: ShadowSetupInput<unknown>) =>
  Effect.gen(function* () {
    const file = input.path.join(input.workdir, "supabase", "roles.sql");
    if (!(yield* input.fs.exists(file))) return "";
    return yield* input.fs.readFileString(file);
  });

export const stackShadowCacheEntry = Effect.fn("StackShadowCache.entry")(function* (
  input: ShadowSetupInput<unknown>,
  selection: ArtifactSelection,
  runtime: string,
  platform: string,
  arch: string,
  webhooks: SetupDatabaseOptions["webhooks"],
  bypassCache = false,
) {
  if (
    bypassCache ||
    !(yield* supabaseEnvBoolWithProjectFallback(
      SHADOW_CACHE_ENV,
      input.setup.projectEnvValues ?? {},
      {
        whenUnset: true,
      },
    ))
  )
    return undefined;
  const rolesSql = yield* readRoles(input);
  const serviceKey = (pin: ArtifactPin, enabled: boolean) =>
    enabled ? pinKey(pin) : Effect.succeed("");
  const keyInputs: ShadowCacheKeyInputs = {
    postgresImage: yield* encodeKeyParts([
      "stack-v4",
      runtime,
      platform,
      arch,
      yield* pinKey(selection.database),
    ]),
    majorVersion: input.setup.majorVersion,
    jwtSecret: input.jwtSecret,
    jwtExpiry: input.jwtExpiry,
    rootKey: input.rootKey ?? "<stack-generated-root-key>",
    dbPassword: input.password,
    storageTargetMigration: "",
    dbSettings: input.db.settings,
    ...stackPreloadOptions(input.context?.config),
    autoExposeNewTables: input.setup.apiAutoExposeNewTables,
    webhooksEnabled: resolveSetupWebhooksEnabled(webhooks, input.setup.webhooksEnabled),
    rolesSql,
    vault: input.setup.vault,
    jwks: "",
    services: {
      auth: {
        enabled: input.setup.authEnabledForSetup,
        image: yield* serviceKey(selection.auth, input.setup.authEnabledForSetup),
      },
      storage: {
        enabled: input.setup.storageEnabledForSetup,
        image: yield* serviceKey(selection.storage, input.setup.storageEnabledForSetup),
      },
      realtime: {
        enabled: input.setup.realtimeEnabledForSetup,
        image: yield* serviceKey(selection.realtime, input.setup.realtimeEnabledForSetup),
      },
    },
  };
  const key = shadowCacheKey(keyInputs);
  return {
    key,
    rolesSql,
  } satisfies StackShadowCacheEntry;
});

export const stackShadowCacheRoles = readRoles;

/** One local migration in replay order: its bytes' sha256 and the file state they were read at. */
export interface StackShadowMigration {
  readonly path: string;
  readonly digest: string;
  readonly size: number;
  readonly mtime: number;
}

/** Digests migration files in the given order; the file state is read before the bytes. */
export const stackShadowMigrationDigests = (
  input: ShadowSetupInput<unknown>,
  files: ReadonlyArray<string>,
) =>
  Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const info = yield* input.fs.stat(file);
        const bytes = yield* input.fs.readFile(file);
        return {
          path: file,
          digest: createHash("sha256").update(bytes).digest("hex"),
          size: Number(info.size),
          mtime: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
        } satisfies StackShadowMigration;
      }),
    { concurrency: 16 },
  );

/** Lists the local migrations in replay order, the order `applyMigrations` runs them. */
export const stackShadowMigrations = Effect.fn("StackShadowCache.migrations")(function* (
  input: ShadowSetupInput<unknown>,
) {
  const dir = input.path.join(input.workdir, "supabase", "migrations");
  const files = sortMigrationPathsByVersion(
    yield* listLocalMigrationPaths(input.fs, input.path, dir),
  );
  return yield* stackShadowMigrationDigests(input, files);
});

/* `PGOPTIONS` or a `PGSERVICE` file can change the replay session's startup options, and the
scanner limit decides which files replay at all. */
export const stackDerivedShadowEligible = Effect.forEach(
  ["PGOPTIONS", "PGSERVICE", "SUPABASE_SCANNER_BUFFER_SIZE"],
  envValue,
).pipe(Effect.map((values) => values.every((value) => value === undefined)));

/** Keys a shadow with `prefix` replayed on the baseline; the CLI release covers apply semantics. */
export const stackDerivedShadowKey = (
  input: ShadowSetupInput<unknown>,
  baselineKey: string,
  prefix: ReadonlyArray<StackShadowMigration>,
) =>
  encodeKeyParts([
    baselineKey,
    CLI_VERSION,
    ...prefix.flatMap((migration) => [input.path.basename(migration.path), migration.digest]),
  ]).pipe(Effect.map((encoded) => createHash("sha256").update(encoded).digest("hex")));
