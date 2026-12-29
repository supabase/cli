import {
  NodeCrypto,
  NodeHttpClient,
  NodeRuntime,
  NodeServices,
  NodeStream,
} from "@effect/platform-node";
import {
  Cause,
  Context,
  Data,
  DateTime,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
  Stream,
} from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixture owns inherited readiness and release descriptors.
import { closeSync, createReadStream, writeSync } from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- consumes its own startup payload file the way the real consumer does.
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { currentRelease, launchHost, authorizes, type HostEndpoint } from "../src/HostProcess.ts";
import { bindControl } from "../src/StackHost.ts";
import * as StackNamespace from "../src/StackNamespace.ts";

class FixtureError extends Data.TaggedError("FixtureError")<{ readonly message: string }> {}

const makeState = (root: string) =>
  Layer.build(StackNamespace.layer({ root })).pipe(
    Effect.map((context) => Context.get(context, StackNamespace.Service)),
  );

const awaitBarrier = NodeStream.fromReadable({
  evaluate: () => createReadStream("", { fd: 4 }),
  onError: (cause) => new FixtureError({ message: String(cause) }),
}).pipe(Stream.take(1), Stream.runDrain);

let reported = false;
const report = (value: unknown) => {
  if (reported) return;
  reported = true;
  try {
    writeSync(
      3,
      Buffer.from(`${Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(value)}\n`),
    );
  } finally {
    closeSync(3);
  }
};

const [stateRoot, cacheRoot, stackId, fourth, fifth] = process.argv.slice(2);
if (stateRoot === undefined || stackId === undefined)
  throw new FixtureError({ message: "fixture arguments missing" });
/**
 * A spawned owner's startup payload travels as a file path in this same position instead of this
 * fixture's own "mode"/entrypoint test convention; a real file path on disk, checked here,
 * disambiguates it. Consuming it the way the real consumer does leaves nothing behind for a test
 * that launches this fixture with `register` or `requestedCreations`.
 */
const payloadFile = fourth !== undefined && existsSync(fourth) ? fourth : undefined;
if (payloadFile !== undefined) {
  // Tests read this marker to assert the payload file's permissions at the moment it was read.
  writeFileSync(`${stateRoot}/payload-mode`, (statSync(payloadFile).mode & 0o777).toString(8));
  readFileSync(payloadFile, "utf8");
  try {
    unlinkSync(payloadFile);
  } catch {
    /* Already removed, or the parent is cleaning up; the secret is gone either way. */
  }
}
const mode = payloadFile === undefined ? (fourth ?? "owner") : "owner";
const ownerEntrypoint = payloadFile === undefined ? fifth : undefined;

/** Follows the owner protocol without services; `held` acknowledges shutdown but stays alive. */
const owner = Effect.scoped(
  Effect.gen(function* () {
    const state = yield* makeState(stateRoot);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stack = yield* state.read(stackId);
    if (stack === undefined) return yield* new FixtureError({ message: "stack is not registered" });
    const lease = yield* state.acquireLease(stackId).pipe(
      Effect.catchTag("Namespace.LeaseHeldError", () =>
        Effect.sync(() => {
          report({ type: "error", message: "lease held", reason: "lease-held" });
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (lease === undefined) return;
    yield* lease.retractHolder;
    if (stack.identity.stackName === "slow-handshake") {
      const marker = path.join(stateRoot, "slow-handshake.pid");
      yield* fs.writeFileString(`${marker}.tmp`, String(process.pid));
      yield* fs.rename(`${marker}.tmp`, marker);
      return yield* Effect.never;
    }
    const control = yield* bindControl();
    const shutdown = yield* Deferred.make<void>();
    const endpoint: HostEndpoint = {
      stackId,
      identity: stack.identity,
      pid: process.pid,
      port: control.port,
      release: yield* currentRelease,
    };
    const secret = `fixture-${process.pid}`;
    yield* control.server
      .serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (!authorizes(request.headers.authorization, secret))
            return HttpServerResponse.empty({ status: 401 });
          if (request.method === "GET" && request.url === "/identity")
            return yield* HttpServerResponse.json(endpoint).pipe(
              Effect.map(HttpServerResponse.setHeader("connection", "close")),
            );
          if (request.method === "POST" && request.url === "/shutdown") {
            yield* Deferred.succeed(shutdown, undefined);
            return HttpServerResponse.empty({ status: 204 }).pipe(
              HttpServerResponse.setHeader("connection", "close"),
            );
          }
          return HttpServerResponse.empty({ status: 404 });
        }),
      )
      .pipe(Effect.forkScoped);
    yield* lease.publishHolder({
      role: "owner",
      secret,
      port: endpoint.port,
      pid: endpoint.pid,
      release: endpoint.release,
      lifetime: stack.lifetime,
      startedAt: DateTime.formatIso(yield* DateTime.now),
    });
    report({ type: "ready", endpoint, secret });
    if (mode === "held") yield* awaitBarrier;
    else yield* Deferred.await(shutdown);
    yield* lease.retractHolder;
  }),
);

const launcher = Effect.scoped(
  Effect.gen(function* () {
    const state = yield* makeState(stateRoot);
    const { endpoint } = yield* launchHost(state, {
      stateRoot,
      cacheRoot: cacheRoot ?? stateRoot,
      stackId,
      entrypoint: ownerEntrypoint ?? new URL(import.meta.url).pathname,
    });
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(endpoint);
    process.stdout.write(`${encoded}\n`);
  }),
);

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerNodeHttp);
NodeRuntime.runMain(
  Effect.gen(function* () {
    if (mode === "launcher") return yield* launcher;
    return yield* owner;
  }).pipe(
    Effect.provide(layer),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        const error = Cause.squash(cause);
        const message = error instanceof Error ? error.message : String(error);
        if (mode === "launcher") process.stderr.write(`${message}\n`);
        else report({ type: "error", message });
        process.exitCode = 1;
      }),
    ),
  ),
);
