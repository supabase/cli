import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";

import {
  ContainerRestartError,
  KongReloadError,
  restartContainer,
  restartServicesAndReloadKong,
} from "./restart-services.ts";

/** Matches the standing `mockSpawner` shape used across `docker-*.unit.test.ts` files. */
function mockSpawner(
  handler: (args: ReadonlyArray<string>) => { exitCode: number; stdout?: string; stderr?: string },
) {
  const spawned: Array<ReadonlyArray<string>> = [];

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
      spawned.push(args);
      const result = handler(args);

      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(result.exitCode));

      const encoder = new TextEncoder();
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: Stream.fromIterable(
          result.stdout !== undefined ? [encoder.encode(result.stdout)] : [],
        ),
        stderr: Stream.fromIterable(
          result.stderr !== undefined ? [encoder.encode(result.stderr)] : [],
        ),
        all: Stream.empty,
        exitCode: Deferred.await(exitDeferred),
        exitStatus: Effect.map(Deferred.await(exitDeferred), (code) => ({
          _tag: "Exited" as const,
          code,
        })),
        isRunning: Effect.succeed(false),
        stdin: Sink.drain,
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  return {
    spawner,
    get spawned() {
      return spawned;
    },
  };
}

const HEALTHY_STATE = '{"Running":true,"Status":"running","Health":{"Status":"healthy"}}';
const STOPPED_STATE = '{"Running":false,"Status":"exited"}';

describe("restartContainer", () => {
  it.live("spawns `docker restart <id>` and succeeds on exit 0", () => {
    const mock = mockSpawner(() => ({ exitCode: 0 }));
    return restartContainer(mock.spawner, "supabase_db_proj").pipe(
      Effect.map(() => {
        expect(mock.spawned).toEqual([["restart", "supabase_db_proj"]]);
      }),
    );
  });

  it.live('fails on a "not found" restart — NOT tolerant, unlike the satellite restarts', () => {
    const mock = mockSpawner(() => ({
      exitCode: 1,
      stderr: "Error: No such container: supabase_db_proj\n",
    }));
    return restartContainer(mock.spawner, "supabase_db_proj").pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error).toBeInstanceOf(ContainerRestartError);
        expect(error.message).toContain("failed to restart container");
      }),
    );
  });
});

describe("restartServicesAndReloadKong", () => {
  const PROJECT_ID = "proj";
  const KONG_ID = "supabase_kong_proj";

  it.live("restarts the four satellite services then reloads Kong", () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "container" && args[1] === "inspect")
        return { exitCode: 0, stdout: HEALTHY_STATE };
      return { exitCode: 0 };
    });
    return restartServicesAndReloadKong(mock.spawner, PROJECT_ID).pipe(
      Effect.map(() => {
        const restarted = mock.spawned.filter((args) => args[0] === "restart").map((a) => a[1]);
        expect(restarted).toEqual(
          expect.arrayContaining([
            "supabase_storage_proj",
            "supabase_auth_proj",
            "supabase_realtime_proj",
            "supabase_pooler_proj",
          ]),
        );
        expect(mock.spawned).toContainEqual([
          "exec",
          KONG_ID,
          "kong",
          "reload",
          "--nginx-conf",
          "/home/kong/custom_nginx.template",
        ]);
      }),
    );
  });

  it.live("restarts the four satellite services CONCURRENTLY, not sequentially", () =>
    Effect.gen(function* () {
      const barrier = yield* Deferred.make<void>();
      let inFlight = 0;
      const restarted: Array<string> = [];

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
          if (args[0] === "restart") {
            restarted.push(args[1] ?? "");
            inFlight++;
            if (inFlight === 4) yield* Deferred.succeed(barrier, undefined);
            // Each restart blocks here until all four are in flight simultaneously. A
            // sequential restart would never dispatch the second call until the first resolves,
            // so `inFlight` would never reach 4 and this await would hang forever.
            yield* Deferred.await(barrier);
          } else if (args[0] === "container" && args[1] === "inspect" && args[2] === KONG_ID) {
            // Kong excluded from the stack — skips the reload, keeping this test focused on
            // the satellite-restart concurrency guarantee alone.
            const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
            yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(1));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              stdout: Stream.empty,
              stderr: Stream.fromIterable([
                new TextEncoder().encode(`Error: No such container: ${KONG_ID}\n`),
              ]),
              all: Stream.empty,
              exitCode: Deferred.await(exitDeferred),
              exitStatus: Effect.map(Deferred.await(exitDeferred), (code) => ({
                _tag: "Exited" as const,
                code,
              })),
              isRunning: Effect.succeed(false),
              stdin: Sink.drain,
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }

          const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Deferred.await(exitDeferred),
            exitStatus: Effect.map(Deferred.await(exitDeferred), (code) => ({
              _tag: "Exited" as const,
              code,
            })),
            isRunning: Effect.succeed(false),
            stdin: Sink.drain,
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      yield* restartServicesAndReloadKong(spawner, PROJECT_ID);

      expect(restarted).toEqual(
        expect.arrayContaining([
          "supabase_storage_proj",
          "supabase_auth_proj",
          "supabase_realtime_proj",
          "supabase_pooler_proj",
        ]),
      );
    }),
  );

  it.live('tolerates a "not found" satellite restart without failing', () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "restart" && args[1] === "supabase_realtime_proj") {
        return { exitCode: 1, stderr: "Error: No such container: supabase_realtime_proj\n" };
      }
      if (args[0] === "container" && args[1] === "inspect")
        return { exitCode: 0, stdout: HEALTHY_STATE };
      return { exitCode: 0 };
    });
    return restartServicesAndReloadKong(mock.spawner, PROJECT_ID).pipe(Effect.asVoid);
  });

  it.live("joins multiple satellite-restart failures and never attempts the Kong reload", () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "restart" && args[1] === "supabase_storage_proj") {
        return { exitCode: 1, stderr: "boom-storage" };
      }
      if (args[0] === "restart" && args[1] === "supabase_auth_proj") {
        return { exitCode: 1, stderr: "boom-auth" };
      }
      return { exitCode: 0 };
    });
    return restartServicesAndReloadKong(mock.spawner, PROJECT_ID).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error.message).toContain("failed to restart supabase_storage_proj");
        expect(error.message).toContain("failed to restart supabase_auth_proj");
        expect(mock.spawned.some((args) => args[0] === "exec")).toBe(false);
      }),
    );
  });

  it.live("skips the reload without failing when Kong is excluded from the stack", () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "container" && args[1] === "inspect" && args[2] === KONG_ID) {
        return { exitCode: 1, stderr: `Error: No such container: ${KONG_ID}\n` };
      }
      return { exitCode: 0 };
    });
    return restartServicesAndReloadKong(mock.spawner, PROJECT_ID).pipe(
      Effect.map(() => {
        expect(mock.spawned.some((args) => args[0] === "exec")).toBe(false);
      }),
    );
  });

  it.live("skips the reload without failing when Kong is present but stopped", () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "container" && args[1] === "inspect" && args[2] === KONG_ID) {
        return { exitCode: 0, stdout: STOPPED_STATE };
      }
      return { exitCode: 0 };
    });
    return restartServicesAndReloadKong(mock.spawner, PROJECT_ID).pipe(
      Effect.map(() => {
        expect(mock.spawned.some((args) => args[0] === "exec")).toBe(false);
      }),
    );
  });

  it.live("fails with the exact suggestion when the Kong inspect fails for another reason", () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "container" && args[1] === "inspect" && args[2] === KONG_ID) {
        return { exitCode: 1, stderr: "Cannot connect to the Docker daemon\n" };
      }
      return { exitCode: 0 };
    });
    return restartServicesAndReloadKong(mock.spawner, PROJECT_ID).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error).toBeInstanceOf(KongReloadError);
        if (!(error instanceof KongReloadError)) return;
        expect(error.message).toContain("failed to inspect kong");
        expect(error.suggestion).toContain(
          "Local services restarted, but API routes may return 502",
        );
        expect(error.suggestion).toContain(`docker restart ${KONG_ID}`);
        expect(error.suggestion).toContain(`docker logs ${KONG_ID}`);
      }),
    );
  });

  it.live("fails with the combined output and suggestion when `kong reload` itself fails", () => {
    const mock = mockSpawner((args) => {
      if (args[0] === "container" && args[1] === "inspect" && args[2] === KONG_ID) {
        return { exitCode: 0, stdout: HEALTHY_STATE };
      }
      if (args[0] === "exec" && args[1] === KONG_ID) {
        return { exitCode: 1, stderr: "nginx: [error] invalid config\n" };
      }
      return { exitCode: 0 };
    });
    return restartServicesAndReloadKong(mock.spawner, PROJECT_ID).pipe(
      Effect.flip,
      Effect.map((error) => {
        expect(error).toBeInstanceOf(KongReloadError);
        if (!(error instanceof KongReloadError)) return;
        // A non-zero exec exit code surfaces as the fixed `error executing command` text, not the
        // exit code itself.
        expect(error.message).toContain("failed to reload kong: error executing command");
        expect(error.message).toContain("nginx: [error] invalid config");
        expect(error.suggestion).toContain(`docker restart ${KONG_ID}`);
        // A bare `kong reload` regenerates nginx.conf from Kong's default template and drops the
        // custom `email_templates` server, so the `--nginx-conf` flag is required.
        expect(mock.spawned).toContainEqual([
          "exec",
          KONG_ID,
          "kong",
          "reload",
          "--nginx-conf",
          "/home/kong/custom_nginx.template",
        ]);
      }),
    );
  });
});
