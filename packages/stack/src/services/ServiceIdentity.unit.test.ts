import { expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import * as Pgmeta from "./Pgmeta.ts";
import * as Realtime from "./Realtime.ts";
import type { ServiceEndpoint } from "./Recipe.ts";
import * as Rest from "./Rest.ts";
import * as Storage from "./Storage.ts";
import * as Studio from "./Studio.ts";
import { selection } from "../../tests/pins.ts";

it("forwards PostgREST JWKS through its consumed JWT secret setting", () => {
  const creation = Schema.decodeSync(Rest.Creation)({
    service: "rest",
    pin: selection.rest,
    config: {
      databaseUrl: "postgresql://localhost/postgres",
      jwtSecret: "active-hmac-secret",
      jwks: '{"keys":[{"kty":"EC"}]}',
    },
  });
  const env = Effect.runSync(Rest.makeSpec().env(creation, new Map(), false));

  expect(env.PGRST_JWT_SECRET).toBe('{"keys":[{"kty":"EC"}]}');
  expect(env).not.toHaveProperty("PGRST_JWT_JWKS");
});

it("forwards a PostgREST HMAC secret when JWKS is omitted", () => {
  const creation = Schema.decodeSync(Rest.Creation)({
    service: "rest",
    pin: selection.rest,
    config: { databaseUrl: "postgresql://localhost/postgres", jwtSecret: "active-hmac-secret" },
  });
  const env = Effect.runSync(Rest.makeSpec().env(creation, new Map(), false));

  expect(env.PGRST_JWT_SECRET).toBe("active-hmac-secret");
});

it.effect("probes PostgREST readiness on its admin server port", () =>
  Effect.gen(function* () {
    const spec = Rest.makeSpec();
    const creation = yield* Schema.decodeEffect(Rest.Creation)({
      service: "rest",
      pin: selection.rest,
      config: { databaseUrl: "postgresql://localhost/postgres", jwtSecret: "active-hmac-secret" },
    });
    const endpoints: ReadonlyMap<string, ServiceEndpoint> = new Map([
      ["http", { kind: "tcp" as const, host: "127.0.0.1", port: 54321 }],
      ["admin", { kind: "tcp" as const, host: "127.0.0.1", port: 54322 }],
    ]);
    const env = yield* spec.env(creation, endpoints, false);

    expect(spec.healthPort).toBe("admin");
    expect(spec.healthPath).toBe("/ready");
    expect(env.PGRST_SERVER_PORT).toBe("54321");
    expect(env.PGRST_ADMIN_SERVER_PORT).toBe("54322");
  }),
);

it.effect("forwards the PostgREST pool size only when dbPool is set", () =>
  Effect.gen(function* () {
    const restEnv = (config: Rest.Config) =>
      Schema.decodeEffect(Rest.Creation)({ service: "rest", pin: selection.rest, config }).pipe(
        Effect.flatMap((creation) => Rest.makeSpec().env(creation, new Map(), false)),
      );
    const databaseUrl = "postgresql://localhost/postgres";

    expect((yield* restEnv({ databaseUrl, dbPool: 10 })).PGRST_DB_POOL).toBe("10");
    expect(yield* restEnv({ databaseUrl })).not.toHaveProperty("PGRST_DB_POOL");
    expect(Exit.isFailure(yield* Effect.exit(restEnv({ databaseUrl, dbPool: 0 })))).toBe(true);
  }),
);

it.effect("sets the Node heap limit of pg-meta, Storage and Studio only when heapMb is set", () =>
  Effect.gen(function* () {
    const databaseUrl = "postgresql://localhost/postgres";
    const envs = (heapMb?: number) => {
      const heap = heapMb === undefined ? {} : { heapMb };
      return [
        Schema.decodeEffect(Pgmeta.Creation)({
          service: "pgmeta",
          pin: selection.pgmeta,
          config: { databaseUrl, ...heap },
        }).pipe(Effect.flatMap((creation) => Pgmeta.makeSpec().env(creation, new Map(), false))),
        Schema.decodeEffect(Storage.Creation)({
          service: "storage",
          pin: selection.storage,
          config: { databaseUrl, filePath: "/tmp/uploads", ...heap },
        }).pipe(Effect.flatMap((creation) => Storage.makeSpec().env(creation, new Map(), false))),
        Schema.decodeEffect(Studio.Creation)({
          service: "studio",
          pin: selection.studio,
          config: { databaseUrl, ...heap },
        }).pipe(Effect.flatMap((creation) => Studio.makeSpec().env(creation, new Map(), false))),
      ];
    };

    for (const env of yield* Effect.all(envs(1024))) {
      expect(env.NODE_OPTIONS).toBe("--max-old-space-size=1024 --max-semi-space-size=2");
    }
    for (const env of yield* Effect.all(envs())) {
      expect(env).not.toHaveProperty("NODE_OPTIONS");
    }
    for (const env of envs(32)) {
      expect(Exit.isFailure(yield* Effect.exit(env))).toBe(true);
    }
  }),
);

it("forwards Realtime JWKS while retaining its default JWT secret", () => {
  const creation = Schema.decodeSync(Realtime.Creation)({
    service: "realtime",
    pin: selection.realtime,
    config: { databaseUrl: "postgresql://localhost/postgres", jwks: "active-jwks" },
  });
  const env = Effect.runSync(Realtime.makeSpec().env(creation, new Map(), false));

  expect(env.API_JWT_JWKS).toBe("active-jwks");
  expect(env.API_JWT_SECRET).toBeDefined();
});

it.effect("forwards Storage JWKS and active anon/service-role keys", () =>
  Effect.gen(function* () {
    const creation = yield* Schema.decodeEffect(Storage.Creation)({
      service: "storage",
      pin: selection.storage,
      config: {
        databaseUrl: "postgresql://localhost/postgres",
        filePath: "/tmp/storage",
        jwks: "active-jwks",
        anonKey: "active-anon",
        serviceRoleKey: "active-service-role",
      },
    });
    const env = yield* Storage.makeSpec().env(creation, new Map(), false);

    expect(env.JWT_JWKS).toBe("active-jwks");
    expect(env.ANON_KEY).toBe("active-anon");
    expect(env.SERVICE_KEY).toBe("active-service-role");
  }),
);

it("forwards active client keys to Studio without requiring a JWT secret", () => {
  const creation = Schema.decodeSync(Studio.Creation)({
    service: "studio",
    pin: selection.studio,
    config: {
      anonKey: "active-anon",
      serviceRoleKey: "active-service-role",
      publishableKey: "active-publishable",
      secretKey: "active-secret",
    },
  });
  const env = Effect.runSync(Studio.makeSpec().env(creation, new Map(), false));

  expect(env.SUPABASE_ANON_KEY).toBe("active-anon");
  expect(env.SUPABASE_SERVICE_KEY).toBe("active-service-role");
  expect(env.SUPABASE_PUBLISHABLE_KEY).toBe("active-publishable");
  expect(env.SUPABASE_SECRET_KEY).toBe("active-secret");
});
