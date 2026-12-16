import { CliConfigSchema } from "@supabase/config";
import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Option, Path, Schema } from "effect";

import type { ShadowSetupInput } from "./db-bootstrap/shadow-database.ts";
import { stackDerivedShadowEligible, stackShadowCacheEntry } from "./stack-shadow-cache.ts";
import { database15, orioledb, selection } from "../../tests/helpers/pins.ts";

const defaultConfig = Schema.decodeSync(CliConfigSchema)({});

const input = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  workdir: string,
  setupOverrides: Partial<ShadowSetupInput<never>["setup"]> = {},
  inputOverrides: Partial<Pick<ShadowSetupInput<never>, "password">> = {},
): ShadowSetupInput<never> => ({
  db: { major_version: 17, settings: {} },
  experimental: defaultConfig.experimental,
  jwtSecret: "super-secret-jwt-token-with-at-least-32-characters-long",
  jwtExpiry: 3600,
  networkId: "n",
  image: "stack-ephemeral",
  configImage: "stack-ephemeral",
  shadowPort: 54320,
  password: inputOverrides.password ?? "postgres",
  projectId: "proj",
  isBitbucketPipeline: false,
  workdir,
  extraHosts: [],
  fs,
  path,
  hostname: "127.0.0.1",
  healthTimeoutSeconds: 60,
  setup: {
    majorVersion: 17,
    config: defaultConfig,
    dbUrl: "postgresql://postgres:postgres@127.0.0.1:54320/postgres",
    jwtSecret: "super-secret-jwt-token-with-at-least-32-characters-long",
    jwks: Effect.succeed("{}"),
    apiUrl: "http://127.0.0.1:54321",
    authExternalUrl: undefined,
    siteUrl: "http://127.0.0.1:3000",
    anonKey: "anon",
    serviceRoleKey: "service",
    storageTargetMigration: "",
    realtimeEnabledForSetup: false,
    storageEnabledForSetup: false,
    authEnabledForSetup: false,
    serviceVersionOverrides: {},
    projectEnvValues: { SUPABASE_SHADOW_CACHE: "1" },
    debug: false,
    webhooksEnabled: false,
    apiAutoExposeNewTables: Option.none(),
    vault: [],
    ...setupOverrides,
  },
});

describe("stack shadow cache entry", () => {
  it.effect("rekeys roles, webhook policy, and password, and honors both cache gates", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-cache-entry-" });
      yield* fs.makeDirectory(path.join(root, "supabase"), { recursive: true });

      const base = input(fs, path, root);
      const first = yield* stackShadowCacheEntry(
        base,
        selection,
        "native",
        "darwin",
        "arm64",
        "config",
      );
      if (first === undefined) return yield* Effect.die("cache entry unexpectedly disabled");

      yield* fs.writeFileString(
        path.join(root, "supabase", "roles.sql"),
        "CREATE ROLE cache_probe;\n",
      );
      const withRoles = yield* stackShadowCacheEntry(
        base,
        selection,
        "native",
        "darwin",
        "arm64",
        "config",
      );
      if (withRoles === undefined) return yield* Effect.die("roles entry unexpectedly disabled");
      expect(withRoles.key).not.toBe(first.key);

      const withWebhooks = yield* stackShadowCacheEntry(
        input(fs, path, root, { webhooksEnabled: true }),
        selection,
        "native",
        "darwin",
        "arm64",
        "config",
      );
      if (withWebhooks === undefined)
        return yield* Effect.die("webhooks entry unexpectedly disabled");
      expect(withWebhooks.key).not.toBe(withRoles.key);

      const withPassword = yield* stackShadowCacheEntry(
        input(fs, path, root, {}, { password: "rotated-password" }),
        selection,
        "native",
        "darwin",
        "arm64",
        "config",
      );
      if (withPassword === undefined)
        return yield* Effect.die("password entry unexpectedly disabled");
      expect(withPassword.key).not.toBe(withRoles.key);

      expect(
        yield* stackShadowCacheEntry(base, selection, "native", "darwin", "arm64", "config", true),
      ).toBeUndefined();
      expect(
        yield* stackShadowCacheEntry(
          input(fs, path, root, { projectEnvValues: { SUPABASE_SHADOW_CACHE: "0" } }),
          selection,
          "native",
          "darwin",
          "arm64",
          "config",
        ),
      ).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("keys shadows of different database or service pins apart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-shadow-cache-version-" });
      const base = input(fs, path, root, {
        authEnabledForSetup: true,
      });
      const key = (chosen: typeof selection) =>
        stackShadowCacheEntry(base, chosen, "native", "darwin", "arm64", "config").pipe(
          Effect.map((entry) => entry?.key),
        );

      const stock = yield* key(selection);
      const keys = [
        yield* key({ ...selection, database: database15 }),
        yield* key({ ...selection, database: orioledb }),
        yield* key({
          ...selection,
          database: { ...selection.database, revision: selection.database.revision + 1 },
        }),
        yield* key({
          ...selection,
          auth: { ...selection.auth, image: `${selection.auth.image}-other` },
        }),
      ];
      expect(stock).toBeDefined();
      for (const other of keys) expect(other).toBeDefined();
      expect(new Set([stock, ...keys]).size).toBe(keys.length + 1);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "turns derived shadows off when connection or scanner settings are set, even empty",
    () =>
      Effect.gen(function* () {
        const eligible = (env: Record<string, string>) =>
          stackDerivedShadowEligible.pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
              ),
            ),
          );
        expect(yield* eligible({})).toBe(true);
        expect(yield* eligible({ PGOPTIONS: "-c search_path=app,public" })).toBe(false);
        expect(yield* eligible({ PGOPTIONS: "" })).toBe(false);
        expect(yield* eligible({ PGSERVICE: "shadow" })).toBe(false);
        expect(yield* eligible({ SUPABASE_SCANNER_BUFFER_SIZE: "" })).toBe(false);
      }),
  );
});
