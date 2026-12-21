import { NodeCrypto, NodeHttpClient, NodeServices } from "@effect/platform-node";
import { expect, expectTypeOf, it } from "@effect/vitest";
import {
  Cause,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the test binds a dead owner's exact port.
import * as Net from "node:net";
import {
  create,
  discover,
  find,
  findDeleted,
  open,
  type DatabaseInstance,
  type ServiceCreationInput,
  type ServiceInstance,
  type Stack,
  type StackError,
} from "./effect.ts";
import { initialization, postgres } from "./Commands.ts";
import { fileURLToPath } from "node:url";
import { testEngine } from "../tests/test-engine.ts";
import type { ContainerEngine } from "./runtime/Container.ts";
import { currentRelease, launchHost } from "./HostProcess.ts";
import { bindControl } from "./StackHost.ts";
import * as PromiseApi from "./index.ts";
import * as StackNamespace from "./StackNamespace.ts";
import * as PortReservations from "./namespace/PortReservations.ts";
import { assertOwnerExited, watchLeaseRelease } from "../tests/owner.ts";
import { foreignRelease } from "../tests/release-owner-fixture.ts";
import { engineStub } from "../tests/docker-fixture.ts";
import { destroyTestStack } from "../tests/stack-cleanup.ts";
import { failOnStall } from "../tests/stall-guard.ts";
import { deriveStackId, resolveStackIdentity } from "./identity/Identity.ts";
import { testArtifactCacheRoot } from "../tests/artifact-cache.ts";
import { database15, selection } from "../tests/pins.ts";
import { externalAddress } from "../tests/api-tls.ts";
import { accepts } from "./Ports.ts";

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp);
// Below the stack's native and auto port ranges and every OS ephemeral range, so neither another
// test's auto allocation nor an outbound socket can already hold it.
const FIXED_API_PORT = 9_393;

it.live("registers and discovers saved definitions without inventing live observations", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    const entries = yield* discover(options);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.definition.id).toBe(stack.id);
    expect(entries[0]?.host).toBeUndefined();
    expect(entries[0]?.definition.instances).toEqual([]);
    expect(yield* stack.services.list).toEqual([]);
    expect(yield* stack.composition.describe).toEqual({ members: [], dependencies: [] });
    expect((yield* discover(options))[0]?.host).toBeUndefined();
    const duplicate = yield* Effect.flip(create(options));
    expect(duplicate.message).toContain("already exists");
    const reopened = yield* open({ ...options, id: stack.id });
    expect(reopened.id).toBe(stack.id);
    const missing = yield* Effect.flip(open({ ...options, id: "missing" }));
    expect(missing.message).toContain("does not exist");

    const database = stack.services.create({
      service: "database",
      pin: selection.database,
      config: {
        databasePassword: Redacted.make("test"),
        jwtSecret: Redacted.make("test"),
        jwtExpiry: 3600,
      },
    });
    const rest = stack.services.create({
      service: "rest",
      pin: selection.rest,
      config: { databaseUrl: "postgres://external" },
    });
    expectTypeOf<Effect.Success<typeof database>>().toEqualTypeOf<DatabaseInstance>();
    expectTypeOf<Effect.Success<typeof rest>>().toEqualTypeOf<ServiceInstance<"rest">>();
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("discovers readable stacks past invalid siblings and reports each skipped entry", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-invalid-" });
    const stateRoot = `${root}/state`;
    const stack = yield* create({
      projectRoot: root,
      stateRoot,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    });
    yield* fs.makeDirectory(`${stateRoot}/malformed`);
    yield* fs.writeFileString(`${stateRoot}/malformed/state.json`, "{broken");
    yield* fs.makeDirectory(`${stateRoot}/unreadable/state.json`, { recursive: true });

    const silent = yield* discover({ stateRoot });
    expect(silent.map(({ definition }) => definition.id)).toEqual([stack.id]);

    const reported: Array<string> = [];
    const observed = yield* discover({
      stateRoot,
      onInvalidState: (id) => Effect.sync(() => reported.push(id)),
    });
    expect(observed.map(({ definition }) => definition.id)).toEqual([stack.id]);
    expect(reported.toSorted()).toEqual(["malformed", "unreadable"]);

    const promiseReported: Array<string> = [];
    const promiseObserved = yield* Effect.promise(() =>
      PromiseApi.discover({ stateRoot, onInvalidState: (id) => promiseReported.push(id) }),
    );
    expect(promiseObserved.map(({ definition }) => definition.id)).toEqual([stack.id]);
    expect(promiseReported.toSorted()).toEqual(["malformed", "unreadable"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("starts the owner on opt-in reopen without starting saved services", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-open-owner-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const mail = yield* stack.services.create({
          service: "mail",
          pin: selection.mail,
          config: {},
        });
        yield* stack.stop;

        const offline = yield* open({ ...options, id: stack.id });
        expect(offline.id).toBe(stack.id);
        expect(Exit.isFailure(yield* Effect.exit(mail.status))).toBe(true);

        const reopened = yield* open({ ...options, id: stack.id, startOwner: true });
        expect(reopened.id).toBe(stack.id);
        const observation = yield* (yield* reopened.services.get(mail.id)).status;
        expect(observation.lifecycle).toBe("stopped");
      }),
      destroyTestStack(stack),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "reports a failed destroy, exits the owner, and lets the next destroy reclaim the stack",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-destroy-failure-" });
        const options = {
          projectRoot: root,
          stateRoot: `${root}/state`,
          cacheRoot: `${root}/cache`,
          runtime: "native",
        } satisfies Parameters<typeof create>[0];
        const stack = yield* create(options);
        yield* Effect.addFinalizer(() => stack.stop.pipe(Effect.ignore));
        const instance = yield* stack.services.create({
          service: "database",
          pin: selection.database,
          config: {
            databasePassword: Redacted.make("destroy-test-password"),
            jwtSecret: Redacted.make("destroy-test-jwt-secret-at-least-thirty-two-characters"),
            jwtExpiry: 3600,
          },
        });
        const dataRoot = `${options.stateRoot}/${stack.id}/data/${instance.id}`;
        // Ownership is by location: a root that is a symlink (not a real owned directory, perhaps
        // tampered with) is refused rather than traversed or removed.
        yield* fs.remove(dataRoot, { recursive: true, force: true });
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "destroy-failure-outside-" });
        yield* fs.symlink(outside, dataRoot);
        const running = yield* discover(options);
        expect(running).toHaveLength(1);
        expect(running[0]?.host).toBeDefined();

        const released = yield* watchLeaseRelease(options.stateRoot, stack.id);
        const destroyExit = yield* stack.destroy.pipe(Effect.exit);
        expect(Exit.isFailure(destroyExit)).toBe(true);
        if (Exit.isFailure(destroyExit)) {
          const error = Option.getOrUndefined(Cause.findErrorOption(destroyExit.cause));
          expect(error).toMatchObject({
            operation: "shutdown",
            message: "Composition destroy had failures",
            outcomes: [
              {
                id: instance.id,
                succeeded: false,
                error: expect.stringContaining("is a symlink"),
              },
            ],
          });
        }
        expect(yield* fs.readLink(dataRoot).pipe(Effect.isSuccess)).toBe(true);
        yield* released;
        const retained = yield* discover(options);
        expect(retained).toHaveLength(1);
        expect(retained[0]?.host).toBeUndefined();
        yield* assertOwnerExited(running[0]?.host?.pid ?? 0);

        yield* fs.remove(dataRoot, { force: true });
        yield* stack.destroy;
        expect(yield* discover(options)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(layer)),
  { timeout: 30_000 },
);

/** Below the test's own timeout, so a stall fails with its phase instead of a bare timeout. */
const IDLE_TCP_DEADLINE = "50 seconds";

class IdleTcpStallError extends Data.TaggedError("IdleTcpStallError")<{
  readonly phase: string;
  readonly cause?: unknown;
}> {
  override get message() {
    return `idle TCP stop test stalled in ${this.phase} after ${IDLE_TCP_DEADLINE}`;
  }
}

it.live(
  "stops a running database promptly while a client holds an idle TCP connection",
  () =>
    Effect.gen(function* () {
      const phase = yield* Ref.make("setup");
      const failure = yield* Ref.make<unknown>(undefined);
      const enter = (name: string) => Ref.set(phase, name);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-stop-idle-tcp-" });
          const options = {
            projectRoot: root,
            stateRoot: `${root}/state`,
            cacheRoot: testArtifactCacheRoot,
            runtime: "native",
          } satisfies Parameters<typeof create>[0];
          yield* enter("stack create");
          const stack = yield* create(options);
          yield* Effect.addFinalizer(() => destroyTestStack(stack));
          yield* enter("database create");
          const database = yield* stack.services.create({
            service: "database",
            pin: selection.database,
            config: {
              databasePassword: Redacted.make("idle-tcp-password"),
              jwtSecret: Redacted.make("idle-tcp-jwt-secret-at-least-thirty-two-characters"),
              jwtExpiry: 3600,
            },
            endpoints: { sql: { port: "auto" } },
          });
          yield* enter("database start (artifact preparation and launch)");
          yield* database.start;
          yield* enter("database ready");
          yield* database.ready;
          yield* enter("database credentials");
          const { databaseUrl } = yield* database.credentials({ from: "runtime" });
          if (databaseUrl === undefined) return yield* Effect.die("database credentials missing");
          const url = new URL(databaseUrl);
          yield* enter("client connect");
          // Released before the stack finalizer registered above, even when the stop fails.
          const client = yield* Effect.acquireRelease(
            Effect.callback<Net.Socket, Error>((resume) => {
              const connection = Net.createConnection({
                host: url.hostname,
                port: Number(url.port),
              });
              connection.once("connect", () => resume(Effect.succeed(connection)));
              connection.once("error", (cause) => resume(Effect.fail(cause)));
              return Effect.sync(() => connection.destroy());
            }),
            (connection) => Effect.sync(() => connection.destroy()),
            { interruptible: true },
          );

          // An idle client must not hold the stop open.
          yield* enter("stack stop");
          yield* stack.stop.pipe(Effect.timeout("5 seconds"));

          client.destroy();
          yield* enter("discover");
          expect(yield* discover(options)).toHaveLength(1);
          expect((yield* discover(options))[0]?.host).toBeUndefined();
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? enter("teardown")
              : Ref.set(failure, Cause.squash(exit.cause)).pipe(
                  Effect.andThen(Ref.update(phase, (last) => `teardown after ${last} failed`)),
                ),
          ),
        ),
      ).pipe(
        // Provided inside the guard, so a stalled run's background cleanup keeps its HTTP agent.
        Effect.provide(layer),
        failOnStall(
          IDLE_TCP_DEADLINE,
          Effect.all([Ref.get(phase), Ref.get(failure)]).pipe(
            Effect.flatMap(([stalled, cause]) =>
              Effect.fail(new IdleTcpStallError({ phase: stalled, cause })),
            ),
          ),
        ),
      );
    }),
  { timeout: 60_000 },
);

const resetDataStory = (runtime: "native" | ContainerEngine) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: `stack-reset-data-${runtime}-` });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: testArtifactCacheRoot,
      runtime,
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    yield* Effect.acquireUseRelease(
      Effect.succeed(stack),
      (current) =>
        Effect.gen(function* () {
          const target = yield* current.services.create({
            service: "database",
            pin: selection.database,
            config: {
              databasePassword: Redacted.make("reset-shared-password"),
              jwtSecret: Redacted.make("reset-shared-jwt-secret-long-enough-32chars"),
              jwtExpiry: 3600,
            },
            endpoints: { sql: { port: "auto" } },
          });
          const sibling = yield* current.services.create({
            service: "database",
            pin: selection.database,
            config: {
              databasePassword: Redacted.make("reset-shared-password"),
              jwtSecret: Redacted.make("reset-shared-jwt-secret-long-enough-32chars"),
              jwtExpiry: 3600,
            },
            endpoints: { sql: { port: "auto" } },
          });
          const composition = {
            members: [
              { id: target.id, activation: "lazy" as const },
              { id: sibling.id, activation: "eager" as const },
            ],
            dependencies: [],
          };
          yield* current.composition.configure(composition);

          yield* current.composition.start;
          const armed = yield* target.status;
          expect(armed.lifecycle).toBe("stopped");
          expect(armed.wakeEnabled).toBe(true);
          const armedReset = yield* Effect.flip(target.resetData);
          expect(armedReset.message).toContain("must be stopped with wake disabled");
          yield* current.composition.stop;
          expect((yield* target.status).wakeEnabled).toBe(false);

          yield* target.start;
          yield* target.ready;
          yield* sibling.start;
          yield* sibling.ready;
          const targetCredentials = yield* target.credentials({ from: "runtime" });
          const siblingCredentials = yield* sibling.credentials({ from: "runtime" });
          const targetUrl = targetCredentials.databaseUrl;
          const siblingUrl = siblingCredentials.databaseUrl;
          if (targetUrl === undefined || siblingUrl === undefined)
            return yield* Effect.die("database credentials missing");

          if (runtime === "native") {
            const existingServices = yield* current.services.list;
            const initialized = yield* current.commands.run(
              initialization.realtime({
                pin: selection.realtime,
                databaseId: target.id,
                databaseUrl: targetUrl,
              }),
            );
            expect(initialized.exitCode).toBe(0);
            expect((yield* current.services.list).map((service) => service.id)).toEqual(
              existingServices.map((service) => service.id),
            );
          }

          const runSql = Effect.fn("ResetData.runSql")((
            client: typeof current,
            url: string,
            sql: string,
          ) => {
            const stdout: Array<string> = [];
            const stderr: Array<string> = [];
            return client.commands
              .run(postgres.psql({ pin: selection.database }), {
                args: ["--dbname", url, "-Atc", sql],
                stdout: (bytes) => Effect.sync(() => stdout.push(new TextDecoder().decode(bytes))),
                stderr: (bytes) => Effect.sync(() => stderr.push(new TextDecoder().decode(bytes))),
              })
              .pipe(
                Effect.map((result) => ({
                  ...result,
                  stdout: stdout.join(""),
                  stderr: stderr.join(""),
                })),
              );
          });
          const assertSql = Effect.fn("ResetData.assertSql")(
            (client: typeof current, url: string, sql: string) =>
              runSql(client, url, sql).pipe(
                Effect.tap((result) =>
                  Effect.sync(() => {
                    expect(result.exitCode, result.stderr).toBe(0);
                  }),
                ),
              ),
          );

          const runningReset = yield* Effect.flip(target.resetData);
          expect(runningReset.message).toContain("must be stopped with wake disabled");
          yield* assertSql(
            current,
            siblingUrl,
            "CREATE TABLE reset_sibling_sentinel(value text NOT NULL); INSERT INTO reset_sibling_sentinel VALUES ('survives');",
          );
          yield* assertSql(
            current,
            targetUrl,
            "CREATE TABLE reset_rows(value text NOT NULL); INSERT INTO reset_rows VALUES ('owned'); CREATE ROLE reset_role",
          );
          yield* assertSql(current, targetUrl, "CREATE DATABASE reset_extra");
          const beforeStatus = yield* target.status;
          const beforeComposition = yield* current.composition.describe;
          const targetPort = new URL(targetUrl).port;

          yield* target.stop;
          yield* target.resetData;
          const resetStatus = yield* target.status;
          expect(resetStatus.lifecycle).toBe("stopped");
          expect(resetStatus.wakeEnabled).toBe(false);
          expect(resetStatus.config).toEqual(beforeStatus.config);
          expect(resetStatus.id).toBe(target.id);
          expect(yield* current.composition.describe).toEqual(beforeComposition);
          const resetCredentials = yield* target.credentials({ from: "runtime" });
          if (resetCredentials.databaseUrl === undefined)
            return yield* Effect.die("reset database credentials missing");
          expect(new URL(resetCredentials.databaseUrl).port).toBe(targetPort);
          expect((yield* sibling.status).lifecycle).toBe("running");
          const siblingMarker = yield* assertSql(
            current,
            siblingUrl,
            "SELECT value FROM reset_sibling_sentinel",
          );
          expect(siblingMarker.stdout.trim()).toBe("survives");

          yield* target.start;
          yield* target.ready;
          const cleared = yield* assertSql(
            current,
            targetUrl,
            "SELECT to_regclass('public.reset_rows') IS NULL AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reset_role') AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'reset_extra')",
          );
          expect(cleared.stdout.trim()).toBe("t");

          yield* target.stop;
          yield* target.resetData;
          yield* current.stop;
          const reopened = yield* open({ ...options, id: current.id });
          const reopenedTarget = yield* reopened.services.get(target.id);
          if (reopenedTarget.service !== "database")
            return yield* Effect.die("reopened target is not a database");
          yield* reopenedTarget.start;
          yield* reopenedTarget.ready;
          const reopenedCredentials = yield* reopenedTarget.credentials({ from: "runtime" });
          if (reopenedCredentials.databaseUrl === undefined)
            return yield* Effect.die("reopened database credentials missing");
          expect(new URL(reopenedCredentials.databaseUrl).port).toBe(targetPort);
          const reopenedCleared = yield* assertSql(
            reopened,
            reopenedCredentials.databaseUrl,
            "SELECT to_regclass('public.reset_rows') IS NULL AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reset_role') AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'reset_extra')",
          );
          expect(reopenedCleared.stdout.trim()).toBe("t");
        }),
      destroyTestStack,
    );
  }).pipe(Effect.scoped, Effect.provide(layer));

it.live("resets native database data through the public RPC", () => resetDataStory("native"), {
  timeout: 10 * 60_000,
});

it.live("resets container database data through the public RPC", () => resetDataStory(testEngine), {
  timeout: 15 * 60_000,
});

it.live("stops an instance without starting an owner when none is live", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-idle-stop-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const mail = yield* stack.services.create({
          service: "mail",
          pin: selection.mail,
          config: {},
        });
        yield* stack.stop;
        expect((yield* discover(options))[0]?.host).toBeUndefined();

        yield* mail.stop;
        expect(yield* stack.composition.stop).toEqual([]);
        yield* stack.stop;
        expect((yield* discover(options))[0]?.host).toBeUndefined();
      }),
      destroyTestStack(stack),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("rejects an owner of another release while stop and destroy still reach it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-release-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
    );
    const startForeignOwner = launchHost(state, {
      ...options,
      stackId: stack.id,
      entrypoint: fileURLToPath(new URL("../tests/release-owner-fixture.ts", import.meta.url)),
    });

    const stale = yield* startForeignOwner;
    expect(stale.endpoint.release).toBe(foreignRelease);
    const rejected = yield* Effect.flip(stack.composition.start);
    expect(rejected.reason).toBe("release-mismatch");
    expect(rejected.message).toContain(`served by release ${foreignRelease}`);
    expect(rejected.message).toContain("stop or destroy the stack");
    yield* stack.stop;
    yield* assertOwnerExited(stale.endpoint.pid);

    const doomed = yield* startForeignOwner;
    yield* stack.destroy;
    yield* assertOwnerExited(doomed.endpoint.pid);
    expect(yield* state.read(stack.id)).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("discovers only the stacks whose id starts with the given prefix", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-prefix-" });
    const stateRoot = `${root}/state`;
    const locations = { projectRoot: root, stateRoot, cacheRoot: `${root}/cache` } as const;
    const first = yield* create({ ...locations, name: "first", runtime: "native" });
    const second = yield* create({ ...locations, name: "second", runtime: "native" });
    const prefix = first.id.slice(0, 12);
    expect(second.id.startsWith(prefix), "the prefix selects one of two stacks").toBe(false);
    yield* fs.makeDirectory(`${stateRoot}/${prefix}-broken`);
    yield* fs.writeFileString(`${stateRoot}/${prefix}-broken/state.json`, "{broken");
    yield* fs.makeDirectory(`${stateRoot}/other-broken`);
    yield* fs.writeFileString(`${stateRoot}/other-broken/state.json`, "{broken");

    const reported: Array<string> = [];
    const selected = yield* discover({
      stateRoot,
      idPrefix: prefix,
      onInvalidState: (id) => Effect.sync(() => reported.push(id)),
    });

    expect(selected.map(({ definition }) => definition.id)).toEqual([first.id]);
    expect(reported, "only a prefixed entry is reported as invalid").toEqual([`${prefix}-broken`]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "treats a sweeper's hold as no owner, refuses to stop, and starts one once the sweep ends",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-sweeping-" });
      const options = {
        projectRoot: root,
        stateRoot: `${root}/state`,
        cacheRoot: `${root}/cache`,
        runtime: "native",
      } satisfies Parameters<typeof create>[0];
      const stack = yield* create(options);
      const state = yield* StackNamespace.Service.pipe(
        Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
      );
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const sweep = yield* Scope.make();
          const lease = yield* state.acquireLease(stack.id).pipe(Scope.provide(sweep));
          yield* lease.publishHolder({
            role: "sweeper",
            pid: process.pid,
            startedAt: "2026-01-01T00:00:00.000Z",
          });
          const refused = yield* Effect.flip(stack.stop);
          expect(refused.message).toContain("holds the stack lease");
          expect(yield* stack.composition.stop).toEqual([]);
          expect((yield* discover(options))[0]?.host).toBeUndefined();

          const starting = yield* stack.composition.start.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* lease.retractHolder;
          yield* Scope.close(sweep, Exit.void);
          expect(yield* Fiber.join(starting)).toEqual([]);
          expect((yield* discover(options))[0]?.host).toBeDefined();
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("reclaims a registered stack's leftovers when stopping without an owner", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-ownerless-stop-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
      lifetime: "session",
    } satisfies Parameters<typeof create>[0];
    const identity = yield* resolveStackIdentity(options);
    const id = yield* deriveStackId(identity);
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
    );
    yield* state.save({
      id,
      identity,
      lifetime: "session",
      runtime: "native",
      instances: [
        { id: "leftover", creation: { service: "mail", pin: selection.mail, config: {} } },
      ],
      composition: { members: [], dependencies: [] },
    });
    const leftover = `${options.stateRoot}/${id}/data/leftover`;
    yield* fs.makeDirectory(leftover, { recursive: true });
    yield* fs.writeFileString(`${leftover}/state`, "left behind");
    const stack = yield* open({ ...options, id });

    yield* stack.stop;

    expect(yield* state.read(id)).toBeUndefined();
    expect(yield* fs.exists(leftover)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const deletedId = "d".repeat(64);
const strandedId = "e".repeat(64);
const foreignId = "f".repeat(64);

/** A state root with one registered stack, and the containers each stub engine starts with. */
const deletedStackRoot = Effect.fn("StackTest.deletedStackRoot")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs
    .makeTempDirectoryScoped({ prefix: "stack-find-deleted-" })
    .pipe(Effect.flatMap(fs.realPath));
  const locations = { stateRoot: `${root}/state`, cacheRoot: `${root}/cache` };
  const registered = yield* create({ ...locations, projectRoot: root, runtime: "native" });
  const containers = [
    {
      id: "registered",
      stackId: registered.id,
      root: `${locations.stateRoot}/${registered.id}/data`,
    },
    { id: "deleted", stackId: deletedId, root: `${locations.stateRoot}/${deletedId}/data` },
    { id: "elsewhere", stackId: deletedId, root: `${root}/other/${deletedId}/data` },
    { id: "stranded", stackId: strandedId, root: `${locations.stateRoot}/${strandedId}/data` },
    { id: "foreign", stackId: foreignId, root: `${root}/other/${foreignId}/data` },
  ];
  return { fs, root, locations, registered, containers };
});

it.live("finds a deleted stack only by the containers left in its own state root", () =>
  Effect.gen(function* () {
    const { fs, root, locations, registered, containers } = yield* deletedStackRoot();
    yield* fs.makeDirectory(`${locations.stateRoot}/${strandedId}/data`, { recursive: true });
    const engine = engineStub(containers, {
      podman: "Cannot connect to Podman: connection refused",
    });
    const found = (id: string, stateRoot = locations.stateRoot) =>
      findDeleted({ ...locations, stateRoot, id }).pipe(Effect.provide(engine.layer));

    expect(Option.isNone(yield* found(registered.id)), "a registered stack").toBe(true);
    expect(Option.isNone(yield* found(foreignId)), "another root's stack").toBe(true);
    expect(Option.isSome(yield* found(strandedId)), "a directory without its registration").toBe(
      true,
    );
    const file = `${root}/file`;
    yield* fs.writeFileString(file, "");
    expect((yield* Effect.flip(found(deletedId, file))).operation, "an unusable state root").toBe(
      "find",
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("names the directory of a saved stack whose state cannot be decoded", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-unreadable-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    const statePath = `${options.stateRoot}/${stack.id}/state.json`;
    const saved = yield* fs.readFileString(statePath);
    yield* fs.writeFileString(
      statePath,
      saved.replace('"instances":[]', '"instances":[{"id":"logs","service":"vector"}]'),
    );

    const failure = yield* find({ stateRoot: options.stateRoot, projectRoot: root }).pipe(
      Effect.flip,
    );

    expect(failure.operation).toBe("find");
    expect(failure.message).toContain(`Stack ${stack.id} could not be read`);
    expect(failure.message).toContain(`Remove its directory ${options.stateRoot}/${stack.id}`);
    expect(yield* fs.exists(statePath)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("removes nothing for a stack whose registration is unreadable", () =>
  Effect.gen(function* () {
    const { fs, locations, containers } = yield* deletedStackRoot();
    yield* fs.makeDirectory(`${locations.stateRoot}/${deletedId}`);
    yield* fs.writeFileString(`${locations.stateRoot}/${deletedId}/state.json`, "{broken");
    const engine = engineStub(containers);

    const failure = yield* findDeleted({ ...locations, id: deletedId }).pipe(
      Effect.provide(engine.layer),
      Effect.flip,
    );

    expect(failure.operation).toBe("find");
    expect(engine.remaining("docker")).toEqual(containers);
    expect(engine.remaining("podman")).toEqual(containers);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("reports an engine that cannot list or remove a deleted stack's containers", () =>
  Effect.gen(function* () {
    const { locations, containers } = yield* deletedStackRoot();
    const destroyOn = (engine: ReturnType<typeof engineStub>) =>
      findDeleted({ ...locations, id: deletedId }).pipe(
        Effect.provide(engine.layer),
        Effect.flatMap((deleted) => Option.getOrThrow(deleted).destroy),
        Effect.flip,
      );
    const denied = { docker: "permission denied while trying to connect" };

    const unlisted = engineStub(containers, denied);
    expect(
      (yield* destroyOn(unlisted)).message,
      "a failing engine is reported after the other is cleaned",
    ).toMatch(/^Removed the Podman containers .* Unable to list Docker containers/);
    expect(unlisted.remaining("podman").map(({ id }) => id)).not.toContain("deleted");
    const failure = yield* findDeleted({ ...locations, id: deletedId }).pipe(
      Effect.provide(engineStub([], denied).layer),
      Effect.flip,
    );
    expect(failure.message, "with no match, a refusing engine is reported").toContain(
      "Unable to list Docker containers",
    );
    const stuck = engineStub(containers, { "podman rm": "container is in use" });
    expect((yield* destroyOn(stuck)).message, "a container that cannot be removed").toContain(
      "container is in use",
    );
    expect(stuck.remaining("podman").map(({ id }) => id)).toContain("deleted");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("removes a deleted stack's containers from both engines, not another root's", () =>
  Effect.gen(function* () {
    const { locations, containers } = yield* deletedStackRoot();
    const engine = engineStub(containers);
    const deleted = Option.getOrThrow(
      yield* findDeleted({ ...locations, id: deletedId }).pipe(Effect.provide(engine.layer)),
    );

    yield* deleted.destroy;
    const kept = containers.filter(({ id }) => id !== "deleted");
    expect(engine.remaining("docker")).toEqual(kept);
    expect(engine.remaining("podman")).toEqual(kept);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("leaves a deleted stack's containers to a registration that returns during destroy", () =>
  Effect.gen(function* () {
    const { fs, locations, registered, containers } = yield* deletedStackRoot();
    const statePath = `${locations.stateRoot}/${registered.id}/state.json`;
    yield* fs.rename(statePath, `${statePath}.aside`);
    const reregister = yield* Effect.cached(
      fs.rename(`${statePath}.aside`, statePath).pipe(Effect.orDie),
    );
    const racing = engineStub(containers, {}, (command) =>
      command[0] === "docker" && command.includes("--quiet") ? reregister : Effect.void,
    );
    const unregistered = Option.getOrThrow(
      yield* findDeleted({ ...locations, id: registered.id }).pipe(Effect.provide(racing.layer)),
    );

    expect((yield* Effect.flip(unregistered.destroy)).message).toContain("was registered again");
    expect(racing.remaining("podman"), "podman is left to the registration").toEqual(containers);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("leaves a deleted stack's containers alone while another process holds its lease", () =>
  Effect.gen(function* () {
    const { locations, containers } = yield* deletedStackRoot();
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(StackNamespace.layer({ root: locations.stateRoot })),
    );
    yield* state.acquireLease(deletedId);
    const engine = engineStub(containers);
    const deleted = Option.getOrThrow(
      yield* findDeleted({ ...locations, id: deletedId }).pipe(Effect.provide(engine.layer)),
    );

    expect((yield* Effect.flip(deleted.destroy)).message).toContain("holds this stack's lease");
    expect(engine.remaining("docker")).toEqual(containers);
    expect(engine.remaining("podman")).toEqual(containers);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("interrupts a call waiting for an owner while a sweeper holds the stack", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-interrupt-launch-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
    );
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const sweep = yield* Scope.make();
        const lease = yield* state.acquireLease(stack.id).pipe(Scope.provide(sweep));
        yield* lease.publishHolder({
          role: "sweeper",
          pid: process.pid,
          startedAt: "2026-01-01T00:00:00.000Z",
        });

        const waited = yield* stack.composition.start.pipe(Effect.timeoutOption("200 millis"));

        expect(Option.isNone(waited), "the wait for the sweeper ends at the timeout").toBe(true);
        yield* lease.retractHolder;
        yield* Scope.close(sweep, Exit.void);
        expect(yield* stack.composition.start, "the handle still launches afterwards").toEqual([]);
      }),
      destroyTestStack(stack),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("reports a stopped owner as unavailable to attach-only calls", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-unavailable-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    const mail = yield* stack.services.create({ service: "mail", pin: selection.mail, config: {} });
    yield* stack.stop;

    const unavailable = yield* Effect.flip(mail.status);

    expect(unavailable.reason).toBe("owner-unavailable");
    yield* destroyTestStack(stack);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** Binds a loopback port and resets every connection it accepts, counting them. */
const countConnectionsOn = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: Net.Server; readonly accepted: { count: number } }>(
      (resume) => {
        const accepted = { count: 0 };
        const server = Net.createServer((socket) => {
          accepted.count++;
          socket.destroy();
        });
        server.once("error", (cause) => resume(Effect.die(cause)));
        server.listen(port, "127.0.0.1", () => resume(Effect.succeed({ server, accepted })));
      },
    ),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  ).pipe(
    Effect.map(
      ({ accepted }) =>
        () =>
          accepted.count,
    ),
  );

it.live("sends no call to a process that took a dead owner's port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-dead-owner-port-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    const mail = yield* stack.services.create({ service: "mail", pin: selection.mail, config: {} });
    yield* mail.status;
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
    );
    const holder = yield* state.readHolder(stack.id);
    if (holder?.role !== "owner") return yield* Effect.die("Expected a live owner record");
    const released = yield* watchLeaseRelease(options.stateRoot, stack.id);
    yield* Effect.sync(() => process.kill(holder.pid, "SIGKILL"));
    yield* released;
    const accepted = yield* countConnectionsOn(holder.port);

    const unavailable = yield* Effect.flip(mail.status);

    expect(accepted(), "connections reaching the dead owner's port").toBe(0);
    expect(unavailable.reason).toBe("owner-unavailable");
    yield* destroyTestStack(stack);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("sends no call to a process that took the port of a replaced owner", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-replaced-owner-port-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    const mail = yield* stack.services.create({ service: "mail", pin: selection.mail, config: {} });
    yield* mail.status;
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
    );
    const replaced = yield* state.readHolder(stack.id);
    if (replaced?.role !== "owner") return yield* Effect.die("Expected a live owner record");
    const released = yield* watchLeaseRelease(options.stateRoot, stack.id);
    yield* Effect.sync(() => process.kill(replaced.pid, "SIGKILL"));
    yield* released;
    const accepted = yield* countConnectionsOn(replaced.port);
    const other = yield* open({ ...options, id: stack.id });
    expect(yield* other.composition.start).toEqual([]);

    const status = yield* Effect.exit(mail.status);

    expect(accepted(), "connections reaching the replaced owner's port").toBe(0);
    expect(Exit.isSuccess(status) && status.value.id).toBe(mail.id);
    yield* destroyTestStack(stack);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const runVersion = (stack: Stack, stdout: (bytes: Uint8Array) => Effect.Effect<void>) =>
  stack.commands
    .run(postgres.psql({ pin: selection.database }), {
      args: ["--version"],
      stdout,
      stderr: () => Effect.void,
    })
    .pipe(Effect.asVoid);

const RpcRequestLine = Schema.fromJsonString(Schema.TaggedStruct("Request", { id: Schema.Int }));

const lostOwnerCases: ReadonlyArray<{
  readonly name: string;
  readonly streamsOutput: boolean;
  readonly trigger: (
    stack: Stack,
    ready: Deferred.Deferred<void>,
  ) => Effect.Effect<void, StackError>;
}> = [
  {
    name: "a pending call",
    streamsOutput: false,
    trigger: (stack) => Effect.asVoid(stack.composition.start),
  },
  {
    name: "a pending command",
    streamsOutput: false,
    trigger: (stack) => runVersion(stack, () => Effect.void),
  },
  {
    name: "a command streaming output",
    streamsOutput: true,
    trigger: (stack, ready) =>
      runVersion(stack, () => Effect.asVoid(Deferred.succeed(ready, undefined))),
  },
];

it.live.each(lostOwnerCases)(
  "reports the released lease and log tail of an owner lost during $name",
  ({ streamsOutput, trigger }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-lost-owner-" });
      const options = {
        projectRoot: root,
        stateRoot: `${root}/state`,
        cacheRoot: `${root}/cache`,
        runtime: "native",
      } satisfies Parameters<typeof create>[0];
      const stack = yield* create(options);
      const state = yield* StackNamespace.Service.pipe(
        Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
      );
      const saved = yield* state.read(stack.id);
      if (saved === undefined) return yield* Effect.die("Expected a registered stack");
      // This process stands in for the owner so the test orders the lease release before the drop.
      const ownership = yield* Scope.fork(yield* Scope.Scope, "sequential");
      const lease = yield* state.acquireLease(stack.id).pipe(Scope.provide(ownership));
      const control = yield* bindControl();
      const endpoint = {
        stackId: stack.id,
        identity: saved.identity,
        pid: process.pid,
        port: control.port,
        release: yield* currentRelease,
      };
      const ready = yield* Deferred.make<void>();
      yield* control.server.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.method === "GET" && request.url === "/identity")
            return HttpServerResponse.jsonUnsafe(endpoint);
          if (request.method !== "POST" || !request.url.startsWith("/rpc"))
            return HttpServerResponse.empty({ status: 404 });
          if (!streamsOutput) {
            yield* Deferred.succeed(ready, undefined);
            return yield* Effect.interruptible(Effect.never);
          }
          // Response headers go out with the first frame, so the drop happens during the body read.
          const body = yield* Effect.orDie(request.text);
          const { id } = yield* Effect.orDie(
            Schema.decodeUnknownEffect(RpcRequestLine)(body.trim().split("\n")[0]),
          );
          const frame = `{"_tag":"Chunk","requestId":${id},"values":[{"_tag":"Stdout","bytes":"b3V0cHV0"}]}\n`;
          return HttpServerResponse.stream(
            Stream.concat(Stream.make(new TextEncoder().encode(frame)), Stream.never),
          );
        }),
      );
      yield* lease.publishHolder({
        role: "owner",
        pid: endpoint.pid,
        port: endpoint.port,
        secret: "lost-owner-secret",
        release: endpoint.release,
        lifetime: "detached",
        startedAt: "2026-01-01T00:00:00.000Z",
      });
      const log = state.ownerLog(stack.id);
      yield* fs.writeFileString(log, "owner started\npanic: owner lost mid-call\n");
      const pending = yield* Effect.forkScoped(trigger(stack, ready));
      yield* Effect.raceFirst(
        Deferred.await(ready),
        Fiber.await(pending).pipe(
          Effect.flatMap((exit) =>
            Effect.die(`The request settled before the owner was ready to drop it: ${exit}`),
          ),
        ),
      );
      yield* Scope.close(ownership, Exit.void);
      yield* control.closeConnections;

      const lost = yield* Effect.flip(Fiber.join(pending));

      expect(lost.message).toContain(
        "Owner response unavailable; the request outcome is uncertain",
      );
      expect(lost.message).toContain(
        `; owner ${process.pid} no longer holds the stack lease (owner log: ${log})\nowner started\npanic: owner lost mid-call`,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "releases each call's owner connection in the call's scope, not the handle's",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-call-scope-" });
      const options = {
        projectRoot: root,
        stateRoot: `${root}/state`,
        cacheRoot: testArtifactCacheRoot,
        runtime: "native",
      } satisfies Parameters<typeof create>[0];
      const handleScope = yield* Scope.make();
      const stack = yield* create(options).pipe(Scope.provide(handleScope));
      const handleFinalizers = () =>
        handleScope.state._tag === "Open"
          ? (handleScope.state.finalizers?.size ?? 0) +
            (handleScope.state.finalizerKey === undefined ? 0 : 1)
          : 0;
      const useHandle = (mail: ServiceInstance<"mail">) =>
        Effect.gen(function* () {
          yield* mail.status;
          yield* mail.followStatus.pipe(Stream.take(1), Stream.runDrain);
          const version = yield* stack.commands.run(postgres.psql({ pin: selection.database }), {
            args: ["--version"],
            stdout: () => Effect.void,
            stderr: () => Effect.void,
          });
          expect(version.exitCode).toBe(0);
        });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const mail = yield* stack.services.create({
            service: "mail",
            pin: selection.mail,
            config: {},
          });
          yield* useHandle(mail);
          const settled = handleFinalizers();

          yield* useHandle(mail);
          yield* useHandle(mail);
          expect(handleFinalizers(), "repeated calls add nothing to the handle").toBe(settled);

          const other = yield* open({ ...options, id: stack.id });
          yield* other.stop;
          expect(yield* other.composition.start).toEqual([]);
          yield* useHandle(mail);
          expect(handleFinalizers(), "the retired connection closed after its last use").toBe(
            settled,
          );
        }),
        destroyTestStack(stack).pipe(Effect.andThen(Scope.close(handleScope, Exit.void))),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  { timeout: 120_000 },
);

it.live("confirms owner exit after shutdown even while a stray handle keeps its loop alive", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-owner-exit-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    } satisfies Parameters<typeof create>[0];
    const stack = yield* create(options);
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
    );
    const owner = yield* launchHost(state, {
      ...options,
      stackId: stack.id,
      entrypoint: fileURLToPath(new URL("../tests/lingering-owner-fixture.ts", import.meta.url)),
    });

    yield* stack.stop;

    yield* assertOwnerExited(owner.endpoint.pid);
    yield* destroyTestStack(stack);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("replaces a dead session stack that holds the requested identity", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-session-replace-" });
    const options = {
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
      lifetime: "session",
    } satisfies Parameters<typeof create>[0];
    const identity = yield* resolveStackIdentity(options);
    const id = yield* deriveStackId(identity);
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(StackNamespace.layer({ root: options.stateRoot })),
    );
    yield* state.save({
      id,
      identity,
      lifetime: "session",
      runtime: "native",
      instances: [
        { id: "abandoned", creation: { service: "mail", pin: selection.mail, config: {} } },
      ],
      composition: { members: [], dependencies: [] },
    });

    yield* Effect.scoped(
      Effect.gen(function* () {
        const stack = yield* create(options);
        expect(stack.id).toBe(id);
        expect(yield* stack.services.list).toEqual([]);
      }),
    );
    expect(yield* state.read(id)).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "re-resolves a restarted owner for calls and commands on a long-lived handle",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-reconnect-" });
      const options = {
        projectRoot: root,
        stateRoot: `${root}/state`,
        cacheRoot: testArtifactCacheRoot,
        runtime: "native",
      } satisfies Parameters<typeof create>[0];
      const stack = yield* create(options);
      const version = (stack: Effect.Success<ReturnType<typeof open>>) =>
        stack.commands.run(postgres.psql({ pin: selection.database }), {
          args: ["--version"],
          stdout: () => Effect.void,
          stderr: () => Effect.void,
        });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const mail = yield* stack.services.create({
            service: "mail",
            pin: selection.mail,
            config: {},
          });
          expect((yield* version(stack)).exitCode).toBe(0);
          const first = (yield* discover(options))[0]?.host;

          const other = yield* open({ ...options, id: stack.id });
          yield* other.stop;
          expect(yield* other.composition.start).toEqual([]);
          const second = (yield* discover(options))[0]?.host;
          expect(second?.port).toBeDefined();
          expect(second?.pid).not.toBe(first?.pid);

          expect(
            (yield* version(stack)).exitCode,
            "a command-only call follows the new owner",
          ).toBe(0);
          yield* other.stop;
          expect(yield* other.composition.start).toEqual([]);
          expect((yield* mail.status).lifecycle, "a call follows the new owner").toBe("stopped");
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  { timeout: 120_000 },
);

it.live(
  "keeps the saved pin on a configuration-only restart that starts a stopped owner",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-restart-pin-" });
      const options = {
        projectRoot: root,
        stateRoot: `${root}/state`,
        cacheRoot: testArtifactCacheRoot,
        runtime: "native",
      } satisfies Parameters<typeof create>[0];
      const stack = yield* create(options);
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const savedPin = { ...selection.mail, upstreamImage: "axllent/mailpit:saved-pin" };
          const mail = yield* stack.services.create({ service: "mail", pin: savedPin, config: {} });
          yield* stack.stop;
          expect(Option.getOrUndefined(yield* find(options))?.host).toBeUndefined();

          yield* mail.restart({ config: {} });

          const restarted = yield* mail.status;
          expect(restarted.config.pin).toEqual(savedPin);
          expect(restarted.lifecycle).toBe("running");
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  { timeout: 120_000 },
);

it.live("finds one saved stack by identity or id and fails on unreadable state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-find-" });
    const stateRoot = `${root}/state`;
    expect(Option.isNone(yield* find({ stateRoot, projectRoot: root }))).toBe(true);
    const stack = yield* create({
      projectRoot: root,
      name: "feature",
      stateRoot,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    });

    const byIdentity = Option.getOrUndefined(
      yield* find({ stateRoot, projectRoot: root, name: "feature" }),
    );
    expect(byIdentity?.definition.id).toBe(stack.id);
    expect(byIdentity?.host).toBeUndefined();
    expect(Option.isNone(yield* find({ stateRoot, projectRoot: root }))).toBe(true);
    const byId = yield* Effect.promise(() => PromiseApi.find({ stateRoot, id: stack.id }));
    expect(byId?.definition.identity.stackName).toBe("feature");

    yield* fs.writeFileString(`${stateRoot}/${stack.id}/state.json`, "{broken");
    const failure = yield* find({ stateRoot, projectRoot: root, name: "feature" }).pipe(
      Effect.flip,
    );
    expect(failure.operation).toBe("find");
    expect(failure.message).toContain(stack.id);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("plans requested creations against the saved composition and honours eager", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-plan-" });
    const stack = yield* create({
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    });
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const database = {
          service: "database",
          pin: selection.database,
          config: {
            databasePassword: Redacted.make("plan-database-password"),
            jwtSecret: Redacted.make("plan-database-jwt-secret-at-least-32-chars"),
            jwtExpiry: 3600,
          },
          endpoints: { sql: { port: "auto" } },
        } as const;
        const rest = {
          service: "rest",
          pin: selection.rest,
          config: { maxRows: 100 },
          endpoints: { http: { port: FIXED_API_PORT } },
        } as const;
        const auth = {
          service: "auth",
          pin: selection.auth,
          config: {},
          endpoints: { http: { port: "auto" } },
        } as const;
        const members = yield* stack.composition.supabase([database, rest, auth]);
        const databaseId = members.find(({ service }) => service === "database")?.id;
        const restId = members.find(({ service }) => service === "rest")?.id;
        const authId = members.find(({ service }) => service === "auth")?.id;
        expect((yield* stack.composition.describe).members).toEqual([
          { id: databaseId, activation: "eager" },
          { id: restId, activation: "lazy", idleMillis: 60_000 },
          { id: authId, activation: "lazy", idleMillis: 60_000 },
        ]);

        expect(
          yield* stack.composition.plan([
            database,
            { ...rest, config: { maxRows: 500 } },
            auth,
            { service: "mail", pin: selection.mail, config: {} },
          ]),
        ).toEqual([
          { id: databaseId, service: "database", member: true, change: "unchanged" },
          {
            id: restId,
            service: "rest",
            member: true,
            change: "changed",
            paths: ["config.maxRows"],
          },
          { id: authId, service: "auth", member: true, change: "unchanged" },
        ]);
        // Any pin field counts; only a database release-line change is incompatible.
        const sameLineDatabasePin = {
          ...selection.database,
          revision: selection.database.revision + 1,
        };
        const upstreamImageOnlyPin = { ...selection.auth, upstreamImage: "supabase/gotrue:other" };
        expect(
          yield* stack.composition.plan([
            { ...database, pin: sameLineDatabasePin },
            { ...rest, pin: { ...selection.rest, image: `${selection.rest.image}-other` } },
            { ...auth, pin: upstreamImageOnlyPin },
          ]),
        ).toEqual([
          {
            id: databaseId,
            service: "database",
            member: true,
            change: "changed",
            paths: ["pin"],
          },
          { id: restId, service: "rest", member: true, change: "changed", paths: ["pin"] },
          { id: authId, service: "auth", member: true, change: "changed", paths: ["pin"] },
        ]);
        const client = yield* Effect.promise(() =>
          PromiseApi.open({ id: stack.id, stateRoot: `${root}/state`, cacheRoot: `${root}/cache` }),
        );
        const promisePlan = yield* Effect.promise(() =>
          client.composition
            .plan([{ ...rest, config: { maxRows: 100 } }])
            .finally(() => client.close()),
        );
        expect(promisePlan).toEqual([
          { id: restId, service: "rest", member: true, change: "unchanged" },
        ]);
        if (databaseId === undefined) return yield* Effect.die("Composition is missing a database");
        expect(
          yield* stack.composition.plan([
            { ...database, pin: database15 },
            { ...rest, endpoints: { http: { port: FIXED_API_PORT + 1 } } },
          ]),
        ).toEqual([
          { id: databaseId, service: "database", member: true, change: "changed", paths: ["pin"] },
          {
            id: restId,
            service: "rest",
            member: true,
            change: "incompatible",
            paths: ["endpoints.http.port"],
            endpointsOnly: true,
          },
        ]);
        yield* markDatabaseInitialized(`${root}/state`, stack.id, databaseId);
        expect(
          yield* stack.composition.plan([
            { ...database, pin: database15 },
            { ...rest, endpoints: { http: { port: FIXED_API_PORT + 1 } } },
          ]),
        ).toEqual([
          {
            id: databaseId,
            service: "database",
            member: true,
            change: "incompatible",
            paths: ["pin"],
            endpointsOnly: false,
          },
          {
            id: restId,
            service: "rest",
            member: true,
            change: "incompatible",
            paths: ["endpoints.http.port"],
            endpointsOnly: true,
          },
        ]);

        yield* stack.composition.supabase([database, rest], {
          reuseIds: [databaseId, restId].filter((id) => id !== undefined),
          eager: true,
        });
        expect((yield* stack.composition.describe).members).toEqual([
          { id: databaseId, activation: "eager" },
          { id: restId, activation: "eager" },
        ]);
      }),
      destroyTestStack(stack),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("plans a Studio public API URL the project sets but not the one the stack derives", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-plan-studio-" });
    const stack = yield* create({
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    });
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const studio = {
          service: "studio",
          pin: selection.studio,
          config: {},
          endpoints: { http: { port: "auto" } },
        } as const;
        const members = yield* stack.composition.supabase([
          {
            service: "database",
            pin: selection.database,
            config: {
              databasePassword: Redacted.make("plan-database-password"),
              jwtSecret: Redacted.make("plan-database-jwt-secret-at-least-32-chars"),
              jwtExpiry: 3600,
            },
            endpoints: { sql: { port: "auto" } },
          },
          {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          },
          studio,
        ]);
        const studioId = members.find(({ service }) => service === "studio")?.id;
        const planStudio = (config: { readonly publicApiUrl?: string }) =>
          stack.composition.plan([{ ...studio, config }]);

        expect(yield* planStudio({})).toEqual([
          { id: studioId, service: "studio", member: true, change: "unchanged" },
        ]);
        expect(yield* planStudio({ publicApiUrl: "https://studio-api.example.test" })).toEqual([
          {
            id: studioId,
            service: "studio",
            member: true,
            change: "changed",
            paths: ["config.publicApiUrl"],
          },
        ]);
      }),
      destroyTestStack(stack),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("plans a project's own URL for an input whose supplying member is absent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-plan-unbound-" });
    const stack = yield* create({
      projectRoot: root,
      stateRoot: `${root}/state`,
      cacheRoot: `${root}/cache`,
      runtime: "native",
    });
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const external = "postgresql://postgres@external.example.test:5432/postgres";
        const moved = "postgresql://postgres@moved.example.test:5432/postgres";
        const rest = {
          service: "rest",
          pin: selection.rest,
          config: { databaseUrl: external },
          endpoints: { http: { port: "auto" } },
        } as const;
        const functions = {
          service: "functions",
          pin: selection.functions,
          config: { functionsRoot: `${root}/functions`, databaseUrl: external },
          endpoints: { http: { port: "auto" } },
        } as const;
        const members = yield* stack.composition.supabase([rest, functions]);
        const restId = members.find(({ service }) => service === "rest")?.id;
        const functionsId = members.find(({ service }) => service === "functions")?.id;

        expect(yield* stack.composition.plan([rest, functions])).toEqual([
          { id: restId, service: "rest", member: true, change: "unchanged" },
          { id: functionsId, service: "functions", member: true, change: "unchanged" },
        ]);
        expect(
          yield* stack.composition.plan([
            { ...rest, config: { databaseUrl: moved } },
            { ...functions, config: { ...functions.config, databaseUrl: moved } },
          ]),
        ).toEqual([
          {
            id: restId,
            service: "rest",
            member: true,
            change: "changed",
            paths: ["config.databaseUrl"],
          },
          {
            id: functionsId,
            service: "functions",
            member: true,
            change: "changed",
            paths: ["config.databaseUrl"],
          },
        ]);
      }),
      destroyTestStack(stack),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const replanDatabase = (tag: string) =>
  ({
    service: "database",
    pin: selection.database,
    config: {
      databasePassword: Redacted.make(`${tag}-password`),
      jwtSecret: Redacted.make(`${tag}-jwt-secret-at-least-32-characters-long`),
      jwtExpiry: 3600,
    },
    endpoints: { sql: { port: "auto" } },
  }) as const;

/** Writes the readiness marker a completed database bootstrap leaves, which marks its data initialized. */
const markDatabaseInitialized = (stateRoot: string, stackId: string, databaseId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const instanceRoot = `${stateRoot}/${stackId}/data/${databaseId}`;
    yield* fs.makeDirectory(instanceRoot, { recursive: true });
    yield* fs.writeFileString(
      `${instanceRoot}/.supabase-database-ready.json`,
      '{"runtime":"native","profile":"supabase"}',
    );
  });

const restPort = (status: { readonly endpoints: ReadonlyArray<{ name: string; port: number }> }) =>
  status.endpoints.find(({ name }) => name === "http")?.port;

/** The port the machine-wide registry holds for one of the stack's endpoint keys, if any. */
const reservedPort = (stateRoot: string, stackId: string, key: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const reservations = yield* PortReservations.Service;
    return yield* reservations.find(yield* fs.realPath(stateRoot), stackId, key);
  }).pipe(
    Effect.provide(PortReservations.layer.pipe(Layer.provide(NodeServices.layer))),
    Effect.orDie,
  );

/** Stops the owner, then opens a fresh one that re-plans `requestedCreations` against the saved state. */
const restartWithReplan = (
  stack: { readonly id: string; readonly stop: Effect.Effect<void, StackError> },
  stateRoot: string,
  cacheRoot: string,
  requestedCreations: ReadonlyArray<ServiceCreationInput>,
) =>
  stack.stop.pipe(
    Effect.andThen(
      open({ id: stack.id, stateRoot, cacheRoot, startOwner: true, requestedCreations }),
    ),
  );

it.live(
  "re-plans a stopped stack's fixed endpoint to automatic, keeping data and other saved ports",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-auto-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-auto");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const members = yield* stack.composition.supabase([database, rest], { eager: true });
          const databaseId = members.find(({ service }) => service === "database")?.id;
          const restId = members.find(({ service }) => service === "rest")?.id;
          if (databaseId === undefined || restId === undefined)
            return yield* Effect.die("Composition is missing a member");
          const sqlPortBefore = (yield* (yield* stack.services.get(databaseId))
            .status).endpoints.find(({ name }) => name === "sql")?.port;

          const requestedAuto = { ...rest, endpoints: { http: { port: "auto" } } } as const;
          const reopened = yield* restartWithReplan(stack, stateRoot, cacheRoot, [
            database,
            requestedAuto,
          ]);
          const changes = yield* reopened.startupEndpointChanges;
          expect(changes).toHaveLength(1);
          const change = changes[0];
          expect(change?.service).toBe("rest");
          expect(change?.endpoint).toBe("http");
          expect(change?.from).toBe(FIXED_API_PORT);
          // The fixed port is outside the automatic range, so the claim is a different number
          // and the live bind agrees with it, checked below.
          expect(change?.to).toEqual(expect.any(Number));
          expect(change?.to).not.toBe(FIXED_API_PORT);

          expect(yield* reopened.composition.plan([database, requestedAuto])).toEqual([
            { id: databaseId, service: "database", member: true, change: "unchanged" },
            { id: restId, service: "rest", member: true, change: "unchanged" },
          ]);

          yield* reopened.composition.supabase([database, requestedAuto], {
            reuseIds: [databaseId, restId],
            eager: true,
          });
          const restStatus = yield* (yield* reopened.services.get(restId)).status;
          expect(restPort(restStatus)).toBe(change?.to);
          const sqlPortAfter = (yield* (yield* reopened.services.get(databaseId))
            .status).endpoints.find(({ name }) => name === "sql")?.port;
          expect(sqlPortAfter).toBe(sqlPortBefore);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "re-plans a stopped stack's automatic endpoint to a fixed port, and a fixed port to a different one",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-fixed-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-fixed");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: "auto" } },
          } as const;
          const members = yield* stack.composition.supabase([database, rest], { eager: true });
          const databaseId = members.find(({ service }) => service === "database")?.id;
          const restId = members.find(({ service }) => service === "rest")?.id;
          if (databaseId === undefined || restId === undefined)
            return yield* Effect.die("Composition is missing a member");

          const requestedFixed = {
            ...rest,
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const toFixed = yield* restartWithReplan(stack, stateRoot, cacheRoot, [
            database,
            requestedFixed,
          ]);
          expect(yield* toFixed.startupEndpointChanges).toEqual([
            { service: "rest", endpoint: "http", from: expect.any(Number), to: FIXED_API_PORT },
          ]);
          expect(yield* toFixed.composition.plan([database, requestedFixed])).toEqual([
            { id: databaseId, service: "database", member: true, change: "unchanged" },
            { id: restId, service: "rest", member: true, change: "unchanged" },
          ]);

          const requestedOtherFixed = {
            ...rest,
            endpoints: { http: { port: FIXED_API_PORT + 1 } },
          } as const;
          const toOtherFixed = yield* restartWithReplan(toFixed, stateRoot, cacheRoot, [
            database,
            requestedOtherFixed,
          ]);
          expect(yield* toOtherFixed.startupEndpointChanges).toEqual([
            { service: "rest", endpoint: "http", from: FIXED_API_PORT, to: FIXED_API_PORT + 1 },
          ]);
          expect(yield* toOtherFixed.composition.plan([database, requestedOtherFixed])).toEqual([
            { id: databaseId, service: "database", member: true, change: "unchanged" },
            { id: restId, service: "rest", member: true, change: "unchanged" },
          ]);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** Binds a fixed port this file owns; a released OS ephemeral port could be taken before the stack rebinds it. */
const holdPort = (port: number, host = "127.0.0.1") =>
  Effect.acquireRelease(
    Effect.callback<Net.Server, Error>((resume) => {
      const server = Net.createServer();
      server.once("error", (cause) => resume(Effect.fail(cause)));
      server.listen(port, host, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        if (!server.listening) return resume(Effect.void);
        server.close(() => resume(Effect.void));
      }),
  );

it.live(
  "fails a start whose requested fixed port is taken, keeping the requested intent saved",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-conflict-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-conflict");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: "auto" } },
          } as const;
          const members = yield* stack.composition.supabase([database, rest], { eager: true });
          const databaseId = members.find(({ service }) => service === "database")?.id;
          const restId = members.find(({ service }) => service === "rest")?.id;
          if (databaseId === undefined || restId === undefined)
            return yield* Effect.die("Composition is missing a member");
          yield* stack.stop;
          expect(
            yield* reservedPort(stateRoot, stack.id, "api"),
            "the stopped stack keeps its automatic port",
          ).toEqual(expect.any(Number));

          const conflictingPort = FIXED_API_PORT + 2;
          const holder = yield* holdPort(conflictingPort);

          const requestedConflicting = {
            ...rest,
            endpoints: { http: { port: conflictingPort } },
          } as const;
          const failure = yield* open({
            id: stack.id,
            stateRoot,
            cacheRoot,
            startOwner: true,
            requestedCreations: [database, requestedConflicting],
          }).pipe(Effect.flip);
          expect(failure.message).toMatch(new RegExp(`\\b${conflictingPort}\\b.*\\bin use\\b`));
          expect(failure.conflict).toEqual({
            port: conflictingPort,
            endpoint: "api",
            holder: "foreign",
          });
          expect(holder.listening).toBe(true);

          expect(
            yield* reservedPort(stateRoot, stack.id, "api"),
            "the old automatic port is released",
          ).toBeUndefined();
          const reopened = yield* open({ id: stack.id, stateRoot, cacheRoot });
          expect(yield* reopened.composition.plan([database, requestedConflicting])).toEqual([
            { id: databaseId, service: "database", member: true, change: "unchanged" },
            { id: restId, service: "rest", member: true, change: "unchanged" },
          ]);

          // Freeing the port lets the next start bind the saved intent.
          yield* Effect.callback<void>((resume) => {
            holder.close(() => resume(Effect.void));
          });
          const restarted = yield* restartWithReplan(reopened, stateRoot, cacheRoot, [
            database,
            requestedConflicting,
          ]);
          expect(yield* restarted.startupEndpointChanges).toEqual([]);
          yield* restarted.composition.supabase([database, requestedConflicting], {
            reuseIds: [databaseId, restId],
            eager: true,
          });
          const restStatus = yield* (yield* restarted.services.get(restId)).status;
          expect(restPort(restStatus)).toBe(conflictingPort);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "fails a start that re-plans two endpoints onto the same port, keeping the intents saved",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-collide-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-collide");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          yield* stack.composition.supabase([database, rest], { eager: true });
          yield* stack.stop;

          const collidingPort = FIXED_API_PORT + 11;
          const requestedDatabase = {
            ...database,
            endpoints: { sql: { port: collidingPort } },
          } as const;
          const requestedRest = { ...rest, endpoints: { http: { port: collidingPort } } } as const;
          const failure = yield* open({
            id: stack.id,
            stateRoot,
            cacheRoot,
            startOwner: true,
            requestedCreations: [requestedDatabase, requestedRest],
          }).pipe(Effect.flip);
          expect(failure.message).toContain("claimed by another listener of this stack");

          const reopened = yield* open({ id: stack.id, stateRoot, cacheRoot });
          expect(
            (yield* reopened.composition.plan([requestedDatabase, requestedRest])).map(
              ({ change }) => change,
            ),
          ).toEqual(["unchanged", "unchanged"]);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "leaves a changed Postgres major version incompatible on initialized data without re-planning any endpoint",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-version-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-version");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const members = yield* stack.composition.supabase([database, rest], { eager: true });
          const databaseId = members.find(({ service }) => service === "database")?.id;
          const restId = members.find(({ service }) => service === "rest")?.id;
          if (databaseId === undefined || restId === undefined)
            return yield* Effect.die("Composition is missing a member");
          yield* markDatabaseInitialized(stateRoot, stack.id, databaseId);

          const olderVersion = { ...database, pin: database15 };
          const requestedAuto = { ...rest, endpoints: { http: { port: "auto" } } } as const;
          const reopened = yield* restartWithReplan(stack, stateRoot, cacheRoot, [
            olderVersion,
            requestedAuto,
          ]);
          expect(yield* reopened.startupEndpointChanges).toEqual([]);
          expect(yield* reopened.composition.plan([olderVersion, requestedAuto])).toEqual([
            {
              id: databaseId,
              service: "database",
              member: true,
              change: "incompatible",
              paths: ["pin"],
              endpointsOnly: false,
            },
            {
              id: restId,
              service: "rest",
              member: true,
              change: "incompatible",
              paths: ["endpoints.http.port"],
              endpointsOnly: true,
            },
          ]);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "plans a changed Postgres major version as a restart while the database data is uninitialized",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-uninit-version-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-uninit-version");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const members = yield* stack.composition.supabase([database, rest], { eager: true });
          const databaseId = members.find(({ service }) => service === "database")?.id;
          const restId = members.find(({ service }) => service === "rest")?.id;
          if (databaseId === undefined || restId === undefined)
            return yield* Effect.die("Composition is missing a member");

          const olderVersion = { ...database, pin: database15 };
          const requestedAuto = { ...rest, endpoints: { http: { port: "auto" } } } as const;
          const reopened = yield* restartWithReplan(stack, stateRoot, cacheRoot, [
            olderVersion,
            requestedAuto,
          ]);
          const changes = yield* reopened.startupEndpointChanges;
          expect(
            changes.map(({ service, endpoint, from }) => ({ service, endpoint, from })),
          ).toEqual([{ service: "rest", endpoint: "http", from: FIXED_API_PORT }]);
          expect(yield* reopened.composition.plan([olderVersion, requestedAuto])).toEqual([
            {
              id: databaseId,
              service: "database",
              member: true,
              change: "changed",
              paths: ["pin"],
            },
            { id: restId, service: "rest", member: true, change: "unchanged" },
          ]);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "does not let an excluded sibling's stale fixed port mask a shared endpoint moving to automatic",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-excluded-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-excluded");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const auth = {
            service: "auth",
            pin: selection.auth,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const members = yield* stack.composition.supabase([database, rest, auth], {
            eager: true,
          });
          const restId = members.find(({ service }) => service === "rest")?.id;
          if (restId === undefined) return yield* Effect.die("Composition is missing REST");

          // The config now omits [api] port and excludes auth, so only REST is requested.
          const requestedAuto = { ...rest, endpoints: { http: { port: "auto" } } } as const;
          const reopened = yield* restartWithReplan(stack, stateRoot, cacheRoot, [
            database,
            requestedAuto,
          ]);
          const changes = yield* reopened.startupEndpointChanges;
          // The claim is a number outside the fixed port and the live bind agrees with it, below.
          expect(changes).toEqual([
            { service: "rest", endpoint: "http", from: FIXED_API_PORT, to: expect.any(Number) },
          ]);
          expect(changes[0]?.to).not.toBe(FIXED_API_PORT);

          const databaseId = (yield* reopened.services.list).find(
            ({ service }) => service === "database",
          )?.id;
          if (databaseId === undefined) return yield* Effect.die("Composition is missing database");
          yield* reopened.composition.supabase([database, requestedAuto], {
            reuseIds: [databaseId, restId],
            eager: true,
          });
          const restStatus = yield* (yield* reopened.services.get(restId)).status;
          expect(restPort(restStatus)).toBe(changes[0]?.to);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "reuses an excluded service's stopped instance once its pinned shared port is re-planned",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-readd-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-readd");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const auth = {
            service: "auth",
            pin: selection.auth,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const members = yield* stack.composition.supabase([database, rest, auth], {
            eager: true,
          });
          const idOf = (service: string) =>
            members.find((member) => member.service === service)?.id;
          const databaseId = idOf("database");
          const restId = idOf("rest");
          const authId = idOf("auth");
          if (databaseId === undefined || restId === undefined || authId === undefined)
            return yield* Effect.die("Composition is missing a member");

          // Auth is excluded while the shared port stays fixed, leaving its stopped instance saved.
          const excluded = yield* restartWithReplan(stack, stateRoot, cacheRoot, [database, rest]);
          yield* excluded.composition.supabase([database, rest], {
            reuseIds: [databaseId, restId],
            eager: true,
          });

          // The config drops the fixed port while auth is still excluded.
          const requestedRest = { ...rest, endpoints: { http: { port: "auto" } } } as const;
          const requestedAuth = { ...auth, endpoints: { http: { port: "auto" } } } as const;
          const moved = yield* restartWithReplan(excluded, stateRoot, cacheRoot, [
            database,
            requestedRest,
          ]);
          yield* moved.composition.supabase([database, requestedRest], {
            reuseIds: [databaseId, restId],
            eager: true,
          });

          // Auth is requested again: its stopped instance now agrees with the shared port.
          const readded = yield* restartWithReplan(moved, stateRoot, cacheRoot, [
            database,
            requestedRest,
            requestedAuth,
          ]);
          expect(
            yield* readded.composition.plan([database, requestedRest, requestedAuth], {
              requestKind: "complete",
            }),
          ).toEqual([
            { id: databaseId, service: "database", member: true, change: "unchanged" },
            { id: restId, service: "rest", member: true, change: "unchanged" },
            { id: authId, service: "auth", member: false, change: "unchanged" },
          ]);
          yield* readded.composition.supabase([database, requestedRest, requestedAuth], {
            reuseIds: [databaseId, restId, authId],
            eager: true,
          });

          const instances = yield* readded.services.list;
          expect(instances.filter(({ service }) => service === "auth").map(({ id }) => id)).toEqual(
            [authId],
          );
          const restPortNow = restPort(yield* (yield* readded.services.get(restId)).status);
          expect(restPortNow).toEqual(expect.any(Number));
          expect(restPortNow).not.toBe(FIXED_API_PORT);
          expect(restPort(yield* (yield* readded.services.get(authId)).status)).toBe(restPortNow);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "releases the shared API listener's automatic claim when a different sharing service takes a fixed port",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-swapped-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-swapped");
          const auth = {
            service: "auth",
            pin: selection.auth,
            config: {},
            endpoints: { http: { port: "auto" } },
          } as const;
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          const members = yield* stack.composition.supabase([database, auth], { eager: true });
          const databaseId = members.find(({ service }) => service === "database")?.id;
          if (databaseId === undefined) return yield* Effect.die("Composition is missing a member");
          expect(yield* reservedPort(stateRoot, stack.id, "api")).toEqual(expect.any(Number));

          // The config now excludes auth and fixes the API port for REST, a kind the saved
          // composition never held.
          const reopened = yield* restartWithReplan(stack, stateRoot, cacheRoot, [database, rest]);
          yield* reopened.composition.supabase([database, rest], {
            reuseIds: [databaseId],
            eager: true,
          });

          const restInstance = (yield* reopened.services.list).find(
            ({ service }) => service === "rest",
          );
          if (restInstance === undefined) return yield* Effect.die("REST was not created");
          expect(restPort(yield* restInstance.status)).toBe(FIXED_API_PORT);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("attaches to a live owner without re-planning or leaving a startup payload behind", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-attach-" });
    const stateRoot = `${root}/state`;
    const cacheRoot = `${root}/cache`;
    const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const database = replanDatabase("replan-attach");
        const rest = {
          service: "rest",
          pin: selection.rest,
          config: {},
          endpoints: { http: { port: FIXED_API_PORT } },
        } as const;
        yield* stack.composition.supabase([database, rest], { eager: true });

        const requestedAuto = { ...rest, endpoints: { http: { port: "auto" } } } as const;
        const attached = yield* open({
          id: stack.id,
          stateRoot,
          cacheRoot,
          startOwner: true,
          requestedCreations: [database, requestedAuto],
        });
        expect(yield* attached.startupEndpointChanges).toEqual([]);
        expect(yield* reservedPort(stateRoot, stack.id, "api")).toBe(FIXED_API_PORT);
        const leftover = (yield* fs.readDirectory(`${stateRoot}/${stack.id}`)).filter((name) =>
          name.startsWith("startup-"),
        );
        expect(leftover).toEqual([]);
      }),
      destroyTestStack(stack),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "lets only one of several concurrent starts of a stopped stack re-plan its changed endpoint",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-replan-concurrent-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = `${root}/cache`;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("replan-concurrent");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: FIXED_API_PORT } },
          } as const;
          yield* stack.composition.supabase([database, rest], { eager: true });
          yield* stack.stop;

          const requestedAuto = { ...rest, endpoints: { http: { port: "auto" } } } as const;
          // Several concurrent starts race on the same lease; only its winner re-plans, and the
          // others attach to it instead, so every caller observes the identical applied change.
          const opened = yield* Effect.forEach(
            [1, 2, 3],
            () =>
              open({
                id: stack.id,
                stateRoot,
                cacheRoot,
                startOwner: true,
                requestedCreations: [database, requestedAuto],
              }),
            { concurrency: "unbounded" },
          );
          const changeSets = yield* Effect.forEach(
            opened,
            (handle) => handle.startupEndpointChanges,
          );
          for (const changes of changeSets) expect(changes).toEqual(changeSets[0]);
          expect(changeSets[0]).toEqual([
            { service: "rest", endpoint: "http", from: FIXED_API_PORT, to: expect.any(Number) },
          ]);

          expect(yield* reservedPort(stateRoot, stack.id, "api")).toEqual(expect.any(Number));
          expect(new Set(opened.map((handle) => handle.id)).size).toBe(1);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

const databaseSqlPort = (status: {
  readonly endpoints: ReadonlyArray<{ name: string; port: number }>;
}) => status.endpoints.find(({ name }) => name === "sql")?.port;

it.live(
  "binds a native stack's listeners to the address its owner was launched with, for that owner only",
  () =>
    Effect.gen(function* () {
      const lan = yield* externalAddress;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-listen-address-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = testArtifactCacheRoot;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      const locations = { id: stack.id, stateRoot, cacheRoot, startOwner: true } as const;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("listen-address");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: "auto" } },
          } as const;
          /* The shared API and the database's dedicated SQL endpoint, from the LAN address. */
          const reachable = (
            handle: Pick<typeof stack, "services">,
            ids: { readonly databaseId: string; readonly restId: string },
          ) =>
            Effect.gen(function* () {
              const api = restPort(yield* (yield* handle.services.get(ids.restId)).status);
              const sql = databaseSqlPort(
                yield* (yield* handle.services.get(ids.databaseId)).status,
              );
              if (api === undefined || sql === undefined)
                return yield* Effect.die("A listener port is missing");
              expect(yield* accepts("127.0.0.1", api)).toBe(true);
              expect(yield* accepts("127.0.0.1", sql)).toBe(true);
              return [yield* accepts(lan, api), yield* accepts(lan, sql)];
            });

          const wide = yield* open({ ...locations, listenAddress: "0.0.0.0" });
          const members = yield* wide.composition.supabase([database, rest], { eager: true });
          const databaseId = members.find(({ service }) => service === "database")?.id;
          const restId = members.find(({ service }) => service === "rest")?.id;
          if (databaseId === undefined || restId === undefined)
            return yield* Effect.die("Composition is missing a member");
          const ids = { databaseId, restId };
          expect(yield* wide.listenAddress.get).toBe("0.0.0.0");
          expect(yield* reachable(wide, ids)).toEqual([true, true]);
          /* The owner's control socket stays on loopback. */
          const hosted = yield* find({ stateRoot, id: stack.id });
          const control = Option.getOrUndefined(hosted)?.host?.port;
          if (control === undefined) return yield* Effect.die("The owner is not running");
          expect(yield* accepts("127.0.0.1", control)).toBe(true);
          expect(yield* accepts(lan, control)).toBe(false);

          /* A running owner keeps its address: another is refused, and the same one attaches. */
          const refused = yield* Effect.flip(open({ ...locations, listenAddress: "127.0.0.1" }));
          expect(refused.kind).toBe("configuration");
          expect(refused.message).toContain("stop it before starting it on 127.0.0.1");
          expect(yield* wide.listenAddress.get).toBe("0.0.0.0");
          yield* open({ ...locations, listenAddress: "0.0.0.0" });
          expect(yield* wide.listenAddress.get).toBe("0.0.0.0");

          /* The address dies with its owner: a stopped stack reports the default, and a launch
             that names none, like a restart, binds loopback. */
          yield* wide.stop;
          expect(yield* wide.listenAddress.get).toBe("127.0.0.1");
          const restarted = yield* open(locations);
          yield* restarted.composition.supabase([database, rest], {
            reuseIds: [databaseId, restId],
            eager: true,
          });
          expect(yield* restarted.listenAddress.get).toBe("127.0.0.1");
          expect(yield* reachable(restarted, ids)).toEqual([false, false]);

          /* A stopped stack takes whatever address the next launch requests. */
          yield* restarted.stop;
          const rewide = yield* open({ ...locations, listenAddress: "0.0.0.0" });
          yield* rewide.composition.supabase([database, rest], {
            reuseIds: [databaseId, restId],
            eager: true,
          });
          expect(yield* rewide.listenAddress.get).toBe("0.0.0.0");
          expect(yield* reachable(rewide, ids)).toEqual([true, true]);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  90_000,
);

it.live(
  "leaves no listen address behind when a start that requested every interface fails",
  () =>
    Effect.gen(function* () {
      const lan = yield* externalAddress;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-listen-failed-" });
      const stateRoot = `${root}/state`;
      const cacheRoot = testArtifactCacheRoot;
      const stack = yield* create({ projectRoot: root, stateRoot, cacheRoot, runtime: "native" });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const database = replanDatabase("listen-failed");
          const rest = {
            service: "rest",
            pin: selection.rest,
            config: {},
            endpoints: { http: { port: "auto" } },
          } as const;
          const members = yield* stack.composition.supabase([database, rest], { eager: true });
          const databaseId = members.find(({ service }) => service === "database")?.id;
          const restId = members.find(({ service }) => service === "rest")?.id;
          if (databaseId === undefined || restId === undefined)
            return yield* Effect.die("Composition is missing a member");
          yield* stack.stop;

          /* The wide start re-plans the API onto a port another process holds, so its owner fails
             while binding the endpoints, after it chose the address. Nothing it chose outlives it. */
          const taken = FIXED_API_PORT + 3;
          const holder = yield* holdPort(taken, "0.0.0.0");
          const requested = { ...rest, endpoints: { http: { port: taken } } } as const;
          const failure = yield* open({
            id: stack.id,
            stateRoot,
            cacheRoot,
            startOwner: true,
            listenAddress: "0.0.0.0",
            requestedCreations: [database, requested],
          }).pipe(Effect.flip);
          expect(failure.message).toMatch(new RegExp(`\\b${taken}\\b.*\\bin use\\b`));

          const reopened = yield* open({ id: stack.id, stateRoot, cacheRoot });
          expect(yield* reopened.listenAddress.get).toBe("127.0.0.1");

          /* A later start that names no address stays on loopback. */
          yield* Effect.callback<void>((resume) => {
            holder.close(() => resume(Effect.void));
          });
          const restarted = yield* open({ id: stack.id, stateRoot, cacheRoot, startOwner: true });
          yield* restarted.composition.supabase([database, requested], {
            reuseIds: [databaseId, restId],
            eager: true,
          });
          expect(yield* restarted.listenAddress.get).toBe("127.0.0.1");
          expect(yield* accepts("127.0.0.1", taken)).toBe(true);
          expect(yield* accepts(lan, taken)).toBe(false);
        }),
        destroyTestStack(stack),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  90_000,
);

it.live(
  "keeps a container engine stack on every interface and refuses a loopback-only request",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-api-listen-engine-" });
      const options = {
        projectRoot: root,
        stateRoot: `${root}/state`,
        cacheRoot: `${root}/cache`,
        runtime: "docker",
      } satisfies Parameters<typeof create>[0];
      const refused = yield* Effect.flip(create({ ...options, listenAddress: "127.0.0.1" }));
      expect(refused.kind).toBe("configuration");
      expect(refused.message).toContain("Docker or Podman");
      expect(yield* discover(options)).toEqual([]);

      const stack = yield* create({ ...options, listenAddress: "0.0.0.0" });
      expect(yield* stack.listenAddress.get).toBe("0.0.0.0");
      const reopened = yield* Effect.flip(
        open({ ...options, id: stack.id, startOwner: true, listenAddress: "127.0.0.1" }),
      );
      expect(reopened.kind).toBe("configuration");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live.each([{ successor: false }, { successor: true }])(
  "rejects open when the owner stops before the address check (successor: $successor)",
  ({ successor }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-open-owner-left-" });
      const locations = { stateRoot: `${root}/state`, cacheRoot: `${root}/cache` };
      const { id } = yield* create({ ...locations, projectRoot: root, runtime: "native" });
      const state = yield* StackNamespace.Service.pipe(
        Effect.provide(StackNamespace.layer({ root: locations.stateRoot })),
      );
      const identity = (yield* state.read(id))?.identity;
      if (identity === undefined) return yield* Effect.die("Expected a registered stack");
      const testScope = yield* Scope.Scope;
      const ownership = yield* Scope.fork(testScope, "sequential");
      const lease = yield* state.acquireLease(id).pipe(Scope.provide(ownership));
      const control = yield* bindControl();
      const listenAddress = "0.0.0.0";
      const reached = {
        role: "owner",
        pid: process.pid,
        port: control.port,
        secret: "reached-owner-secret",
        release: yield* currentRelease,
        lifetime: "detached",
        startedAt: "2026-01-01T00:00:00.000Z",
        listenAddress,
      } satisfies StackNamespace.LeaseHolder;
      yield* control.server.serve(
        Effect.gen(function* () {
          /* The owner open reached stops while answering /identity, before open checks the address. */
          yield* Scope.close(ownership, Exit.void);
          if (successor) {
            const next = yield* state.acquireLease(id).pipe(Scope.provide(testScope));
            yield* next.publishHolder({ ...reached, secret: "successor" });
          }
          const { pid, port, release } = reached;
          return HttpServerResponse.jsonUnsafe({ stackId: id, identity, pid, port, release });
        }).pipe(Effect.orDie),
      );
      yield* lease.publishHolder(reached);

      const failure = yield* Effect.flip(
        open({ ...locations, id, startOwner: true, listenAddress }),
      );
      expect(failure.kind).toBe("owner-connection");
      expect(failure.message).toContain("stopped or was replaced while the stack was opening");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
