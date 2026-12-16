import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Fiber,
  Match,
  Option,
  Path,
  Predicate,
  Ref,
  Result,
  Scope,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { RpcClientError } from "effect/rpc/RpcClientError";
import {
  connectHost,
  hasReason,
  HostProcessError,
  launchHost,
  observeHost,
  ownerClient,
  ownerExitProbe,
  shutdownHost,
  waitForOwnerExit,
  type HostAccess,
  type HostEndpoint,
} from "./HostProcess.ts";
import {
  planSupabaseComposition,
  type PlannedInstance,
  type PlanOptions,
  type SupabaseCompositionOptions,
} from "./composition/Supabase.ts";
import { deriveStackId, resolveStackIdentity } from "./identity/Identity.ts";
import { failureKind, isStackFailureKind, type StackFailureKind } from "./FailureKind.ts";
import type { ArtifactSelection } from "./Artifacts.ts";
import { collectDataConflicts } from "./internal/data-conflicts.ts";
import { initializedDatabaseIds } from "./internal/database-reuse.ts";
import {
  failureMessage,
  lostOwnerDetail,
  type LostOwnerLease,
  ownerLogTailBytes,
  ownerLogTailLines,
  rpcClientFailureMessage,
} from "./internal/failure-message.ts";
import * as StackNamespace from "./StackNamespace.ts";
import { engineUnreachable, resolveEngineTarget } from "./runtime/Container.ts";
import { leftBehindStackIds, reclaimDeletedStack, reclaimStack } from "./Sweep.ts";
import type { SavedStack, StackCredentials, StackKeysInput } from "./StackNamespace.ts";
import {
  findConflict,
  StackError,
  type Definition,
  type EndpointPortChange,
  type Observation,
} from "./Rpc.ts";
import { sinceMillis, streamStackLogs as streamPersistedLogs } from "./host/LogStore.ts";
import { gatewayLog } from "./host/GatewayLog.ts";
import type { LogPosition, LogRecord, StackLogRecord } from "./host/LogRecord.ts";
import {
  ServiceCreationInput as ServiceCreationInputSchema,
  ServiceRestartInput as ServiceRestartInputSchema,
  type ServiceCreation,
  type ServiceCreationInput as CatalogServiceCreationInput,
} from "./services/Catalog.ts";
import type { SnapshotScope } from "./services/DatabaseSnapshot.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type {
  InitializationCommand,
  PgProveOptions,
  PostgresCommand,
  CommandInvocation,
} from "./Commands.ts";

export { initialization, postgres } from "./Commands.ts";
export { resolveNativePostgresUser } from "./runtime/postgres-user.ts";
export { apiRoute, sharesApiEndpoint } from "./host/Endpoints.ts";
export { apiTlsContext } from "./HttpProxy.ts";
export { gatewayLog };
export { StackError } from "./Rpc.ts";
/** Atomically writes a file so readers only ever see the prior or the complete new content. */
export { NamespaceError, publish } from "./StackNamespace.ts";
/** Holds an exclusive cross-process lock on a file for the enclosing scope, waiting up to a budget. */
export { holdLock } from "./StackNamespace.ts";
/** Holds a cross-process lock shared with other shared holders, excluding `holdExclusiveLock`. */
export { holdSharedLock } from "./StackNamespace.ts";
/** Holds a cross-process lock that excludes every `holdSharedLock` holder. */
export { holdExclusiveLock } from "./StackNamespace.ts";
/** Whether a lock acquisition failure means another holder kept the lock for the whole budget. */
export { isLockBusy } from "./StackNamespace.ts";
export {
  Lock,
  LOCK_SCHEMA_URL,
  LockInvalidError,
  LockIoError,
  LockUnsupportedVersionError,
  lockSelection,
  readLock,
  writeLock,
} from "./Lock.ts";
export type { StackFailureKind } from "./FailureKind.ts";
export type { DataConflict } from "./internal/data-conflicts.ts";
export type { ServiceCreation } from "./services/Catalog.ts";
/** A service creation as `services.create` accepts it, before stack credentials fill its inputs. */
export type ServiceCreationInput = CatalogServiceCreationInput;
export type { CompositionConfig } from "./Orchestrator.ts";
export type {
  CreationChange,
  PlannedInstance,
  PlanOptions,
  SupabaseCompositionOptions,
} from "./composition/Supabase.ts";
export { StackIdSchema as StackId } from "./identity/StackId.ts";
export type { ListenAddress, SavedStack } from "./StackNamespace.ts";
export { defaultListenAddress } from "./StackNamespace.ts";
export type { StackCredentials, StackKeysInput };
export type { EndpointPortChange, Observation } from "./Rpc.ts";
export type { LogPosition, LogRecord, StackLogRecord };
export type {
  Command,
  InitializationCommand,
  PgProveOptions,
  PostgresCommand,
} from "./Commands.ts";

const stateFor = (root: string) =>
  StackNamespace.Service.pipe(Effect.provide(StackNamespace.layer({ root })));

/** Storage locations shared by clients and the detached stack owner. */
export interface StackLocations {
  readonly stateRoot: string;
  readonly cacheRoot: string;
}
/** Registers an isolated stack identity without starting service processes. */
export interface CreateOptions extends StackLocations {
  readonly projectRoot: string;
  readonly name?: string;
  readonly runtime: "native" | "docker" | "podman";
  /**
   * A `session` stack starts its owner at creation and is destroyed when the creating handle's
   * scope closes or its process exits; a `detached` stack (the default) outlives its creator.
   */
  readonly lifetime?: StackNamespace.StackLifetime;
  /**
   * Starts the owner at creation and lets it register the stack under its lease, so a failed or
   * interrupted launch leaves no registration behind. Session stacks always do this.
   */
  readonly startOwner?: boolean;
  /**
   * The address the owner this call launches binds its listeners to: `127.0.0.1` (the native
   * default) or every interface with `0.0.0.0`. It lives as long as that owner and is never
   * saved: once the owner stops, a later launch without an address binds the runtime default.
   * Without a launched owner (a detached stack created without `startOwner`) it has no effect.
   * Container engines always bind every interface, so `127.0.0.1` for them fails; `0.0.0.0`
   * changes nothing.
   */
  readonly listenAddress?: StackNamespace.ListenAddress;
}
/** Opens a previously registered stack. */
export type OpenOptions = StackLocations & {
  readonly id: string;
  /**
   * Endpoint intents a spawned owner re-plans against the saved state before it binds the saved
   * endpoints, applying a changed endpoint's port instead of keeping the saved one. Only a freshly
   * spawned owner acts on this; an already-running owner is unaffected.
   */
  readonly requestedCreations?: ReadonlyArray<CatalogServiceCreationInput>;
} & (
    | { readonly startOwner?: false; readonly listenAddress?: never }
    | {
        readonly startOwner: true;
        /**
         * Requires `startOwner`. An owner this open launches binds it for as long as it runs and
         * never saves it, so a later launch without an address binds the runtime default (as a
         * restart does). Attaching to a running owner that listens on a different address fails:
         * stop the stack first. See {@link CreateOptions.listenAddress}.
         */
        readonly listenAddress?: StackNamespace.ListenAddress;
      }
  );

/** A container engine's owner always binds every interface, which a loopback-only request cannot get. */
const loopbackOnEngine = (
  runtime: SavedStack["runtime"],
  requested: StackNamespace.ListenAddress | undefined,
) => runtime !== "native" && requested === "127.0.0.1";

const engineListenAddressMessage =
  "Listening on 127.0.0.1 only is not supported for Docker or Podman stacks, which always listen on every interface";

/**
 * The address the stack's live owner binds, from the holder it published; undefined when no owner
 * holds the lease. An owner from an earlier release published none and bound its runtime default.
 */
const liveListenAddress = (
  state: StackNamespace.Interface,
  stack: Pick<SavedStack, "id" | "runtime">,
) =>
  Effect.gen(function* () {
    if (!(yield* state.leased(stack.id))) return undefined;
    const holder = yield* state.readHolder(stack.id);
    return holder?.role === "owner"
      ? (holder.listenAddress ?? StackNamespace.defaultListenAddress(stack.runtime))
      : undefined;
  });

/** No owner serves the stack: nothing holds its lease, or a sweeper is cleaning it up. */
const ownerAbsent = hasReason("not-running", "sweeping");
/** The stack is no longer registered: it was destroyed or swept. */
const stackGone = hasReason("unregistered");

/** Drops an outcome kind this release does not know, so it never re-emits one. */
const knownOutcomeKind = <O extends { readonly kind?: string }>({ kind, ...outcome }: O) =>
  isStackFailureKind(kind) ? { ...outcome, kind } : outcome;

/** An explicit `kind` wins; otherwise the cause's typed chain is classified. */
const failure = (
  operation: string,
  cause: unknown,
  kind?: StackFailureKind,
  ownerDetail?: string,
): StackError => {
  if (Schema.is(StackError)(cause)) return cause;
  const conflict = findConflict(cause);
  const classified = kind ?? failureKind(cause);
  return new StackError({
    operation,
    message: Schema.is(RpcClientError)(cause)
      ? `Owner response unavailable; the request outcome is uncertain: ${rpcClientFailureMessage(cause)}${ownerDetail === undefined ? "" : `; ${ownerDetail}`}`
      : failureMessage(cause),
    ...(ownerAbsent(cause) || stackGone(cause)
      ? { reason: "owner-unavailable" as const }
      : hasReason("release-mismatch")(cause)
        ? { reason: "release-mismatch" as const }
        : hasReason("runtime-unavailable")(cause)
          ? { reason: "runtime-unavailable" as const }
          : {}),
    ...(conflict === undefined ? {} : { conflict }),
    ...(classified === undefined ? {} : { kind: classified }),
  });
};

type Kind = ServiceCreation["service"];
type ServiceCreationRestartInput<K extends Kind> = Omit<
  Extract<ServiceCreationInput, { service: K }>,
  "service" | "pin"
>;
/** An individually identified service controlled through the owner. */
export interface ServiceInstance<K extends Kind = Kind> {
  readonly id: string;
  readonly service: K;
  readonly start: Effect.Effect<void, StackError>;
  readonly ready: Effect.Effect<void, StackError>;
  readonly stop: Effect.Effect<void, StackError>;
  readonly restart: (input?: ServiceCreationRestartInput<K>) => Effect.Effect<void, StackError>;
  readonly destroy: Effect.Effect<void, StackError>;
  /** Ensures the service artifact or image is available without starting the service. */
  readonly prepare: Effect.Effect<void, StackError>;
  readonly status: Effect.Effect<Observation, StackError>;
  readonly followStatus: Stream.Stream<Observation, StackError>;
  /** Streams the instance's persisted records through its live owner, which it never launches. */
  readonly readLogs: (options?: ReadLogsOptions) => Stream.Stream<LogRecord, StackError>;
  readonly credentials: (options?: {
    readonly from?: "host" | "runtime";
  }) => Effect.Effect<Readonly<Record<string, string>>, StackError>;
}
/** Selects the records {@link ServiceInstance.readLogs} streams. */
export interface ReadLogsOptions {
  /** Starts at this record instead of the oldest retained one; the read fails with `tail`. */
  readonly from?: LogPosition;
  /** An ISO-8601 timestamp; older records are skipped. */
  readonly since?: string;
  /** Starts with only this many of the latest records; the read fails with `from`. */
  readonly tail?: number;
  /** Keeps streaming new records until interrupted; `false` by default. */
  readonly follow?: boolean;
}
/** Snapshot placement; `cache` is the default. */
export interface DatabaseSnapshotOptions {
  /**
   * `cache` shares bounded retention with every stack under the cache root and outlives the
   * instance; `derived` does the same in a separate store, so its entries never evict `cache`
   * entries; `instance` is never evicted and is removed when the database instance is destroyed.
   */
  readonly scope?: SnapshotScope;
}
/** Save placement; `replaces` names a key whose entry is removed once this one is published. */
export interface DatabaseSaveSnapshotOptions extends DatabaseSnapshotOptions {
  readonly replaces?: string;
}
/** A database instance with stopped-data snapshot operations. */
export interface DatabaseInstance extends ServiceInstance<"database"> {
  readonly saveSnapshot: (
    key: string,
    options?: DatabaseSaveSnapshotOptions,
  ) => Effect.Effect<void, StackError>;
  readonly restoreSnapshot: (
    key: string,
    options?: DatabaseSnapshotOptions,
  ) => Effect.Effect<boolean, StackError>;
  /** Removes database-owned data while preserving the instance registration. */
  readonly resetData: Effect.Effect<void, StackError>;
}
/** Maps creation discriminators to their supported instance operations. */
export type ServiceInstances = {
  [K in Kind]: K extends "database" ? DatabaseInstance : ServiceInstance<K>;
};
type AnyInstance = ServiceInstances[Kind];
/** Options for streaming PostgreSQL command input and output. */
export interface PostgresCommandOptions<E, R> {
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly pgProve?: PgProveOptions;
  readonly stdin?: Stream.Stream<Uint8Array, E, R>;
  readonly stdout: (bytes: Uint8Array) => Effect.Effect<void, E, R>;
  readonly stderr: (bytes: Uint8Array) => Effect.Effect<void, E, R>;
}
/** Output handlers for a finite service initialization command. */
export interface InitializationCommandOptions<E, R> {
  readonly stdout?: (bytes: Uint8Array) => Effect.Effect<void, E, R>;
  readonly stderr?: (bytes: Uint8Array) => Effect.Effect<void, E, R>;
}
interface InternalCommandOptions<E, R> {
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly pgProve?: PgProveOptions;
  readonly stdin?: Stream.Stream<Uint8Array, E, R>;
  readonly stdout?: (bytes: Uint8Array) => Effect.Effect<void, E, R>;
  readonly stderr?: (bytes: Uint8Array) => Effect.Effect<void, E, R>;
}
/** Runs a finite PostgreSQL or service initialization command. */
export interface CommandRunner {
  <E, R>(
    command: PostgresCommand,
    options: PostgresCommandOptions<E, R>,
  ): Effect.Effect<{ readonly jobId: string; readonly exitCode: number }, E | StackError, R>;
  <E = never, R = never>(
    command: InitializationCommand,
    options?: InitializationCommandOptions<E, R>,
  ): Effect.Effect<{ readonly jobId: string; readonly exitCode: number }, E | StackError, R>;
}
/** A client handle; only the creating handle of a session stack owns its services. */
export interface Stack {
  readonly id: string;
  readonly services: {
    readonly create: <Input extends ServiceCreationInput>(
      creation: Input,
    ) => Effect.Effect<ServiceInstances[Input["service"]], StackError>;
    readonly get: (id: string) => Effect.Effect<AnyInstance, StackError>;
    readonly list: Effect.Effect<ReadonlyArray<AnyInstance>, StackError>;
  };
  readonly credentials: {
    readonly get: Effect.Effect<StackCredentials | undefined, StackError>;
  };
  /**
   * The address the running owner's listeners bind, `0.0.0.0` once a native stack listens on every
   * interface. It belongs to the owner and is never saved: with no owner running it is the
   * address a launch without one would bind, the runtime default.
   */
  readonly listenAddress: {
    readonly get: Effect.Effect<StackNamespace.ListenAddress, StackError>;
  };
  /** The certificate the API port serves HTTPS with since the last start, for host clients. */
  readonly apiTls: {
    readonly get: Effect.Effect<{ readonly cert: string } | undefined, StackError>;
  };
  readonly composition: {
    readonly supabase: (
      services: ReadonlyArray<ServiceCreationInput>,
      options?: SupabaseCompositionOptions,
    ) => Effect.Effect<ReadonlyArray<AnyInstance>, StackError>;
    /**
     * Compares the requested creations with every saved instance of the same kinds, ignoring
     * inputs the composition supplies, without changing state or contacting the owner. A
     * `complete` request (the caller's whole desired composition) never falls back to a saved
     * sibling's port for a shared endpoint kind the request leaves out; a `partial` request
     * (comparing only the kinds it names) does. A database line or major change is `incompatible`
     * only while its data is initialized.
     */
    readonly plan: (
      services: ReadonlyArray<ServiceCreationInput>,
      options?: PlanOptions,
    ) => Effect.Effect<ReadonlyArray<PlannedInstance>, StackError>;
    readonly configure: (config: Orchestrator.CompositionConfig) => Effect.Effect<void, StackError>;
    readonly describe: Effect.Effect<Orchestrator.CompositionConfig, StackError>;
    readonly start: Effect.Effect<ReadonlyArray<Observation>, StackError>;
    readonly stop: Effect.Effect<ReadonlyArray<Observation>, StackError>;
    readonly restart: Effect.Effect<ReadonlyArray<Observation>, StackError>;
  };
  /** The shared API listener's access log, read through the live owner like an instance's. */
  readonly gateway: {
    readonly readLogs: (options?: ReadLogsOptions) => Stream.Stream<LogRecord, StackError>;
  };
  /**
   * The endpoint port changes the owner this handle reaches applied at its own last startup,
   * re-planned from `OpenOptions.requestedCreations`. An owner that was already running reports
   * whatever its own last startup applied (possibly none).
   */
  readonly startupEndpointChanges: Effect.Effect<ReadonlyArray<EndpointPortChange>, StackError>;
  readonly stop: Effect.Effect<void, StackError>;
  /**
   * Removes the stack. When its container engine is unreachable, fails with reason
   * `runtime-unavailable` and leaves the registration, data and claimed resources in place;
   * calling it again once the engine is reachable finishes the cleanup.
   */
  readonly destroy: Effect.Effect<void, StackError>;
  readonly commands: {
    readonly run: CommandRunner;
  };
}

type Client = Effect.Success<ReturnType<typeof ownerClient>>;

const causeCode = (cause: unknown): string | undefined => {
  if (typeof cause !== "object" || cause === null) return undefined;
  if ("code" in cause && typeof cause.code === "string") return cause.code;
  if ("cause" in cause) return causeCode(cause.cause);
  if ("reason" in cause) return causeCode(cause.reason);
  return undefined;
};
/**
 * A refused connection, or a listener that rejects the owner secret, proves the request never
 * reached this stack's owner: the owner is gone or another process holds its port. Resending
 * after re-resolving the owner is safe. Other transport failures leave the connection in place.
 */
const ownerGone = (cause: unknown) =>
  Schema.is(RpcClientError)(cause) &&
  (["ECONNREFUSED", "ConnectionRefused"].includes(causeCode(cause) ?? "") ||
    (cause.reason._tag === "HttpError" &&
      Predicate.hasProperty(cause.reason.cause, "response") &&
      Predicate.hasProperty(cause.reason.cause.response, "status") &&
      cause.reason.cause.response.status === 401));

/**
 * A connection lost before the response headers (`TransportError`) or during the body read
 * (`DecodeError`); the HTTP RPC protocol reports frame-parse failures as `RpcClientDefect`.
 */
const lostMidCall = (cause: unknown) =>
  Schema.is(RpcClientError)(cause) &&
  !ownerGone(cause) &&
  cause.reason._tag === "HttpError" &&
  Predicate.hasProperty(cause.reason, "kind") &&
  (cause.reason.kind === "TransportError" || cause.reason.kind === "DecodeError");

interface Connection {
  readonly access: HostAccess;
  readonly rpc: Client;
  readonly scope: Scope.Closeable;
  /** Calls and streams currently using this client. */
  active: number;
  /** Replaced by a newer connection; closes once its last user finishes. */
  retired: boolean;
}
/** Reads the owner log tail as the spawner reports it on startup failure; empty when unreadable. */
const ownerLogTail = Effect.fn("Stack.ownerLogTail")(function* (log: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const size = Number((yield* fs.stat(log)).size);
      const offset = Math.max(0, size - ownerLogTailBytes);
      const file = yield* fs.open(log, { flag: "r" });
      yield* file.seek(BigInt(offset), "start");
      const bytes = Option.getOrElse(yield* file.readAlloc(size - offset), () => new Uint8Array(0));
      return ownerLogTailLines(bytes);
    }),
  ).pipe(Effect.orElseSucceed(() => ""));
});

const sameLease = (before: LostOwnerLease, after: LostOwnerLease) =>
  before._tag === "Replaced"
    ? after._tag === "Replaced" &&
      after.role === before.role &&
      after.holderPid === before.holderPid
    : after._tag === before._tag;

/** `launch` starts an owner when none is live; `attach` requires a live one. */
type Reach = "launch" | "attach";

const makeHandle = Effect.fn("Stack.makeHandle")(function* (
  state: StackNamespace.Interface,
  saved: SavedStack,
  locations: StackLocations,
  seed: { readonly access?: HostAccess; readonly creator?: boolean } = {},
) {
  // Calls and streams release what they borrow in their own scope, not in the handle's.
  const services = Context.omit(Scope.Scope)(
    yield* Effect.context<
      | HttpClient.HttpClient
      | FileSystem.FileSystem
      | Path.Path
      | SecureRandom.SecureRandom
      | Digest.Digest
      | ChildProcessSpawner.ChildProcessSpawner
      | Scope.Scope
    >(),
  );
  const crypto = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const handleScope = yield* Scope.Scope;
  const session = saved.lifetime === "session";
  const launchOptions = { ...locations, stackId: saved.id, lifeline: session };
  const cached = yield* Ref.make<Connection | undefined>(undefined);
  const gate = yield* Semaphore.make(1);
  const connectTo = (access: HostAccess) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(handleScope, "sequential");
      const rpc = yield* ownerClient(access).pipe(Scope.provide(scope));
      const connection: Connection = { access, rpc, scope, active: 0, retired: false };
      return connection;
    });
  const resolve = (reach: Reach) =>
    // A session stack's owner is spawned only by its creator, which holds the lifeline.
    reach === "launch" && (!session || seed.creator === true)
      ? launchHost(state, launchOptions)
      : connectHost(state, saved.id).pipe(
          Effect.mapError((cause) =>
            session && ownerAbsent(cause) && reach === "launch"
              ? new HostProcessError({
                  operation: "connect",
                  message: `Session stack ${saved.id} has no live owner; it ends when its creator exits`,
                  reason: "not-running",
                })
              : cause,
          ),
        );
  const closeIfIdle = (connection: Connection) =>
    Effect.suspend(() =>
      connection.retired && connection.active === 0
        ? Scope.close(connection.scope, Exit.void)
        : Effect.void,
    );
  /** Stops lending a connection; calls and streams already using it run to completion. */
  const retire = (current: Connection) =>
    Ref.set(cached, undefined).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          current.retired = true;
          return closeIfIdle(current);
        }),
      ),
    );
  /** Whether the lease is held by the owner this connection reached, not a successor or sweeper. */
  const stillOwned = ({ access }: Connection) =>
    Effect.gen(function* () {
      if (!(yield* state.leased(saved.id))) return false;
      const holder = yield* state.readHolder(saved.id);
      return (
        holder?.role === "owner" &&
        holder.pid === access.endpoint.pid &&
        holder.port === access.endpoint.port &&
        holder.secret === access.secret
      );
    });
  const connection = (reach: Reach) =>
    Effect.gen(function* () {
      const existing = yield* Ref.get(cached);
      if (existing !== undefined) {
        // Another process can bind a departed owner's port, so reuse needs that owner's lease.
        if (yield* stillOwned(existing)) return existing;
        yield* retire(existing);
      }
      // A spawned session owner's lifeline belongs to the handle, not to this call.
      const access = yield* resolve(reach).pipe(Effect.provideService(Scope.Scope, handleScope));
      return yield* connectTo(access).pipe(
        Effect.tap((connected) => Ref.set(cached, connected)),
        Effect.uninterruptible,
      );
    });
  /**
   * Uses the cached connection for the enclosing scope, resolving the owner when there is none.
   * Waiting for the gate or the owner stays interruptible.
   */
  const borrow = (reach: Reach) =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      return yield* gate.withPermits(1)(
        connection(reach).pipe(
          Effect.tap((current) =>
            Effect.sync(() => {
              current.active++;
            }).pipe(
              Effect.andThen(
                Scope.addFinalizer(
                  scope,
                  Effect.suspend(() => {
                    current.active--;
                    return closeIfIdle(current);
                  }),
                ),
              ),
              Effect.uninterruptible,
            ),
          ),
        ),
      );
    });
  /** Drops the cached connection; calls and streams already using it run to completion. */
  const invalidate = (connection?: Connection) =>
    gate.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(cached);
        if (current === undefined || (connection !== undefined && current !== connection)) return;
        yield* retire(current);
      }),
    );
  const dropIfGone = (connection: Connection) => (cause: unknown) =>
    ownerGone(cause) ? invalidate(connection) : Effect.void;
  if (seed.access !== undefined) yield* Ref.set(cached, yield* connectTo(seed.access));
  const leaseOf = (access: HostAccess) =>
    Effect.gen(function* () {
      if (!(yield* state.leased(saved.id))) return { _tag: "Released" } as const;
      const holder = yield* state.readHolder(saved.id);
      if (holder === undefined) return { _tag: "Unpublished" } as const;
      return holder.role === "owner" &&
        holder.pid === access.endpoint.pid &&
        holder.port === access.endpoint.port &&
        holder.secret === access.secret
        ? ({ _tag: "Held" } as const)
        : ({ _tag: "Replaced", role: holder.role, holderPid: holder.pid } as const);
    }).pipe(
      Effect.catch((cause) =>
        Effect.succeed({ _tag: "Unknown", reason: failureMessage(cause) } as const),
      ),
    );
  const observeLostOwner = Effect.fn("Stack.observeLostOwner")(function* (access: HostAccess) {
    const pid = access.endpoint.pid;
    const lease: LostOwnerLease = yield* leaseOf(access);
    const log = state.ownerLog(saved.id);
    // A starting owner retracts the previous holder record and then truncates the log, all while
    // holding the lease, so an unchanged lease around the read ties the tail to this owner.
    const tail =
      lease._tag === "Unknown" ||
      lease._tag === "Unpublished" ||
      (lease._tag === "Replaced" && lease.role === "owner")
        ? ""
        : yield* ownerLogTail(log).pipe(Effect.provideService(FileSystem.FileSystem, fs));
    const logTail = tail.length > 0 && sameLease(lease, yield* leaseOf(access)) ? tail : "";
    yield* Effect.annotateCurrentSpan({ "stack.owner.pid": pid, "stack.owner.lease": lease._tag });
    return lostOwnerDetail({ pid, lease, log, logTail });
  });
  const invoke = <A, E, R>(
    run: (rpc: Client) => Effect.Effect<A, E, R>,
    reach: Reach,
    reached?: Ref.Ref<HostAccess | undefined>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const current = yield* borrow(reach);
        if (reached !== undefined) yield* Ref.set(reached, current.access);
        return yield* run(current.rpc).pipe(Effect.tapError(dropIfGone(current)));
      }),
    ).pipe(Effect.retry({ times: 1, while: ownerGone }), Effect.provideContext(services));
  const ownerFailure = (operation: string, cause: unknown, access: HostAccess | undefined) =>
    Effect.gen(function* () {
      const detail =
        lostMidCall(cause) && access !== undefined ? yield* observeLostOwner(access) : undefined;
      return yield* failure(operation, cause, undefined, detail);
    });
  const call = <A, E, R>(
    operation: string,
    run: (rpc: Client) => Effect.Effect<A, E, R>,
    reach: Reach = "launch",
  ) =>
    Effect.gen(function* () {
      const reached = yield* Ref.make<HostAccess | undefined>(undefined);
      return yield* invoke(run, reach, reached).pipe(
        Effect.catch((cause) =>
          Ref.get(reached).pipe(Effect.flatMap((access) => ownerFailure(operation, cause, access))),
        ),
      );
    });
  /** Without a live owner, or with a destroyed stack, nothing runs, so the request is already satisfied. */
  const whileRunning = <A, E, R>(
    operation: string,
    run: (rpc: Client) => Effect.Effect<A, E, R>,
    idle: A,
  ) =>
    invoke(run, "attach").pipe(
      Effect.catchIf(
        (cause) => ownerAbsent(cause) || stackGone(cause),
        () => Effect.succeed(idle),
      ),
      Effect.mapError((cause) => failure(operation, cause)),
    );
  const stream = <A, E>(operation: string, run: (rpc: Client) => Stream.Stream<A, E>) =>
    Stream.unwrap(
      borrow("attach").pipe(
        Effect.map((current) => run(current.rpc).pipe(Stream.tapError(dropIfGone(current)))),
        Effect.provideContext(services),
      ),
    ).pipe(Stream.mapError((cause) => failure(operation, cause)));
  /** Stop with no owner: the leftovers of a failed or killed owner are reclaimed under the lease. */
  const reclaimWithoutOwner = reclaimStack({
    state,
    stateRoot: locations.stateRoot,
    cacheRoot: locations.cacheRoot,
    id: saved.id,
  }).pipe(
    Effect.flatMap((reclaimed) =>
      reclaimed
        ? Effect.void
        : Effect.fail(
            new StackError({
              operation: "shutdown",
              message: "Another process holds the stack lease; run stop again",
            }),
          ),
    ),
  );
  const shutdown = Effect.fn("Stack.shutdown")(function* (destroy: boolean) {
    const operation = destroy ? "destroy" : "shutdown";
    yield* invalidate();
    // Shutdown uses the release-stable endpoint, so it reaches owners of any release.
    const { endpoint, refusal } = yield* Effect.scoped(
      Effect.gen(function* () {
        const idle = { endpoint: undefined, refusal: Exit.void };
        const live = yield* connectHost(state, saved.id, { anyRelease: true }).pipe(
          Effect.asSome,
          Effect.catchIf(ownerAbsent, () =>
            Effect.gen(function* () {
              if (destroy) return Option.some(yield* launchHost(state, launchOptions));
              yield* reclaimWithoutOwner;
              return Option.none<HostAccess>();
            }),
          ),
          Effect.catchIf(stackGone, () => Effect.succeed(Option.none<HostAccess>())),
        );
        if (Option.isNone(live)) return idle;
        const access = live.value;
        const endpoint = access.endpoint;
        const refusal = yield* shutdownHost(access, destroy).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (rejected) =>
                Effect.fail(
                  new StackError({
                    operation: "shutdown",
                    message: rejected.message,
                    ...(rejected.outcomes === undefined
                      ? {}
                      : { outcomes: rejected.outcomes.map(knownOutcomeKind) }),
                    ...(isStackFailureKind(rejected.kind) ? { kind: rejected.kind } : {}),
                  }),
                ),
            }),
          ),
          Effect.exit,
        );
        return { endpoint, refusal };
      }),
    ).pipe(
      Effect.provideContext(services),
      Effect.mapError((cause) => failure(operation, cause)),
    );
    if (endpoint === undefined) return;
    if (Exit.isFailure(refusal))
      return yield* Option.match(Cause.findErrorOption(refusal.cause), {
        onNone: () => failure(operation, Cause.pretty(refusal.cause)),
        onSome: (cause) => failure(operation, cause),
      });
    yield* waitForOwnerExit(endpoint.pid, ownerExitProbe(fs)).pipe(
      Effect.mapError((cause) => failure("shutdown-exit", cause)),
    );
  });

  const snapshotScope = (options: DatabaseSnapshotOptions | undefined) =>
    options?.scope === undefined ? {} : { scope: options.scope };
  const readLogs =
    (id: string) =>
    (options?: ReadLogsOptions): Stream.Stream<LogRecord, StackError> =>
      stream("readLogs", (rpc) =>
        rpc.readLogs({
          id,
          follow: options?.follow ?? false,
          ...(options?.from === undefined ? {} : { from: options.from }),
          ...(options?.since === undefined ? {} : { since: options.since }),
          ...(options?.tail === undefined ? {} : { tail: options.tail }),
        }),
      );
  const common = <K extends Kind>(id: string, service: K): ServiceInstance<K> => ({
    id,
    service,
    start: call("start", (rpc) => rpc.startService({ id })),
    ready: call("ready", (rpc) => rpc.readyService({ id }), "attach"),
    stop: whileRunning("stop", (rpc) => rpc.stopService({ id }), undefined),
    restart: (input) =>
      input === undefined
        ? call("restart", (rpc) => rpc.restartService({ id }))
        : Schema.decodeUnknownEffect(ServiceRestartInputSchema)({ service, ...input }).pipe(
            Effect.mapError((cause) => failure("restart", cause)),
            Effect.flatMap((creation) =>
              call("restart", (rpc) => rpc.restartService({ id, config: creation })),
            ),
          ),
    destroy: call("destroy", (rpc) => rpc.destroyService({ id })),
    prepare: call("prepare", (rpc) => rpc.prepareService({ id })),
    status: call("status", (rpc) => rpc.status({ id }), "attach"),
    followStatus: stream("followStatus", (rpc) => rpc.followStatus({ id })),
    readLogs: readLogs(id),
    credentials: (options) =>
      call("credentials", (rpc) => rpc.credentials({ id, from: options?.from ?? "host" })),
  });
  function instance<Input extends ServiceCreation>(definition: {
    id: string;
    creation: Input;
  }): ServiceInstances[Input["service"]];
  function instance(definition: Definition): AnyInstance {
    const { id, creation } = definition;
    switch (creation.service) {
      case "database":
        return {
          ...common(id, "database"),
          saveSnapshot: (key, options) =>
            call("saveSnapshot", (rpc) =>
              rpc.saveSnapshot({
                id,
                key,
                ...snapshotScope(options),
                ...(options?.replaces === undefined ? {} : { replaces: options.replaces }),
              }),
            ),
          restoreSnapshot: (key, options) =>
            call("restoreSnapshot", (rpc) =>
              rpc.restoreSnapshot({ id, key, ...snapshotScope(options) }),
            ),
          resetData: call("resetData", (rpc) => rpc.resetData({ id })),
        };
      case "rest":
        return common(id, "rest");
      case "auth":
        return common(id, "auth");
      case "realtime":
        return common(id, "realtime");
      case "storage":
        return common(id, "storage");
      case "imgproxy":
        return common(id, "imgproxy");
      case "functions":
        return common(id, "functions");
      case "studio":
        return common(id, "studio");
      case "pgmeta":
        return common(id, "pgmeta");
      case "mail":
        return common(id, "mail");
      case "analytics":
        return common(id, "analytics");
      case "pooler":
        return common(id, "pooler");
    }
  }
  function create<Input extends ServiceCreationInput>(
    creation: Input,
  ): Effect.Effect<ServiceInstances[Input["service"]], StackError>;
  function create(creation: ServiceCreationInput): Effect.Effect<AnyInstance, StackError> {
    return call("createService", (rpc) => rpc.createService(creation)).pipe(Effect.map(instance));
  }
  const runInvocation = Effect.fn("Stack.runCommand")(function* <E, R>(
    command: CommandInvocation,
    stdin: Stream.Stream<Uint8Array, E, R> | undefined,
    stdout: (bytes: Uint8Array) => Effect.Effect<void, E, R>,
    stderr: (bytes: Uint8Array) => Effect.Effect<void, E, R>,
  ) {
    // A request that never reached this stack's owner is resent once, as `invoke` does.
    let resend = false;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        resend = false;
        let started = false;
        const current = yield* borrow("launch").pipe(
          Effect.provideContext(services),
          Effect.mapError((cause) => failure("command", cause)),
        );
        const { rpc } = current;
        const attachmentId = yield* crypto.uuidV4();
        const scope = yield* Scope.Scope;
        const inputFailure = yield* Deferred.make<never, E | StackError>();
        const result = yield* Ref.make<{ jobId: string; exitCode: number } | undefined>(undefined);
        const sender = yield* Ref.make<Fiber.Fiber<void, E | StackError> | undefined>(undefined);
        const encodedCommand =
          command.type === "postgres" && command.pgProve !== undefined
            ? {
                ...command,
                pgProve: {
                  ...command.pgProve,
                  mounts: command.pgProve.mounts.map(({ source, target }) => ({ source, target })),
                },
              }
            : command;
        yield* rpc.runCommand({ attachmentId, command: encodedCommand }).pipe(
          Stream.tapError((cause) =>
            ownerGone(cause) && !started
              ? invalidate(current).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      resend = true;
                    }),
                  ),
                )
              : Effect.void,
          ),
          Stream.tap(() =>
            Effect.sync(() => {
              started = true;
            }),
          ),
          Stream.catch((cause) =>
            Stream.fromEffect(ownerFailure("command", cause, current.access)),
          ),
          Stream.runForEach((event): Effect.Effect<void, E | StackError, R> =>
            Match.valueTags(event, {
              Attached: () =>
                stdin === undefined
                  ? Effect.void
                  : stdin.pipe(
                      Stream.runForEach((bytes) =>
                        Effect.forEach(
                          Array.from({ length: Math.ceil(bytes.length / 65536) }, (_, index) =>
                            bytes.subarray(index * 65536, (index + 1) * 65536),
                          ),
                          (chunk) =>
                            rpc
                              .commandInput({ attachmentId, bytes: chunk })
                              .pipe(Effect.mapError((cause) => failure("stdin", cause))),
                          { discard: true },
                        ),
                      ),
                      Effect.andThen(
                        rpc
                          .commandInput({ attachmentId, bytes: null })
                          .pipe(Effect.mapError((cause) => failure("stdin", cause))),
                      ),
                      Effect.catchIf(
                        (cause) =>
                          Schema.is(StackError)(cause) &&
                          cause.operation === "command-input-closed",
                        () => Effect.void,
                      ),
                      Effect.tapCause((cause) => Deferred.failCause(inputFailure, cause)),
                      Effect.forkIn(scope),
                      Effect.flatMap((fiber) => Ref.set(sender, fiber)),
                    ),
              Stdout: (output) => stdout(output.bytes),
              Stderr: (output) => stderr(output.bytes),
              Completed: (completed) =>
                Ref.set(result, { jobId: completed.jobId, exitCode: completed.exitCode }),
            }),
          ),
          Effect.raceFirst(Deferred.await(inputFailure)),
        );
        const input = yield* Ref.get(sender);
        if (input !== undefined) yield* Fiber.interrupt(input);
        const completed = yield* Ref.get(result);
        if (completed === undefined)
          return yield* failure("command", "Command attachment ended without an exit result");
        return completed;
      }),
    ).pipe(Effect.retry({ times: 1, while: () => resend }));
  });
  function run<E, R>(
    command: PostgresCommand,
    options: PostgresCommandOptions<E, R>,
  ): Effect.Effect<{ readonly jobId: string; readonly exitCode: number }, E | StackError, R>;
  function run<E = never, R = never>(
    command: InitializationCommand,
    options?: InitializationCommandOptions<E, R>,
  ): Effect.Effect<{ readonly jobId: string; readonly exitCode: number }, E | StackError, R>;
  function run<E, R>(
    command: PostgresCommand | InitializationCommand,
    options?: InternalCommandOptions<E, R>,
  ) {
    if ("type" in command)
      return runInvocation(
        command,
        undefined,
        options?.stdout ?? (() => Effect.void),
        options?.stderr ?? (() => Effect.void),
      );
    return runInvocation(
      {
        type: "postgres",
        command,
        args: options?.args ?? [],
        env: options?.env ?? {},
        ...(options?.pgProve === undefined ? {} : { pgProve: options.pgProve }),
        stdin: options?.stdin !== undefined,
      },
      options?.stdin,
      options?.stdout ?? (() => Effect.void),
      options?.stderr ?? (() => Effect.void),
    );
  }
  const savedDefinition = Effect.gen(function* () {
    const current = yield* state.read(saved.id);
    if (current === undefined) return yield* failure("definition", "Stack does not exist", "state");
    return current;
  }).pipe(Effect.mapError((cause) => failure("definition", cause)));
  const definitions = savedDefinition.pipe(Effect.map((current) => current.instances));
  return {
    id: saved.id,
    services: {
      create,
      get: (id: string) =>
        definitions.pipe(
          Effect.flatMap((entries) => {
            const definition = entries.find((entry) => entry.id === id);
            return definition === undefined
              ? Effect.fail(failure("service", `Unknown service ${id}`))
              : Effect.succeed(instance(definition));
          }),
        ),
      list: definitions.pipe(Effect.map((entries) => entries.map(instance))),
    },
    credentials: {
      get: state.read(saved.id).pipe(
        Effect.map((current) => current?.credentials),
        Effect.mapError((cause) => failure("credentials", cause)),
      ),
    },
    listenAddress: {
      get: liveListenAddress(state, saved).pipe(
        Effect.map((live) => live ?? StackNamespace.defaultListenAddress(saved.runtime)),
        Effect.mapError((cause) => failure("listenAddress", cause)),
      ),
    },
    apiTls: {
      get: state.read(saved.id).pipe(
        Effect.map((current) =>
          current?.apiTls === undefined ? undefined : { cert: current.apiTls.cert },
        ),
        Effect.mapError((cause) => failure("apiTls", cause)),
      ),
    },
    composition: {
      supabase: (
        services: ReadonlyArray<ServiceCreationInput>,
        options?: SupabaseCompositionOptions,
      ) =>
        call("supabaseComposition", (rpc) =>
          rpc.supabaseComposition({
            services,
            ...(options?.reuseIds === undefined ? {} : { reuseIds: options.reuseIds }),
            ...(options?.keys === undefined ? {} : { keys: options.keys }),
            ...(options?.eager === undefined ? {} : { eager: options.eager }),
            ...(options?.retainMembers === undefined
              ? {}
              : { retainMembers: options.retainMembers }),
            ...(options?.apiTls === undefined ? {} : { apiTls: options.apiTls }),
          }),
        ).pipe(Effect.map((definitions) => definitions.map(instance))),
      plan: Effect.fn("Stack.plan")(function* (
        services: ReadonlyArray<ServiceCreationInput>,
        options?: PlanOptions,
      ) {
        const requested = yield* Effect.forEach(services, (service) =>
          Schema.decodeEffect(ServiceCreationInputSchema)(service),
        ).pipe(Effect.mapError((cause) => failure("plan", cause)));
        const current = yield* savedDefinition;
        const initializedDatabases = yield* initializedDatabaseIds(
          fs,
          path,
          path.join(locations.stateRoot, saved.id, "data"),
          current.instances,
        ).pipe(Effect.mapError((cause) => failure("plan", cause)));
        return planSupabaseComposition(current, requested, { ...options, initializedDatabases });
      }),
      configure: (config: Orchestrator.CompositionConfig) =>
        call("configureComposition", (rpc) => rpc.configureComposition(config)),
      describe: savedDefinition.pipe(Effect.map((current) => current.composition)),
      start: call("startComposition", (rpc) => rpc.startComposition()),
      stop: whileRunning("stopComposition", (rpc) => rpc.stopComposition(), []),
      restart: call("restartComposition", (rpc) => rpc.restartComposition()),
    },
    gateway: { readLogs: readLogs(gatewayLog.instanceId) },
    startupEndpointChanges: call(
      "startupEndpointChanges",
      (rpc) => rpc.startupEndpointChanges(),
      "attach",
    ),
    stop: shutdown(false).pipe(Effect.asVoid),
    destroy: shutdown(true),
    commands: { run },
  } satisfies Stack;
});

/**
 * Registers a stack; a matching existing identity must be opened explicitly. The handle's
 * connections, and a session stack itself, last until the enclosing scope closes.
 */
export const create = Effect.fn("Stack.create")(
  function* (options: CreateOptions) {
    const state = yield* stateFor(options.stateRoot);
    if (loopbackOnEngine(options.runtime, options.listenAddress))
      return yield* failure("create", engineListenAddressMessage, "configuration");
    const identity = yield* resolveStackIdentity(options);
    const id = yield* deriveStackId(identity);
    const saved: SavedStack = {
      id,
      identity,
      lifetime: options.lifetime ?? "detached",
      runtime: options.runtime,
      instances: [],
      composition: { members: [], dependencies: [] },
    };
    const locations = { stateRoot: options.stateRoot, cacheRoot: options.cacheRoot };
    const existing = yield* state.read(id);
    // A session stack whose owner is gone is disposable, so its identity is free again.
    if (existing?.lifetime === "session" && !(yield* state.leased(id)))
      yield* reclaimStack({
        state,
        stateRoot: options.stateRoot,
        cacheRoot: options.cacheRoot,
        id,
      });
    const session = saved.lifetime === "session";
    if (session || options.startOwner === true) {
      if ((yield* state.read(id)) !== undefined)
        return yield* failure("create", "Stack already exists; use open", "already-exists");
      // The owner registers the stack under its lease and removes it if its startup fails, so no
      // sweep sees a session stack unowned and a failed launch leaves no registration behind.
      const access = yield* launchHost(state, {
        ...locations,
        stackId: id,
        register: saved,
        lifeline: session,
        ...(options.listenAddress === undefined ? {} : { listenAddress: options.listenAddress }),
      });
      return yield* makeHandle(state, saved, locations, { access, creator: true });
    }
    yield* state.withLock(
      Effect.gen(function* () {
        if ((yield* state.read(id)) !== undefined)
          return yield* failure("create", "Stack already exists; use open", "already-exists");
        yield* state.save(saved);
      }),
    );
    return yield* makeHandle(state, saved, locations);
  },
  Effect.mapError((cause) => failure("create", cause)),
);

/** Opens saved definitions and optionally starts the detached owner without starting services. */
export const open = Effect.fn("Stack.open")(
  function* (options: OpenOptions) {
    const state = yield* stateFor(options.stateRoot);
    const saved = yield* state.read(options.id);
    if (saved === undefined) return yield* failure("open", "Stack does not exist", "state");
    if (loopbackOnEngine(saved.runtime, options.listenAddress))
      return yield* failure("open", engineListenAddressMessage, "configuration");
    const locations = { stateRoot: options.stateRoot, cacheRoot: options.cacheRoot };
    const access = !options.startOwner
      ? undefined
      : saved.lifetime === "session"
        ? yield* connectHost(state, saved.id)
        : yield* launchHost(state, {
            ...locations,
            stackId: saved.id,
            ...(options.requestedCreations === undefined
              ? {}
              : { requestedCreations: options.requestedCreations }),
            ...(options.listenAddress === undefined
              ? {}
              : { listenAddress: options.listenAddress }),
          });
    // A freshly launched owner publishes the requested address before it reports ready, so a
    // different one belongs to the running owner this start attached to.
    if (access !== undefined && options.listenAddress !== undefined) {
      const effective = yield* liveListenAddress(state, saved);
      if (effective !== undefined && effective !== options.listenAddress)
        return yield* failure(
          "open",
          `The stack is running and listening on ${effective}; stop it before starting it on ${options.listenAddress}`,
          "configuration",
        );
    }
    return yield* makeHandle(state, saved, locations, { access });
  },
  Effect.mapError((cause) => failure("open", cause)),
);

/**
 * Lists readable saved stacks with their live owners; `onInvalidState` observes skipped entries.
 * `idPrefix` limits both, and the owner probes, to stacks whose id starts with it. With
 * `owners: false` nothing is probed and every `host` is undefined.
 */
export const discover = Effect.fn("Stack.discover")(
  function* (
    options: Pick<StackLocations, "stateRoot"> & {
      readonly idPrefix?: string;
      readonly owners?: false;
      readonly onInvalidState?: (
        id: string,
        error: StackNamespace.NamespaceError,
      ) => Effect.Effect<void>;
    },
  ) {
    const selected = (id: string) =>
      options.idPrefix === undefined || id.startsWith(options.idPrefix);
    const onInvalidState = options.onInvalidState;
    const state = yield* StackNamespace.Service.pipe(
      Effect.provide(
        StackNamespace.layer({
          root: options.stateRoot,
          onInvalidState:
            onInvalidState === undefined
              ? undefined
              : (id, error) => (selected(id) ? onInvalidState(id, error) : Effect.void),
        }),
      ),
    );
    const saved = (yield* state.list).filter(({ id }) => selected(id));
    if (options.owners === false)
      return saved.map((definition) => ({ definition, host: undefined }));
    return yield* Effect.forEach(
      saved,
      (definition) =>
        observeHost(state, definition).pipe(Effect.map((host) => ({ definition, host }))),
      { concurrency: 8 },
    );
  },
  Effect.mapError((cause) => failure("discover", cause)),
);

/**
 * Lists the saved data of the stacks of `projectRoot` that a start at the `requested` pins would
 * refuse. It reads their files without taking a lease or probing an owner, and creates nothing.
 */
export const findDataConflicts = Effect.fn("Stack.findDataConflicts")(
  function* (
    options: Pick<StackLocations, "stateRoot"> & {
      readonly projectRoot: string;
      readonly requested: Partial<ArtifactSelection>;
    },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fs.exists(options.stateRoot))) return [];
    const projectRoot = yield* fs.realPath(options.projectRoot);
    const stacks = (yield* (yield* stateFor(options.stateRoot)).list).filter(
      ({ identity }) => identity.projectRoot === projectRoot,
    );
    const conflicts = yield* Effect.forEach(stacks, (saved) =>
      collectDataConflicts(fs, path, {
        saved,
        dataRoot: path.join(options.stateRoot, saved.id, "data"),
        requested: options.requested,
      }),
    );
    yield* Effect.annotateCurrentSpan({ "data_conflicts.stack_count": stacks.length });
    return conflicts.flat();
  },
  Effect.mapError((cause) => failure("findDataConflicts", cause)),
);

/** Selects a saved stack by id, or by the identity a project root and stack name derive. */
export type FindOptions = Pick<StackLocations, "stateRoot"> &
  ({ readonly id: string } | { readonly projectRoot: string; readonly name?: string });

/** A saved stack with the endpoint of the live owner holding its lease, if any. */
export interface FoundStack {
  readonly definition: SavedStack;
  readonly host: HostEndpoint | undefined;
}

/** Reads the one saved stack a selection names; unreadable state fails instead of being skipped. */
export const find = Effect.fn("Stack.find")(
  function* (options: FindOptions) {
    const state = yield* stateFor(options.stateRoot);
    const id =
      "id" in options ? options.id : yield* deriveStackId(yield* resolveStackIdentity(options));
    const path = yield* Path.Path;
    const definition = yield* state.read(id).pipe(
      Effect.catchIf(
        (error) => error.operation === "decode",
        (error) =>
          failure(
            "find",
            `Stack ${id} could not be read: ${error.message}. Remove its directory ${path.join(options.stateRoot, id)} to discard it. Containers it left behind are removed when a container stack next starts under this state root or when the stack is destroyed by id, and its port reservations are released when another stack needs them; its data in the shared database volume is not removed.`,
          ),
      ),
    );
    if (definition === undefined) return Option.none<FoundStack>();
    return Option.some({ definition, host: yield* observeHost(state, definition) });
  },
  Effect.mapError((cause) => failure("find", cause)),
);

/** A stack with no registration that left containers behind; destroying it removes them. */
export type DeletedStack = Pick<Stack, "id" | "destroy">;

const engineLabel = (engine: "docker" | "podman") => (engine === "docker" ? "Docker" : "Podman");

/**
 * Selects a stack that is no longer registered while containers labelled with its data root in
 * `stateRoot` remain on Docker or Podman. Destroying it removes only those containers, never the
 * stack's data in the shared database volume.
 */
export const findDeleted = Effect.fn("Stack.findDeleted")(
  function* (options: StackLocations & { readonly id: string }) {
    const services = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >();
    const spawner = Context.get(services, ChildProcessSpawner.ChildProcessSpawner);
    const state = yield* stateFor(options.stateRoot);
    if ((yield* state.read(options.id)) !== undefined) return Option.none<DeletedStack>();
    const probes = yield* Effect.forEach(
      ["docker", "podman"] as const,
      (engine) =>
        resolveEngineTarget(spawner, engine).pipe(
          Effect.flatMap((target) =>
            leftBehindStackIds(options.stateRoot, target).pipe(
              Effect.map((ids) => Option.some({ target, found: ids.has(options.id) })),
            ),
          ),
          Effect.catchIf(engineUnreachable, () => Effect.succeedNone),
          Effect.result,
          Effect.map((outcome) => ({ engine, outcome })),
        ),
      { concurrency: "unbounded" },
    );
    const matched = probes.flatMap(({ engine, outcome }) =>
      Result.isSuccess(outcome) && Option.isSome(outcome.success) && outcome.success.value.found
        ? [{ engine, target: outcome.success.value.target }]
        : [],
    );
    const [unlisted] = probes.flatMap(({ engine, outcome }) =>
      Result.isFailure(outcome)
        ? [
            {
              message: `Unable to list ${engineLabel(engine)} containers while looking for stack ${options.id}'s leftovers: ${failureMessage(outcome.failure)}`,
              kind: failureKind(outcome.failure),
            },
          ]
        : [],
    );
    if (matched.length === 0) {
      if (unlisted === undefined) return Option.none<DeletedStack>();
      return yield* failure("find", unlisted.message, unlisted.kind);
    }
    const destroy = Effect.gen(function* () {
      for (const { target } of matched) {
        const refusal = Match.value(
          yield* reclaimDeletedStack({
            state,
            stateRoot: options.stateRoot,
            id: options.id,
            engineTarget: target,
          }),
        ).pipe(
          Match.when("reclaimed", () => undefined),
          Match.when("held", () => ({
            message: "Another process holds this stack's lease; run destroy again",
            kind: "lease-held" as const,
          })),
          Match.when("registered", () => ({
            message: `Stack ${options.id} was registered again during destroy`,
            kind: "state" as const,
          })),
          Match.exhaustive,
        );
        if (refusal !== undefined) return yield* failure("destroy", refusal.message, refusal.kind);
      }
      if (unlisted !== undefined)
        return yield* failure(
          "destroy",
          `Removed the ${matched.map(({ target }) => engineLabel(target.engine)).join(" and ")} containers stack ${options.id} left behind. ${unlisted.message}`,
          unlisted.kind,
        );
    }).pipe(
      Effect.mapError((cause) => failure("destroy", cause)),
      Effect.provideContext(services),
    );
    return Option.some<DeletedStack>({ id: options.id, destroy });
  },
  Effect.mapError((cause) => failure("find", cause)),
);

/** Selects the persisted logs of a stack; its owner does not need to run. */
export interface StreamStackLogsOptions extends Pick<StackLocations, "stateRoot"> {
  /** Inclusive record positions by instance id; missing generations emit lost before retained records. */
  readonly from?: ReadonlyMap<string, LogPosition>;
  readonly stackId: string;
  /** Instance ids to read; every instance with persisted logs by default. */
  readonly instances?: ReadonlyArray<string>;
  /** An ISO-8601 timestamp; older records are skipped. */
  readonly since?: string;
}

/** Streams a stack's persisted records one instance after another, each in file order. */
export const streamStackLogs = (
  options: StreamStackLogsOptions,
): Stream.Stream<StackLogRecord, StackError, FileSystem.FileSystem | Path.Path> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      if (!Schema.is(StackNamespace.SavedStack.fields.id)(options.stackId))
        return yield* new StackNamespace.NamespaceError({
          operation: "identity",
          message: `Invalid state id: ${options.stackId}`,
        });
      const root = StackNamespace.stackLogsRoot(path, options.stateRoot, options.stackId);
      return streamPersistedLogs({
        root,
        ...(options.from === undefined ? {} : { from: options.from }),
        ...(options.instances === undefined ? {} : { instances: options.instances }),
        ...(options.since === undefined ? {} : { since: yield* sinceMillis(options.since) }),
      });
    }),
  ).pipe(Stream.mapError((cause) => failure("streamStackLogs", cause)));
