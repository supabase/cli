import { withAttemptCount } from "./internal/attempts.ts";
import { NodeStream } from "@effect/platform-node";
import {
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { RpcClient, RpcSchema, RpcSerialization } from "effect/rpc";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect ChildProcess cannot hand the owner a log file descriptor or release its lifeline pipe from the event loop.
import { spawn, type ChildProcess } from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the spawner shares its owner log descriptor with the owner and reads the log tail through it.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Agent, type Dispatcher } from "undici";
import packageJson from "../package.json" with { type: "json" };
import { isStackFailureKind, type StackFailureKind } from "./FailureKind.ts";
import {
  HOST_PROCESS_DISPATCH_SENTINEL,
  dispatchArgvFor,
  isBunVirtualPath,
} from "./internal/dispatch-markers.ts";
import {
  failureMessage,
  ownerLogReference,
  ownerLogTailBytes,
  ownerLogTailLines,
} from "./internal/failure-message.ts";
import { stackSourceDigest } from "./internal/release.ts";
import type { PortConflict } from "./Ports.ts";
import { Conflict, StackRpc } from "./Rpc.ts";
import { ServiceCreationInput } from "./services/Catalog.ts";
import {
  ListenAddress,
  SavedStack,
  type Interface as StateInterface,
  type NamespaceError,
} from "./StackNamespace.ts";

declare const SUPABASE_STACK_BUILD_ID: string | undefined;

/**
 * A compiled CLI embeds the digest of the stack sources it was built from; a source checkout
 * computes it, so both agree for the same sources and any change to them is a new release.
 */
const computeRelease = Effect.gen(function* () {
  if (typeof SUPABASE_STACK_BUILD_ID === "string")
    return `${packageJson.version}+${SUPABASE_STACK_BUILD_ID}`;
  if (isBunVirtualPath(fileURLToPath(import.meta.url))) {
    const fs = yield* FileSystem.FileSystem;
    const binary = yield* fs.stat(process.execPath);
    const modified = Option.match(binary.mtime, { onNone: () => 0, onSome: (at) => at.getTime() });
    return `${packageJson.version}+binary.${binary.size}.${modified}`;
  }
  return `${packageJson.version}+${yield* stackSourceDigest}`;
}).pipe(Effect.orDie);

/** The release of this build, computed once per process; clients only drive owners of it. */
export const currentRelease: Effect.Effect<
  string,
  never,
  FileSystem.FileSystem | Path.Path | Digest.Digest
> = Effect.runSync(Effect.cached(computeRelease));

/**
 * Control requests carry the owner secret as a bearer token, part of the release-stable contract;
 * HTTP tracing redacts `authorization`, so the secret never reaches span attributes.
 */
export const ownerAuthorization = (secret: string) => `Bearer ${secret}`;

/** Checks a request's `authorization` header against the owner secret in constant time. */
export const authorizes = (header: string | undefined, secret: string) => {
  const expected = ownerAuthorization(secret);
  if (header === undefined || header.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index++)
    difference |= expected.charCodeAt(index) ^ header.charCodeAt(index);
  return difference === 0;
};

/** How long a sweeping owner may hold a dead stack's lease. */
export const sweepTimeout = Duration.minutes(1);

export class HostProcessError extends Data.TaggedError("HostProcessError")<{
  readonly operation: string;
  readonly message: string;
  readonly cause?: unknown;
  readonly reason?: HostFailureReason;
  /** The contested public port, when the owner failed to start on a port conflict. */
  readonly conflict?: PortConflict;
  readonly kind?: StackFailureKind;
}> {}
type HostFailureReason =
  | "unregistered"
  | "not-running"
  | "sweeping"
  | "owner-starting"
  | "connection-failure"
  | "release-mismatch"
  | "runtime-unavailable"
  | "invalid-owner-pid"
  | "owner-exit-pending"
  | "owner-exit-zombie"
  | "owner-exit-probe";
const HostIdentity = Schema.Struct({
  projectRoot: Schema.String,
  branchContext: Schema.String,
  stackName: Schema.String,
});
export const HostEndpoint = Schema.Struct({
  stackId: Schema.String,
  identity: HostIdentity,
  pid: Schema.Int,
  port: Schema.Int,
  release: Schema.String,
});
export interface HostEndpoint extends Schema.Schema.Type<typeof HostEndpoint> {}

/** A validated owner endpoint and the secret its control requests carry. */
export interface HostAccess {
  readonly endpoint: HostEndpoint;
  readonly secret: string;
}

/** The release-stable body of `POST /shutdown`. */
export const ShutdownRequest = Schema.Struct({ destroy: Schema.Boolean });
/** The release-stable body of a rejected `POST /shutdown`. */
export const ShutdownFailure = Schema.Struct({
  message: Schema.String,
  outcomes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        succeeded: Schema.Boolean,
        error: Schema.optionalKey(Schema.String),
        /** A `StackFailureKind`, kept an open string so an older release ignores newer kinds. */
        kind: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /** A `StackFailureKind`, kept an open string so an older release ignores newer kinds. */
  kind: Schema.optionalKey(Schema.String),
});
export interface ShutdownFailure extends Schema.Schema.Type<typeof ShutdownFailure> {}

const error = (
  operation: string,
  cause: unknown,
  reason?: HostFailureReason,
  kind?: StackFailureKind,
) =>
  new HostProcessError({
    operation,
    message: failureMessage(cause),
    cause,
    ...(reason === undefined ? {} : { reason }),
    ...(kind === undefined ? {} : { kind }),
  });
/** Matches owner failures by reason. */
export const hasReason =
  (...reasons: ReadonlyArray<HostFailureReason>) =>
  (failure: unknown) =>
    failure instanceof HostProcessError &&
    failure.reason !== undefined &&
    reasons.includes(failure.reason);

const causeCode = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null) return undefined;
  if ("code" in cause && typeof cause.code === "string") return cause.code;
  if ("cause" in cause) return causeCode(cause.cause);
  return undefined;
};

const streamingRpcs = new Set<string>(
  Array.from(StackRpc.requests.values())
    .filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema))
    .map((rpc) => rpc._tag),
);
const decodeRpcTag = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ tag: Schema.String })),
);

// The owner sends a stream's headers with its first record, so a quiet stream needs no header timeout either.
const noIdleTimeoutAgent = new Agent({ bodyTimeout: 0, headersTimeout: 0 });

/** Bun's `timeout` and Node's undici header and body timeouts each fail a response idle for minutes, but a stream such as a running command can be silent longer. */
const withoutIdleTimeoutForStreams = <A, E, R>(
  response: Effect.Effect<A, E, R>,
  request: HttpClientRequest.HttpClientRequest,
) =>
  request.body._tag === "Uint8Array" &&
  Option.exists(decodeRpcTag(new TextDecoder().decode(request.body.body)), ({ tag }) =>
    streamingRpcs.has(tag),
  )
    ? Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (init) => {
        const noIdleTimeout: RequestInit & {
          readonly timeout: false;
          readonly dispatcher: Dispatcher;
        } = {
          ...Option.getOrUndefined(init),
          timeout: false,
          dispatcher: noIdleTimeoutAgent,
        };
        return Effect.provideService(response, FetchHttpClient.RequestInit, noIdleTimeout);
      })
    : response;

/** An RPC client whose requests carry the owner secret; a rejected secret is a status failure. */
export const ownerClient = (access: HostAccess) =>
  RpcClient.make(StackRpc).pipe(
    Effect.provide(
      RpcClient.layerProtocolHttp({ url: `http://127.0.0.1:${access.endpoint.port}/rpc` }).pipe(
        Layer.provide(RpcSerialization.layerNdjson),
        Layer.provide(
          Layer.effect(
            HttpClient.HttpClient,
            HttpClient.HttpClient.pipe(
              Effect.map((client) =>
                client.pipe(
                  HttpClient.mapRequest(HttpClientRequest.bearerToken(access.secret)),
                  HttpClient.filterStatusOk,
                  HttpClient.transform(withoutIdleTimeoutForStreams),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

/** Anything but a matching answer means the record names a process that no longer serves it. */
const identityOf = Effect.fn("HostProcess.identityOf")(function* (
  stack: SavedStack,
  owner: { readonly port: number; readonly pid: number; readonly secret: string },
) {
  const client = yield* HttpClient.HttpClient;
  const stale = (cause: unknown) => error("connect", cause, "owner-starting");
  const response = yield* client
    .execute(
      HttpClientRequest.get(`http://127.0.0.1:${owner.port}/identity`).pipe(
        HttpClientRequest.bearerToken(owner.secret),
      ),
    )
    .pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(2),
        orElse: () =>
          Effect.fail(
            error(
              "connect",
              "Timed out connecting to the owner control endpoint",
              "connection-failure",
            ),
          ),
      }),
      Effect.mapError((cause) => (cause instanceof HostProcessError ? cause : stale(cause))),
    );
  yield* HttpClientResponse.filterStatusOk(response).pipe(Effect.mapError(stale));
  const remote = yield* HttpClientResponse.schemaBodyJson(HostEndpoint)(response).pipe(
    Effect.mapError(stale),
  );
  if (
    remote.port !== owner.port ||
    remote.pid !== owner.pid ||
    remote.stackId !== stack.id ||
    remote.identity.projectRoot !== stack.identity.projectRoot ||
    remote.identity.branchContext !== stack.identity.branchContext ||
    remote.identity.stackName !== stack.identity.stackName
  )
    return yield* stale("The control endpoint belongs to another process");
  return { endpoint: remote, secret: owner.secret } satisfies HostAccess;
});

const registered = (state: StateInterface, stackId: string) =>
  state.read(stackId).pipe(
    Effect.filterOrFail(
      (stack) => stack !== undefined,
      () => error("connect", "Stack is not registered", "unregistered"),
    ),
  );

/** Reads the live owner's endpoint without waiting; dead stacks cost no network round trip. */
export const observeHost = Effect.fn("HostProcess.observeHost")(function* (
  state: StateInterface,
  stack: SavedStack,
): Effect.fn.Return<HostEndpoint | undefined, never, HttpClient.HttpClient> {
  return yield* Effect.gen(function* () {
    if (!(yield* state.leased(stack.id))) return undefined;
    const holder = yield* state.readHolder(stack.id);
    if (holder?.role !== "owner") return undefined;
    return (yield* identityOf(stack, holder)).endpoint;
  }).pipe(Effect.orElseSucceed(() => undefined));
});

export interface ConnectOptions {
  /** Accepts an owner of another release, for the release-stable shutdown endpoint. */
  readonly anyRelease?: boolean;
}

/**
 * Resolves the owner holding the stack's lease, waiting while it publishes its endpoint. Fails
 * with `not-running` when no process holds the lease and `sweeping` while a sweeper holds it.
 */
export const connectHost = Effect.fn("HostProcess.connectHost")(function* (
  state: StateInterface,
  stackId: string,
  options: ConnectOptions = {},
): Effect.fn.Return<
  HostAccess,
  HostProcessError | NamespaceError,
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | Digest.Digest
> {
  const stack = yield* registered(state, stackId);
  // Lease and holder reads repeat every poll and stay untraced; the identity request is traced.
  const lookup = Effect.gen(function* () {
    if (!(yield* state.leased(stackId).pipe(Effect.withTracerEnabled(false))))
      return yield* error("connect", "Stack owner is not running", "not-running");
    const holder = yield* state.readHolder(stackId).pipe(Effect.withTracerEnabled(false));
    if (holder === undefined)
      return yield* error(
        "connect",
        "Stack owner has not published its endpoint",
        "owner-starting",
      );
    if (holder.role === "sweeper")
      return yield* error("connect", "Another owner is sweeping this stack", "sweeping");
    return yield* identityOf(stack, holder);
  });
  const access = yield* withAttemptCount(
    lookup,
    (counted) =>
      counted.pipe(
        Effect.retry({
          schedule: Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "30 seconds" })),
          while: hasReason("owner-starting"),
        }),
      ),
    { traced: true },
  ).pipe(
    Effect.mapError((failure) =>
      hasReason("owner-starting")(failure)
        ? error(
            "connect",
            `Stack owner did not become reachable: ${failure.message} (owner log: ${state.ownerLog(stackId)})`,
            undefined,
            "owner-startup",
          )
        : failure,
    ),
  );
  const release = yield* currentRelease;
  if (options.anyRelease !== true && access.endpoint.release !== release)
    return yield* error(
      "connect",
      `Stack ${stackId} is served by release ${access.endpoint.release}, but this client is release ${release}; stop or destroy the stack (both work across releases) and retry`,
      "release-mismatch",
    );
  return access;
});

/** Requests shutdown through the release-stable endpoint; `Some` carries the owner's refusal. */
export const shutdownHost = Effect.fn("HostProcess.shutdownHost")(function* (
  access: HostAccess,
  destroy: boolean,
): Effect.fn.Return<Option.Option<ShutdownFailure>, HostProcessError, HttpClient.HttpClient> {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client
    .execute(
      HttpClientRequest.post(`http://127.0.0.1:${access.endpoint.port}/shutdown`).pipe(
        HttpClientRequest.bearerToken(access.secret),
        HttpClientRequest.bodyJsonUnsafe({ destroy }),
      ),
    )
    .pipe(
      Effect.mapError((cause) =>
        error(
          "shutdown",
          `Owner response unavailable; the shutdown outcome is uncertain: ${cause.message}`,
        ),
      ),
    );
  if (response.status >= 200 && response.status < 300) return Option.none();
  return Option.some(
    yield* HttpClientResponse.schemaBodyJson(ShutdownFailure)(response).pipe(
      Effect.orElseSucceed(() => ({ message: `Owner rejected shutdown (${response.status})` })),
    ),
  );
});

/**
 * A spawned owner's registration and requested creations carry database, JWT, and root-key
 * secrets, and Functions env values. They travel through a private, owner-only file instead of
 * argv, which a live process list exposes to any local user for the owner's whole lifetime: the
 * launcher writes this payload once under the owner's state directory, and the spawned child reads
 * and deletes it before it does anything else.
 */
export const HostStartupPayload = Schema.Struct({
  register: Schema.optionalKey(SavedStack),
  requestedCreations: Schema.optionalKey(Schema.Array(Schema.toCodecJson(ServiceCreationInput))),
  listenAddress: Schema.optionalKey(ListenAddress),
});
export interface HostStartupPayload extends Schema.Schema.Type<typeof HostStartupPayload> {}

export interface LaunchOptions {
  readonly stateRoot: string;
  readonly cacheRoot: string;
  readonly stackId: string;
  readonly entrypoint?: string;
  /** Extra positional arguments a non-default `entrypoint` reads, ahead of the startup payload path. */
  readonly entrypointArgs?: ReadonlyArray<string>;
  /** Registers this definition once the spawned owner holds the lease. */
  readonly register?: SavedStack;
  /** Endpoint intents a stopped stack's owner re-plans before it starts. */
  readonly requestedCreations?: ReadonlyArray<ServiceCreationInput>;
  /** The address the spawned owner binds for as long as it runs; never saved. */
  readonly listenAddress?: ListenAddress;
  /** Ties a spawned owner to the enclosing scope, whose closure destroys the stack. */
  readonly lifeline?: boolean;
}
const readyLine = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready"), endpoint: HostEndpoint, secret: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("error"),
    message: Schema.String,
    reason: Schema.optionalKey(Schema.Literals(["lease-held", "exists", "runtime-unavailable"])),
    conflict: Schema.optionalKey(Conflict),
    kind: Schema.optionalKey(Schema.String),
  }),
]);

const exited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
const awaitExit = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    if (exited(child)) {
      resume(Effect.void);
      return Effect.void;
    }
    const done = () => resume(Effect.void);
    child.once("exit", done);
    child.once("error", done);
    return Effect.sync(() => {
      child.off("exit", done);
      child.off("error", done);
    });
  });
const signal = (child: ChildProcess, name: NodeJS.Signals) =>
  Effect.sync(() => {
    if (exited(child) || child.pid === undefined) return;
    try {
      if (process.platform === "win32") child.kill(name);
      else process.kill(-child.pid, name);
    } catch {
      child.kill(name);
    }
  });
const terminate = (child: ChildProcess) =>
  signal(child, "SIGTERM").pipe(
    Effect.andThen(awaitExit(child)),
    Effect.timeoutOrElse({
      duration: "2 seconds",
      orElse: () => signal(child, "SIGKILL").pipe(Effect.andThen(awaitExit(child))),
    }),
  );

/** Ends the lifeline and waits for the owner to finish destroying the stack. */
const closeLifeline = (child: ChildProcess) =>
  Effect.sync(() => child.stdin?.end()).pipe(
    Effect.andThen(awaitExit(child)),
    Effect.timeoutOrElse({
      duration: "2 minutes",
      orElse: () => Effect.logWarning(`Stack owner ${child.pid} is still destroying its stack`),
    }),
  );

/** Reads the end of the owner log through the spawner's descriptor, which outlives its unlink. */
const logTail = (descriptor: number) => {
  try {
    const size = fstatSync(descriptor).size;
    const length = Math.min(size, ownerLogTailBytes);
    const bytes = Buffer.alloc(length);
    readSync(descriptor, bytes, 0, length, size - length);
    return ownerLogTailLines(bytes);
  } catch {
    return "";
  }
};

type Spawned =
  | { readonly _tag: "Ready"; readonly access: HostAccess }
  | { readonly _tag: "LeaseHeld" };

const spawnOwner = Effect.fn("HostProcess.spawnOwner")(function* (
  state: StateInterface,
  options: LaunchOptions,
  entrypoint: ReadonlyArray<string>,
  payloadArgs: ReadonlyArray<string>,
): Effect.fn.Return<Spawned, HostProcessError, Scope.Scope | FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const log = state.ownerLog(options.stackId);
  yield* fs
    .makeDirectory(path.dirname(log), { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError((cause) => error("startup", cause)));
  return yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => openSync(log, "a+", 0o600),
      catch: (cause) => error("startup", `Cannot open the owner log ${log}: ${String(cause)}`),
    }),
    (descriptor) =>
      Effect.gen(function* () {
        const failure = (cause: unknown, reason?: HostFailureReason, kind?: StackFailureKind) => {
          const tail = logTail(descriptor);
          return error(
            "startup",
            `Stack owner failed to start: ${error("startup", cause).message} ${ownerLogReference(log, tail)}`,
            reason,
            kind,
          );
        };
        const spawnFailed = yield* Deferred.make<never, HostProcessError>();
        return yield* Effect.acquireUseRelease(
          Effect.try({
            try: () => {
              const started = spawn(
                process.execPath,
                [
                  ...entrypoint,
                  options.stateRoot,
                  options.cacheRoot,
                  options.stackId,
                  ...(options.entrypointArgs ?? []),
                  ...payloadArgs,
                ],
                {
                  cwd: process.cwd(),
                  // The owner proxies API traffic but does little JS work per request, so the top JIT
                  // tier (FTL) adds memory without measurable speed. Lower tiers stay on: disabling
                  // them slows the gateway. A value the user already set wins.
                  env: { BUN_JSC_useFTLJIT: "0", ...process.env },
                  detached: true,
                  windowsHide: true,
                  stdio: [
                    options.lifeline === true ? "pipe" : "ignore",
                    descriptor,
                    descriptor,
                    "pipe",
                  ],
                },
              );
              started.on("error", (cause) => {
                Deferred.doneUnsafe(spawnFailed, Exit.fail(failure(cause)));
              });
              return started;
            },
            catch: failure,
          }),
          (child) =>
            Effect.gen(function* () {
              const readiness = child.stdio[3];
              const line = yield* (
                readiness === null || readiness === undefined || !("read" in readiness)
                  ? Effect.fail(failure("Owner readiness descriptor is unavailable"))
                  : NodeStream.fromReadable({ evaluate: () => readiness, onError: failure }).pipe(
                      Stream.decodeText,
                      Stream.splitLines,
                      Stream.runHead,
                      Effect.flatMap(
                        Option.match({
                          onNone: () =>
                            Effect.fail(failure("Owner exited before reporting readiness")),
                          onSome: Effect.succeed,
                        }),
                      ),
                      Effect.timeoutOrElse({
                        duration: "30 seconds",
                        orElse: () => Effect.fail(failure("Timed out waiting for owner readiness")),
                      }),
                    )
              ).pipe(
                Effect.raceFirst(Deferred.await(spawnFailed)),
                Effect.flatMap((text) =>
                  Schema.decodeEffect(Schema.fromJsonString(readyLine))(text).pipe(
                    Effect.mapError(failure),
                  ),
                ),
                Effect.ensuring(Effect.sync(() => readiness?.destroy())),
              );
              if (line.type === "error") {
                yield* awaitExit(child).pipe(Effect.timeout("5 seconds"), Effect.ignore);
                if (line.reason === "lease-held") {
                  if (options.register === undefined) return { _tag: "LeaseHeld" } as const;
                  // Only a sweeper or a registering owner holds an unregistered stack's lease, briefly.
                  const saved = yield* state
                    .read(options.stackId)
                    .pipe(Effect.mapError((cause) => error("startup", cause)));
                  if (saved === undefined)
                    return yield* error(
                      "startup",
                      "Another process holds the lease of this unregistered stack",
                      "sweeping",
                    );
                }
                return yield* line.reason === "lease-held" || line.reason === "exists"
                  ? error(
                      "startup",
                      "Stack already exists; use open",
                      undefined,
                      line.reason === "exists" ? "already-exists" : "lease-held",
                    )
                  : new HostProcessError({
                      operation: "startup",
                      message: `Stack owner failed to start: ${line.message} (owner log: ${log})`,
                      ...(line.reason === undefined ? {} : { reason: line.reason }),
                      ...(line.conflict === undefined ? {} : { conflict: line.conflict }),
                      ...(isStackFailureKind(line.kind) ? { kind: line.kind } : {}),
                    });
              }
              if (line.endpoint.stackId !== options.stackId)
                return yield* failure(
                  "Owner readiness identity does not match the requested stack",
                );
              child.unref();
              if (options.lifeline === true) {
                const stdin = child.stdin;
                // Ending the lifeline of an owner that already exited reports EPIPE, which changes nothing.
                stdin?.on("error", () => undefined);
                if (
                  stdin !== null &&
                  Predicate.hasProperty(stdin, "unref") &&
                  typeof stdin.unref === "function"
                )
                  stdin.unref();
                yield* Effect.addFinalizer(() => closeLifeline(child));
              }
              return {
                _tag: "Ready",
                access: { endpoint: line.endpoint, secret: line.secret },
              } as const;
            }),
          (child, exit) => (Exit.isSuccess(exit) ? Effect.void : terminate(child)),
        );
      }),
    (descriptor) => Effect.sync(() => closeSync(descriptor)),
  );
});

/** Writes the startup payload to a private file for the spawn and removes it when the spawn settles. */
const withStartupPayload = Effect.fn("HostProcess.withStartupPayload")(function* <A, E, R>(
  state: StateInterface,
  options: LaunchOptions,
  use: (payloadArgs: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const payload: HostStartupPayload = {
    ...(options.register === undefined ? {} : { register: options.register }),
    ...(options.requestedCreations === undefined
      ? {}
      : { requestedCreations: options.requestedCreations }),
    ...(options.listenAddress === undefined ? {} : { listenAddress: options.listenAddress }),
  };
  if (Object.keys(payload).length === 0) return yield* use([]);
  const ownerDir = path.dirname(state.ownerLog(options.stackId));
  // The path is computed before the write so a write that creates the file and then fails still
  // reaches the release.
  return yield* Effect.acquireUseRelease(
    Effect.gen(function* () {
      const name = Array.from(yield* crypto.randomBytes(16), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      return path.join(ownerDir, `startup-${name}.json`);
    }).pipe(Effect.mapError((cause) => error("startup", cause))),
    (payloadFile) =>
      Effect.gen(function* () {
        yield* fs
          .makeDirectory(ownerDir, { recursive: true, mode: 0o700 })
          .pipe(Effect.mapError((cause) => error("startup", cause)));
        const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(HostStartupPayload))(
          payload,
        ).pipe(Effect.mapError((cause) => error("startup", cause)));
        yield* fs
          .writeFileString(payloadFile, encoded, { mode: 0o600 })
          .pipe(Effect.mapError((cause) => error("startup", cause)));
        return yield* use([payloadFile]);
      }),
    (payloadFile) => fs.remove(payloadFile, { force: true }).pipe(Effect.ignore),
  );
});

/** Connects to the stack's live owner, or spawns one and attaches to whichever owner wins the lease. */
export const launchHost = Effect.fn("HostProcess.launchHost")(function* (
  state: StateInterface,
  options: LaunchOptions,
): Effect.fn.Return<
  HostAccess,
  HostProcessError | NamespaceError,
  | Scope.Scope
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | Digest.Digest
> {
  const entrypoint =
    options.entrypoint === undefined
      ? dispatchArgvFor(
          import.meta.url,
          "./internal/host-process.ts",
          HOST_PROCESS_DISPATCH_SENTINEL,
        )
      : [options.entrypoint];
  const attempt = Effect.gen(function* () {
    if (options.register === undefined) {
      const existing = yield* connectHost(state, options.stackId).pipe(
        Effect.asSome,
        Effect.catchIf(hasReason("not-running"), () => Effect.succeedNone),
      );
      if (Option.isSome(existing)) return existing.value;
    } else if (
      (yield* state.leased(options.stackId)) &&
      (yield* state.readHolder(options.stackId))?.role === "sweeper"
    )
      return yield* error("startup", "Another owner is sweeping this stack", "sweeping");
    const spawned = yield* withStartupPayload(state, options, (payloadArgs) =>
      spawnOwner(state, options, entrypoint, payloadArgs),
    );
    return spawned._tag === "Ready" ? spawned.access : yield* connectHost(state, options.stackId);
  });
  // A sweeper holds a dead stack's lease for a bounded time; a displaced spawn waits it out.
  return yield* withAttemptCount(
    attempt,
    (counted) =>
      counted.pipe(
        Effect.retry({
          schedule: Schedule.spaced("100 millis").pipe(
            Schedule.upTo({ duration: Duration.sum(sweepTimeout, Duration.seconds(10)) }),
          ),
          while: hasReason("not-running", "sweeping"),
        }),
      ),
    { traced: true },
  );
});

export type OwnerExitProbeResult =
  | { readonly state: "absent" }
  | { readonly state: "present" }
  | { readonly state: "zombie" }
  | { readonly state: "inconclusive"; readonly code: "EPERM" };
export type OwnerExitProbe = (pid: number) => Effect.Effect<OwnerExitProbeResult, HostProcessError>;

const zombieProcStates = new Set(["Z", "X"]);

/** The state field follows the last `)`, because `comm` may itself contain spaces and parens. */
const procStatState = (stat: string): string | undefined =>
  stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/u)[0];

/** Probes the owner PID with signal 0 and, on Linux, reports a `Z` or `X` owner as a zombie. */
export const ownerExitProbe = (
  fs: FileSystem.FileSystem,
  platform: string = process.platform,
): OwnerExitProbe =>
  Effect.fn("HostProcess.probeOwnerExit")(function* (pid) {
    const signalResult = yield* Effect.try({
      try: () => {
        process.kill(pid, 0);
        return { state: "present" } as const;
      },
      catch: (cause) =>
        new HostProcessError({
          operation: "shutdown-exit",
          message: `Shutdown acknowledged, but probing owner process ${pid} failed: ${String(cause)}`,
          reason: "owner-exit-probe",
          cause,
        }),
    }).pipe(
      Effect.catch((failure): Effect.Effect<OwnerExitProbeResult, HostProcessError> => {
        const code = causeCode(failure.cause);
        if (code === "ESRCH") return Effect.succeed({ state: "absent" } as const);
        if (code === "EPERM") return Effect.succeed({ state: "inconclusive", code } as const);
        return Effect.fail(failure);
      }),
    );
    if (signalResult.state !== "present" || platform !== "linux") return signalResult;
    const state = yield* fs.readFileString(`/proc/${pid}/stat`).pipe(
      Effect.map(procStatState),
      Effect.orElseSucceed(() => undefined),
    );
    return state !== undefined && zombieProcStates.has(state)
      ? ({ state: "zombie" } as const)
      : signalResult;
  });

/**
 * Waits until the captured owner PID is absent from the process table. An owner still a zombie when
 * the wait ends has exited but was never reaped, as under a sandbox PID 1 that does not reap orphans.
 */
export const waitForOwnerExit = Effect.fn("HostProcess.waitForOwnerExit")(function* (
  pid: number,
  probe: OwnerExitProbe,
) {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    return yield* error(
      "shutdown-exit",
      `Owner endpoint returned an invalid PID: ${pid}`,
      "invalid-owner-pid",
    );
  const check = probe(pid).pipe(
    Effect.flatMap((result) => {
      switch (result.state) {
        case "absent":
          return Effect.void;
        case "zombie":
          return Effect.fail(
            error("shutdown-exit", `Owner process ${pid} is not reaped yet`, "owner-exit-zombie"),
          );
        case "present":
          return Effect.fail(
            error(
              "shutdown-exit",
              `Owner shutdown acknowledgement completed, but process ${pid} is still running`,
              "owner-exit-pending",
            ),
          );
        case "inconclusive":
          return Effect.fail(
            error(
              "shutdown-exit",
              `Owner shutdown acknowledgement completed, but process ${pid} is inaccessible (${result.code}); exit is inconclusive`,
              "owner-exit-pending",
            ),
          );
      }
    }),
  );
  return yield* withAttemptCount(check, (counted) =>
    counted.pipe(
      Effect.retry({
        schedule: Schedule.spaced("25 millis").pipe(Schedule.upTo({ duration: "5 seconds" })),
        while: (failure) =>
          failure.reason === "owner-exit-pending" || failure.reason === "owner-exit-zombie",
      }),
    ),
  ).pipe(
    Effect.catchIf(
      (failure) => failure.reason === "owner-exit-zombie",
      () => Effect.void,
    ),
  );
});
