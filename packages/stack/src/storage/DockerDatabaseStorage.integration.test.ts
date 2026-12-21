import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { fileURLToPath } from "node:url";
import {
  Clock,
  ConfigProvider,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Sink,
  Scope,
  Ref,
  Stream,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { phaseDeadline } from "../../tests/phase-deadline.ts";
import { resolveArtifact, slimImageMirrors, type ArtifactPin } from "../Artifacts.ts";
import {
  makeContainerRuntime,
  removeStackContainers,
  type EngineTarget,
} from "../runtime/Container.ts";
import { databaseIdentity, recordDatabaseIdentity } from "../internal/database-reuse.ts";
import { makeDatabaseSnapshots } from "../services/DatabaseSnapshot.ts";
import { makeDockerDatabaseStorage } from "./DockerDatabaseStorage.ts";
import { makeDockerHelperRegistry } from "./DockerHelperRegistry.ts";
import { engineTarget, testEngine } from "../../tests/engine-target.ts";
import { removeTestRunVolumes } from "../../tests/docker-volume-run.ts";
import { database15, orioledb, selection } from "../../tests/pins.ts";
import type { DockerHelperRegistry } from "./DockerHelperRegistry.ts";

// An unpinned target: these tests exercise storage marker/volume logic, not endpoint pinning.
const dockerTarget: EngineTarget = { engine: "docker", argv: [], daemonId: "test-daemon-id" };
const containerTarget: EngineTarget = { ...engineTarget, argv: [] };
const postgresImage = (pin: ArtifactPin) =>
  resolveArtifact({ service: "database", pin }).pipe(Effect.map(({ image }) => image));
/** Falls back to the registry mirror the stack wires in production when the primary rate-limits. */
const containerRuntime = (options: Parameters<typeof makeContainerRuntime>[0]) =>
  makeContainerRuntime({ imageMirrors: slimImageMirrors, ...options });
/** Pulls a database image for direct engine runs, returning the mirror reference when it fell back. */
const preparedPostgresImage = Effect.fnUntraced(function* (
  pin: ArtifactPin,
  target: EngineTarget = dockerTarget,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-image-" });
  const container = yield* containerRuntime({ target, root });
  return yield* container.prepareImage(yield* postgresImage(pin));
});
const Marker = Schema.Struct({
  backend: Schema.Literals(["docker", "host"]),
  volume: Schema.optionalKey(Schema.String),
  namespace: Schema.String,
  cacheNamespace: Schema.String,
  daemonId: Schema.optionalKey(Schema.String),
  initialized: Schema.Boolean,
  line: Schema.optionalKey(Schema.String),
});

class DockerTestError extends Data.TaggedError("DockerTestError")<{
  readonly message: string;
}> {}
class PublishBarrierError extends Data.TaggedError("PublishBarrierError")<{
  readonly message: string;
}> {}
const dockerStoragePublishLoopFixture = fileURLToPath(
  new URL("../../tests/docker-storage-publish-loop-fixture.ts", import.meta.url),
);

const helperMirror = "registry.test/supabase/postgres:17";
const fakeHelperEngine = (
  onCreate: () => Effect.Effect<void> = () => Effect.void,
  {
    volumePresent = false,
    helperSurvivesSilentExit = false,
    stalledRemoval,
  }: {
    readonly volumePresent?: boolean;
    readonly helperSurvivesSilentExit?: boolean;
    /** Makes the first `rm` hang like a stalled daemon; `reaped` fires when its child is torn down. */
    readonly stalledRemoval?: {
      readonly started: Deferred.Deferred<void>;
      readonly reaped: Deferred.Deferred<void>;
    };
  } = {},
) => {
  let stalledOnce = stalledRemoval;
  const commands: string[][] = [];
  let silentExecFailures = 0;
  const local = new Set<string>();
  // Helpers by name: created ones are stopped until started, and `--rm` removes a stopped one.
  const helpers = new Map<string, "created" | "running">();
  const handle = (exitCode: number, stdout = "", stderr = "") =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(4242),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
      exitStatus: Effect.succeed({
        _tag: "Exited" as const,
        code: ChildProcessSpawner.ExitCode(exitCode),
      }),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: Stream.succeed(new TextEncoder().encode(stdout)),
      stderr: Stream.succeed(new TextEncoder().encode(stderr)),
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command))
        return yield* Effect.die("unexpected piped command");
      const args = command.args.map(String);
      commands.push(args);
      if (args[0] === "info") return handle(0, "fake-daemon-id");
      if (args[0] === "version") return handle(0, "27.0.0|27.0.0");
      if (args[0] === "volume" && args[1] === "inspect")
        return volumePresent ? handle(0) : handle(1, "", "no such volume");
      if (args[0] === "volume" && args[1] === "create") return handle(0);
      if (args[0] === "image") return handle(0, local.has(args.at(-1) ?? "") ? "sha256:1" : "");
      if (args[0] === "pull") {
        if (args.at(-1) !== helperMirror) return handle(1, "", `denied: ${args.at(-1)}`);
        local.add(helperMirror);
        return handle(0);
      }
      if (args[0] === "inspect") {
        const state = helpers.get(args.at(-1) ?? "");
        return state !== undefined && args.includes("{{.State.Running}}")
          ? handle(0, String(state === "running"))
          : handle(1, "", "no such container");
      }
      if (args[0] === "create") {
        const shellIndex = args.indexOf("/bin/sh");
        const image = args[shellIndex - 1];
        if (image === undefined || !local.has(image))
          return handle(1, "", `Unable to find image '${image ?? ""}' locally`);
        // Fires once the create command the claim must precede is observed, so the claim's
        // presence at this exact point is a deterministic fact, not a timing guess.
        yield* onCreate();
        helpers.set(args[args.indexOf("--name") + 1] ?? "", "created");
        return handle(0, "abcdef0123456789");
      }
      if (args[0] === "start") {
        const name = args.at(-1) ?? "";
        if (!helpers.has(name)) return handle(1, "", `Error: No such container: ${name}`);
        helpers.set(name, "running");
        return handle(0, "supabase-helper-ready\n");
      }
      if (args[0] === "exec") {
        const name = args[1] ?? "";
        const state = helpers.get(name);
        if (state === undefined) return handle(1, "", `Error: No such container: ${name}`);
        if (state !== "running")
          return handle(1, "", `Error response from daemon: container ${name} is not running`);
        if (silentExecFailures === 0) return handle(0);
        silentExecFailures -= 1;
        if (!helperSurvivesSilentExit) helpers.delete(name);
        return handle(128);
      }
      if (args[0] === "rm") {
        if (stalledOnce !== undefined) {
          const stalled = stalledOnce;
          stalledOnce = undefined;
          yield* Effect.addFinalizer(() => Deferred.succeed(stalled.reaped, undefined));
          yield* Deferred.succeed(stalled.started, undefined);
          return {
            ...handle(0),
            exitCode: Effect.never,
            stdout: Stream.never,
            stderr: Stream.never,
          };
        }
        helpers.delete(args.at(-1) ?? "");
        return handle(0, "done");
      }
      return handle(1, "", `unexpected engine command: ${args[0] ?? ""}`);
    }),
  );
  return {
    commands,
    /** Makes the next `count` helper execs exit 128 with empty stderr. */
    failNextExecsSilently: (count: number) =>
      Effect.sync(() => {
        silentExecFailures = count;
      }),
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  };
};

const engine = Effect.fn("StorageTest.engine")((args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(ChildProcess.make(testEngine, args, { stdin: "ignore" }));
      const [stdout, stderr, code] = yield* Effect.all(
        [
          child.stdout.pipe(
            Stream.decodeText,
            Stream.runFold(
              () => "",
              (all, chunk) => all + chunk,
            ),
          ),
          child.stderr.pipe(
            Stream.decodeText,
            Stream.runFold(
              () => "",
              (all, chunk) => all + chunk,
            ),
          ),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(code) !== 0)
        return yield* new DockerTestError({
          message: `${testEngine} ${args.join(" ")} failed: ${stderr.trim() || `exit ${code}`}`,
        });
      return stdout.trim();
    }),
  ),
);

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const awaitDestroyed = Effect.fn("DockerStorageTest.awaitDestroyed")((id: string, since: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const events = yield* spawner.spawn(
        ChildProcess.make(
          "docker",
          [
            "events",
            "--since",
            String(since),
            "--filter",
            `container=${id}`,
            "--filter",
            "event=destroy",
            "--format",
            "{{.Actor.ID}}",
          ],
          { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
        ),
      );
      const destroyed = yield* events.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.filter((line) => line.trim() === id),
        Stream.runHead,
      );
      if (Option.isNone(destroyed))
        return yield* new DockerTestError({ message: "Docker event stream ended" });
    }),
  ),
);

const ownerDeathScenario = (mode: "instance" | "shared" | "stall-before-start") =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const shared = mode === "shared";
      const stalled = mode === "stall-before-start";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-helper-owner-death-" });
      const stackId = `storage-owner-death-${yield* crypto.uuidV4()}`;
      const filter = `label=com.supabase.stack=${stackId}`;
      // Pull before spawning so a cold image cache does not consume the owner's readiness timeout.
      const container = yield* containerRuntime({ target: dockerTarget, root });
      yield* container.prepareImage(yield* postgresImage(selection.database));
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            fileURLToPath(new URL("../../tests/helper-owner-fixture.ts", import.meta.url)),
            stackId,
            root,
            ...(mode === "instance" ? [] : [mode]),
          ],
          { stdin: "ignore" },
        ),
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const ids = yield* engine(["ps", "-aq", "--filter", filter]);
          if (ids.length > 0) yield* engine(["rm", "-f", ...ids.split("\n")]);
          if (!shared) return;
          const markerText = yield* fs
            .readFileString(`${root}/state/stack/data/database/.supabase-database-storage.json`)
            .pipe(Effect.option);
          if (Option.isNone(markerText)) return;
          const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
            markerText.value,
          ).pipe(Effect.option);
          if (Option.isSome(marker) && marker.value.volume !== undefined)
            yield* engine(["volume", "rm", marker.value.volume]);
        }).pipe(Effect.ignore),
      );
      const stderrOutput = yield* child.stderr.pipe(
        Stream.decodeText,
        Stream.mkString,
        Effect.forkScoped,
      );
      const ready = yield* child.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runHead,
        Effect.timeout("60 seconds"),
        Effect.exit,
      );
      if (
        Exit.isFailure(ready) ||
        Option.isNone(ready.value) ||
        ready.value.value !== (stalled ? "HELPER_CREATED" : "HELPER_READY")
      ) {
        yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
        const [stderr, exited] = yield* Effect.all(
          [Fiber.join(stderrOutput), Effect.exit(child.exitCode)],
          { concurrency: "unbounded" },
        );
        return yield* new DockerTestError({
          message: `Owner exited before helper was ready (stdout: ${Exit.isSuccess(ready) && Option.isSome(ready.value) ? ready.value.value : "<empty>"}, stderr: ${stderr.trim() || "<empty>"}, exit: ${Exit.isSuccess(exited) ? exited.value : "killed by signal"}${Exit.isFailure(ready) ? `, cause: ${ready.cause}` : ""})`,
        });
      }
      const id = yield* engine([
        "ps",
        ...(stalled ? ["--all", "--filter", "status=created"] : []),
        "--filter",
        filter,
        "--no-trunc",
        "--format",
        "{{.ID}}",
      ]).pipe(
        Effect.filterOrElse(
          (value) => value.length > 0,
          () => new DockerTestError({ message: "Owner helper was not found" }),
        ),
      );
      if (shared)
        expect(
          yield* engine([
            "inspect",
            "--format",
            '{{index .Config.Labels "com.supabase.stack-helper"}}',
            id,
          ]),
        ).toBe("volume");
      if (stalled) {
        expect(yield* child.isRunning).toBe(true);
        yield* child.kill({ killSignal: "SIGKILL" });
        yield* child.exitCode.pipe(Effect.exit);
        /* Nothing attached, so the helper outlives its owner until the stack sweep removes it. */
        expect(yield* engine(["ps", "-aq", "--no-trunc", "--filter", filter])).toBe(id);
        expect(
          yield* removeStackContainers({
            target: dockerTarget,
            stackId,
            stackRoot: path.resolve(path.join(root, "state", "stack", "data")),
          }),
        ).toEqual([]);
      } else {
        const since = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 1;
        const destroyed = yield* awaitDestroyed(id, since).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        expect(yield* child.isRunning).toBe(true);
        yield* child.kill({ killSignal: "SIGKILL" });
        yield* Fiber.join(destroyed).pipe(
          Effect.timeoutOrElse({
            duration: "1 minute",
            orElse: () => new DockerTestError({ message: `Orphaned database helper: ${id}` }),
          }),
        );
      }
      expect(yield* engine(["ps", "-aq", "--filter", filter])).toBe("");
    }),
  ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));

// The volume backend, helper registry and volume-labelling contracts exist only on Docker; Podman
// always stores data in host directories, covered by the host storage suite below.
describe.runIf(testEngine === "docker")(
  "Docker volume database storage",
  { timeout: 120_000 },
  () => {
    it.live.skipIf(process.platform === "win32")(
      "removes a database helper when its owner is killed",
      () => ownerDeathScenario("instance"),
    );

    it.live.skipIf(process.platform === "win32")(
      "removes a shared volume helper when its owner is killed",
      () => ownerDeathScenario("shared"),
    );

    it.live.skipIf(process.platform === "win32")(
      "sweeps a helper whose owner was killed between create and start",
      () => ownerDeathScenario("stall-before-start"),
    );

    it.live("waits for helper creation to settle before cleaning up an interrupted operation", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "docker-helper-create-cancel-",
          });
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const present = yield* Ref.make(false);
          const removals = yield* Ref.make<ReadonlyArray<boolean>>([]);
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command))
                return yield* Effect.die("Unexpected command");
              const creating = command.args[0] === "create";
              if (creating) yield* Deferred.succeed(started, undefined);
              /* Each removal records whether the create had settled into a container by then. */
              if (command.args[0] === "rm") {
                const existed = yield* Ref.getAndSet(present, false);
                yield* Ref.update(removals, (all) => [...all, existed]);
              }
              const exitCode = creating
                ? Deferred.await(release).pipe(
                    Effect.andThen(Ref.set(present, true)),
                    Effect.as(ChildProcessSpawner.ExitCode(0)),
                  )
                : Effect.succeed(ChildProcessSpawner.ExitCode(0));
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(0),
                exitCode,
                exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                stdout:
                  command.args[0] === "start"
                    ? Stream.succeed(new TextEncoder().encode("supabase-helper-ready\n"))
                    : Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
          );
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId: "helper-create-cancel",
            instanceId: "database",
            instanceRoot: root,
            root,
            cacheRoot: path.join(root, "cache"),
            fs,
            path,
            crypto,
            digest,
            spawner,
            container: {
              prepare: () => Effect.void,
              prepareImage: (image) => Effect.succeed(image),
              ensureImage: (image) => Effect.succeed({ image, pulled: false }),
              launch: () => Effect.die("unused"),
              launchCommand: () => Effect.die("unused"),
            },
          });
          yield* storage.prepare(selection.database);
          const operation = yield* storage.removeData(selection.database).pipe(Effect.forkScoped);
          yield* Deferred.await(started);
          yield* Effect.sync(() => operation.interruptUnsafe());
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.await(operation);
          expect(yield* Ref.get(removals)).toEqual([true]);
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.effect("reports a helper readiness timeout with Docker warnings and the helper state", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-helper-timeout-" });
          const waiting = yield* Deferred.make<void>();
          const commands: string[][] = [];
          let attachKilled = false;
          const warning =
            "WARNING: The requested image's platform does not match the host platform";
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command))
                return yield* Effect.die("Unexpected command");
              commands.push(command.args.map(String));
              const creating = command.args[0] === "create";
              const attaching = command.args[0] === "start";
              const encode = (text: string) => Stream.succeed(new TextEncoder().encode(text));
              // `--rm` removes the helper once its attach is killed, so later inspection fails.
              const removed = command.args[0] === "inspect" && attachKilled;
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(0),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(removed ? 1 : 0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited" as const,
                  code: ChildProcessSpawner.ExitCode(removed ? 1 : 0),
                }),
                isRunning: Effect.succeed(false),
                kill: () =>
                  Effect.sync(() => {
                    if (attaching) attachKilled = true;
                  }),
                stdin: Sink.drain,
                stdout: attaching
                  ? Stream.fromEffect(Deferred.succeed(waiting, undefined)).pipe(
                      Stream.drain,
                      Stream.concat(Stream.never),
                    )
                  : command.args[0] === "inspect" && !removed
                    ? encode("running\t0\t\n")
                    : command.args[0] === "logs"
                      ? encode("supabase-helper-ready\n")
                      : Stream.empty,
                // Docker prints the platform warning while creating the container, before start.
                stderr: creating
                  ? encode(`${warning}\n`)
                  : removed
                    ? encode("Error: No such container\n")
                    : command.args[0] === "logs"
                      ? encode("helper stderr line\n")
                      : Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
          );
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId: "helper-timeout",
            instanceId: "database",
            instanceRoot: root,
            root,
            cacheRoot: path.join(root, "cache"),
            fs,
            path,
            crypto,
            digest,
            spawner,
            container: {
              prepare: () => Effect.void,
              prepareImage: (image) => Effect.succeed(image),
              ensureImage: (image) => Effect.succeed({ image, pulled: false }),
              launch: () => Effect.die("unused"),
              launchCommand: () => Effect.die("unused"),
            },
          });
          yield* storage.prepare(selection.database);
          const operation = yield* storage
            .removeData(selection.database)
            .pipe(Effect.flip, Effect.forkScoped);
          yield* Deferred.await(waiting);
          yield* TestClock.adjust("30 seconds");
          const failure = yield* Fiber.join(operation);
          expect(failure.message).toBe(
            [
              `Database helper did not become ready within 30 seconds: ${warning}`,
              "helper state: running (exit 0)",
              "helper logs: supabase-helper-ready",
              "helper stderr line",
            ].join("\n"),
          );
          const create = commands.find((args) => args[0] === "create");
          const name = create?.[create.indexOf("--name") + 1];
          expect(create?.slice(0, 3)).toEqual(["create", "--rm", "-i"]);
          expect(name).toMatch(/^supabase-db-helper-/u);
          const order = commands.map((args) => args[0]);
          expect(order.indexOf("create")).toBeLessThan(order.indexOf("start"));
          expect(commands.find((args) => args[0] === "start")).toEqual([
            "start",
            "--attach",
            "--interactive",
            name,
          ]);
          expect(commands.filter((args) => args[0] === "rm")).toEqual([["rm", "-f", name]]);
        }),
      ).pipe(
        Effect.provide([Layer.merge(NodeServices.layer, NodeCrypto.layer), TestClock.layer()]),
      ),
    );

    for (const [engine, created] of [
      ["Docker", "2026-12-03T07:40:20.123456789Z"],
      ["Podman", "2026-12-03 07:40:20.123456789 +0000 UTC"],
    ] as const)
      it.live(
        `becomes ready from the ${engine} helper log when the attach drops the ready line`,
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const crypto = yield* SecureRandom.SecureRandom;
              const digest = yield* Digest.Digest;
              const root = yield* fs.makeTempDirectoryScoped({
                prefix: "docker-helper-lost-attach-",
              });
              const commands: string[][] = [];
              const spawner = ChildProcessSpawner.make((command) =>
                Effect.gen(function* () {
                  if (!ChildProcess.isStandardCommand(command))
                    return yield* Effect.die("Unexpected command");
                  const args = command.args.map(String);
                  commands.push(args);
                  const following = args[0] === "logs" && args[1] === "--follow";
                  // Both engines take Unix seconds for `--since`; the start replays only from before it.
                  const since =
                    args[0] === "events" ? args[args.indexOf("--since") + 1] : undefined;
                  const helper = commands.find((spawned) => spawned[0] === "create");
                  const replaysStart =
                    /^\d+$/u.test(since ?? "") &&
                    Number(since) <= 1796283620 &&
                    args.includes(`container=${helper?.[helper.indexOf("--name") + 1]}`) &&
                    args.includes("event=start");
                  const encode = (text: string) => Stream.succeed(new TextEncoder().encode(text));
                  return ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(0),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                    exitStatus: Effect.succeed({
                      _tag: "Exited" as const,
                      code: ChildProcessSpawner.ExitCode(0),
                    }),
                    isRunning: Effect.succeed(false),
                    kill: () => Effect.void,
                    stdin: Sink.drain,
                    stdout:
                      args[0] === "start"
                        ? Stream.never
                        : args[0] === "inspect" && args.includes("{{.Created}}")
                          ? encode(`${created}\n`)
                          : args[0] === "events" && replaysStart
                            ? encode("abcdef0123456789\n").pipe(
                                Stream.tap(() =>
                                  Effect.sync(() => commands.push(["<start read>"])),
                                ),
                              )
                            : following
                              ? encode("supabase-helper-ready\n")
                              : Stream.empty,
                    stderr: Stream.empty,
                    all: Stream.empty,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                    unref: Effect.succeed(Effect.void),
                  });
                }),
              );
              const storage = yield* makeDockerDatabaseStorage({
                runtime: "docker",
                target: dockerTarget,
                stackId: "helper-lost-attach",
                instanceId: "database",
                instanceRoot: root,
                root,
                cacheRoot: path.join(root, "cache"),
                fs,
                path,
                crypto,
                digest,
                spawner,
                container: {
                  prepare: () => Effect.void,
                  prepareImage: (image) => Effect.succeed(image),
                  ensureImage: (image) => Effect.succeed({ image, pulled: false }),
                  launch: () => Effect.die("unused"),
                  launchCommand: () => Effect.die("unused"),
                },
              });
              yield* storage.prepare(selection.database);

              // A start event the gate never sees would otherwise leave the helper waiting forever.
              yield* storage.removeData(selection.database).pipe(Effect.timeout("10 seconds"));

              const startRead = commands.findIndex((args) => args[0] === "<start read>");
              expect(startRead).toBeGreaterThanOrEqual(0);
              expect(
                commands.findIndex((args) => args[0] === "logs" && args[1] === "--follow"),
              ).toBeGreaterThan(startRead);
              expect(commands.some((args) => args[0] === "exec")).toBe(true);
            }),
          ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
      );

    it.effect("bounds helper creation and still removes the helper by name afterwards", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "docker-helper-create-timeout-",
          });
          const creating = yield* Deferred.make<void>();
          const commands: string[][] = [];
          const killed = yield* Deferred.make<void>();
          const present = yield* Ref.make(false);
          const warning =
            "WARNING: The requested image's platform does not match the host platform";
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command))
                return yield* Effect.die("Unexpected command");
              commands.push(command.args.map(String));
              const create = command.args[0] === "create";
              if (create) yield* Deferred.succeed(creating, undefined);
              const missing = command.args[0] === "rm" && !(yield* Ref.getAndSet(present, false));
              const exitCode = create
                ? Effect.never
                : Effect.succeed(ChildProcessSpawner.ExitCode(missing ? 1 : 0));
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(0),
                // The daemon never answers the create.
                exitCode,
                exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
                isRunning: Effect.succeed(create),
                kill: () => (create ? Deferred.succeed(killed, undefined) : Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: create
                  ? Stream.succeed(new TextEncoder().encode(`${warning}\n`)).pipe(
                      Stream.concat(Stream.fromEffect(Deferred.await(killed)).pipe(Stream.drain)),
                    )
                  : missing
                    ? Stream.succeed(new TextEncoder().encode("No such container\n"))
                    : Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
          );
          const owner = yield* Scope.fork(yield* Scope.Scope);
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId: "helper-create-timeout",
            instanceId: "database",
            instanceRoot: root,
            root,
            cacheRoot: path.join(root, "cache"),
            fs,
            path,
            crypto,
            digest,
            spawner,
            container: {
              prepare: () => Effect.void,
              prepareImage: (image) => Effect.succeed(image),
              ensureImage: (image) => Effect.succeed({ image, pulled: false }),
              launch: () => Effect.die("unused"),
              launchCommand: () => Effect.die("unused"),
            },
          }).pipe(Scope.provide(owner));
          yield* storage.prepare(selection.database);
          const operation = yield* storage
            .removeData(selection.database)
            .pipe(Effect.flip, Effect.forkScoped);
          yield* Deferred.await(creating);
          yield* TestClock.adjust("30 seconds");
          const failure = yield* Fiber.join(operation);
          expect(failure.message).toBe(
            `Database helper was not created within 30 seconds: ${warning}`,
          );
          expect(yield* Deferred.isDone(killed)).toBe(true);
          const create = commands.find((args) => args[0] === "create");
          const name = create?.[create.indexOf("--name") + 1];
          expect(name).toMatch(/^supabase-db-helper-/u);
          expect(commands.some((args) => args[0] === "start")).toBe(false);
          /* The daemon finishes the create after the failure cleanup found nothing to remove. */
          yield* Ref.set(present, true);
          yield* Scope.close(owner, Exit.void);
          expect(commands.filter((args) => args[0] === "rm")).toEqual([
            ["rm", "-f", name],
            ["rm", "-f", name],
          ]);
          expect(yield* Ref.get(present)).toBe(false);
        }),
      ).pipe(
        Effect.provide([Layer.merge(NodeServices.layer, NodeCrypto.layer), TestClock.layer()]),
      ),
    );

    it.live("starts a storage helper with the mirror image selected during preparation", () => {
      const engine = fakeHelperEngine();
      return Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "storage-helper-mirror-" });
          const storageRoot = path.join(root, "state", "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const instanceRoot = path.join(storageRoot, "database");
          yield* fs.makeDirectory(instanceRoot, { recursive: true });
          const container = yield* makeContainerRuntime({
            target: dockerTarget,
            root,
            imageMirrors: () => [helperMirror],
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId: "storage-helper-mirror",
            instanceId: "database",
            instanceRoot,
            root: storageRoot,
            cacheRoot,
            fs,
            path,
            crypto,
            digest,
            container,
            spawner,
          });

          yield* storage.prepare(selection.database);
          yield* storage.removeData(selection.database);

          const create = engine.commands.find((args) => args[0] === "create");
          const shellIndex = create?.indexOf("/bin/sh") ?? -1;
          expect(create?.[shellIndex - 1]).toBe(helperMirror);
          expect(
            engine.commands.filter((args) => args[0] === "pull").map((args) => args.at(-1)),
          ).toEqual([expect.stringContaining("ghcr.io/supabase/cli/postgres:"), helperMirror]);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, engine.layer)));
    });

    const silentExecStorage = Effect.fn("StorageTest.silentExecStorage")(function* (
      kind: "shared" | "per-storage",
    ) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "storage-helper-silent-" });
      const storageRoot = path.join(root, "state", "stack", "data");
      const instanceRoot = path.join(storageRoot, "database");
      yield* fs.makeDirectory(instanceRoot, { recursive: true });
      const container = yield* makeContainerRuntime({
        target: dockerTarget,
        root,
        imageMirrors: () => [helperMirror],
      });
      const helpers = yield* makeDockerHelperRegistry(yield* crypto.uuidV4());
      return yield* makeDockerDatabaseStorage({
        runtime: "docker",
        target: dockerTarget,
        stackId: "storage-helper-silent",
        instanceId: "database",
        instanceRoot,
        root: storageRoot,
        cacheRoot: path.join(root, "cache"),
        fs,
        path,
        crypto,
        digest: yield* Digest.Digest,
        container,
        spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        ...(kind === "shared" ? { helpers } : {}),
      });
    });
    const engineVerbs = (engine: ReturnType<typeof fakeHelperEngine>, verb: string) =>
      engine.commands.filter((args) => args[0] === verb);
    const silentExecLayer = (engine: ReturnType<typeof fakeHelperEngine>) =>
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, engine.layer);

    for (const kind of ["shared", "per-storage"] as const) {
      it.live(
        `retries a silent ${kind} helper exec failure on a fresh helper once the helper is gone`,
        () => {
          const engine = fakeHelperEngine();
          return Effect.scoped(
            Effect.gen(function* () {
              const storage = yield* silentExecStorage(kind);
              yield* engine.failNextExecsSilently(1);

              yield* storage.prepare(selection.database);

              expect(engineVerbs(engine, "exec")).toHaveLength(2);
              expect(engineVerbs(engine, "start")).toHaveLength(2);
            }),
          ).pipe(Effect.provide(silentExecLayer(engine)));
        },
      );

      it.live(`replays a silent ${kind} helper exec failure only once`, () => {
        const engine = fakeHelperEngine();
        return Effect.scoped(
          Effect.gen(function* () {
            const storage = yield* silentExecStorage(kind);
            yield* engine.failNextExecsSilently(2);

            const error = yield* Effect.flip(storage.prepare(selection.database));

            expect(error.message).toMatch(/^Helper \S+ stopped during exec: /u);
            expect(engineVerbs(engine, "exec")).toHaveLength(2);
            expect(engineVerbs(engine, "start")).toHaveLength(2);
          }),
        ).pipe(Effect.provide(silentExecLayer(engine)));
      });

      it.live(`reports a silent ${kind} helper exec failure while the helper still runs`, () => {
        const engine = fakeHelperEngine(undefined, { helperSurvivesSilentExit: true });
        return Effect.scoped(
          Effect.gen(function* () {
            const storage = yield* silentExecStorage(kind);
            yield* engine.failNextExecsSilently(1);

            const error = yield* Effect.flip(storage.prepare(selection.database));

            expect(error.message).toBe("Container engine exited with 128");
            expect(engineVerbs(engine, "exec")).toHaveLength(1);
          }),
        ).pipe(Effect.provide(silentExecLayer(engine)));
      });

      it.live(`does not replay a snapshot program whose ${kind} helper was lost`, () => {
        const engine = fakeHelperEngine();
        return Effect.scoped(
          Effect.gen(function* () {
            const storage = yield* silentExecStorage(kind);
            yield* storage.prepare(selection.database);
            const execsBefore = engineVerbs(engine, "exec").length;
            yield* engine.failNextExecsSilently(1);

            yield* Effect.flip(storage.restoreSnapshot(selection.database, "key"));

            const scripts = engineVerbs(engine, "exec").map((args) => args[4]);
            const lostScript = scripts[execsBefore];
            expect(lostScript).toContain("set -eu");
            expect(scripts.filter((script) => script === lostScript)).toHaveLength(1);
          }),
        ).pipe(Effect.provide(silentExecLayer(engine)));
      });
    }

    it.live(
      "abandons a helper removal the daemon never answers and replays on a fresh helper",
      () => {
        const removing = {
          started: Deferred.makeUnsafe<void>(),
          reaped: Deferred.makeUnsafe<void>(),
        };
        const engine = fakeHelperEngine(undefined, { stalledRemoval: removing });
        return Effect.scoped(
          Effect.gen(function* () {
            const storage = yield* silentExecStorage("per-storage");
            yield* engine.failNextExecsSilently(1);

            const operation = yield* storage.prepare(selection.database).pipe(Effect.forkScoped);
            yield* Deferred.await(removing.started);
            yield* TestClock.adjust("10 seconds");
            yield* Fiber.join(operation);

            // The hung engine child is torn down, not left running behind the owner.
            yield* Deferred.await(removing.reaped);

            expect(engineVerbs(engine, "rm").length).toBeGreaterThanOrEqual(2);
            expect(engineVerbs(engine, "exec")).toHaveLength(2);
            expect(engineVerbs(engine, "start")).toHaveLength(2);
          }),
        ).pipe(Effect.provide([silentExecLayer(engine), TestClock.layer()]));
      },
    );

    it.live("round-trips PostgreSQL 15 data with its catalog image", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const helperImage = yield* preparedPostgresImage(database15);
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-pg15-" });
          const storageRoot = path.join(root, "state", "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const sourceRoot = path.join(storageRoot, "source");
          const targetRoot = path.join(storageRoot, "target");
          yield* fs.makeDirectory(sourceRoot, { recursive: true });
          yield* fs.makeDirectory(targetRoot, { recursive: true });
          yield* fs.makeDirectory(cacheRoot, { recursive: true });
          const container = yield* containerRuntime({
            target: dockerTarget,
            root,
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const stackId = `storage-pg15-${yield* crypto.uuidV4()}`;
          const makeStorage = (instanceId: string, instanceRoot: string) =>
            makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId,
              instanceId,
              instanceRoot,
              root: storageRoot,
              cacheRoot,
              fs,
              path,
              crypto,
              digest,
              container,
              spawner,
            });
          const source = yield* makeStorage("source", sourceRoot);
          const target = yield* makeStorage("target", targetRoot);
          const ownerScope = yield* Scope.Scope;
          yield* Scope.addFinalizer(
            ownerScope,
            Effect.gen(function* () {
              yield* source.destroyData(database15).pipe(Effect.ignore);
              yield* target.destroyData(database15).pipe(Effect.ignore);
              const marker = yield* fs
                .readFileString(path.join(sourceRoot, ".supabase-database-storage.json"))
                .pipe(Effect.option);
              if (Option.isSome(marker)) {
                const parsed = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
                  marker.value,
                ).pipe(Effect.option);
                if (Option.isSome(parsed) && parsed.value.volume !== undefined)
                  yield* engine(["volume", "rm", parsed.value.volume]).pipe(Effect.ignore);
              }
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.ignore,
            ),
          );

          yield* source.prepare(database15);
          const sourceMarker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
            yield* fs.readFileString(path.join(sourceRoot, ".supabase-database-storage.json")),
          );
          if (sourceMarker.backend !== "docker" || sourceMarker.volume === undefined)
            return yield* new DockerTestError({ message: "Docker test selected host fallback" });
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${sourceMarker.volume},dst=/store`,
            helperImage,
            "/bin/sh",
            "-c",
            `set -eu; printf 15 > ${quote(`/store/${sourceMarker.namespace}/data/PG_VERSION`)}; printf pg15-source > ${quote(`/store/${sourceMarker.namespace}/data/fixture`)}`,
          ]);
          yield* source.markInitialized(database15);
          yield* fs.writeFileString(
            path.join(sourceRoot, ".supabase-database-ready.json"),
            `{"runtime":"docker","profile":"supabase"}`,
          );
          yield* source.saveSnapshot(database15, "restore-me");

          yield* target.prepare(database15);
          expect(yield* target.restoreSnapshot(database15, "restore-me")).toBe(true);
          const targetMarker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
            yield* fs.readFileString(path.join(targetRoot, ".supabase-database-storage.json")),
          );
          expect(targetMarker.volume).toBe(sourceMarker.volume);
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${sourceMarker.volume},dst=/store,volume-subpath=${targetMarker.namespace}/data`,
            helperImage,
            "/bin/sh",
            "-c",
            'test "$(cat /store/PG_VERSION)" = 15 && test "$(cat /store/fixture)" = pg15-source',
          ]);
          yield* target.destroyData(database15);
          yield* source.destroyData(database15);
          yield* engine(["volume", "rm", sourceMarker.volume]);
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live("round-trips stopped data and protects managed namespaces", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const helperImage = yield* preparedPostgresImage(selection.database);
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-" });
          const stateRoot = path.join(root, "state");
          const storageRoot = path.join(stateRoot, "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const sourceRoot = path.join(storageRoot, "source");
          const targetRoot = path.join(storageRoot, "target");
          yield* fs.makeDirectory(sourceRoot, { recursive: true });
          yield* fs.makeDirectory(targetRoot, { recursive: true });
          yield* fs.makeDirectory(cacheRoot, { recursive: true });
          const container = yield* containerRuntime({
            target: dockerTarget,
            root,
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const makeStorageAt = (
            instanceId: string,
            instanceRoot: string,
            storageRootValue: string,
            cacheRootValue: string,
          ) =>
            makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId: "storage-test",
              instanceId,
              instanceRoot,
              root: storageRootValue,
              cacheRoot: cacheRootValue,
              fs,
              path,
              crypto,
              digest,
              container,
              spawner,
            });
          const makeStorage = (instanceId: string, instanceRoot: string) =>
            makeStorageAt(instanceId, instanceRoot, storageRoot, cacheRoot);
          const source = yield* makeStorage("source", sourceRoot);
          const target = yield* makeStorage("target", targetRoot);
          const ownerScope = yield* Scope.Scope;
          yield* Scope.addFinalizer(
            ownerScope,
            Effect.gen(function* () {
              yield* source.destroyData(selection.database).pipe(Effect.ignore);
              yield* target.destroyData(selection.database).pipe(Effect.ignore);
              const marker = yield* fs
                .readFileString(path.join(sourceRoot, ".supabase-database-storage.json"))
                .pipe(Effect.option);
              if (Option.isSome(marker)) {
                const parsed = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
                  marker.value,
                ).pipe(Effect.option);
                if (Option.isSome(parsed) && parsed.value.volume !== undefined)
                  yield* engine(["volume", "rm", parsed.value.volume]).pipe(Effect.ignore);
              }
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.ignore,
            ),
          );
          yield* source.prepare(selection.database);
          const sourceMarker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
            yield* fs.readFileString(path.join(sourceRoot, ".supabase-database-storage.json")),
          );
          if (sourceMarker.backend !== "docker" || sourceMarker.volume === undefined)
            return yield* new DockerTestError({ message: "Docker test selected host fallback" });
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${sourceMarker.volume},dst=/store`,
            helperImage,
            "/bin/sh",
            "-c",
            `set -eu; printf 17 > ${quote(`/store/${sourceMarker.namespace}/data/PG_VERSION`)}; printf source > ${quote(`/store/${sourceMarker.namespace}/data/fixture`)}; /usr/bin/busybox setfattr -n user.storage-smoke -v preserved ${quote(`/store/${sourceMarker.namespace}/data/fixture`)}`,
          ]);
          yield* source.markInitialized(selection.database);
          yield* fs.writeFileString(
            path.join(sourceRoot, ".supabase-database-ready.json"),
            `{"runtime":"docker","profile":"supabase"}`,
          );
          yield* source.saveSnapshot(selection.database, "roundtrip");

          const copiedRoot = path.join(root, "copied-state", "stack", "data", "source");
          const copiedStorageRoot = path.join(root, "copied-state", "stack", "data");
          const copiedCacheRoot = path.join(root, "copied-cache");
          yield* fs.makeDirectory(copiedRoot, { recursive: true });
          yield* fs.makeDirectory(copiedCacheRoot, { recursive: true });
          yield* fs.writeFileString(
            path.join(copiedRoot, ".supabase-database-storage.json"),
            yield* fs.readFileString(path.join(sourceRoot, ".supabase-database-storage.json")),
          );
          const copied = yield* makeStorageAt(
            "source",
            copiedRoot,
            copiedStorageRoot,
            copiedCacheRoot,
          );
          const mountError = yield* copied.mount(selection.database).pipe(Effect.flip);
          expect(mountError.message).toContain("another state directory");
          const removeError = yield* copied.removeData(selection.database).pipe(Effect.flip);
          expect(removeError.message).toContain("another state directory");
          const destroyError = yield* copied.destroyData(selection.database).pipe(Effect.flip);
          expect(destroyError.message).toContain("another state directory");
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${sourceMarker.volume},dst=/store`,
            helperImage,
            "/bin/sh",
            "-c",
            `test "$(cat /store/${sourceMarker.namespace}/data/fixture)" = source`,
          ]);

          yield* target.prepare(selection.database);
          expect(yield* target.restoreSnapshot(selection.database, "roundtrip")).toBe(true);
          const targetMarker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
            yield* fs.readFileString(path.join(targetRoot, ".supabase-database-storage.json")),
          );
          expect(targetMarker.volume).toBe(sourceMarker.volume);
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${sourceMarker.volume},dst=/store,volume-subpath=${targetMarker.namespace}/data`,
            helperImage,
            "/bin/sh",
            "-c",
            `set -eu; test "$(cat /store/fixture)" = source; /usr/bin/busybox setfattr -x user.storage-smoke /store/fixture`,
          ]);

          yield* target.removeData(selection.database);
          const resetMarker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
            yield* fs.readFileString(path.join(targetRoot, ".supabase-database-storage.json")),
          );
          expect(resetMarker.volume).toBe(sourceMarker.volume);
          expect(resetMarker.initialized).toBe(false);

          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${sourceMarker.volume},dst=/store`,
            helperImage,
            "/bin/sh",
            "-c",
            'descriptor=$(/usr/bin/busybox find /store -name descriptor.json -print -quit); printf corrupt > "$descriptor"',
          ]);
          const corrupt = yield* Effect.isFailure(
            target.restoreSnapshot(selection.database, "roundtrip"),
          );
          expect(corrupt).toBe(true);
          yield* source.saveSnapshot(selection.database, "roundtrip");

          yield* target.restoreSnapshot(selection.database, "roundtrip");
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${sourceMarker.volume},dst=/store`,
            helperImage,
            "/bin/sh",
            "-c",
            `rm -rf ${quote(`/store/${targetMarker.namespace}/data`)}`,
          ]);
          const missing = yield* target.prepare(selection.database).pipe(Effect.exit);
          expect(missing).toSatisfy((exit) => Exit.isFailure(exit));

          yield* target.removeData(selection.database);
          yield* source.saveSnapshot(selection.database, "retention-first");
          yield* source.saveSnapshot(selection.database, "retention-second");
          yield* source.saveSnapshot(selection.database, "retention-third");
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${sourceMarker.volume},dst=/store`,
            helperImage,
            "/bin/sh",
            "-c",
            `test "$(/usr/bin/busybox find ${quote(`/store/${sourceMarker.cacheNamespace}/entries`)} -mindepth 1 -maxdepth 1 -type d | /usr/bin/busybox wc -l)" -eq 3`,
          ]);
          expect(yield* target.restoreSnapshot(selection.database, "roundtrip")).toBe(false);
          yield* source.saveSnapshot(selection.database, "roundtrip");
          yield* source.destroyData(selection.database);
          expect(yield* target.restoreSnapshot(selection.database, "roundtrip")).toBe(true);
          yield* target.destroyData(selection.database);
          yield* engine(["volume", "rm", sourceMarker.volume]);
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live("labels its volume with the configured test run", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-test-run-" });
          const storageRoot = path.join(root, "state", "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const instanceRoot = path.join(storageRoot, "database");
          yield* fs.makeDirectory(instanceRoot, { recursive: true });
          const container = yield* containerRuntime({
            target: dockerTarget,
            root,
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const stackId = `storage-test-run-${yield* crypto.uuidV4()}`;
          const testRunId = `storage-test-run-${(yield* crypto.uuidV4()).slice(0, 8)}`;
          // This run id overrides the ambient one, so the shared run teardown never sees the volume.
          yield* Effect.addFinalizer(() => removeTestRunVolumes(testRunId).pipe(Effect.orDie));
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId,
            instanceId: "database",
            instanceRoot,
            root: storageRoot,
            cacheRoot,
            fs,
            path,
            crypto,
            digest,
            container,
            spawner,
          });
          yield* storage
            .prepare(selection.database)
            .pipe(
              Effect.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnvRecord({ SUPABASE_STACK_TEST_RUN: testRunId }),
                ),
              ),
            );
          const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
            yield* fs.readFileString(path.join(instanceRoot, ".supabase-database-storage.json")),
          );
          if (marker.backend !== "docker" || marker.volume === undefined)
            return yield* new DockerTestError({ message: "Docker test selected host fallback" });
          const labels = yield* engine([
            "volume",
            "inspect",
            "--format",
            '{{ index .Labels "com.supabase.stack-test-run" }}',
            marker.volume,
          ]);
          expect(labels).toBe(testRunId);
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live("removes an unprepared storage without requiring Docker", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-empty-" });
          const instanceRoot = path.join(root, "state", "stack", "data", "empty");
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId: "storage-empty-test",
            instanceId: "empty",
            instanceRoot,
            root: path.join(root, "state", "stack", "data"),
            cacheRoot: path.join(root, "cache"),
            fs,
            path,
            crypto,
            digest,
            container: undefined,
            spawner,
          });
          yield* storage.removeData(selection.database);
          yield* storage.destroyData(selection.database);
          expect(yield* fs.exists(path.join(instanceRoot, ".supabase-database-storage.json"))).toBe(
            false,
          );
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live(
      "keeps the prior marker decodable when a real kill lands between staging and publishing an update",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const crypto = yield* SecureRandom.SecureRandom;
            const digest = yield* Digest.Digest;
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-crash-" });
            const instanceRoot = path.join(root, "state", "stack", "data", "crash");
            const dataRoot = path.join(root, "state", "stack", "data");
            const cacheRoot = path.join(root, "cache");
            yield* fs.makeDirectory(instanceRoot, { recursive: true });
            const markerPath = path.join(instanceRoot, ".supabase-database-storage.json");
            const helperImage = yield* preparedPostgresImage(selection.database).pipe(
              phaseDeadline("helper image preparation", 10),
            );
            const storage = yield* makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId: "storage-crash-test",
              instanceId: "crash",
              instanceRoot,
              root: dataRoot,
              cacheRoot,
              fs,
              path,
              crypto,
              digest,
              container: yield* containerRuntime({
                target: dockerTarget,
                root: instanceRoot,
              }),
              spawner,
            });
            // Removes the real volume the seeding step below creates, rather than leaving it for
            // the global test-run teardown, since a container that mounted it may not yet be
            // reaped by the time that teardown runs.
            yield* Effect.addFinalizer(() =>
              storage
                .destroyData(selection.database)
                .pipe(Effect.ignore, phaseDeadline("destroyData cleanup"), Effect.orDie),
            );
            yield* storage.prepare(selection.database).pipe(phaseDeadline("prepare"));
            const before = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
              yield* fs.readFileString(markerPath),
            );
            expect(before.initialized).toBe(false);
            if (before.backend !== "docker" || before.volume === undefined)
              return yield* new DockerTestError({ message: "Docker test selected host fallback" });
            const volume = before.volume;
            // The writer below is killed, not interrupted, so its own one-off helper container (the
            // PG_VERSION check's, and any the killed markInitialized retry below starts) never runs
            // its own cleanup; removed here instead of leaving it attached when `destroyData` above
            // (registered first, so it runs after this) tries to remove the volume.
            yield* Effect.addFinalizer(() =>
              engine(["ps", "--all", "--quiet", "--filter", `volume=${volume}`]).pipe(
                Effect.flatMap((listed) => {
                  const ids = listed
                    .split("\n")
                    .map((line) => line.trim())
                    .filter((line) => line.length > 0);
                  return ids.length === 0
                    ? Effect.void
                    : engine(["rm", "--force", ...ids]).pipe(Effect.asVoid);
                }),
                Effect.ignore,
                phaseDeadline(`helper container cleanup for volume ${volume}`),
                Effect.orDie,
              ),
            );
            // `markInitialized` (below, and inside the killed writer) checks this file through a
            // helper container; this test is about the marker's own crash-safety, not PostgreSQL's,
            // so it is seeded directly rather than through a real database launch.
            yield* engine([
              "run",
              "--rm",
              "--mount",
              `type=volume,src=${before.volume},dst=/store`,
              helperImage,
              "/bin/sh",
              "-c",
              `set -eu; mkdir -p ${quote(`/store/${before.namespace}/data`)}; printf 17 > ${quote(`/store/${before.namespace}/data/PG_VERSION`)}`,
            ]).pipe(phaseDeadline(`PG_VERSION seed in volume ${volume}`));

            const writer = yield* spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [dockerStoragePublishLoopFixture, instanceRoot, dataRoot, cacheRoot],
                { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
              ),
            );
            const ready = yield* Deferred.make<void>();
            const stderr = yield* Ref.make("");
            const diagnostics = yield* writer.stderr.pipe(
              Stream.decodeText,
              Stream.runForEach((chunk) => Ref.update(stderr, (text) => text + chunk)),
              Effect.forkScoped,
            );
            const output = yield* writer.stdout.pipe(
              Stream.decodeText,
              Stream.splitLines,
              Stream.tap((line) =>
                line === "about-to-publish" ? Deferred.succeed(ready, undefined) : Effect.void,
              ),
              Stream.runDrain,
              Effect.forkScoped,
            );
            const writerFailure = (reason: string) =>
              Ref.get(stderr).pipe(
                Effect.flatMap((text) =>
                  Effect.fail(new PublishBarrierError({ message: `${reason}: ${text}` })),
                ),
              );
            // The fixture announces this boundary itself, right before the real rename call;
            // killing here lands in the staging-to-publish gap on every run, not "most of the time".
            yield* Deferred.await(ready).pipe(
              Effect.raceFirst(
                writer.exitCode.pipe(
                  Effect.matchEffect({
                    onFailure: (cause) =>
                      writerFailure(`Writer exited before readiness: ${String(cause)}`),
                    onSuccess: (code) => writerFailure(`Writer exited before readiness (${code})`),
                  }),
                ),
              ),
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () => writerFailure("Writer did not reach the publish boundary"),
              }),
            );
            yield* Effect.sync(() => process.kill(Number(writer.pid), "SIGKILL"));
            yield* writer.exitCode.pipe(Effect.ignore, phaseDeadline("killed writer exit"));
            yield* Fiber.join(output).pipe(phaseDeadline("killed writer stdout close"));
            yield* Fiber.join(diagnostics).pipe(phaseDeadline("killed writer stderr close"));

            // The killed writer never reached the rename: the prior marker is untouched, and only
            // its staging file, never a partial target, is left behind.
            const afterKill = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
              yield* fs.readFileString(markerPath),
            );
            expect(afterKill).toEqual(before);
            expect(
              (yield* fs.readDirectory(instanceRoot)).filter((entry) => entry.endsWith(".tmp")),
            ).toHaveLength(1);

            yield* storage
              .markInitialized(selection.database)
              .pipe(phaseDeadline("markInitialized retry"));
            const afterRetry = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
              yield* fs.readFileString(markerPath),
            );
            expect(afterRetry.initialized).toBe(true);
          }),
        ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
      20_000,
    );

    it.live("refuses to start unmarked data and removes it through the helper on destroy", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const helperImage = yield* preparedPostgresImage(selection.database);
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-unmarked-" });
          const storageRoot = path.join(root, "state", "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const instanceRoot = path.join(storageRoot, "unmarked");
          const dataRoot = path.join(instanceRoot, "data");
          const checkpointsRoot = path.join(instanceRoot, ".supabase-snapshots");
          yield* fs.makeDirectory(path.join(dataRoot, "base"), { recursive: true });
          yield* fs.writeFileString(path.join(dataRoot, "base", "fixture"), "unmarked");
          yield* fs.makeDirectory(path.join(checkpointsRoot, "entries", "checkpoint", "data"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(checkpointsRoot, "entries", "checkpoint", "data", "PG_VERSION"),
            "17",
          );
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=bind,src=${instanceRoot},dst=/instance`,
            helperImage,
            "/bin/sh",
            "-c",
            "chown -R 100:101 /instance/data /instance/.supabase-snapshots; chmod -R 700 /instance/data /instance/.supabase-snapshots",
          ]);
          const container = yield* containerRuntime({
            target: dockerTarget,
            root,
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId: `storage-unmarked-${yield* crypto.uuidV4()}`,
            instanceId: "unmarked",
            instanceRoot,
            root: storageRoot,
            cacheRoot,
            fs,
            path,
            crypto,
            digest,
            container,
            spawner,
          });
          const markerPath = path.join(instanceRoot, ".supabase-database-storage.json");

          const failure = yield* storage.prepare(selection.database).pipe(Effect.flip);
          expect(failure.message).toContain("without a storage marker");
          expect(yield* fs.exists(markerPath)).toBe(false);

          yield* storage.destroyData(selection.database);
          expect(yield* fs.exists(dataRoot)).toBe(false);
          expect(yield* fs.exists(checkpointsRoot)).toBe(false);
          expect(yield* fs.exists(markerPath)).toBe(false);
          yield* fs.remove(cacheRoot, { recursive: true, force: true });
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live("refuses to adopt unmarked Docker data at startup", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-unmarked-" });
          const storageRoot = path.join(root, "state", "stack", "data");
          const instanceRoot = path.join(storageRoot, "unmarked");
          const dataRoot = path.join(instanceRoot, "data");
          yield* fs.makeDirectory(dataRoot, { recursive: true });
          yield* fs.writeFileString(path.join(dataRoot, "PG_VERSION"), "17\n");
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId: "storage-docker-unmarked",
            instanceId: "unmarked",
            instanceRoot,
            root: storageRoot,
            cacheRoot: path.join(root, "cache"),
            fs,
            path,
            crypto,
            digest,
            container: yield* containerRuntime({
              target: dockerTarget,
              root,
            }),
            spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          });

          const failure = yield* storage.prepare(selection.database).pipe(Effect.flip);
          expect(failure.message).toContain("without a storage marker");
          expect(yield* fs.exists(path.join(instanceRoot, ".supabase-database-storage.json"))).toBe(
            false,
          );
          expect(yield* fs.readFileString(path.join(dataRoot, "PG_VERSION"))).toBe("17\n");
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    for (const kind of ["shared", "per-storage"] as const)
      it.live(`recovers after its ${kind} helper is removed externally`, () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const crypto = yield* SecureRandom.SecureRandom;
            const digest = yield* Digest.Digest;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-helper-" });
            const storageRoot = path.join(root, "state", "stack", "data");
            const cacheRoot = path.join(root, "cache");
            const instanceRoot = path.join(storageRoot, "recovery");
            yield* fs.makeDirectory(instanceRoot, { recursive: true });
            yield* fs.makeDirectory(cacheRoot, { recursive: true });
            const container = yield* containerRuntime({
              target: dockerTarget,
              root,
            });
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const stackId = `storage-helper-recovery-${yield* crypto.uuidV4()}`;
            const instanceId = "recovery";
            const helperScope = yield* Scope.make();
            yield* Effect.addFinalizer(() => Scope.close(helperScope, Exit.void));
            const helperRegistry = yield* makeDockerHelperRegistry(yield* crypto.uuidV4()).pipe(
              Effect.provideService(Scope.Scope, helperScope),
            );
            const storage = yield* makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId,
              instanceId,
              instanceRoot,
              root: storageRoot,
              cacheRoot,
              fs,
              path,
              crypto,
              digest,
              container,
              spawner,
              ...(kind === "shared" ? { helpers: helperRegistry } : {}),
            });
            yield* storage.prepare(selection.database);
            const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
              yield* fs.readFileString(path.join(instanceRoot, ".supabase-database-storage.json")),
            );
            const volume = marker.volume;
            if (volume === undefined)
              return yield* new DockerTestError({ message: "Docker storage volume missing" });
            const helpers = yield* engine([
              "ps",
              "--filter",
              "label=com.supabase.stack=" + stackId,
              "--format",
              "{{.Names}}",
            ]);
            const helper = helpers.split("\n").find((name) => name.length > 0);
            if (helper === undefined)
              return yield* new DockerTestError({ message: "Owned helper was not discoverable" });
            yield* engine(["rm", "-f", helper]);
            yield* storage.prepare(selection.database);
            yield* storage.destroyData(selection.database);
            yield* Scope.close(helperScope, Exit.void);
            yield* engine(["volume", "rm", volume]);
          }),
        ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
      );

    it.live("keeps another owner's volume helper running when one owner closes", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "docker-storage-helper-owner-",
          });
          const storageRoot = path.join(root, "state", "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const instanceRoot = path.join(storageRoot, "database");
          yield* fs.makeDirectory(instanceRoot, { recursive: true });
          yield* fs.makeDirectory(cacheRoot, { recursive: true });
          const container = yield* containerRuntime({
            target: dockerTarget,
            root,
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const stackId = `storage-helper-owner-${yield* crypto.uuidV4()}`;
          const firstScope = yield* Scope.make();
          const secondScope = yield* Scope.make();
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* Scope.close(secondScope, Exit.void);
              yield* Scope.close(firstScope, Exit.void);
              const markerText = yield* fs
                .readFileString(path.join(instanceRoot, ".supabase-database-storage.json"))
                .pipe(Effect.option);
              if (Option.isNone(markerText)) return;
              const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
                markerText.value,
              ).pipe(Effect.option);
              if (Option.isSome(marker) && marker.value.volume !== undefined)
                yield* engine(["volume", "rm", marker.value.volume]).pipe(Effect.ignore);
            }).pipe(Effect.ignore),
          );
          const firstHelpers = yield* makeDockerHelperRegistry("first-owner").pipe(
            Effect.provideService(Scope.Scope, firstScope),
          );
          const secondHelpers = yield* makeDockerHelperRegistry("second-owner").pipe(
            Effect.provideService(Scope.Scope, secondScope),
          );
          const makeStorage = (helpers: DockerHelperRegistry) =>
            makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId,
              instanceId: "database",
              instanceRoot,
              root: storageRoot,
              cacheRoot,
              fs,
              path,
              crypto,
              digest,
              container,
              spawner,
              helpers,
            });
          const firstStorage = yield* makeStorage(firstHelpers).pipe(
            Effect.provideService(Scope.Scope, firstScope),
          );
          const secondStorage = yield* makeStorage(secondHelpers).pipe(
            Effect.provideService(Scope.Scope, secondScope),
          );
          yield* firstStorage.prepare(selection.database);
          yield* secondStorage.prepare(selection.database);
          const runningHelpers = (yield* engine([
            "ps",
            "--filter",
            `label=com.supabase.stack=${stackId}`,
            "--format",
            "{{.Names}}",
          ]))
            .split("\n")
            .filter((name) => name.length > 0);
          expect(runningHelpers).toHaveLength(2);

          yield* Scope.close(firstScope, Exit.void);
          const remainingHelpers = (yield* engine([
            "ps",
            "--filter",
            `label=com.supabase.stack=${stackId}`,
            "--format",
            "{{.Names}}",
          ]))
            .split("\n")
            .filter((name) => name.length > 0);
          expect(remainingHelpers).toHaveLength(1);
          expect(runningHelpers).toContain(remainingHelpers[0]);
          yield* secondStorage.prepare(selection.database);
          yield* secondStorage.destroyData(selection.database);
          yield* Scope.close(secondScope, Exit.void);
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live("destroys an initialized storage after its volume is removed", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const helperImage = yield* preparedPostgresImage(selection.database);
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-missing-" });
          const storageRoot = path.join(root, "state", "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const instanceRoot = path.join(storageRoot, "missing");
          yield* fs.makeDirectory(instanceRoot, { recursive: true });
          yield* fs.makeDirectory(cacheRoot, { recursive: true });
          const container = yield* containerRuntime({
            target: dockerTarget,
            root,
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const stackId = `storage-missing-${yield* crypto.uuidV4()}`;
          const makeStorage = () =>
            makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId,
              instanceId: "missing",
              instanceRoot,
              root: storageRoot,
              cacheRoot,
              fs,
              path,
              crypto,
              digest,
              container,
              spawner,
            });
          let volume: string | undefined;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const storage = yield* makeStorage();
              yield* storage.prepare(selection.database);
              const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
                yield* fs.readFileString(
                  path.join(instanceRoot, ".supabase-database-storage.json"),
                ),
              );
              volume = marker.volume;
              if (volume === undefined)
                return yield* new DockerTestError({ message: "Docker storage volume missing" });
              const mount = yield* storage.mount(selection.database);
              if (mount.type !== "volume" || mount.volumeSubpath === undefined)
                return yield* new DockerTestError({ message: "Docker volume backend unavailable" });
              yield* engine([
                "run",
                "--rm",
                "--mount",
                `type=volume,src=${volume},dst=/data,volume-subpath=${mount.volumeSubpath}`,
                helperImage,
                "/bin/sh",
                "-c",
                "printf 17 > /data/PG_VERSION",
              ]);
              yield* storage.markInitialized(selection.database);
            }),
          );
          if (volume === undefined)
            return yield* new DockerTestError({ message: "Missing volume" });
          const removedVolume = volume;
          yield* engine(["volume", "rm", removedVolume]);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const storage = yield* makeStorage();
              const prepare = yield* storage.prepare(selection.database).pipe(Effect.exit);
              expect(prepare).toSatisfy((exit) => Exit.isFailure(exit));
              const removeError = yield* storage.removeData(selection.database).pipe(Effect.flip);
              expect(removeError.message).toMatch(/no such volume/iu);
              expect(
                yield* engine(["volume", "inspect", removedVolume]).pipe(Effect.exit),
              ).toSatisfy((exit) => Exit.isFailure(exit));
              expect(yield* storage.destroyData(selection.database).pipe(Effect.exit)).toSatisfy(
                (exit) => Exit.isSuccess(exit),
              );
            }),
          );
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live(
      "destroys the owned namespace in the shared volume after its on-disk marker is deleted, using the identity resolved in memory",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const crypto = yield* SecureRandom.SecureRandom;
            const digest = yield* Digest.Digest;
            const helperImage = yield* preparedPostgresImage(selection.database);
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-no-marker-" });
            const storageRoot = path.join(root, "state", "stack", "data");
            const cacheRoot = path.join(root, "cache");
            const instanceRoot = path.join(storageRoot, "sleeping");
            yield* fs.makeDirectory(instanceRoot, { recursive: true });
            yield* fs.makeDirectory(cacheRoot, { recursive: true });
            const container = yield* containerRuntime({
              target: dockerTarget,
              root,
            });
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const stackId = `storage-no-marker-${yield* crypto.uuidV4()}`;
            // One storage object spans the whole case, the way an Owner keeps one per instance for
            // the stack's lifetime: its resolved identity stays in memory across the sleep below.
            const storage = yield* makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId,
              instanceId: "sleeping",
              instanceRoot,
              root: storageRoot,
              cacheRoot,
              fs,
              path,
              crypto,
              digest,
              container,
              spawner,
            });
            yield* storage.prepare(selection.database);
            const markerPath = path.join(instanceRoot, ".supabase-database-storage.json");
            const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
              yield* fs.readFileString(markerPath),
            );
            if (marker.backend !== "docker" || marker.volume === undefined)
              return yield* new DockerTestError({ message: "Docker test selected host fallback" });
            const volume = marker.volume;
            const mount = yield* storage.mount(selection.database);
            if (mount.type !== "volume" || mount.volumeSubpath === undefined)
              return yield* new DockerTestError({ message: "Docker volume backend unavailable" });
            yield* engine([
              "run",
              "--rm",
              "--mount",
              `type=volume,src=${volume},dst=/data,volume-subpath=${mount.volumeSubpath}`,
              helperImage,
              "/bin/sh",
              "-c",
              "printf 17 > /data/PG_VERSION",
            ]);
            yield* storage.markInitialized(selection.database);

            // The database sleeps (the registered instance stays stopped); its storage object keeps
            // running, so this is the only change: the registration's on-disk marker is now gone.
            yield* fs.remove(markerPath);

            yield* storage.destroyData(selection.database);

            const remaining = yield* engine([
              "run",
              "--rm",
              "--mount",
              `type=volume,src=${volume},dst=/store`,
              helperImage,
              "/bin/sh",
              "-c",
              `[ -e ${quote(`/store/${marker.namespace}`)} ] && echo present || echo absent`,
            ]);
            expect(remaining.trim()).toBe("absent");
            yield* engine(["volume", "rm", volume]);
          }),
        ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live(
      "destroys the owned namespace after its whole state root is deleted, with no filesystem dependency for an identity already resolved in memory",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const crypto = yield* SecureRandom.SecureRandom;
            const digest = yield* Digest.Digest;
            const helperImage = yield* preparedPostgresImage(selection.database);
            // `root` is deleted entirely below; nest it under the scope's own temp dir so the test
            // framework's own cleanup of that outer, still-present directory does not fail.
            const tempDir = yield* fs.makeTempDirectoryScoped({
              prefix: "docker-storage-no-root-",
            });
            const root = path.join(tempDir, "state-root");
            const storageRoot = path.join(root, "state", "stack", "data");
            const cacheRoot = path.join(root, "cache");
            const instanceRoot = path.join(storageRoot, "sleeping");
            yield* fs.makeDirectory(instanceRoot, { recursive: true });
            yield* fs.makeDirectory(cacheRoot, { recursive: true });
            const container = yield* containerRuntime({
              target: dockerTarget,
              root,
            });
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const stackId = `storage-no-root-${yield* crypto.uuidV4()}`;
            // One storage object spans the whole case, the way an Owner keeps one per instance for
            // the stack's lifetime: its resolved identity stays in memory across the sleep below.
            const storage = yield* makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId,
              instanceId: "sleeping",
              instanceRoot,
              root: storageRoot,
              cacheRoot,
              fs,
              path,
              crypto,
              digest,
              container,
              spawner,
            });
            yield* storage.prepare(selection.database);
            const markerPath = path.join(instanceRoot, ".supabase-database-storage.json");
            const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
              yield* fs.readFileString(markerPath),
            );
            if (marker.backend !== "docker" || marker.volume === undefined)
              return yield* new DockerTestError({ message: "Docker test selected host fallback" });
            const volume = marker.volume;
            const mount = yield* storage.mount(selection.database);
            if (mount.type !== "volume" || mount.volumeSubpath === undefined)
              return yield* new DockerTestError({ message: "Docker volume backend unavailable" });
            yield* engine([
              "run",
              "--rm",
              "--mount",
              `type=volume,src=${volume},dst=/data,volume-subpath=${mount.volumeSubpath}`,
              helperImage,
              "/bin/sh",
              "-c",
              "printf 17 > /data/PG_VERSION",
            ]);
            yield* storage.markInitialized(selection.database);

            // The database sleeps; its storage object keeps running (the resolved identity is
            // already in memory), then the whole state root disappears from under the live owner.
            yield* fs.remove(root, { recursive: true, force: true });

            yield* storage.destroyData(selection.database);

            const remaining = yield* engine([
              "run",
              "--rm",
              "--mount",
              `type=volume,src=${volume},dst=/store`,
              helperImage,
              "/bin/sh",
              "-c",
              `[ -e ${quote(`/store/${marker.namespace}`)} ] && echo present || echo absent`,
            ]);
            expect(remaining.trim()).toBe("absent");
            yield* engine(["volume", "rm", volume]);
          }),
        ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live("reopens managed storage and preserves snapshots after source destruction", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const helperImage = yield* preparedPostgresImage(selection.database);
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-reopen-" });
          const stateRoot = path.join(root, "state");
          const storageRoot = path.join(stateRoot, "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const sourceRoot = path.join(storageRoot, "source");
          const targetRoot = path.join(storageRoot, "target");
          yield* fs.makeDirectory(sourceRoot, { recursive: true });
          yield* fs.makeDirectory(targetRoot, { recursive: true });
          yield* fs.makeDirectory(cacheRoot, { recursive: true });
          const container = yield* containerRuntime({
            target: dockerTarget,
            root,
          });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const makeStorageWithCache = (
            instanceId: string,
            instanceRoot: string,
            cacheRootValue: string,
          ) =>
            makeDockerDatabaseStorage({
              runtime: "docker",
              target: dockerTarget,
              stackId: "storage-reopen-test",
              instanceId,
              instanceRoot,
              root: storageRoot,
              cacheRoot: cacheRootValue,
              fs,
              path,
              crypto,
              digest,
              container,
              spawner,
            });
          const makeStorage = (instanceId: string, instanceRoot: string) =>
            makeStorageWithCache(instanceId, instanceRoot, cacheRoot);
          let sourceVolume: string | undefined;
          const ownerScope = yield* Scope.Scope;
          yield* Scope.addFinalizer(
            ownerScope,
            Effect.gen(function* () {
              if (sourceVolume !== undefined) yield* engine(["volume", "rm", sourceVolume]);
              yield* fs.remove(cacheRoot, { recursive: true, force: true });
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.catchCause((cause) => Effect.die(cause)),
            ),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const source = yield* makeStorage("source", sourceRoot);
              yield* source.prepare(selection.database);
              const mount = yield* source.mount(selection.database);
              if (mount.type !== "volume" || mount.volumeSubpath === undefined)
                return yield* new DockerTestError({ message: "Docker volume backend unavailable" });
              const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
                yield* fs.readFileString(path.join(sourceRoot, ".supabase-database-storage.json")),
              );
              sourceVolume = marker.volume;
              if (sourceVolume === undefined)
                return yield* new DockerTestError({ message: "Docker storage volume missing" });
              yield* engine([
                "run",
                "--rm",
                "--mount",
                `type=volume,src=${sourceVolume},dst=/data,volume-subpath=${mount.volumeSubpath}`,
                helperImage,
                "/bin/sh",
                "-c",
                "printf 17 > /data/PG_VERSION; printf reopened > /data/fixture",
              ]);
              yield* source.markInitialized(selection.database);
              yield* fs.writeFileString(
                path.join(sourceRoot, ".supabase-database-ready.json"),
                `{"runtime":"docker","profile":"supabase"}`,
              );
              yield* source.saveSnapshot(selection.database, "reopened");
            }),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const changedCacheRoot = path.join(root, "changed-cache");
              yield* fs.makeDirectory(changedCacheRoot, { recursive: true });
              const changedCache = yield* makeStorageWithCache(
                "source",
                sourceRoot,
                changedCacheRoot,
              );
              yield* changedCache.prepare(selection.database);
              yield* changedCache.removeData(selection.database);
              expect(yield* changedCache.restoreSnapshot(selection.database, "reopened")).toBe(
                false,
              );
              const source = yield* makeStorage("source", sourceRoot);
              yield* source.prepare(selection.database);
              yield* source.removeData(selection.database);
              expect(yield* source.restoreSnapshot(selection.database, "reopened")).toBe(true);
              yield* source.saveSnapshot(selection.database, "reopened-again");
              yield* source.destroyData(selection.database);
              const target = yield* makeStorage("target", targetRoot);
              yield* target.prepare(selection.database);
              expect(yield* target.restoreSnapshot(selection.database, "reopened-again")).toBe(
                true,
              );
              const targetMount = yield* target.mount(selection.database);
              if (targetMount.type !== "volume" || targetMount.volumeSubpath === undefined)
                return yield* new DockerTestError({ message: "Docker target volume unavailable" });
              yield* engine([
                "run",
                "--rm",
                "--mount",
                `type=volume,src=${sourceVolume ?? ""},dst=/data,volume-subpath=${targetMount.volumeSubpath}`,
                helperImage,
                "/bin/sh",
                "-c",
                'test "$(cat /data/fixture)" = reopened',
              ]);
              yield* target.destroyData(selection.database);
            }),
          );
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );

    it.live("resumes unfinished volume data only on the identity its first start recorded", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const crypto = yield* SecureRandom.SecureRandom;
          const digest = yield* Digest.Digest;
          const helperImage = yield* preparedPostgresImage(selection.database);
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-line-" });
          const storageRoot = path.join(root, "state", "stack", "data");
          const cacheRoot = path.join(root, "cache");
          const instanceRoot = path.join(storageRoot, "line");
          yield* fs.makeDirectory(instanceRoot, { recursive: true });
          yield* fs.makeDirectory(cacheRoot, { recursive: true });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const storage = yield* makeDockerDatabaseStorage({
            runtime: "docker",
            target: dockerTarget,
            stackId: `storage-line-${yield* crypto.uuidV4()}`,
            instanceId: "line",
            instanceRoot,
            root: storageRoot,
            cacheRoot,
            fs,
            path,
            crypto,
            digest,
            container: yield* containerRuntime({ target: dockerTarget, root }),
            spawner,
          });
          let volume: string | undefined;
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* storage.destroyData(selection.database).pipe(Effect.ignore);
              if (volume !== undefined) yield* engine(["volume", "rm", volume]).pipe(Effect.ignore);
            }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
          );
          yield* storage.prepare(selection.database);
          const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
            yield* fs.readFileString(path.join(instanceRoot, ".supabase-database-storage.json")),
          );
          volume = marker.volume;
          if (marker.backend !== "docker" || volume === undefined)
            return yield* new DockerTestError({ message: "Docker test selected host fallback" });
          // Stands in for initdb output that an interrupted first start leaves without readiness.
          const writePgVersion = engine([
            "run",
            "--rm",
            "--mount",
            `type=volume,src=${volume},dst=/store`,
            helperImage,
            "/bin/sh",
            "-c",
            `printf 17 > ${quote(`/store/${marker.namespace}/data/PG_VERSION`)}`,
          ]);
          yield* writePgVersion;

          const oriole = orioledb;
          expect((yield* storage.prepare(oriole).pipe(Effect.flip)).message).toContain(
            `initialized by stock PostgreSQL build ${selection.database.upstreamVersion}, but OrioleDB build ${oriole.upstreamVersion} was requested`,
          );
          yield* storage.prepare(selection.database);

          yield* storage.removeData(selection.database);
          yield* storage.prepare(oriole);
          yield* writePgVersion;
          expect((yield* storage.prepare(selection.database).pipe(Effect.flip)).message).toContain(
            `initialized by OrioleDB build ${oriole.upstreamVersion}, but stock PostgreSQL build ${selection.database.upstreamVersion} was requested`,
          );
          yield* storage.prepare(oriole);
        }),
      ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
    );
  },
);

describe("Host database storage", { timeout: 120_000 }, () => {
  it.live("resumes unfinished host data only on the identity its first start recorded", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const digest = yield* Digest.Digest;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-host-line-" });
        const storageRoot = path.join(root, "state", "stack", "data");
        const cacheRoot = path.join(root, "cache");
        const instanceRoot = path.join(storageRoot, "line");
        const data = path.join(instanceRoot, "data");
        // Stands in for initdb output that an interrupted first start leaves without readiness.
        const writePgVersion = fs.writeFileString(path.join(data, "PG_VERSION"), "17\n");
        yield* fs.makeDirectory(data, { recursive: true });
        yield* fs.makeDirectory(cacheRoot, { recursive: true });
        // A host marker keeps the bind-mount backend on volume-capable engines.
        yield* fs.writeFileString(
          path.join(instanceRoot, ".supabase-database-storage.json"),
          yield* Schema.encodeEffect(Schema.fromJsonString(Marker))({
            backend: "host",
            namespace: "instance-storage-host-line-line",
            cacheNamespace: `cache-${"0".repeat(32)}`,
            initialized: false,
          }),
          { mode: 0o600 },
        );
        yield* writePgVersion;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const storage = yield* makeDockerDatabaseStorage({
          runtime: testEngine,
          target: containerTarget,
          stackId: "storage-host-line",
          instanceId: "line",
          instanceRoot,
          root: storageRoot,
          cacheRoot,
          fs,
          path,
          crypto,
          digest,
          container: yield* containerRuntime({ target: containerTarget, root }),
          spawner,
        });
        yield* Effect.addFinalizer(() =>
          storage
            .destroyData(selection.database)
            .pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.ignore,
            ),
        );

        const oriole = orioledb;
        expect((yield* storage.prepare(oriole).pipe(Effect.flip)).message).toContain(
          "PostgreSQL data has no recorded identity, but OrioleDB build",
        );
        expect((yield* storage.prepare(selection.database).pipe(Effect.flip)).message).toContain(
          "PostgreSQL data has no recorded identity, but stock PostgreSQL build",
        );

        // A fresh first start records its identity, so its unfinished data resumes only on it.
        yield* fs.remove(data, { recursive: true });
        yield* storage.prepare(oriole);
        yield* writePgVersion;
        expect((yield* storage.prepare(selection.database).pipe(Effect.flip)).message).toContain(
          `initialized by OrioleDB build ${oriole.upstreamVersion}, but stock PostgreSQL build ${selection.database.upstreamVersion} was requested`,
        );
        yield* storage.prepare(oriole);
        expect(yield* fs.readFileString(path.join(data, "PG_VERSION"))).toBe("17\n");
      }),
    ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );

  it.live("handles root-owned host data through helper operations", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const digest = yield* Digest.Digest;
        const helperImage = yield* preparedPostgresImage(selection.database, containerTarget);
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "docker-storage-host-" });
        const stateRoot = path.join(root, "state");
        const storageRoot = path.join(stateRoot, "stack", "data");
        const cacheRoot = path.join(root, "cache");
        const instanceRoot = path.join(storageRoot, "adopted");
        const dataRoot = path.join(instanceRoot, "data");
        yield* fs.makeDirectory(dataRoot, { recursive: true });
        yield* fs.makeDirectory(cacheRoot, { recursive: true });
        // A storage marker always precedes data on disk; write it directly here to set up
        // a host-backed, initialized instance without going through that normal sequence.
        const initialMarker = yield* Schema.encodeEffect(Schema.fromJsonString(Marker))({
          backend: "host",
          namespace: "instance-storage-host-test-adopted",
          cacheNamespace: `cache-${"0".repeat(32)}`,
          initialized: true,
        });
        yield* fs.writeFileString(
          path.join(instanceRoot, ".supabase-database-storage.json"),
          initialMarker,
          { mode: 0o600 },
        );
        yield* fs.writeFileString(path.join(dataRoot, "PG_VERSION"), "17\n");
        yield* fs.writeFileString(path.join(dataRoot, "fixture"), "adopted");
        yield* recordDatabaseIdentity(
          fs,
          path,
          instanceRoot,
          databaseIdentity(selection.database.upstreamVersion),
        );
        yield* fs.writeFileString(
          path.join(instanceRoot, ".supabase-database-ready.json"),
          `{"runtime":"${testEngine}","profile":"supabase"}`,
        );
        const container = yield* containerRuntime({
          target: containerTarget,
          root,
        });
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* engine([
          "run",
          "--rm",
          "--mount",
          `type=bind,src=${instanceRoot},dst=/instance`,
          helperImage,
          "/bin/sh",
          "-c",
          "chown -R 100:101 /instance/data; chmod 700 /instance/data",
        ]);
        const storage = yield* makeDockerDatabaseStorage({
          runtime: testEngine,
          target: containerTarget,
          stackId: "storage-host-test",
          instanceId: "adopted",
          instanceRoot,
          root: storageRoot,
          cacheRoot,
          fs,
          path,
          crypto,
          digest,
          container,
          spawner,
        });
        const ownerScope = yield* Scope.Scope;
        yield* Scope.addFinalizer(
          ownerScope,
          storage.destroyData(selection.database).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.catchCause((cause) => Effect.die(cause)),
          ),
        );
        yield* storage.prepare(selection.database);
        const marker = yield* Schema.decodeEffect(Schema.fromJsonString(Marker))(
          yield* fs.readFileString(path.join(instanceRoot, ".supabase-database-storage.json")),
        );
        expect(marker.backend).toBe("host");
        expect(marker.initialized).toBe(true);
        const expectedOwnership = yield* engine([
          "run",
          "--rm",
          "--mount",
          `type=bind,src=${instanceRoot},dst=/instance`,
          helperImage,
          "/bin/sh",
          "-c",
          "stat -c '%u:%g' /instance/data/PG_VERSION",
        ]);
        if (process.platform === "linux") expect(expectedOwnership).toBe("100:101");
        yield* storage.saveSnapshot(selection.database, "adopted");
        yield* storage.saveSnapshot(selection.database, "checkpoint", "instance");
        const nativeRoot = path.join(root, "native");
        yield* fs.makeDirectory(path.join(nativeRoot, "data"), { recursive: true });
        yield* fs.writeFileString(path.join(nativeRoot, "data", "PG_VERSION"), "17\n");
        yield* recordDatabaseIdentity(
          fs,
          path,
          nativeRoot,
          databaseIdentity(selection.database.upstreamVersion),
        );
        yield* fs.writeFileString(
          path.join(nativeRoot, ".supabase-database-ready.json"),
          `{"runtime":"native","profile":"supabase"}`,
        );
        const nativeSnapshots = yield* makeDatabaseSnapshots({
          instanceRoot: nativeRoot,
          cacheRoot,
          runtime: "native",
          pin: selection.database,
        });
        yield* nativeSnapshots.saveSnapshot("native");
        yield* fs.remove(path.join(nativeRoot, "data"), { recursive: true });
        expect(yield* nativeSnapshots.restoreSnapshot("native")).toBe(true);
        yield* storage.removeData(selection.database);
        expect(yield* storage.restoreSnapshot(selection.database, "adopted")).toBe(true);
        expect(
          yield* engine([
            "run",
            "--rm",
            "--mount",
            `type=bind,src=${instanceRoot},dst=/instance`,
            helperImage,
            "/bin/sh",
            "-c",
            "stat -c '%u:%g' /instance/data/PG_VERSION",
          ]),
        ).toBe(expectedOwnership);
        yield* storage.removeData(selection.database);
        expect(yield* storage.restoreSnapshot(selection.database, "checkpoint", "instance")).toBe(
          true,
        );
        yield* storage.removeData(selection.database);
        yield* storage.destroyData(selection.database);
        expect(yield* fs.exists(path.join(instanceRoot, ".supabase-database-storage.json"))).toBe(
          true,
        );
        expect(yield* fs.exists(dataRoot)).toBe(false);
        expect(yield* fs.exists(path.join(instanceRoot, ".supabase-snapshots"))).toBe(false);
        yield* fs.remove(cacheRoot, { recursive: true });
      }),
    ).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );
});
