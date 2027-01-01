/**
 * Connection-failure behavior of the real `@effect/sql-pg` driver layer against real sockets:
 * the `DbConnectError` message must carry the established
 * `failed to connect to postgres: failed to connect to `host=… user=… database=…`: <cause>`
 * structure, and the connect suggestion must classify real node-postgres error shapes.
 */
import * as net from "node:net";
import * as tls from "node:tls";
import * as Platform from "../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Path,
  Sink,
  Stdio,
} from "effect";
import { CliOutput, Command } from "effect/cli";

import {
  KONG_LOCAL_TLS_CERT,
  KONG_LOCAL_TLS_KEY,
} from "../commands/start/templates/kong-local-tls.ts";
import {
  mockAnalytics,
  mockOutput,
  mockProcessControl,
  mockRuntimeInfo,
  mockTelemetryRuntime,
  mockTty,
  processEnvLayer,
} from "../../tests/helpers/mocks.ts";
import { rootCommand } from "../cli/root.ts";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { legacyProjectStateLayer } from "../shared/config/legacy-project-state.layer.ts";
import { textCliOutputFormatter } from "../shared/output/text-formatter.ts";
import { SUGGEST_ENV_VAR, SUGGEST_LOCAL_STACK } from "./connect-errors.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import type { DbConnectError, DbExecError } from "./db-connection.errors.ts";
import { type DbSession, type PgConnInput, DbConnection } from "./db-connection.service.ts";
import { acquirePgPool, dbConnectionLayer, PgBatchQuery } from "./db-connection.sql-pg.layer.ts";

const SUGGESTION_CONTEXT = {
  dashboardUrl: "https://supabase.com/dashboard",
  profileName: "supabase",
  debug: false,
} as const;

// A distinctive sentinel so a regression that leaks the password into the rendered message or
// suggestion fails the assertions below.
const SENTINEL_PASSWORD = "s3cr3t-pw-do-not-leak";

/**
 * Connect through the real layer and flip the expected failure into the value.
 * `isLocal` defaults to `true`, pass `false` to drive the remote/`--linked` suggestion branch instead.
 */
const connectFailure = (
  cfg: Partial<PgConnInput> & { readonly port: number },
  isLocal = true,
): Effect.Effect<DbConnectError> =>
  Effect.gen(function* () {
    const conn = yield* DbConnection;
    return yield* conn
      .connect(
        {
          host: "127.0.0.1",
          user: "postgres",
          password: SENTINEL_PASSWORD,
          database: "postgres",
          suggestionContext: SUGGESTION_CONTEXT,
          ...cfg,
        },
        { isLocal, dnsResolver: "native" },
      )
      .pipe(
        Effect.scoped,
        Effect.flip,
        Effect.mapError(() => new Error("expected the connection to fail")),
        Effect.orDie,
      );
  }).pipe(Effect.provide(dbConnectionLayer.pipe(Layer.provide(Platform.layer))));

/** A TCP port that is guaranteed closed: bind an ephemeral port, then release it. */
const acquireClosedPort = (): Effect.Effect<number> =>
  Effect.callback<number>((resume) => {
    const server = net.createServer();
    const onError = (error: Error) => resume(Effect.die(error));
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const address = server.address() as net.AddressInfo;
      server.close((error) =>
        resume(error === undefined ? Effect.succeed(address.port) : Effect.die(error)),
      );
    });
    return Effect.sync(() => {
      server.removeListener("error", onError);
      if (server.listening) server.close();
    });
  });

/** Encode a Postgres wire-protocol ErrorResponse ('E') message. */
const errorResponse = (fields: Record<string, string>): Buffer => {
  const parts: Array<Buffer> = [];
  for (const [key, value] of Object.entries(fields)) {
    parts.push(Buffer.from(key, "ascii"), Buffer.from(value, "utf8"), Buffer.from([0]));
  }
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(5);
  head.write("E", 0, "ascii");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};

/**
 * A minimal fake Postgres server: answers `N` to an SSLRequest and hands the
 * first startup message to `onStartup`, so tests can drive the real driver
 * through real server-side failure shapes.
 */
const fakePostgresServer = (
  onStartup: (socket: net.Socket) => void,
): Effect.Effect<{ readonly port: number; readonly close: () => void }> =>
  Effect.callback((resume) => {
    const server = net.createServer((socket) => {
      let sawStartup = false;
      socket.on("data", (data: Buffer) => {
        // SSLRequest: 8-byte message with request code 80877103.
        if (!sawStartup && data.length >= 8 && data.readInt32BE(4) === 80877103) {
          socket.write("N");
          return;
        }
        if (!sawStartup) {
          sawStartup = true;
          onStartup(socket);
        }
      });
      socket.on("error", () => {});
    });
    const onError = (error: Error) => resume(Effect.die(error));
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const address = server.address() as net.AddressInfo;
      resume(Effect.succeed({ port: address.port, close: () => server.close() }));
    });
    return Effect.sync(() => {
      server.removeListener("error", onError);
      if (server.listening) server.close();
    });
  });

/** Encode a Postgres wire-protocol message with a 1-byte type + int32 length + body. */
const wireMessage = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type, 0, "ascii");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};

// AuthenticationOk ('R', code 0) + ReadyForQuery ('Z', idle).
const AUTHENTICATION_OK = wireMessage("R", Buffer.from([0, 0, 0, 0]));
const READY_FOR_QUERY = wireMessage("Z", Buffer.from("I", "ascii"));
const commandComplete = (tag: string): Buffer =>
  wireMessage("C", Buffer.concat([Buffer.from(tag, "utf8"), Buffer.from([0])]));
const PARSE_COMPLETE = wireMessage("1", Buffer.alloc(0));
const BIND_COMPLETE = wireMessage("2", Buffer.alloc(0));
const NO_DATA = wireMessage("n", Buffer.alloc(0));
const EMPTY_QUERY = wireMessage("I", Buffer.alloc(0));
/* One int4 column named `x` (RowDescription) holding `1` (DataRow), as `select 1 as x` returns. */
const ROW_DESCRIPTION_X = (() => {
  const body = Buffer.alloc(2 + 2 + 18);
  body.writeInt16BE(1, 0);
  body.write("x\0", 2, "utf8");
  body.writeInt32BE(0, 4);
  body.writeInt16BE(0, 8);
  body.writeInt32BE(23, 10);
  body.writeInt16BE(4, 14);
  body.writeInt32BE(-1, 16);
  body.writeInt16BE(0, 20);
  return wireMessage("T", body);
})();
const DATA_ROW_ONE = wireMessage("D", Buffer.from([0, 1, 0, 0, 0, 1, 0x31]));

/**
 * A fake Postgres server that completes an auth-less startup handshake, answers every
 * simple-protocol query with `SELECT 1`'s result (satisfying `acquireProbedPool`'s own probe),
 * and records whether the client sent an SSLRequest first — so a test can prove whether TLS was
 * attempted independent of how the attempt is resolved. `sslReply` picks how an SSLRequest is
 * answered: `N` (default, plaintext only), `S` then hang up (a failed handshake), an
 * immediate hang-up (a failure that is not about TLS negotiation), or `S` with a real handshake
 * followed by a 28000 rejection (`pg_hba` with only `hostnossl` entries), or `S` with a real
 * handshake followed by a successful startup (a server that accepts TLS). `rejectPlaintext`
 * answers a plaintext startup with 28000 too (`pg_hba` with no entry for the client at all).
 * `returnsRow` answers every extended-protocol batch with one row, `x = 1`.
 */
const fakeStartupServer = (
  sslReply: "N" | "S-then-hangup" | "hangup" | "S-then-28000" | "S-then-ok" = "N",
  {
    rejectPlaintext = false,
    returnsRow = false,
  }: { readonly rejectPlaintext?: boolean; readonly returnsRow?: boolean } = {},
): Effect.Effect<{
  readonly port: number;
  readonly close: () => void;
  readonly sawSslRequest: () => boolean;
  readonly connectionCount: () => number;
  readonly startupParams: () => Record<string, string>;
}> =>
  Effect.callback((resume) => {
    let sawSslRequest = false;
    let connectionCount = 0;
    let startupParams: Record<string, string> = {};
    const server = net.createServer((socket) => {
      connectionCount += 1;
      let sawStartup = false;
      let pending = Buffer.alloc(0);
      socket.on("data", (data: Buffer) => {
        pending = Buffer.concat([pending, data]);
        for (;;) {
          if (!sawStartup) {
            if (pending.length < 8) return;
            const length = pending.readInt32BE(0);
            if (pending.length < length) return;
            if (pending.readInt32BE(4) === 80877103) {
              sawSslRequest = true;
              if (sslReply === "N") socket.write("N");
              else if (sslReply === "S-then-hangup") socket.end("S");
              else if (sslReply === "S-then-28000") {
                socket.write("S");
                const secure = new tls.TLSSocket(socket, {
                  isServer: true,
                  key: KONG_LOCAL_TLS_KEY,
                  cert: KONG_LOCAL_TLS_CERT,
                });
                secure.once("data", () =>
                  secure.end(
                    errorResponse({
                      S: "FATAL",
                      V: "FATAL",
                      C: "28000",
                      M: 'no pg_hba.conf entry for host "127.0.0.1", user "postgres", database "postgres", SSL encryption',
                    }),
                  ),
                );
                secure.on("error", () => {});
              } else if (sslReply === "S-then-ok") {
                socket.write("S");
                const secure = new tls.TLSSocket(socket, {
                  isServer: true,
                  key: KONG_LOCAL_TLS_KEY,
                  cert: KONG_LOCAL_TLS_CERT,
                });
                secure.once("data", () => {
                  secure.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
                  secure.on("data", () =>
                    secure.write(Buffer.concat([commandComplete("SELECT 1"), READY_FOR_QUERY])),
                  );
                });
                secure.on("error", () => {});
              } else socket.destroy();
              return;
            } else if (rejectPlaintext) {
              socket.end(
                errorResponse({
                  S: "FATAL",
                  V: "FATAL",
                  C: "28000",
                  M: 'no pg_hba.conf entry for host "127.0.0.1", user "postgres", database "postgres", no encryption',
                }),
              );
              return;
            } else {
              sawStartup = true;
              const fields = pending.toString("utf8", 8, length - 1).split("\0");
              startupParams = {};
              for (let i = 0; i + 1 < fields.length; i += 2)
                startupParams[fields[i] ?? ""] = fields[i + 1] ?? "";
              socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
            }
            pending = pending.subarray(length);
            continue;
          }
          if (pending.length < 5) return;
          const length = pending.readInt32BE(1);
          if (pending.length < length + 1) return;
          const type = String.fromCharCode(pending[0] ?? 0);
          pending = pending.subarray(length + 1);
          if (type === "Q") {
            socket.write(Buffer.concat([commandComplete("SELECT 1"), READY_FOR_QUERY]));
          } else if (type === "S") {
            socket.write(
              Buffer.concat(
                returnsRow
                  ? [
                      PARSE_COMPLETE,
                      BIND_COMPLETE,
                      ROW_DESCRIPTION_X,
                      DATA_ROW_ONE,
                      commandComplete("SELECT 1"),
                      READY_FOR_QUERY,
                    ]
                  : [
                      PARSE_COMPLETE,
                      BIND_COMPLETE,
                      NO_DATA,
                      commandComplete("SELECT 0"),
                      READY_FOR_QUERY,
                    ],
              ),
            );
          }
        }
      });
      socket.on("error", () => {});
    });
    const onError = (error: Error) => resume(Effect.die(error));
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const address = server.address() as net.AddressInfo;
      resume(
        Effect.succeed({
          port: address.port,
          close: () => server.close(),
          sawSslRequest: () => sawSslRequest,
          connectionCount: () => connectionCount,
          startupParams: () => startupParams,
        }),
      );
    });
    return Effect.sync(() => {
      server.removeListener("error", onError);
      if (server.listening) server.close();
    });
  });

const readCString = (body: Buffer, offset: number): readonly [string, number] => {
  const end = body.indexOf(0, offset);
  return [body.toString("utf8", offset, end), end + 1];
};

const parseBindValues = (body: Buffer): ReadonlyArray<string | null> => {
  const [, afterPortal] = readCString(body, 0);
  const [, afterStatement] = readCString(body, afterPortal);
  const formatCount = body.readInt16BE(afterStatement);
  let offset = afterStatement + 2 + formatCount * 2;
  const valueCount = body.readInt16BE(offset);
  offset += 2;
  const values: Array<string | null> = [];
  for (let index = 0; index < valueCount; index += 1) {
    const length = body.readInt32BE(offset);
    offset += 4;
    if (length < 0) {
      values.push(null);
    } else {
      values.push(body.toString("utf8", offset, offset + length));
      offset += length;
    }
  }
  return values;
};

interface FakeBatchServerState {
  readonly frameTypes: Array<string>;
  readonly statements: Array<string>;
  readonly params: Array<ReadonlyArray<string | null>>;
  syncs: number;
}

const fakeBatchServer = (
  options: {
    readonly failAt?: number;
    readonly failExecuteAt?: number;
    readonly failOnSync?: boolean;
    readonly emptyAt?: number;
    /** Never answer an extended-protocol frame, so a batch hangs until interrupted. */
    readonly stall?: boolean;
    /** Drop the connection on the first Sync, so a batch dies mid-flight. */
    readonly destroyOnFirstSync?: boolean;
  } = {},
): Effect.Effect<{
  readonly port: number;
  readonly close: () => void;
  readonly state: FakeBatchServerState;
  readonly sockets: ReadonlyArray<net.Socket>;
}> =>
  Effect.callback((resume) => {
    const state: FakeBatchServerState = {
      frameTypes: [],
      statements: [],
      params: [],
      syncs: 0,
    };
    const sockets: Array<net.Socket> = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      let sawStartup = false;
      let pending = Buffer.alloc(0);
      let failed = false;
      let activeIndex = -1;
      socket.on("data", (data: Buffer) => {
        pending = Buffer.concat([pending, data]);
        for (;;) {
          if (!sawStartup) {
            if (pending.length < 8) return;
            const length = pending.readInt32BE(0);
            if (pending.length < length) return;
            if (pending.readInt32BE(4) === 80877103) {
              socket.write("N");
            } else {
              sawStartup = true;
              socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
            }
            pending = pending.subarray(length);
            continue;
          }
          if (pending.length < 5) return;
          const length = pending.readInt32BE(1);
          if (pending.length < length + 1) return;
          const type = String.fromCharCode(pending[0] ?? 0);
          const body = pending.subarray(5, length + 1);
          pending = pending.subarray(length + 1);
          if (type === "Q") {
            socket.write(Buffer.concat([commandComplete("SELECT 1"), READY_FOR_QUERY]));
            continue;
          }
          state.frameTypes.push(type);
          if (options.stall === true) continue;
          if (type === "P") {
            activeIndex += 1;
            const [, sqlOffset] = readCString(body, 0);
            const [sql] = readCString(body, sqlOffset);
            state.statements.push(sql);
            if (!failed && activeIndex === options.failAt) {
              failed = true;
              socket.write(
                errorResponse({
                  S: "ERROR",
                  V: "ERROR",
                  C: "42601",
                  M: "syntax error at or near bad",
                  D: "batch detail",
                  H: "batch hint",
                  P: "10",
                }),
              );
            } else if (!failed) {
              socket.write(PARSE_COMPLETE);
            }
          } else if (type === "B") {
            state.params.push(parseBindValues(body));
            if (!failed) socket.write(BIND_COMPLETE);
          } else if (type === "D") {
            if (!failed) socket.write(NO_DATA);
          } else if (type === "E") {
            if (!failed) {
              if (activeIndex === options.failExecuteAt) {
                failed = true;
                socket.write(
                  errorResponse({
                    S: "ERROR",
                    V: "ERROR",
                    C: "23505",
                    M: "duplicate key value violates unique constraint",
                    D: "runtime detail",
                  }),
                );
              } else {
                socket.write(
                  activeIndex === options.emptyAt ? EMPTY_QUERY : commandComplete("SELECT 1"),
                );
              }
            }
          } else if (type === "S") {
            state.syncs += 1;
            if (options.destroyOnFirstSync === true && state.syncs === 1) {
              socket.destroy();
              return;
            }
            if (options.failOnSync === true && !failed) {
              socket.write(
                errorResponse({
                  S: "ERROR",
                  V: "ERROR",
                  C: "23514",
                  M: "deferred constraint failed",
                }),
              );
            }
            socket.write(READY_FOR_QUERY);
            failed = false;
            activeIndex = -1;
          }
        }
      });
      socket.on("error", () => {});
    });
    const onError = (error: Error) => resume(Effect.die(error));
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const address = server.address() as net.AddressInfo;
      resume(Effect.succeed({ port: address.port, close: () => server.close(), state, sockets }));
    });
    return Effect.sync(() => {
      server.removeListener("error", onError);
      if (server.listening) server.close();
    });
  });

/**
 * A fake Postgres server that completes the startup handshake (no auth) and answers every
 * simple-protocol query ('Q') via `onQuery`, so tests can drive the real driver stack — node-
 * postgres wire parsing, `DatabaseError`, `@effect/sql-pg`'s `SqlError` wrapping, `toExecError`
 * — through real server-side statement failures.
 */
const fakeQueryServer = (
  onQuery: (sql: string) => Buffer,
): Effect.Effect<{ readonly port: number; readonly close: () => void }> =>
  Effect.callback((resume) => {
    const server = net.createServer((socket) => {
      let sawStartup = false;
      let pending = Buffer.alloc(0);
      socket.on("data", (data: Buffer) => {
        pending = Buffer.concat([pending, data]);
        for (;;) {
          if (!sawStartup) {
            if (pending.length < 8) return;
            const length = pending.readInt32BE(0);
            if (pending.length < length) return;
            // SSLRequest: request code 80877103 → answer `N` (no TLS).
            if (pending.readInt32BE(4) === 80877103) {
              socket.write("N");
            } else {
              sawStartup = true;
              socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
            }
            pending = pending.subarray(length);
            continue;
          }
          // Regular frames: [type:1][length:4][body:length-4].
          if (pending.length < 5) return;
          const length = pending.readInt32BE(1);
          if (pending.length < length + 1) return;
          const type = String.fromCharCode(pending[0] ?? 0);
          const body = pending.subarray(5, length + 1);
          pending = pending.subarray(length + 1);
          if (type === "Q") {
            // Query body is a NUL-terminated SQL string.
            const sql = body.toString("utf8", 0, body.length - 1);
            socket.write(onQuery(sql));
          }
          // Ignore Terminate ('X') and anything else.
        }
      });
      socket.on("error", () => {});
    });
    const onError = (error: Error) => resume(Effect.die(error));
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const address = server.address() as net.AddressInfo;
      resume(Effect.succeed({ port: address.port, close: () => server.close() }));
    });
    return Effect.sync(() => {
      server.removeListener("error", onError);
      if (server.listening) server.close();
    });
  });

describe("dbConnectionLayer connect failures", () => {
  it.live(
    "surfaces host, user, database, and the driver cause when a remote (--linked) connection is refused",
    () =>
      Effect.gen(function* () {
        const port = yield* acquireClosedPort();
        const error = yield* connectFailure({ port }, false);
        expect(error._tag).toBe("DbConnectError");
        expect(error.message).toBe(
          "failed to connect to postgres: failed to connect to `host=127.0.0.1 user=postgres database=postgres`: " +
            `dial error (connect ECONNREFUSED 127.0.0.1:${port})`,
        );
        expect(error.suggestion).toBe(
          "Make sure your local IP is allowed in Network Restrictions and Network Bans.\n" +
            "https://supabase.com/dashboard/project/_/database/settings",
        );
        expect(error.message).not.toContain(SENTINEL_PASSWORD);
      }),
  );

  it.live("surfaces the local-stack hint when a local connection is refused", () =>
    Effect.gen(function* () {
      const port = yield* acquireClosedPort();
      const error = yield* connectFailure({ port });
      expect(error.suggestion).toBe(SUGGEST_LOCAL_STACK);
      expect(error.retryable).toBe(true);
    }),
  );

  it.live("renders the server error for an auth failure and suggests SUPABASE_DB_PASSWORD", () =>
    Effect.gen(function* () {
      const server = yield* fakePostgresServer((socket) => {
        socket.write(
          errorResponse({
            S: "FATAL",
            V: "FATAL",
            C: "28P01",
            M: 'password authentication failed for user "postgres"',
            F: "auth.c",
            L: "326",
            R: "auth_failed",
          }),
        );
        socket.end();
      });
      const error = yield* connectFailure({ port: server.port }).pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(error.message).toBe(
        "failed to connect to postgres: failed to connect to `host=127.0.0.1 user=postgres database=postgres`: " +
          'server error (FATAL: password authentication failed for user "postgres" (SQLSTATE 28P01))',
      );
      expect(error.suggestion).toBe(SUGGEST_ENV_VAR);
      expect(error.message).not.toContain(SENTINEL_PASSWORD);
      expect(error.retryable).toBeUndefined();
    }),
  );

  it.live(
    "keeps the CLI-1942 session-pooler EOF shape unclassified while surfacing the cause",
    () =>
      Effect.gen(function* () {
        const server = yield* fakePostgresServer((socket) => socket.destroy());
        const error = yield* connectFailure({
          port: server.port,
          user: "postgres.abcdefghijklmnopqrst",
        }).pipe(Effect.ensuring(Effect.sync(server.close)));
        expect(error.message).toBe(
          "failed to connect to postgres: failed to connect to " +
            "`host=127.0.0.1 user=postgres.abcdefghijklmnopqrst database=postgres`: " +
            "Connection terminated unexpectedly",
        );
        expect(error.suggestion).toBeUndefined();
        expect(error.retryable).toBeUndefined();
      }),
  );
});

describe("dbConnectionLayer exec failures", () => {
  it.live(
    "maps a real wire ErrorResponse to the server-error rendering with detail and position",
    () =>
      // Tripwire for the server-error extraction: drives the real driver stack (node-postgres
      // wire parsing → `DatabaseError` → `@effect/sql-pg`'s `SqlError` cause chain →
      // `toExecError`), so a dependency bump that changes the error wrapping fails here instead
      // of degrading migration-apply failures to the opaque driver text.
      Effect.gen(function* () {
        const failing = "CREATE TABLE test (path ltree NOT NULL)";
        const server = yield* fakeQueryServer((sql) =>
          sql === failing
            ? Buffer.concat([
                // `S` and `V` differ here since pg-protocol assigns `severity` from the wire
                // `S` field; asserting `FEHLER` below pins that against a dependency bump that
                // might render `V` instead.
                errorResponse({
                  S: "FEHLER",
                  V: "ERROR",
                  C: "42704",
                  M: 'type "ltree" does not exist',
                  D: "Detail from the server.",
                  P: "25",
                  F: "parse_type.c",
                  L: "270",
                  R: "typenameType",
                }),
                READY_FOR_QUERY,
              ])
            : Buffer.concat([commandComplete("SELECT 1"), READY_FOR_QUERY]),
        );
        const error: DbConnectError | DbExecError = yield* Effect.gen(function* () {
          const conn = yield* DbConnection;
          return yield* conn
            .connect(
              {
                host: "127.0.0.1",
                port: server.port,
                user: "postgres",
                password: "postgres",
                database: "postgres",
              },
              { isLocal: true, dnsResolver: "native" },
            )
            .pipe(
              Effect.flatMap((session) => session.exec(failing)),
              Effect.scoped,
              Effect.flip,
              Effect.mapError(() => new Error("expected the statement to fail")),
              Effect.orDie,
            );
        }).pipe(
          Effect.provide(dbConnectionLayer.pipe(Layer.provide(Platform.layer))),
          Effect.ensuring(Effect.sync(server.close)),
        );
        expect(error._tag).toBe("DbExecError");
        expect(error.message).toBe('FEHLER: type "ltree" does not exist (SQLSTATE 42704)');
        if (error._tag === "DbExecError") {
          expect(error.code).toBe("42704");
          expect(error.detail).toBe("Detail from the server.");
          expect(error.position).toBe(25);
        }
      }),
  );
});

describe("dbConnectionLayer extended batches", () => {
  /**
   * Narrow a batch failure to its statement-execution error. `execBatch` also fails
   * with `DbConnectError` when it cannot check a connection out of the pool,
   * which the server-side statement failures below never produce.
   */
  const asBatchExecError = (error: DbConnectError | DbExecError): DbExecError => {
    if (error._tag === "DbExecError") return error;
    throw new Error(`expected a batch exec failure, got ${error._tag}`);
  };

  const runWithBatchServer = <A, E>(
    server: Effect.Success<ReturnType<typeof fakeBatchServer>>,
    use: (session: DbSession) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const conn = yield* DbConnection;
      const session = yield* conn.connect(
        {
          host: "127.0.0.1",
          port: server.port,
          user: "postgres",
          password: "postgres",
          database: "postgres",
          // Set so a batch-connection failure can assert the suggestion survives.
          suggestionContext: SUGGESTION_CONTEXT,
        },
        { isLocal: true, dnsResolver: "native" },
      );
      return yield* use(session);
    }).pipe(
      Effect.scoped,
      Effect.provide(dbConnectionLayer.pipe(Layer.provide(Platform.layer))),
      Effect.ensuring(Effect.sync(server.close)),
    );

  it.live("sends every statement and parameter set before one Sync", () =>
    Effect.gen(function* () {
      const server = yield* fakeBatchServer({ emptyAt: 1 });
      const values = ["plain", 'quote"', "slash\\", "comma,", "{brace}", "line\nbreak", "NULL", ""];
      yield* runWithBatchServer(server, (session) =>
        session.execBatch([
          { sql: "SELECT 1" },
          { sql: "-- comment only" },
          {
            sql: "INSERT INTO history(version, name, statements) VALUES($1, $2, $3)",
            params: ["v'1", "name\\two", values],
          },
        ]),
      );
      expect(server.state.statements).toEqual([
        "SELECT 1",
        "-- comment only",
        "INSERT INTO history(version, name, statements) VALUES($1, $2, $3)",
      ]);
      expect(server.state.params).toEqual([
        [],
        [],
        [
          "v'1",
          "name\\two",
          '{"plain","quote\\\"","slash\\\\","comma,","{brace}","line\nbreak","NULL",""}',
        ],
      ]);
      expect(server.state.frameTypes).toEqual([
        "P",
        "B",
        "D",
        "E",
        "P",
        "B",
        "D",
        "E",
        "P",
        "B",
        "D",
        "E",
        "S",
      ]);
      expect(server.state.syncs).toBe(1);
    }),
  );

  it.live("maps a later parse failure to its statement and keeps its local position", () =>
    Effect.gen(function* () {
      const server = yield* fakeBatchServer({ emptyAt: 1, failAt: 2 });
      yield* runWithBatchServer(server, (session) =>
        Effect.gen(function* () {
          const error = asBatchExecError(
            yield* session
              .execBatch([{ sql: "SELECT 1" }, { sql: "-- comment only" }, { sql: "SELECT bad" }])
              .pipe(Effect.flip),
          );
          expect(error.statementIndex).toBe(2);
          expect(error.code).toBe("42601");
          expect(error.detail).toBe("batch detail");
          expect(error.position).toBe(10);
          yield* session.exec("SELECT after_error");
        }),
      );
      expect(server.state.syncs).toBe(1);
    }),
  );

  it.live("maps a position-less runtime failure from completed commands", () =>
    Effect.gen(function* () {
      const server = yield* fakeBatchServer({ failExecuteAt: 1 });
      yield* runWithBatchServer(server, (session) =>
        session
          .execBatch([{ sql: "SELECT 1" }, { sql: "INSERT duplicate" }, { sql: "SELECT 3" }])
          .pipe(
            Effect.flip,
            Effect.tap((cause) =>
              Effect.sync(() => {
                const error = asBatchExecError(cause);
                expect(error.statementIndex).toBe(1);
                expect(error.code).toBe("23505");
                expect(error.detail).toBe("runtime detail");
                expect(error.position).toBeUndefined();
              }),
            ),
          ),
      );
    }),
  );

  it.live("reports a deferred Sync failure after every completed statement", () =>
    Effect.gen(function* () {
      const server = yield* fakeBatchServer({ failOnSync: true });
      yield* runWithBatchServer(server, (session) =>
        session.execBatch([{ sql: "SELECT 1" }, { sql: "SELECT 2" }]).pipe(
          Effect.flip,
          Effect.tap((cause) =>
            Effect.sync(() => {
              const error = asBatchExecError(cause);
              expect(error.statementIndex).toBe(2);
              expect(error.code).toBe("23514");
            }),
          ),
        ),
      );
    }),
  );

  it.live("fails a batch whose connection drops after it was written, then recovers", () =>
    Effect.gen(function* () {
      const server = yield* fakeBatchServer({ destroyOnFirstSync: true });
      yield* runWithBatchServer(server, (session) =>
        Effect.gen(function* () {
          const error = yield* session.execBatch([{ sql: "SELECT 1" }, { sql: "SELECT 2" }]).pipe(
            Effect.flip,
            Effect.timeoutOrElse({
              duration: Duration.seconds(10),
              orElse: () => Effect.die("execBatch never settled after the connection died"),
            }),
          );
          expect(error._tag).toBe("DbExecError");
          expect(asBatchExecError(error).message).toContain("Connection terminated unexpectedly");
          yield* session.execBatch([{ sql: "SELECT 3" }]);
        }),
      );
    }),
  );

  it.live("survives an idle raw-client socket death and redials for the next query", () =>
    // node-postgres emits `error` on an idle client with no listener, which would otherwise
    // crash the process; the dead client must not be left cached for later `queryRaw` calls.
    Effect.gen(function* () {
      const server = yield* fakeBatchServer();
      yield* runWithBatchServer(server, (session) =>
        Effect.gen(function* () {
          yield* session.queryRaw("SELECT 1");
          // `queryRaw` opens its own client after the pool's, so it's the newest connection
          // the server has accepted.
          const rawSocket = server.sockets.at(-1);
          const openedBeforeRedial = server.sockets.length;

          const closed = yield* Deferred.make<void>();
          rawSocket?.on("close", () => Deferred.doneUnsafe(closed, Effect.void));
          yield* Effect.sync(() => rawSocket?.destroy());
          yield* Deferred.await(closed);

          // The client's death-detection timing is racy, so accept either a redial or a
          // failure here.
          yield* session.queryRaw("SELECT 1").pipe(
            Effect.exit,
            Effect.timeoutOrElse({
              duration: Duration.seconds(10),
              orElse: () => Effect.die("queryRaw never settled after the idle socket died"),
            }),
          );

          yield* session.queryRaw("SELECT 1");
          expect(server.sockets.length).toBeGreaterThan(openedBeforeRedial);
        }),
      );
    }),
  );

  it.live("keeps the server error fields when a raw query is rejected", () =>
    Effect.gen(function* () {
      const server = yield* fakeBatchServer({ failAt: 0 });
      const error = yield* runWithBatchServer(server, (session) =>
        session.queryRaw("SELECT bad").pipe(Effect.flip),
      );
      expect(error).toMatchObject({
        _tag: "DbExecError",
        message: "failed to execute query: error: syntax error at or near bad",
        code: "42601",
        detail: "batch detail",
        position: 10,
        hint: "batch hint",
      });
    }),
  );

  it.live("refuses to write a batch onto a real pooled client whose socket is already gone", () =>
    // Pins the same refusal from the unit test's hand-built connection against a real
    // node-postgres client. Destroying the socket and submitting in the same synchronous block
    // keeps the window deterministic, since `writable` flips immediately but pg only marks the
    // client unqueryable on the next tick's close.
    Effect.gen(function* () {
      const server = yield* fakeBatchServer();
      yield* Effect.gen(function* () {
        const pool = yield* acquirePgPool(
          {
            host: "127.0.0.1",
            port: server.port,
            user: "postgres",
            password: SENTINEL_PASSWORD,
            database: "postgres",
            sslmode: "disable",
          },
          { isLocal: true, dnsResolver: "native" },
        );
        const client = yield* Effect.promise(() => pool.connect());
        const batch = new PgBatchQuery([{ sql: "SELECT 1" }], () => {});

        const refusal = yield* Effect.sync(() => {
          client.connection.stream.destroy();
          return batch.submit(client.connection);
        });

        expect(refusal?.message).toBe("the connection's socket is no longer writable");
        expect(batch.outcome).toBe("unsent");
        expect(server.state.frameTypes).toEqual([]);
        client.release(new Error("done"));
      }).pipe(
        Effect.scoped,
        Effect.provide(Platform.layer),
        Effect.ensuring(Effect.sync(server.close)),
      );
    }),
  );

  it.live("classifies a failed batch-connection acquisition as a connect error", () =>
    // A refused checkout is a connection failure, not statement 0 failing; misclassifying it
    // would blame the migration's first statement for the database being unreachable.
    Effect.gen(function* () {
      const server = yield* fakeBatchServer({ stall: true });
      const error = yield* runWithBatchServer(server, (session) =>
        Effect.gen(function* () {
          // Interrupting a batch discards its pooled connection, so the next batch has
          // to dial again — and by then the server has stopped listening.
          yield* session
            .execBatch([{ sql: "SELECT 1" }])
            .pipe(Effect.timeout(Duration.millis(100)), Effect.ignore);
          yield* Effect.sync(server.close);
          return yield* session.execBatch([{ sql: "SELECT 1" }]).pipe(Effect.flip);
        }),
      );
      expect(error._tag).toBe("DbConnectError");
      if (error._tag === "DbConnectError") {
        expect(error.message).toBe(
          "failed to connect to postgres: failed to connect to `host=127.0.0.1 user=postgres database=postgres`: " +
            `dial error (connect ECONNREFUSED 127.0.0.1:${server.port})`,
        );
        expect(error.suggestion).toBe(SUGGEST_LOCAL_STACK);
      }
    }),
  );
});

describe("acquirePgPool", () => {
  it.live("returns the winning raw pool and ends it when the caller scope closes", () =>
    Effect.gen(function* () {
      const server = yield* fakeQueryServer(() =>
        Buffer.concat([commandComplete("SELECT 1"), READY_FOR_QUERY]),
      );
      yield* Effect.gen(function* () {
        let acquired: import("pg").Pool | undefined;

        yield* Effect.gen(function* () {
          const pool = yield* acquirePgPool(
            {
              host: "127.0.0.1",
              port: server.port,
              user: "postgres",
              password: SENTINEL_PASSWORD,
              database: "postgres",
              sslmode: "disable",
            },
            { isLocal: true, dnsResolver: "native" },
          );
          acquired = pool;
          expect(pool.ending).toBe(false);
          expect(pool.ended).toBe(false);
          yield* Effect.tryPromise(() => pool.query("select 1"));
        }).pipe(Effect.scoped, Effect.provide(Platform.layer));

        expect(acquired?.ending).toBe(true);
        expect(acquired?.ended).toBe(true);
      }).pipe(Effect.ensuring(Effect.sync(server.close)));
    }),
  );

  it.live("names the session from PGAPPNAME when the connection sets no name", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      yield* acquirePgPool(
        {
          host: "127.0.0.1",
          port: server.port,
          user: "postgres",
          password: "postgres",
          database: "postgres",
          sslmode: "disable",
        },
        { isLocal: true, dnsResolver: "native" },
      ).pipe(
        Effect.scoped,
        Effect.provide([
          Platform.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PGAPPNAME: "my-probe" } })),
        ]),
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.startupParams().application_name).toBe("my-probe");
    }),
  );

  it.live("names the session from the connection string over PGAPPNAME", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      yield* Effect.gen(function* () {
        const parsed = yield* parseConnectionString(
          `postgres://postgres:postgres@127.0.0.1:${server.port}/postgres?sslmode=disable&application_name=url-probe`,
          (name) => (name === "PGAPPNAME" ? "env-probe" : undefined),
        );
        if (parsed === undefined) return expect.unreachable("the URL should parse");
        yield* acquirePgPool(parsed, { isLocal: true, dnsResolver: "native" }).pipe(Effect.scoped);
      }).pipe(
        Effect.provide([
          Platform.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PGAPPNAME: "env-probe" } })),
        ]),
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.startupParams().application_name).toBe("url-probe");
    }),
  );

  it.live("names the raw query session from PGAPPNAME too", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      yield* Effect.gen(function* () {
        const conn = yield* DbConnection;
        const session = yield* conn.connect(
          {
            host: "127.0.0.1",
            port: server.port,
            user: "postgres",
            password: "postgres",
            database: "postgres",
            sslmode: "disable",
          },
          { isLocal: true, dnsResolver: "native" },
        );
        yield* session.queryRaw("select 1");
      }).pipe(
        Effect.scoped,
        Effect.provide([
          dbConnectionLayer.pipe(Layer.provide(Platform.layer)),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PGAPPNAME: "raw-probe" } })),
        ]),
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.connectionCount()).toBe(2);
      expect(server.startupParams().application_name).toBe("raw-probe");
    }),
  );
});

describe("a local target's explicit TLS request (CLI-2366: honor --db-url's own sslmode/sslrootcert)", () => {
  it.live("attempts TLS instead of forcing plaintext when a local target's DSN sets sslmode", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      const error = yield* connectFailure({ port: server.port, sslmode: "require" }).pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(true);
      expect(error.message).toContain("tls error (The server does not support SSL connections)");
      expect(error.suggestion).toBe(
        "This server does not accept TLS. Set `sslmode=disable` on the connection string to connect in plaintext.",
      );
    }),
  );

  it.live("stays plaintext for a local target when sslmode=disable is set explicitly", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      yield* Effect.gen(function* () {
        const pool = yield* acquirePgPool(
          {
            host: "127.0.0.1",
            port: server.port,
            user: "postgres",
            password: "postgres",
            database: "postgres",
            sslmode: "disable",
          },
          { isLocal: true, dnsResolver: "native" },
        );
        yield* Effect.tryPromise(() => pool.query("select 1"));
      }).pipe(
        Effect.scoped,
        Effect.provide(Platform.layer),
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(false);
    }),
  );

  it.live(
    "stays plaintext for a local target with sslmode=prefer (CLI-2366 regression guard: " +
      "the loopback stack never gets a wasted TLS attempt)",
    () =>
      Effect.gen(function* () {
        const server = yield* fakeStartupServer();
        yield* Effect.gen(function* () {
          const pool = yield* acquirePgPool(
            {
              host: "127.0.0.1",
              port: server.port,
              user: "postgres",
              password: "postgres",
              database: "postgres",
              sslmode: "prefer",
            },
            { isLocal: true, dnsResolver: "native" },
          );
          yield* Effect.tryPromise(() => pool.query("select 1"));
        }).pipe(
          Effect.scoped,
          Effect.provide(Platform.layer),
          Effect.ensuring(Effect.sync(server.close)),
        );
        expect(server.sawSslRequest()).toBe(false);
      }),
  );

  it.live(
    "connects plaintext for a local target with sslmode=allow, whose first fallback attempt " +
      "is already plaintext",
    () =>
      Effect.gen(function* () {
        const server = yield* fakeStartupServer();
        yield* Effect.gen(function* () {
          const pool = yield* acquirePgPool(
            {
              host: "127.0.0.1",
              port: server.port,
              user: "postgres",
              password: "postgres",
              database: "postgres",
              sslmode: "allow",
            },
            { isLocal: true, dnsResolver: "native" },
          );
          yield* Effect.tryPromise(() => pool.query("select 1"));
        }).pipe(
          Effect.scoped,
          Effect.provide(Platform.layer),
          Effect.ensuring(Effect.sync(server.close)),
        );
        expect(server.sawSslRequest()).toBe(false);
      }),
  );

  it.live(
    "stays plaintext for a local target with no sslmode/sslrootcert set (the default must not regress)",
    () =>
      Effect.gen(function* () {
        const server = yield* fakeStartupServer();
        yield* Effect.gen(function* () {
          const pool = yield* acquirePgPool(
            {
              host: "127.0.0.1",
              port: server.port,
              user: "postgres",
              password: "postgres",
              database: "postgres",
            },
            { isLocal: true, dnsResolver: "native" },
          );
          yield* Effect.tryPromise(() => pool.query("select 1"));
        }).pipe(
          Effect.scoped,
          Effect.provide(Platform.layer),
          Effect.ensuring(Effect.sync(server.close)),
        );
        expect(server.sawSslRequest()).toBe(false);
      }),
  );

  it.live(
    "loads sslrootcert for a local target when the DSN explicitly set it, instead of silently ignoring it",
    () =>
      Effect.gen(function* () {
        const missingPath = "/tmp/cli-2366-missing-sslrootcert.pem";
        const error = yield* connectFailure({
          port: 54322,
          sslrootcert: missingPath,
          sslmode: "verify-full",
        });
        expect(error.message).toBe(
          `failed to read sslrootcert ${missingPath}: Error: ENOENT: no such file or directory, open '${missingPath}'`,
        );
      }),
  );

  it.live("keeps a remote target's sslrootcert loading unchanged", () =>
    Effect.gen(function* () {
      const missingPath = "/tmp/cli-2366-missing-sslrootcert-remote.pem";
      const error = yield* connectFailure({ port: 5432, sslrootcert: missingPath }, false);
      expect(error.message).toBe(
        `failed to read sslrootcert ${missingPath}: Error: ENOENT: no such file or directory, open '${missingPath}'`,
      );
    }),
  );

  it.live("skips missing CA and client-cert files when sslmode=disable on a remote target", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        /* Uncreated children of a fresh temp dir, so the cert files are guaranteed absent. */
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "cli-missing-tls-files-" });
        const pool = yield* acquirePgPool(
          {
            host: "127.0.0.1",
            port: server.port,
            user: "postgres",
            password: SENTINEL_PASSWORD,
            database: "postgres",
            sslmode: "disable",
            sslrootcert: path.join(dir, "ca.pem"),
            sslcert: path.join(dir, "client.crt"),
            sslkey: path.join(dir, "client.key"),
          },
          { isLocal: false, dnsResolver: "native" },
        );
        yield* Effect.tryPromise(() => pool.query("select 1"));
      }).pipe(
        Effect.scoped,
        Effect.provide(Platform.layer),
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(false);
    }),
  );
});

describe("a non-local plaintext-only target follows libpq sslmode semantics", () => {
  const TLS_FALLBACK_WARNING =
    "Connected to 127.0.0.1 without TLS: the TLS connection failed or was rejected. Set PGSSLMODE=require (or verify-full) to refuse unencrypted connections.";

  const connectAndQuery = (
    server: { readonly port: number },
    sslmode: string | undefined,
    fallbacks?: PgConnInput["fallbacks"],
  ) => {
    const out = mockOutput();
    return Effect.gen(function* () {
      const pool = yield* acquirePgPool(
        {
          host: "127.0.0.1",
          port: server.port,
          user: "postgres",
          password: "postgres",
          database: "postgres",
          ...(sslmode !== undefined ? { sslmode } : {}),
          ...(fallbacks !== undefined ? { fallbacks } : {}),
        },
        { isLocal: false, dnsResolver: "native" },
      );
      yield* Effect.tryPromise(() => pool.query("select 1"));
      return out.messages.filter((message) => message.type === "warn").map((m) => m.message);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(Platform.layer, out.layer)));
  };

  it.live("tries TLS, then connects in plaintext with a warning when sslmode is unset", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      const warnings = yield* connectAndQuery(server, undefined).pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(true);
      expect(warnings).toEqual([TLS_FALLBACK_WARNING]);
    }),
  );

  it.live("connects over TLS without a warning when the server accepts TLS", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer("S-then-ok");
      const warnings = yield* connectAndQuery(server, "prefer").pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.connectionCount()).toBe(1);
      expect(warnings).toEqual([]);
    }),
  );

  it.live("connects in plaintext without a warning when sslmode=allow", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      const warnings = yield* connectAndQuery(server, "allow").pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(false);
      expect(warnings).toEqual([]);
    }),
  );

  it.live("tries TLS, then connects in plaintext when sslmode=prefer", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      const warnings = yield* connectAndQuery(server, "prefer").pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(true);
      expect(warnings).toEqual([TLS_FALLBACK_WARNING]);
    }),
  );

  it.live("falls back to plaintext when the TLS handshake fails under sslmode=prefer", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer("S-then-hangup");
      yield* connectAndQuery(server, "prefer").pipe(Effect.ensuring(Effect.sync(server.close)));
      expect(server.sawSslRequest()).toBe(true);
    }),
  );

  it.live("does not retry in plaintext when the TLS attempt fails for a non-TLS reason", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer("hangup");
      const error = yield* connectFailure({ port: server.port, sslmode: "prefer" }, false).pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.connectionCount()).toBe(1);
      expect(error.message).not.toContain("SSL");
    }),
  );

  it.live("skips the plaintext retry on a target that failed for a non-TLS reason", () =>
    Effect.gen(function* () {
      const hangup = yield* fakeStartupServer("hangup");
      const plaintextOnly = yield* fakeStartupServer();
      yield* connectAndQuery(hangup, "prefer", [
        { host: "127.0.0.1", port: plaintextOnly.port },
      ]).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            hangup.close();
            plaintextOnly.close();
          }),
        ),
      );
      expect(hangup.connectionCount()).toBe(1);
      expect(plaintextOnly.sawSslRequest()).toBe(true);
      expect(plaintextOnly.connectionCount()).toBe(2);
    }),
  );

  it.live("retries in plaintext when pg_hba rejects the TLS attempt with 28000 under prefer", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer("S-then-28000");
      const warnings = yield* connectAndQuery(server, "prefer").pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(true);
      expect(server.connectionCount()).toBe(2);
      expect(warnings).toEqual([TLS_FALLBACK_WARNING]);
    }),
  );

  it.live("stops at a target that rejects both the TLS and the plaintext attempt with 28000", () =>
    Effect.gen(function* () {
      const rejecting = yield* fakeStartupServer("S-then-28000", { rejectPlaintext: true });
      const next = yield* fakeStartupServer();
      const error = yield* connectFailure(
        {
          port: rejecting.port,
          sslmode: "prefer",
          fallbacks: [{ host: "127.0.0.1", port: next.port }],
        },
        false,
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rejecting.close();
            next.close();
          }),
        ),
      );
      expect(rejecting.connectionCount()).toBe(2);
      expect(next.connectionCount()).toBe(0);
      expect(error.message).toContain("SQLSTATE 28000");
      expect(error.message).toContain("SSL encryption");
      expect(error.message).toContain("no encryption");
    }),
  );

  it.live("does not retry a 28000 rejection in plaintext when sslmode=require", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer("S-then-28000");
      const error = yield* connectFailure({ port: server.port, sslmode: "require" }, false).pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.connectionCount()).toBe(1);
      expect(error.message).toContain("SQLSTATE 28000");
    }),
  );

  it.live("fails with the plaintext hint when sslmode=require", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      const error = yield* connectFailure({ port: server.port, sslmode: "require" }, false).pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.connectionCount()).toBe(1);
      expect(error.message).toContain("tls error (The server does not support SSL connections)");
      expect(error.suggestion).toBe(
        "This server does not accept TLS. Set `sslmode=disable` on the connection string to connect in plaintext.",
      );
    }),
  );

  it.live("connects in plaintext without an SSLRequest when sslmode=disable", () =>
    Effect.gen(function* () {
      const server = yield* fakeStartupServer();
      const warnings = yield* connectAndQuery(server, "disable").pipe(
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(false);
      expect(warnings).toEqual([]);
    }),
  );

  it.live("keeps the warning off stdout for `db query -o json`", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-query-o-json-" });
      const server = yield* fakeStartupServer("N", { returnsRow: true });
      const stdout: Array<string> = [];
      const stderr: Array<string> = [];
      const capture = (chunks: Array<string>) =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
          }),
        );
      const args = [
        "db",
        "query",
        "select 1 as x",
        "--read-only",
        `--remote=postgres://postgres:postgres@127.0.0.1:${server.port}/postgres`,
        "-o",
        "json",
        "--agent",
        "no",
        "--workdir",
        home,
      ];
      yield* Command.runWith(rootCommand, { version: "0.0.0-test" })(args).pipe(
        Effect.provide(
          Layer.mergeAll(
            CliOutput.layer(textCliOutputFormatter()),
            Layer.succeed(CliArgs, { args }),
            Platform.layer,
            Platform.cryptoLayer,
            legacyProjectStateLayer.pipe(Layer.provide([Platform.layer, Platform.cryptoLayer])),
            mockRuntimeInfo(),
            mockAnalytics().layer,
            mockTelemetryRuntime({ configDir: home }),
            mockTty(),
            mockProcessControl().layer,
            /* A non-loopback stack host keeps a 54320/54322 listen port from reading as the local stack. */
            processEnvLayer({ SUPABASE_HOME: home, SUPABASE_SERVICES_HOSTNAME: "stack.invalid" }),
            Stdio.layerTest({ stdout: () => capture(stdout), stderr: () => capture(stderr) }),
          ),
        ),
        Effect.ensuring(Effect.sync(server.close)),
      );
      expect(server.sawSslRequest()).toBe(true);
      expect(JSON.parse(stdout.join(""))).toEqual([{ x: 1 }]);
      expect(stderr.join("")).toContain(TLS_FALLBACK_WARNING);
    }).pipe(Effect.scoped, Effect.provide([Platform.layer, Platform.cryptoLayer])),
  );
});
