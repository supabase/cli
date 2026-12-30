import { seedSavedStack } from "@supabase/stack/testing";
import { Effect, Layer, Path } from "effect";
import { HttpEffect } from "effect/http";
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import process from "node:process";
import { currentRelease } from "../../../../packages/stack/src/HostProcess.ts";
import { OwnerRpc } from "../../../../packages/stack/src/Rpc.ts";
import * as StackNamespace from "../../../../packages/stack/src/StackNamespace.ts";
import * as Platform from "../../src/shared/runtime/platform.ts";

// Hold a real lease, but serve only identity and database status. No database process runs.
export const startStackOwner = Effect.fn("MigrationCompat.startStackOwner")(function* (
  home: string,
  projectRoot: string,
) {
  const path = yield* Path.Path;
  const stateRoot = path.join(home, "stacks");
  const { stackId, databaseId } = yield* seedSavedStack({ projectRoot, stateRoot });
  const state = yield* StackNamespace.Service.pipe(
    Effect.provide(StackNamespace.layer({ root: stateRoot })),
  );
  const saved = yield* state.read(stackId);
  const config = saved?.instances[0]?.creation;
  if (!saved || !config) return yield* Effect.die("Missing seeded database");
  yield* state.save({
    ...saved,
    credentials: {
      jwtSecret: "seeded-stack-jwt-secret-with-at-least-32-chars",
      databasePassword: "seeded-stack-password",
      postgresRootKey: "fixture-root",
      publishableKey: "fixture-publishable",
      secretKey: "fixture-secret",
      anonKey: "fixture-anon",
      serviceRoleKey: "fixture-service-role",
      jwks: "{}",
      gotrueJwtKeys: "[]",
      remoteJwks: "{}",
      anonKeyIsOverride: false,
      serviceRoleKeyIsOverride: false,
    },
  });
  const status = Array.from(OwnerRpc.requests.values()).find((rpc) => rpc._tag === "status");
  if (!status) return yield* Effect.die("Missing status RPC");
  const group = RpcGroup.make(status);
  const rpc = yield* RpcServer.toHttpEffect(group).pipe(
    Effect.provide(
      Layer.merge(
        RpcSerialization.layerNdjson,
        group.toLayer({
          status: ({ id }) =>
            Effect.succeed({
              id,
              config,
              lifecycle: "running" as const,
              health: "healthy" as const,
              endpoints: [
                { name: "sql", protocol: "tcp" as const, host: "127.0.0.1", port: 54322 },
              ],
              error: undefined,
              exit: undefined,
              currentOperation: undefined,
              wakeEnabled: false,
            }),
        }),
      ),
    ),
  );
  const handle = HttpEffect.toWebHandler(rpc);
  const lease = yield* state.acquireLease(stackId);
  const release = yield* currentRelease;
  const pid = process.pid;
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request, server) {
          const url = new URL(request.url);
          if (url.pathname === "/identity")
            return Response.json({
              stackId,
              identity: saved.identity,
              pid,
              port: server.port,
              release,
            });
          if (request.method === "POST" && url.pathname === "/rpc/") return handle(request);
          return new Response(null, { status: 404 });
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  );
  yield* lease.publishHolder({
    role: "owner",
    pid,
    port: Number(server.port),
    release,
    lifetime: "detached",
    startedAt: "2026-01-01T00:00:00.000Z",
    secret: "fixture-owner",
  });
  return {
    normalize: (text: string) =>
      text
        .replaceAll(stackId, "<stack-id>")
        .replaceAll(databaseId, "<database-id>")
        .replaceAll(JSON.stringify(saved.identity.projectRoot), '"<workdir>"'),
  };
}, Effect.provide(Platform.cryptoLayer));
