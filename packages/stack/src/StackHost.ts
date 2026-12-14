import {
  NodeCrypto,
  NodeHttpClient,
  NodeHttpServer,
  NodeHttpServerRequest,
  NodeServices,
} from "@effect/platform-node";
import {
  Context,
  Cause,
  Data,
  DateTime,
  Deferred,
  type Duration,
  Effect,
  Exit,
  FileSystem,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Scope,
  Semaphore,
  Path,
} from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as NetAddress from "effect/net/NetAddress";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.make requires a native server factory.
import * as Http from "node:http";
import {
  currentRelease,
  authorizes,
  ShutdownRequest,
  type HostAccess,
  type HostEndpoint,
  type ShutdownFailure,
} from "./HostProcess.ts";
import { ChildProcessSpawner } from "effect/process";
import { projectSegmentFor } from "./identity/Identity.ts";
import * as Owner from "./Owner.ts";
import {
  StackError,
  stackError,
  StackRpc,
  type EndpointPortChange,
  type RunCommandPayload,
} from "./Rpc.ts";
import { engineUnreachable, makeHostGateway, resolveEngineTarget } from "./runtime/Container.ts";
import * as StackNamespace from "./StackNamespace.ts";
import { makeScopedPorts } from "./Ports.ts";
import { applyEndpointReplan, reportedEndpointChanges } from "./composition/EndpointReplan.ts";
import { initializedDatabaseIds } from "./internal/database-reuse.ts";
import type { ServiceCreationInput } from "./services/Catalog.ts";
import { sweepOrphans } from "./Sweep.ts";
import { makeCommandAttachments } from "./host/CommandAttachments.ts";
import * as CommandRunner from "./host/CommandRunner.ts";

/**
 * How often an owner confirms its own registration still exists. Internal only: tests shorten
 * it through a dedicated entrypoint that overrides this reference, never through env or `Config`.
 */
export const RegistrationCheckInterval = Context.Reference<Duration.Input>(
  "@supabase/stack/RegistrationCheckInterval",
  { defaultValue: () => "30 seconds" },
);

export interface StackHostOptions {
  readonly stateRoot: string;
  readonly cacheRoot: string;
  readonly stackId: string;
  /** Registers this definition once the owner holds the lease; the stack must not exist. */
  readonly register?: StackNamespace.SavedStack;
  /**
   * Saves these requested endpoint intents over the stack's saved ones before the owner binds
   * its endpoints, while this process alone holds the lease; the owner then claims the changed
   * endpoints' ports through its normal binding.
   */
  readonly requestedCreations?: ReadonlyArray<ServiceCreationInput>;
  /**
   * The address a native stack's listeners bind for this start, replacing the saved one. The owner
   * saves it once the stack is serving, so a failed or interrupted start keeps the saved address.
   * Without one the saved address applies.
   */
  readonly listenAddress?: StackNamespace.ListenAddress;
  readonly release?: string;
  readonly onReady?: (access: HostAccess) => Effect.Effect<void, StackHostError>;
}

export class StackHostError extends Data.TaggedError("StackHostError")<{
  readonly operation: string;
  readonly message: string;
  readonly cause?: unknown;
  readonly reason?: "lease-held" | "exists" | "runtime-unavailable";
}> {}

const hostError = (operation: string, cause: unknown, reason?: "runtime-unavailable") =>
  new StackHostError({
    operation,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
    ...(reason === undefined ? {} : { reason }),
  });

/** Binds the owner's loopback control listener on an OS-assigned port. */
export const bindControl = Effect.fn("StackHost.bindControl")(function* () {
  let rawServer: Http.Server | undefined;
  const server = yield* NodeHttpServer.make(
    () => {
      rawServer = Http.createServer();
      return rawServer;
    },
    { host: "127.0.0.1", port: 0 },
  ).pipe(Effect.mapError((cause) => hostError("control", cause)));
  if (!NetAddress.isInetAddress(server.address))
    return yield* hostError("control", "Control listener has no TCP address");
  return {
    port: server.address.port,
    server,
    closeConnections: Effect.sync(() => {
      rawServer?.closeAllConnections();
      rawServer?.closeIdleConnections();
    }),
  };
});

const shutdownFailure = (cause: unknown): ShutdownFailure => {
  const failure = stackError("shutdown", cause);
  return {
    message: failure.message,
    ...(failure.outcomes === undefined ? {} : { outcomes: failure.outcomes }),
    ...(failure.kind === undefined ? {} : { kind: failure.kind }),
  };
};

const creatorGone = Effect.callback<void>((resume) => {
  const done = () => resume(Effect.void);
  process.stdin.once("end", done);
  process.stdin.once("close", done);
  process.stdin.once("error", done);
  process.stdin.resume();
  return Effect.sync(() => {
    process.stdin.off("end", done);
    process.stdin.off("close", done);
    process.stdin.off("error", done);
    process.stdin.pause();
  });
});

const rejectWhileDraining = (draining: Deferred.Deferred<void>): Effect.Effect<void, StackError> =>
  Deferred.isDone(draining).pipe(
    Effect.flatMap((isDraining) =>
      isDraining
        ? Effect.fail(new StackError({ operation: "host", message: "Stack host is draining" }))
        : Effect.void,
    ),
  );

const requestSignal = () =>
  Effect.callback<"SIGTERM" | "SIGINT", never>((resume) => {
    const onTerm = () => resume(Effect.succeed("SIGTERM"));
    const onInt = () => resume(Effect.succeed("SIGINT"));
    process.once("SIGTERM", onTerm);
    process.once("SIGINT", onInt);
    return Effect.sync(() => {
      process.off("SIGTERM", onTerm);
      process.off("SIGINT", onInt);
    });
  });

const responseClosed = (response: ReturnType<typeof NodeHttpServerRequest.toServerResponse>) =>
  Effect.callback<void, never>((resume) => {
    if (response.writableEnded || response.destroyed) {
      resume(Effect.void);
      return Effect.void;
    }
    const done = () => resume(Effect.void);
    response.once("finish", done);
    response.once("close", done);
    return Effect.sync(() => {
      response.off("finish", done);
      response.off("close", done);
    });
  });

export interface StackHostRuntime {
  readonly endpoint: HostEndpoint;
  readonly access: HostAccess;
  readonly serve: Effect.Effect<void, never, Scope.Scope>;
  readonly closeConnections: Effect.Effect<void>;
  readonly shutdown: (
    destroy: boolean,
    response?: ReturnType<typeof NodeHttpServerRequest.toServerResponse>,
  ) => Effect.Effect<void, StackError>;
  /**
   * Ends ownership that was lost to a deleted registration or a replaced lease file: stops only
   * what this owner launched and leaves data, ports, registration and any successor's containers
   * alone. It joins a shutdown already running. Failures are logged, never raised.
   */
  readonly release: Effect.Effect<void>;
  readonly exit: Deferred.Deferred<void>;
}

/**
 * Serves the host. `draining` is the one source of truth for whether shutdown has begun: the host
 * completes it when a shutdown begins and never resets it, and the owner reads it for admission.
 */
export const makeRuntime = Effect.fn("StackHost.makeRuntime")(
  (
    owner: Owner.Interface,
    access: HostAccess,
    server: HttpServer.HttpServer["Service"],
    closeConnections: Effect.Effect<void>,
    draining: Deferred.Deferred<void>,
    startupEndpointChanges: ReadonlyArray<EndpointPortChange> = [],
  ): Effect.Effect<StackHostRuntime, never, Scope.Scope | CommandRunner.Service> =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const runner = yield* CommandRunner.Service;
      const attachments = yield* makeCommandAttachments({
        admit: rejectWhileDraining(draining),
        run: (input) =>
          "stdin" in input
            ? runner.run({
                command: input.command,
                stdin: input.stdin,
                stdout: input.stdout,
                stderr: input.stderr,
              })
            : owner.requireDatabase(input.command.databaseId).pipe(
                Effect.andThen(owner.getStackCredentials),
                Effect.mapError(
                  (cause) => new CommandRunner.CommandError({ message: cause.message, cause }),
                ),
                Effect.flatMap((credentials) =>
                  runner.run({
                    command: input.command,
                    credentials,
                    stdout: input.stdout,
                    stderr: input.stderr,
                  }),
                ),
              ),
        toError: stackError,
      });
      const exit = yield* Deferred.make<void>();
      const gate = yield* Semaphore.make(1);
      type ShutdownMode = "stop" | "destroy" | "release";
      const current = yield* Ref.make<
        { readonly mode: ShutdownMode; readonly fiber: Fiber.Fiber<void, StackError> } | undefined
      >(undefined);
      const watchResponse = (
        response: ReturnType<typeof NodeHttpServerRequest.toServerResponse>,
        closed: Deferred.Deferred<void>,
      ) =>
        Effect.forkIn(
          responseClosed(response).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
          scope,
        );
      // Admits `mode`'s cleanup when nothing else is in flight: begins draining, forks the cleanup
      // and tracks it as `current`. Draining never reverses: a failed shutdown leaves its failed
      // fiber in `current` (repeat calls rejoin the same failure), and the owner exits once the
      // response has been delivered.
      const begin = (
        mode: ShutdownMode,
        response?: ReturnType<typeof NodeHttpServerRequest.toServerResponse>,
      ): Effect.Effect<Fiber.Fiber<void, StackError>> =>
        Effect.gen(function* () {
          yield* Deferred.succeed(draining, undefined);
          const responseClosedSignal =
            response === undefined ? undefined : yield* Deferred.make<void>();
          if (response !== undefined && responseClosedSignal !== undefined)
            yield* watchResponse(response, responseClosedSignal);
          const finish = Effect.gen(function* () {
            if (response !== undefined) {
              if (responseClosedSignal === undefined) return;
              yield* Effect.forkIn(
                Deferred.await(responseClosedSignal).pipe(
                  Effect.andThen(closeConnections),
                  Effect.andThen(Deferred.succeed(exit, undefined)),
                ),
                scope,
              );
            } else {
              yield* closeConnections;
              yield* Deferred.succeed(exit, undefined);
            }
          });
          const body = Effect.gen(function* () {
            yield* attachments.stopAll;
            yield* runner.cleanup;
            yield* owner.namespace[mode];
          }).pipe(
            Effect.onError(() => finish),
            Effect.andThen(finish),
            Effect.mapError((cause) => stackError("shutdown", cause)),
          );
          const fiber = yield* Effect.forkIn(body, scope);
          yield* Ref.set(current, { mode, fiber });
          return fiber;
        });

      // The one shutdown pipeline: every mode is claimed through the same gate and `current`
      // record. A repeat request rejoins the shutdown in flight (a stop after a destroy, or the
      // same mode again), and a destroy after a stop is rejected.
      const claim = (
        mode: ShutdownMode,
        response?: ReturnType<typeof NodeHttpServerRequest.toServerResponse>,
      ): Effect.Effect<void, StackError> =>
        gate
          .withPermits(1)(
            Effect.uninterruptibleMask(() =>
              Effect.gen(function* () {
                const existing = yield* Ref.get(current);
                if (existing === undefined) return yield* begin(mode, response);
                if (existing.mode === "stop" && mode === "destroy")
                  return yield* new StackError({
                    operation: "shutdown",
                    message: "Shutdown mode is already selected",
                  });
                return existing.fiber;
              }),
            ),
          )
          .pipe(Effect.flatMap(Fiber.join));
      const shutdown = (
        destroy: boolean,
        response?: ReturnType<typeof NodeHttpServerRequest.toServerResponse>,
      ) =>
        claim(destroy ? "destroy" : "stop", response).pipe(
          Effect.mapError((cause) => stackError("shutdown", cause)),
        );
      // The ownership poll drives this, never an RPC caller, so there is no response to watch.
      const release = claim("release").pipe(
        Effect.tapCause((cause) => Effect.logError("Releasing the stack failed", cause)),
        Effect.ignore,
      );
      const handlers = StackRpc.of({
        ...owner.handlers,
        runCommand: (input: RunCommandPayload) => attachments.run(input),
        commandInput: ({
          attachmentId,
          bytes,
        }: {
          readonly attachmentId: string;
          readonly bytes: Uint8Array | null;
        }) => attachments.input(attachmentId, bytes),
        startupEndpointChanges: () => Effect.succeed(startupEndpointChanges),
      });
      const rpc = yield* RpcServer.toHttpEffect(StackRpc, { streamBufferSize: 16 }).pipe(
        Effect.provide(Layer.merge(StackRpc.toLayer(handlers), RpcSerialization.layerNdjson)),
      );
      const application: Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        never,
        HttpServerRequest.HttpServerRequest | Scope.Scope
      > = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!authorizes(request.headers.authorization, access.secret))
          return HttpServerResponse.empty({ status: 401 });
        if (request.method === "GET" && request.url === "/identity") {
          return HttpServerResponse.jsonUnsafe(access.endpoint);
        }
        if (request.method === "POST" && request.url === "/shutdown") {
          const body = yield* HttpServerRequest.schemaBodyJson(ShutdownRequest).pipe(Effect.option);
          if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });
          const result = yield* shutdown(
            body.value.destroy,
            NodeHttpServerRequest.toServerResponse(request),
          ).pipe(Effect.exit);
          return Exit.isSuccess(result)
            ? HttpServerResponse.empty({ status: 204 })
            : HttpServerResponse.jsonUnsafe(
                shutdownFailure(
                  Option.getOrElse(Cause.findErrorOption(result.cause), () =>
                    Cause.pretty(result.cause),
                  ),
                ),
                { status: 500 },
              );
        }
        if (request.method === "POST" && request.url.startsWith("/rpc"))
          return yield* rpc.pipe(Effect.interruptible);
        return HttpServerResponse.empty({ status: 404 });
      });
      const serve: Effect.Effect<void, never, Scope.Scope> = server.serve(application);

      return {
        endpoint: access.endpoint,
        access,
        serve,
        shutdown,
        release,
        closeConnections,
        exit,
      };
    }),
);

type HostEvent = "SIGTERM" | "SIGINT" | "creator-gone" | "ownership-ended";

/**
 * Ownership holds while the stack is registered and the lease path still names the file this
 * owner locked. Only a confirmed ENOENT registration or a confirmed missing or replaced lease
 * file ends it; any other error (permissions, an unmounted root mid-read) keeps the owner running.
 */
const ownershipEnded = Effect.fn("StackHost.ownershipEnded")(function* (
  state: StackNamespace.Interface,
  id: string,
  pathHeld: Effect.Effect<boolean, StackNamespace.NamespaceError>,
) {
  return yield* Effect.all([state.read(id), pathHeld]).pipe(
    Effect.map(([saved, held]) => saved === undefined || !held),
    Effect.tapError((cause) =>
      Effect.logWarning("Could not confirm the stack ownership; keeping the owner running", cause),
    ),
    Effect.orElseSucceed(() => false),
  );
});

/** Polls ownership and offers `ownership-ended` once it ends. */
const pollOwnership = Effect.fn("StackHost.pollOwnership")(function* (
  state: StackNamespace.Interface,
  id: string,
  pathHeld: Effect.Effect<boolean, StackNamespace.NamespaceError>,
  events: Queue.Queue<HostEvent>,
) {
  const interval = yield* RegistrationCheckInterval;
  while (true) {
    yield* Effect.sleep(interval);
    if (yield* ownershipEnded(state, id, pathHeld)) {
      yield* Queue.offer(events, "ownership-ended");
      return;
    }
  }
});

export const runStackHost = Effect.fn("StackHost.run")(
  (options: StackHostOptions): Effect.Effect<void, StackHostError, never> =>
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* Queue.bounded<HostEvent>(8);
        yield* Effect.forkScoped(
          Effect.forever(
            requestSignal().pipe(
              Effect.flatMap((signal) => Queue.offer(events, signal).pipe(Effect.asVoid)),
            ),
          ),
        );
        const stateContext = yield* Layer.build(StackNamespace.layer({ root: options.stateRoot }));
        const state = Context.get(stateContext, StackNamespace.Service);
        const id = options.stackId;
        // The lease is released last, after every owned process and listener has closed.
        const lease = yield* state.acquireLease(id).pipe(
          Effect.catchTag(
            "Namespace.LeaseHeldError",
            () =>
              new StackHostError({
                operation: "lease",
                message: `Another owner holds the lease of stack ${id}`,
                reason: "lease-held",
              }),
          ),
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // Clients keep a lost owner's log tail only while its holder record survives the read.
        yield* lease.retractHolder;
        yield* fs.truncate(state.ownerLog(id)).pipe(Effect.ignore);
        const register = options.register;
        if (register !== undefined)
          yield* state.withLock(
            Effect.gen(function* () {
              if ((yield* state.read(id)) !== undefined)
                return yield* new StackHostError({
                  operation: "register",
                  message: "Stack already exists; use open",
                  reason: "exists",
                });
              yield* state.save(register);
            }),
          );
        const draining = yield* Deferred.make<void>();
        const started = yield* Effect.gen(function* () {
          const registered = yield* state
            .read(id)
            .pipe(Effect.mapError((cause) => hostError("startup", cause)));
          if (registered === undefined)
            return yield* hostError("startup", "Stack is not registered");
          // A concurrent launcher that loses the lease race never reaches this, and attaches to
          // whichever owner wins instead of re-planning again.
          const replanRequest =
            options.requestedCreations === undefined
              ? undefined
              : {
                  requested: options.requestedCreations,
                  ports: yield* makeScopedPorts(state).pipe(
                    Effect.mapError((cause) => hostError("startup", cause)),
                  ),
                };
          const replan =
            replanRequest === undefined
              ? undefined
              : yield* applyEndpointReplan(
                  state,
                  replanRequest.ports,
                  registered,
                  replanRequest.requested,
                  yield* initializedDatabaseIds(
                    fs,
                    path,
                    path.join(options.stateRoot, registered.id, "data"),
                    registered.instances,
                  ),
                ).pipe(Effect.mapError((cause) => hostError("startup", cause)));
          // The requested address lives in memory until the stack is serving: the replan above
          // saves the stored document, and every later save re-reads it, so a failed start leaves
          // the saved address as it was.
          const requestedAddress = options.listenAddress;
          const replanned = replan?.saved ?? registered;
          const saved =
            requestedAddress === undefined
              ? replanned
              : StackNamespace.withListenAddress(replanned, requestedAddress);
          const control = yield* bindControl();
          const dataRoot = yield* StackNamespace.resolveStackDataRoot(options.stateRoot, saved.id);
          const project = projectSegmentFor(saved.identity, path);
          // Resolved once, here, for this owner's whole lifetime: the container runtime, the
          // storage helpers, the host-gateway probes and reconcile below all share this one
          // target instead of each resolving (and so potentially disagreeing on) their own.
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const engineTarget =
            saved.runtime === "native"
              ? undefined
              : yield* resolveEngineTarget(spawner, saved.runtime).pipe(
                  Effect.mapError((cause) =>
                    hostError(
                      "startup-cleanup",
                      cause,
                      engineUnreachable(cause) ? "runtime-unavailable" : undefined,
                    ),
                  ),
                );
          yield* Owner.sweepContainers(saved, dataRoot, engineTarget).pipe(
            Effect.mapError((cause) =>
              hostError(
                "startup-cleanup",
                cause,
                engineUnreachable(cause) ? "runtime-unavailable" : undefined,
              ),
            ),
          );
          const hostGateway = yield* makeHostGateway;
          const services = yield* Layer.build(
            Layer.merge(
              Owner.layer({
                draining: Deferred.isDone(draining),
                saved,
                root: dataRoot,
                cacheRoot: options.cacheRoot,
                hostGateway,
                engineTarget,
              }),
              CommandRunner.layer({
                stackId: saved.id,
                project,
                root: dataRoot,
                cacheRoot: options.cacheRoot,
                runtime: saved.runtime,
                hostGateway,
                engineTarget,
              }),
            ).pipe(Layer.provide(Layer.succeed(StackNamespace.Service, state))),
          );
          const owner = Context.get(services, Owner.Service);
          const startupEndpointChanges =
            replan === undefined || replanRequest === undefined
              ? []
              : yield* owner.claimEndpoints(replan.changedInstanceIds).pipe(
                  Effect.andThen(
                    reportedEndpointChanges(replanRequest.ports, saved.id, replan.changed),
                  ),
                  Effect.mapError((cause) => hostError("startup", cause)),
                );
          const endpoint: HostEndpoint = {
            stackId: saved.id,
            identity: saved.identity,
            pid: process.pid,
            port: control.port,
            release: options.release ?? (yield* currentRelease),
          };
          const crypto = yield* SecureRandom.SecureRandom;
          const secret = Array.from(yield* crypto.randomBytes(32), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("");
          const access: HostAccess = { endpoint, secret };
          const runtime = yield* makeRuntime(
            owner,
            access,
            control.server,
            control.closeConnections,
            draining,
            startupEndpointChanges,
          ).pipe(
            Effect.provideService(
              CommandRunner.Service,
              Context.get(services, CommandRunner.Service),
            ),
          );
          yield* runtime.serve;
          if (
            requestedAddress !== undefined &&
            StackNamespace.effectiveListenAddress(registered) !== requestedAddress
          )
            yield* state
              .withLock(
                state
                  .read(id)
                  .pipe(
                    Effect.flatMap((current) =>
                      current === undefined
                        ? Effect.void
                        : state.save(StackNamespace.withListenAddress(current, requestedAddress)),
                    ),
                  ),
              )
              .pipe(Effect.mapError((cause) => hostError("startup", cause)));
          yield* Effect.addFinalizer(() => lease.retractHolder.pipe(Effect.ignore));
          yield* lease.publishHolder({
            role: "owner",
            secret,
            port: endpoint.port,
            pid: endpoint.pid,
            release: endpoint.release,
            lifetime: saved.lifetime,
            startedAt: DateTime.formatIso(yield* DateTime.now),
          });
          if (saved.lifetime === "session")
            yield* Effect.forkScoped(
              creatorGone.pipe(Effect.andThen(Queue.offer(events, "creator-gone"))),
            );
          yield* Effect.forkScoped(pollOwnership(state, id, lease.pathHeld, events));
          yield* options.onReady?.(access) ?? Effect.void;
          yield* Effect.forkScoped(
            sweepOrphans({
              state,
              stateRoot: options.stateRoot,
              cacheRoot: options.cacheRoot,
              ownerId: id,
              engineTarget,
            }),
          );
          return runtime;
        }).pipe(
          Effect.raceFirst(
            Queue.take(events).pipe(
              Effect.flatMap((event) =>
                hostError(
                  "startup",
                  event === "creator-gone"
                    ? "The session stack's creator exited during startup"
                    : `Received ${event} during startup`,
                ),
              ),
            ),
          ),
          // A stack registered by this owner must not outlive a failed start.
          Effect.onError(() =>
            register === undefined ? Effect.void : state.remove(id).pipe(Effect.ignore),
          ),
        );
        const event = yield* Deferred.await(started.exit).pipe(
          Effect.map(() => "done" as const),
          Effect.raceFirst(Queue.take(events)),
        );
        if (event === "creator-gone") {
          yield* started.shutdown(true).pipe(
            Effect.tapCause((cause) => Effect.logError("Session stack destroy failed", cause)),
            Effect.ignore,
          );
          return;
        }
        if (event === "ownership-ended") {
          yield* started.release;
          return;
        }
        if (event !== "done")
          yield* started.shutdown(false).pipe(
            Effect.tapCause((cause) => Effect.logError("Stack shutdown failed", cause)),
            Effect.ignore,
          );
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layerSecureRandom,
          NodeCrypto.layerDigest,
          // Idle sockets close before the 5 s keep-alive of the stack's shortest-lived upstream.
          Layer.provide(
            NodeHttpClient.layerNodeHttpNoAgent,
            NodeHttpClient.layerAgentOptions({ keepAlive: true, timeout: 4_000 }),
          ),
        ),
      ),
      Effect.mapError((cause) =>
        cause instanceof StackHostError ? cause : hostError("host", cause),
      ),
    ),
);
