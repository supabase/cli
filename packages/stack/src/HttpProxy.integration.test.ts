import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Data, Deferred, Effect, Fiber, FileSystem, Layer, Path, Queue, Ref } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientRequest } from "effect/http";
import { createServer, type Server, type ServerResponse } from "node:http"; // oxlint-disable-line effecttsgo/node-builtin-import -- raw server fixture.
import { createServer as createTcpServer, Socket, type Server as NetServer } from "node:net"; // oxlint-disable-line effecttsgo/node-builtin-import -- raw disconnect fixture.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { connect as tlsConnect } from "node:tls";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- raw WebSocket upgrade fixture.
import { WebSocket, WebSocketServer } from "ws";
import { captureLogs } from "../tests/logs.ts";
import { ProxyError } from "./Proxy.ts";
import { API_TLS_CHECK_PATH, makeHttpProxy, type HttpAccess, type HttpRoute } from "./HttpProxy.ts";
import { externalAddress, onCi, runCommand } from "../tests/api-tls.ts";
import { joinRoutes, sharedRoutes } from "./host/Endpoints.ts";

const listen = (server: Server | NetServer, options?: { readonly beforeClose?: () => void }) =>
  Effect.acquireRelease(
    Effect.callback<{ host: string; port: number }, HttpProxyTestError>((resume) => {
      const onError = (cause: Error) =>
        resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause })));
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string")
          return resume(Effect.fail(new HttpProxyTestError({ message: "No address" })));
        resume(Effect.succeed({ host: "127.0.0.1", port: address.port }));
      });
      return Effect.sync(() => server.off("error", onError));
    }),
    () =>
      Effect.callback<void, never>((resume) => {
        options?.beforeClose?.();
        server.close(() => resume(Effect.void));
        return Effect.void;
      }),
  );

class HttpProxyTestError extends Data.TaggedError("HttpProxyTestError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const captureErrors = captureLogs(["Error"]);
const captureWarnings = captureLogs(["Error", "Warn"]);

/** Upstream that resets its first `drops` accepted connections without responding. */
const droppingBackend = (drops: number) => {
  let connections = 0;
  const server = createServer((_request, response) => response.end("recovered"));
  server.on("connection", (socket) => {
    connections += 1;
    if (connections <= drops) socket.destroy();
  });
  return { server, connections: () => connections };
};

const request = (
  port: number,
  path: string,
  body: Uint8Array,
  headers: Readonly<Record<string, string>> = {},
  method: "GET" | "HEAD" | "POST" = "POST",
) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const outgoing = Object.entries(headers).reduce(
      (current, [name, value]) => current.pipe(HttpClientRequest.setHeader(name, value)),
      HttpClientRequest.make(method)(`http://127.0.0.1:${port}${path}`).pipe(
        HttpClientRequest.bodyUint8Array(body),
      ),
    );
    const response = yield* client.execute(outgoing);
    return { status: response.status, body: new Uint8Array(yield* response.arrayBuffer) };
  });

it.live("routes streamed HTTP bodies and releases target activity after the response", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const body = new Uint8Array(2 * 1024 * 1024).fill(71);
      const uploaded = yield* Deferred.make<void, HttpProxyTestError>();
      const backend = createServer((incoming, outgoing) => {
        incoming.once("end", () => Deferred.doneUnsafe(uploaded, Effect.void));
        incoming.once("close", () => {
          if (!incoming.complete) {
            Deferred.doneUnsafe(
              uploaded,
              Effect.fail(new HttpProxyTestError({ message: "Upload aborted" })),
            );
          }
        });
        incoming.resume();
        outgoing.writeHead(200);
        outgoing.write(body);
      });
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const acquired = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const route: HttpRoute = {
        id: "echo",
        prefix: "/api",
        target: Effect.acquireRelease(
          Deferred.succeed(acquired, undefined).pipe(Effect.as(backendAddress)),
          () => Deferred.succeed(released, undefined),
        ),
      };
      yield* proxy.setRoutes([route]);
      const heldResponseFiber = yield* Effect.callback<ServerResponse, HttpProxyTestError>(
        (resume) => {
          const onRequest = (_incoming: unknown, outgoing: ServerResponse) =>
            resume(Effect.succeed(outgoing));
          backend.once("request", onRequest);
          return Effect.sync(() => backend.off("request", onRequest));
        },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      const responseFiber = yield* request(proxy.port, "/api/echo", body).pipe(
        Effect.provide(NodeHttpClient.layerNodeHttp),
        Effect.forkScoped,
      );
      yield* Deferred.await(acquired);
      const heldResponse = yield* Fiber.join(heldResponseFiber);
      yield* Deferred.await(uploaded);
      expect(yield* Deferred.isDone(released)).toBe(false);
      heldResponse?.end(body);
      const response = yield* Fiber.join(responseFiber);
      expect(response.status).toBe(200);
      expect(response.body.byteLength).toBe(body.byteLength * 2);
      expect(response.body.every((value) => value === 71)).toBe(true);
      yield* Deferred.await(released);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps the retained listener and remaining route after one route is removed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const first = createServer((_request, response) => response.end("first"));
      const second = createServer((request, response) => response.end(request.url));
      const firstAddress = yield* listen(first);
      const secondAddress = yield* listen(second);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const route = (id: string, prefix: string, address: typeof firstAddress): HttpRoute => ({
        id,
        prefix,
        upstreamPrefix: "/",
        target: Effect.succeed(address),
      });
      yield* proxy.setRoutes([
        route("first", "/one", firstAddress),
        route("second", "/two", secondAddress),
      ]);
      const before = yield* request(proxy.port, "/one", new Uint8Array()).pipe(
        Effect.provide(NodeHttpClient.layerNodeHttp),
      );
      expect(new TextDecoder().decode(before.body)).toBe("first");
      yield* proxy.setRoutes([route("second", "/two", secondAddress)]);
      const after = yield* request(proxy.port, "/two?query=1", new Uint8Array()).pipe(
        Effect.provide(NodeHttpClient.layerNodeHttp),
      );
      expect(new TextDecoder().decode(after.body)).toBe("/?query=1");
      const removed = yield* request(proxy.port, "/one", new Uint8Array()).pipe(
        Effect.provide(NodeHttpClient.layerNodeHttp),
      );
      expect(removed.status).toBe(404);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rewrites an exact-prefix request to the upstream prefix verbatim", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((request, response) => response.end(request.url));
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const route = (id: string, prefix: string, upstreamPrefix: string): HttpRoute => ({
        id,
        prefix,
        upstreamPrefix,
        target: Effect.succeed(backendAddress),
      });
      yield* proxy.setRoutes([
        route("mcp", "/mcp", "/api/mcp"),
        route("storage-s3", "/storage/v1/s3", "/s3"),
        route("realtime-api", "/realtime/v1/api", "/api"),
      ]);
      // The proxy always dials the port the backend reported, so a 502 is a refused connect to a
      // backend that is still listening. Dialing it again directly tells a transient refusal from a
      // persistent one, and on Windows the port's sockets show what else holds it.
      const diagnose = (path: string) =>
        Effect.gen(function* () {
          const direct = yield* Effect.callback<string>((resume) => {
            const socket = new Socket();
            socket.once("connect", () => {
              socket.destroy();
              resume(Effect.succeed("connected"));
            });
            socket.once("error", (cause: NodeJS.ErrnoException) =>
              resume(Effect.succeed(`failed (${cause.code ?? cause.message})`)),
            );
            socket.connect(backendAddress.port, backendAddress.host);
            return Effect.sync(() => socket.destroy());
          }).pipe(
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () => Effect.succeed("timed out"),
            }),
          );
          const sockets =
            process.platform === "win32"
              ? yield* runCommand("netstat", ["-ano", "-p", "TCP"]).pipe(
                  Effect.map(({ stdout }) =>
                    stdout
                      .split(/\r?\n/u)
                      .filter((line) => line.includes(`:${backendAddress.port} `))
                      .map((line) => line.trim())
                      .join("; "),
                  ),
                  Effect.orElseSucceed(() => "netstat unavailable"),
                )
              : undefined;
          return yield* new HttpProxyTestError({
            message: `${path} got 502 dialing backend ${backendAddress.host}:${backendAddress.port}; a direct dial right after ${direct}${sockets === undefined ? "" : `; sockets on the port: ${sockets || "none"}`}`,
          });
        });
      const send = (path: string) =>
        request(proxy.port, path, new Uint8Array()).pipe(
          Effect.provide(NodeHttpClient.layerNodeHttp),
          Effect.tap(({ status }) => (status === 502 ? diagnose(path) : Effect.void)),
        );
      expect(new TextDecoder().decode((yield* send("/mcp")).body)).toBe("/api/mcp");
      expect(new TextDecoder().decode((yield* send("/mcp?read_only=true")).body)).toBe(
        "/api/mcp?read_only=true",
      );
      expect(new TextDecoder().decode((yield* send("/mcp/x")).body)).toBe("/api/mcp/x");
      expect((yield* send("/mcpx")).status).toBe(404);
      expect(new TextDecoder().decode((yield* send("/storage/v1/s3")).body)).toBe("/s3");
      expect(new TextDecoder().decode((yield* send("/realtime/v1/api")).body)).toBe("/api");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("streams a joined MCP route's request and response through the exact upstream path", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let seenUrl: string | undefined;
      let seenBody = "";
      const backend = createServer((request, response) => {
        seenUrl = request.url;
        request.on("data", (chunk: Buffer) => (seenBody += chunk.toString()));
        request.on("end", () => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.write("chunk-1");
          response.end("chunk-2");
        });
      });
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([
        {
          id: "mcp",
          prefix: "/mcp",
          upstreamPrefix: "/api/mcp",
          target: Effect.succeed(backendAddress),
        },
      ]);
      const response = yield* request(
        proxy.port,
        "/mcp?read_only=true",
        new TextEncoder().encode("mcp-request-body"),
      ).pipe(Effect.provide(NodeHttpClient.layerNodeHttp));
      expect(seenUrl).toBe("/api/mcp?read_only=true");
      expect(seenBody).toBe("mcp-request-body");
      expect(new TextDecoder().decode(response.body)).toBe("chunk-1chunk-2");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("interrupts target acquisition quietly when a waiting client disconnects", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((_request, response) => response.end("unused"));
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const acquired = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      yield* proxy.setRoutes([
        {
          id: "waiting",
          prefix: "/wait",
          target: Effect.gen(function* () {
            const address = yield* Effect.acquireRelease(
              Deferred.succeed(acquired, undefined).pipe(Effect.as(backendAddress)),
              () => Deferred.succeed(released, undefined),
            );
            yield* Deferred.await(gate);
            return address;
          }),
        },
      ]);
      const client = yield* Effect.acquireRelease(
        Effect.callback<Socket, HttpProxyTestError>((resume) => {
          const socket = new Socket();
          const onConnect = () => resume(Effect.succeed(socket));
          const onError = (cause: Error) =>
            resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause })));
          socket.once("connect", onConnect);
          socket.once("error", onError);
          socket.connect(proxy.port, proxy.host);
          return Effect.sync(() => {
            socket.off("connect", onConnect);
            socket.off("error", onError);
          });
        }),
        (socket) => Effect.sync(() => socket.destroy()),
      );
      yield* Effect.sync(() =>
        client.write("GET /wait HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
      );
      yield* Deferred.await(acquired).pipe(Effect.timeout("5 seconds"));
      yield* Effect.sync(() => client.destroy());
      yield* Deferred.await(released);
      expect(logs).toEqual([]);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, captureErrors(logs))));
});

it.live("forwards raw WebSocket upgrades, subprotocols, and echo frames", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer();
      const sockets = new WebSocketServer({
        server: backend,
        handleProtocols: (protocols) => (protocols.has("chat") ? "chat" : false),
      });
      let upstreamHost: string | undefined;
      sockets.on("connection", (socket, request) => {
        upstreamHost = request.headers.host;
        socket.on("message", (message) => socket.send(message));
      });
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([
        {
          id: "ws",
          prefix: "/socket",
          upstreamHost: "realtime-dev",
          target: Effect.succeed(backendAddress),
        },
      ]);
      const result = yield* Effect.callback<
        { protocol: string; message: string },
        HttpProxyTestError
      >((resume) => {
        const client = new WebSocket(`ws://127.0.0.1:${proxy.port}/socket`, ["chat"]);
        client.once("open", () => client.send("hello"));
        client.once("message", (message) => {
          const text = Array.isArray(message)
            ? Buffer.concat(message).toString()
            : Buffer.isBuffer(message)
              ? message.toString()
              : new TextDecoder().decode(message);
          resume(Effect.succeed({ protocol: client.protocol, message: text }));
          client.close();
        });
        client.once("error", (cause) =>
          resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause }))),
        );
        return Effect.sync(() => client.close());
      }).pipe(Effect.timeout("10 seconds"));
      expect(result.protocol).toBe("chat");
      expect(result.message).toBe("hello");
      expect(upstreamHost).toBe("realtime-dev");
      yield* Effect.callback<void, HttpProxyTestError>((resume) => {
        sockets.close((cause) =>
          cause === undefined
            ? resume(Effect.void)
            : resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause }))),
        );
        return Effect.void;
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("overrides the upstream host for HTTP routes when configured", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((request, response) => {
        response.end(request.headers.host);
      });
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([
        {
          id: "http",
          prefix: "/api",
          upstreamHost: "realtime-dev",
          target: Effect.succeed(backendAddress),
        },
      ]);
      const response = yield* request(proxy.port, "/api/health", new Uint8Array()).pipe(
        Effect.provide(NodeHttpClient.layerNodeHttp),
      );
      expect(new TextDecoder().decode(response.body)).toBe("realtime-dev");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rewrites bearer and sb-api-key headers only on opted-in routes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((incoming, response) => {
        response.end(
          JSON.stringify({
            authorization: incoming.headers.authorization,
            apikey: incoming.headers.apikey,
            sbApiKey: incoming.headers["sb-api-key"],
          }),
        );
      });
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const keys = {
        publishableKey: "sb_publishable_example",
        secretKey: "sb_secret_example",
        anonKey: "anon.jwt.value",
        serviceRoleKey: "service.role.jwt",
      };
      yield* proxy.setRoutes([
        {
          id: "bearer",
          prefix: "/bearer",
          target: Effect.succeed(backendAddress),
          keyRewrite: { policy: "bearer", keys },
        },
        {
          id: "sb-api-key",
          prefix: "/functions",
          target: Effect.succeed(backendAddress),
          keyRewrite: { policy: "sb-api-key", keys },
        },
        {
          id: "storage-s3",
          prefix: "/storage/v1/s3",
          upstreamPrefix: "/s3",
          target: Effect.succeed(backendAddress),
        },
        {
          id: "storage",
          prefix: "/storage/v1",
          target: Effect.succeed(backendAddress),
          keyRewrite: { policy: "bearer", keys },
        },
        { id: "passthrough", prefix: "/raw", target: Effect.succeed(backendAddress) },
      ]);
      const send = (path: string, headers: Readonly<Record<string, string>>) =>
        request(proxy.port, path, new Uint8Array(), headers).pipe(
          Effect.provide(NodeHttpClient.layerNodeHttp),
          Effect.map(({ body }) => JSON.parse(new TextDecoder().decode(body))),
        );

      expect(
        yield* send("/bearer", {
          authorization: "Bearer sb_publishable_client",
          apikey: keys.publishableKey,
        }),
      ).toEqual({ authorization: "Bearer anon.jwt.value", apikey: keys.publishableKey });
      expect(
        yield* send("/bearer", {
          authorization: "Bearer custom-client-token",
          apikey: keys.secretKey,
        }),
      ).toEqual({ authorization: "Bearer custom-client-token", apikey: keys.secretKey });
      expect(yield* send("/bearer", { apikey: "unrecognized-client-key" })).toEqual({
        authorization: "unrecognized-client-key",
        apikey: "unrecognized-client-key",
      });
      expect(
        yield* send("/functions", {
          authorization: "Bearer sb_secret_client",
          apikey: keys.secretKey,
        }),
      ).toEqual({
        authorization: "Bearer sb_secret_client",
        apikey: keys.secretKey,
        sbApiKey: "Bearer service.role.jwt",
      });
      expect(
        yield* send("/storage/v1/object", {
          authorization: "Bearer sb_secret_client",
          apikey: keys.secretKey,
        }),
      ).toEqual({
        authorization: "Bearer service.role.jwt",
        apikey: keys.secretKey,
      });
      expect(
        yield* send("/storage/v1/s3/bucket/object", {
          authorization: "AWS4-HMAC-SHA256 Credential=client",
          apikey: keys.secretKey,
        }),
      ).toEqual({
        authorization: "AWS4-HMAC-SHA256 Credential=client",
        apikey: keys.secretKey,
      });
      expect(
        yield* send("/raw", {
          authorization: "Bearer sb_publishable_client",
          apikey: keys.publishableKey,
        }),
      ).toEqual({
        authorization: "Bearer sb_publishable_client",
        apikey: keys.publishableKey,
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rewrites only the apikey query value on opted-in WebSocket routes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer();
      const sockets = new WebSocketServer({ server: backend });
      let forwardedAuthorization: string | undefined;
      sockets.on("connection", (socket, request) => {
        forwardedAuthorization = request.headers.authorization;
        socket.send(request.url ?? "/");
      });
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([
        {
          id: "realtime",
          prefix: "/realtime",
          target: Effect.succeed(backendAddress),
          keyRewrite: {
            policy: "query",
            keys: {
              publishableKey: "sb_publishable_example",
              secretKey: "sb_secret_example",
              anonKey: "anon.jwt.value",
              serviceRoleKey: "service.role.jwt",
            },
          },
        },
      ]);
      const connect = (query: string) =>
        Effect.callback<string, HttpProxyTestError>((resume) => {
          const client = new WebSocket(
            `ws://127.0.0.1:${proxy.port}/realtime/v1/websocket${query}`,
            { headers: { authorization: "Bearer original-client-token" } },
          );
          client.once("message", (message) => {
            const text = Array.isArray(message)
              ? Buffer.concat(message).toString()
              : Buffer.isBuffer(message)
                ? message.toString()
                : new TextDecoder().decode(message);
            resume(Effect.succeed(text));
            client.close();
          });
          client.once("error", (cause) =>
            resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause }))),
          );
          return Effect.sync(() => client.close());
        }).pipe(Effect.timeout("10 seconds"));

      const publishableUrl = yield* connect("?apikey=sb_publishable_example&keep=a%20b&other=2");
      expect(publishableUrl).toBe(
        "/realtime/v1/websocket?apikey=anon.jwt.value&keep=a%20b&other=2",
      );
      expect(forwardedAuthorization).toBe("Bearer original-client-token");
      const secretUrl = yield* connect("?apikey=sb_secret_example&keep=a%20b");
      expect(secretUrl).toBe("/realtime/v1/websocket?apikey=service.role.jwt&keep=a%20b");
      const noKeyUrl = yield* connect("?keep=a%20b&other=2");
      expect(noKeyUrl).toBe("/realtime/v1/websocket?keep=a%20b&other=2");
      yield* Effect.callback<void, HttpProxyTestError>((resume) => {
        sockets.close((cause) =>
          cause === undefined
            ? resume(Effect.void)
            : resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause }))),
        );
        return Effect.void;
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("tells upstreams the client address", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((incoming, response) => {
        response.end(
          JSON.stringify({
            forwardedFor: incoming.headers["x-forwarded-for"],
            realIp: incoming.headers["x-real-ip"],
          }),
        );
      });
      const sockets = new WebSocketServer({ server: backend });
      const upgraded = yield* Deferred.make<
        { forwardedFor?: string; realIp?: string },
        HttpProxyTestError
      >();
      sockets.on("connection", (socket, incoming) => {
        Deferred.doneUnsafe(
          upgraded,
          Effect.succeed({
            forwardedFor: headerOf(incoming.headers["x-forwarded-for"]),
            realIp: headerOf(incoming.headers["x-real-ip"]),
          }),
        );
        socket.close();
      });
      const backendAddress = yield* listen(backend, { beforeClose: () => sockets.close() });
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([
        { id: "functions", prefix: "/functions", target: Effect.succeed(backendAddress) },
      ]);
      const send = (headers: Readonly<Record<string, string>>) =>
        request(proxy.port, "/functions/v1/hello", new Uint8Array(), headers, "GET").pipe(
          Effect.provide(NodeHttpClient.layerNodeHttp),
          Effect.map(({ body }) => JSON.parse(new TextDecoder().decode(body))),
        );

      expect(yield* send({})).toEqual({ forwardedFor: "127.0.0.1", realIp: "127.0.0.1" });
      expect(yield* send({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "203.0.113.7" })).toEqual(
        { forwardedFor: "203.0.113.7, 127.0.0.1", realIp: "127.0.0.1" },
      );

      const client = new WebSocket(`ws://127.0.0.1:${proxy.port}/functions/v1/socket`, {
        headers: { "x-forwarded-for": "203.0.113.7", "x-real-ip": "203.0.113.7" },
      });
      client.on("error", (cause) =>
        Deferred.doneUnsafe(
          upgraded,
          Effect.fail(new HttpProxyTestError({ message: cause.message, cause })),
        ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => client.terminate()));
      expect(yield* Deferred.await(upgraded).pipe(Effect.timeout("10 seconds"))).toEqual({
        forwardedFor: "203.0.113.7, 127.0.0.1",
        realIp: "127.0.0.1",
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const headerOf = (value: string | ReadonlyArray<string> | undefined) =>
  value === undefined || typeof value === "string" ? value : value.join(", ");

it.live("tells upstreams the scheme, host, port, path and stripped prefix the client reached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const forwarded = (
        headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
      ) => ({
        proto: headerOf(headers["x-forwarded-proto"]),
        host: headerOf(headers["x-forwarded-host"]),
        port: headerOf(headers["x-forwarded-port"]),
        path: headerOf(headers["x-forwarded-path"]),
        prefix: headerOf(headers["x-forwarded-prefix"]),
      });
      const backend = createServer((incoming, response) => {
        response.end(JSON.stringify(forwarded(incoming.headers)));
      });
      const sockets = new WebSocketServer({ server: backend });
      const upgraded = yield* Deferred.make<ReturnType<typeof forwarded>, HttpProxyTestError>();
      sockets.on("connection", (socket, incoming) => {
        Deferred.doneUnsafe(upgraded, Effect.succeed(forwarded(incoming.headers)));
        socket.close();
      });
      const backendAddress = yield* listen(backend, { beforeClose: () => sockets.close() });
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const target = Effect.succeed(backendAddress);
      yield* proxy.setRoutes([
        { id: "functions", prefix: "/functions/v1", upstreamPrefix: "/", gateway: true, target },
        {
          id: "graphql",
          prefix: "/graphql/v1",
          upstreamPrefix: "/rpc/graphql",
          forwardedPrefix: "/graphql/v1",
          gateway: true,
          target,
        },
        { id: "studio", prefix: "/", target },
      ]);
      const spoofed = {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "spoofed.example",
        "x-forwarded-port": "443",
        "x-forwarded-path": "/spoofed",
        "x-forwarded-prefix": "/spoofed",
      };
      const send = (path: string, headers: Readonly<Record<string, string>>) =>
        request(proxy.port, path, new Uint8Array(), headers, "GET").pipe(
          Effect.provide(NodeHttpClient.layerNodeHttp),
          Effect.map(({ body }) => JSON.parse(new TextDecoder().decode(body))),
        );
      const port = String(proxy.port);

      expect(yield* send("/functions/v1/hello?name=x", spoofed)).toEqual({
        proto: "http",
        host: "127.0.0.1",
        port,
        path: "/functions/v1/hello",
        prefix: "/functions/v1/",
      });
      expect(yield* send("/functions/v1/hello", { host: "LOCALHOST.:54321" })).toEqual(
        expect.objectContaining({ host: "localhost" }),
      );
      expect(yield* send("/graphql/v1", {})).toEqual(
        expect.objectContaining({ path: "/graphql/v1", prefix: "/graphql/v1" }),
      );
      /* A dedicated listener's route is not Kong's, so it adds none of them. */
      expect(yield* send("/project/default", { host: "Studio.Example.test:9999" })).toEqual({
        proto: undefined,
        host: undefined,
        port: undefined,
        path: undefined,
        prefix: undefined,
      });

      const client = new WebSocket(`ws://127.0.0.1:${proxy.port}/functions/v1/socket`, {
        headers: spoofed,
      });
      client.on("error", (cause) =>
        Deferred.doneUnsafe(
          upgraded,
          Effect.fail(new HttpProxyTestError({ message: cause.message, cause })),
        ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => client.terminate()));
      expect(yield* Deferred.await(upgraded).pipe(Effect.timeout("10 seconds"))).toEqual({
        proto: "http",
        host: "127.0.0.1",
        port,
        path: "/functions/v1/socket",
        prefix: "/functions/v1/",
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("adds a route's default headers only when the client sent none", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((incoming, response) => {
        response.end(
          JSON.stringify({ url: incoming.url, profile: incoming.headers["content-profile"] }),
        );
      });
      const backendAddress = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([
        {
          id: "graphql",
          prefix: "/graphql/v1",
          upstreamPrefix: "/rpc/graphql",
          addHeaders: { "content-profile": "graphql_public" },
          target: Effect.succeed(backendAddress),
        },
        {
          id: "mixed",
          prefix: "/mixed",
          upstreamPrefix: "/rpc/graphql",
          addHeaders: { "Content-Profile": "graphql_public" },
          target: Effect.succeed(backendAddress),
        },
      ]);
      const send = (headers: Readonly<Record<string, string>>, path = "/graphql/v1") =>
        request(proxy.port, path, new Uint8Array(), headers).pipe(
          Effect.provide(NodeHttpClient.layerNodeHttp),
          Effect.map(({ body }) => JSON.parse(new TextDecoder().decode(body))),
        );

      expect(yield* send({})).toEqual({ url: "/rpc/graphql", profile: "graphql_public" });
      expect(yield* send({ "Content-Profile": "private" })).toEqual({
        url: "/rpc/graphql",
        profile: "private",
      });
      expect(yield* send({ "content-profile": "private" }, "/mixed")).toEqual({
        url: "/rpc/graphql",
        profile: "private",
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "leaves CORS on the functions route to the function while other routes keep the gateway's",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const backend = createServer((incoming, response) => {
          if (incoming.headers.origin === "https://app.example.com")
            response.setHeader("access-control-allow-origin", "https://app.example.com");
          const vary = incoming.headers["x-backend-vary"];
          if (typeof vary === "string") response.setHeader("vary", vary);
          response.statusCode = incoming.method === "OPTIONS" ? 403 : 200;
          response.end(incoming.method);
        });
        const backendAddress = yield* listen(backend);
        const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
        const keys = {
          publishableKey: "sb_publishable_example",
          secretKey: "sb_secret_example",
          anonKey: "anon.jwt.value",
          serviceRoleKey: "service.role.jwt",
        };
        yield* proxy.setRoutes([
          ...(
            sharedRoutes(
              { service: "functions" },
              "http",
              keys,
              () => Effect.die("unused"),
              () => Effect.undefined,
            ) ?? []
          ).map((route) => ({ ...route, id: "functions", target: Effect.succeed(backendAddress) })),
          { id: "rest", prefix: "/rest/v1", target: Effect.succeed(backendAddress) },
        ]);
        const client = yield* HttpClient.HttpClient;
        const send = (
          method: "OPTIONS" | "POST",
          path: string,
          origin: string,
          headers: Record<string, string> = {},
        ) =>
          client.execute(
            HttpClientRequest.make(method)(`http://127.0.0.1:${proxy.port}${path}`).pipe(
              HttpClientRequest.setHeaders({ ...headers, origin }),
            ),
          );

        const preflight = yield* send("OPTIONS", "/functions/v1/fn", "https://other.example.com");
        expect(preflight.status).toBe(403);
        expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
        const denied = yield* send("POST", "/functions/v1/fn", "https://other.example.com");
        expect(yield* denied.text).toBe("POST");
        expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
        const allowed = yield* send("POST", "/functions/v1/fn", "https://app.example.com");
        expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.example.com");
        const rest = yield* send("OPTIONS", "/rest/v1/todos", "https://other.example.com");
        expect(rest.status).toBe(200);
        expect(rest.headers["access-control-allow-origin"]).toBe("*");
        expect(rest.headers["access-control-allow-methods"]).toBe(
          "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS,TRACE,CONNECT",
        );
        expect(rest.headers["access-control-allow-headers"]).toBe(
          "accept-profile,apikey,authorization,x-client-info",
        );
        const requested = yield* send("OPTIONS", "/rest/v1/todos", "https://other.example.com", {
          "access-control-request-headers": "authorization, x-custom-header",
        });
        expect(requested.headers["access-control-allow-headers"]).toBe(
          "authorization, x-custom-header",
        );
        const proxied = yield* send("POST", "/rest/v1/todos", "https://other.example.com");
        expect(yield* proxied.text).toBe("POST");
        expect(proxied.headers["access-control-allow-origin"]).toBe("https://other.example.com");
        expect(proxied.headers["access-control-allow-methods"]).toBeUndefined();
        expect(proxied.headers["vary"]).toBe("Origin");
        const originless = yield* client.execute(
          HttpClientRequest.post(`http://127.0.0.1:${proxy.port}/rest/v1/todos`),
        );
        expect(originless.headers["access-control-allow-origin"]).toBe("*");
        expect(originless.headers["vary"]).toBe("Origin");
        const merged = yield* send("POST", "/rest/v1/todos", "https://other.example.com", {
          "x-backend-vary": "accept-encoding",
        });
        expect(merged.headers["vary"]).toBe("accept-encoding, Origin");
        const wildcard = yield* send("POST", "/rest/v1/todos", "https://other.example.com", {
          "x-backend-vary": "*",
        });
        expect(wildcard.headers["vary"]).toBe("*");
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer))),
);

it.live("returns a gateway error naming the route and cause when a target cannot wake", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([
        {
          id: "rest",
          prefix: "/",
          target: Effect.fail(new ProxyError({ message: "readiness failed" })),
        },
        {
          id: "functions",
          prefix: "/functions/v1",
          upstreamCors: true,
          target: Effect.fail(new ProxyError({ message: "readiness failed" })),
        },
      ]);
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`http://127.0.0.1:${proxy.port}/`);
      expect(response.status).toBe(502);
      expect(response.headers["access-control-allow-origin"]).toBe("*");
      expect(yield* response.text).toBe("Bad Gateway");
      const functions = yield* client.get(`http://127.0.0.1:${proxy.port}/functions/v1/fn`);
      expect(functions.status).toBe(502);
      expect(functions.headers["access-control-allow-origin"]).toBe("*");
      expect(logs).toHaveLength(2);
      expect(logs[0]).toContain("Route rest request failed");
      expect(logs[0]).toContain("readiness failed");
      expect(logs[1]).toContain("Route functions request failed");
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureErrors(logs)),
    ),
  );
});

it.live("retries a bodyless request once when the upstream drops the connection unanswered", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const backend = droppingBackend(1);
      const address = yield* listen(backend.server);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "functions", prefix: "/", target: Effect.succeed(address) }]);
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`http://127.0.0.1:${proxy.port}/hello`);
      expect(response.status).toBe(200);
      expect(yield* response.text).toBe("recovered");
      expect(backend.connections()).toBe(2);
      // The only log is the retry warning; the masked failure never reaches the error level.
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("Route functions GET upstream failed before responding");
      expect(logs[0]).toMatch(/ECONNRESET|socket hang up/u);
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureWarnings(logs)),
    ),
  );
});

it.live("does not replay a request with a body when the upstream drops the connection", () => {
  const errors: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const backend = droppingBackend(1);
      const address = yield* listen(backend.server);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "functions", prefix: "/", target: Effect.succeed(address) }]);
      const response = yield* request(
        proxy.port,
        "/hello",
        new TextEncoder().encode("payload"),
        {},
        "GET",
      );
      expect(response.status).toBe(502);
      expect(backend.connections()).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("Route functions request failed");
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureErrors(errors)),
    ),
  );
});

/**
 * Keep-alive upstream that answers once per connection and resets any reused connection;
 * connections after `answered` are dropped unanswered.
 */
const oneRequestPerConnectionBackend = (answered = Number.POSITIVE_INFINITY) => {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    if (connections > answered) {
      socket.destroy();
      return;
    }
    let buffered = Buffer.alloc(0);
    let bodyEnd: number | undefined;
    let replied = false;
    socket.on("data", (chunk: Buffer) => {
      if (replied) {
        socket.resetAndDestroy();
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      if (bodyEnd === undefined) {
        const headerEnd = buffered.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const contentLength = Number(
          /content-length:\s*(\d+)/iu.exec(
            buffered.subarray(0, headerEnd).toString("latin1"),
          )?.[1] ?? 0,
        );
        bodyEnd = headerEnd + 4 + contentLength;
      }
      if (buffered.length < bodyEnd) return;
      replied = true;
      socket.write("HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok");
    });
  });
  return {
    connections: () => connections,
    listen: listen(server, {
      beforeClose: () => {
        for (const socket of sockets) socket.destroy();
      },
    }),
  };
};

it.live(
  "succeeds a second POST on a fresh-writes route when a keep-alive backend only answers the first request per connection",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const backend = oneRequestPerConnectionBackend();
        const address = yield* backend.listen;
        const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
        yield* proxy.setRoutes([
          { id: "mcp", prefix: "/", target: Effect.succeed(address), freshWrites: true },
        ]);
        const first = yield* request(proxy.port, "/mcp", new TextEncoder().encode("first-body"));
        expect(first.status).toBe(200);
        expect(new TextDecoder().decode(first.body)).toBe("ok");
        const second = yield* request(proxy.port, "/mcp", new TextEncoder().encode("second-body"));
        expect(second.status).toBe(200);
        expect(new TextDecoder().decode(second.body)).toBe("ok");
        expect(backend.connections()).toBe(2);
      }),
    ).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeHttpClient.layerNodeHttp))),
);

it.live(
  "retries a GET once on a fresh connection when its pooled connection resets unanswered",
  () => {
    const logs: Array<string> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const backend = oneRequestPerConnectionBackend();
        const address = yield* backend.listen;
        const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
        yield* proxy.setRoutes([{ id: "studio", prefix: "/", target: Effect.succeed(address) }]);
        const first = yield* request(proxy.port, "/", new Uint8Array(), {}, "GET");
        expect(first.status).toBe(200);
        const second = yield* request(proxy.port, "/", new Uint8Array(), {}, "GET");
        expect(second.status).toBe(200);
        expect(new TextDecoder().decode(second.body)).toBe("ok");
        expect(backend.connections()).toBe(2);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("Route studio GET upstream failed before responding, retrying");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureWarnings(logs)),
      ),
    );
  },
);

it.live("returns a gateway error when the fresh retry after a pooled reset also fails", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const backend = oneRequestPerConnectionBackend(1);
      const address = yield* backend.listen;
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "studio", prefix: "/", target: Effect.succeed(address) }]);
      const first = yield* request(proxy.port, "/", new Uint8Array(), {}, "GET");
      expect(first.status).toBe(200);
      const second = yield* request(proxy.port, "/", new Uint8Array(), {}, "GET");
      expect(second.status).toBe(502);
      expect(backend.connections()).toBe(2);
      expect(logs).toHaveLength(2);
      expect(logs[0]).toContain("Route studio GET upstream failed before responding, retrying");
      expect(logs[1]).toContain("Route studio request failed");
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureWarnings(logs)),
    ),
  );
});

it.live("delivers a pooled keyed POST once when the upstream resets after reading its body", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const bodies: Array<string> = [];
      let connections = 0;
      // Answers GETs on a keep-alive connection; resets after reading a POST body in full.
      const backend = createTcpServer((socket) => {
        connections += 1;
        socket.on("error", () => {});
        let buffered = Buffer.alloc(0);
        socket.on("data", (chunk: Buffer) => {
          buffered = Buffer.concat([buffered, chunk]);
          const headerEnd = buffered.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const head = buffered.subarray(0, headerEnd).toString("latin1");
          const bodyEnd = headerEnd + 4 + Number(/content-length:\s*(\d+)/iu.exec(head)?.[1] ?? 0);
          if (buffered.length < bodyEnd) return;
          const body = buffered.subarray(headerEnd + 4, bodyEnd).toString();
          buffered = buffered.subarray(bodyEnd);
          if (head.startsWith("GET ")) {
            socket.write(
              "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok",
            );
            return;
          }
          bodies.push(body);
          socket.resetAndDestroy();
        });
      });
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "rest", prefix: "/", target: Effect.succeed(address) }]);
      const pooled = yield* request(proxy.port, "/rest/v1/", new Uint8Array(), {}, "GET");
      expect(pooled.status).toBe(200);
      const post = yield* request(proxy.port, "/rest/v1/rpc", new TextEncoder().encode("insert"), {
        "idempotency-key": "insert",
      });
      expect(post.status).toBe(502);
      expect(bodies).toEqual(["insert"]);
      expect(connections).toBe(1);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("Route rest request failed");
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureWarnings(logs)),
    ),
  );
});

it.live("reuses one pooled upstream connection for sequential writes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const bodies: Array<string> = [];
      let connections = 0;
      const backend = createServer((incoming, outgoing) => {
        let body = "";
        incoming.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        incoming.once("end", () => {
          bodies.push(body);
          outgoing.end("ok");
        });
      });
      backend.on("connection", () => {
        connections += 1;
      });
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "rest", prefix: "/", target: Effect.succeed(address) }]);
      for (const body of ["one", "two", "three"]) {
        const response = yield* request(
          proxy.port,
          "/rest/v1/rpc/f",
          new TextEncoder().encode(body),
        );
        expect(response.status).toBe(200);
      }
      expect(bodies).toEqual(["one", "two", "three"]);
      expect(connections).toBe(1);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeHttpClient.layerNodeHttp))),
);

it.live("closes a pooled upstream connection whose write the client abandons mid-body", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const bodyStarted = yield* Deferred.make<void>();
      const pooledClosed = yield* Deferred.make<void>();
      const seen: Array<string> = [];
      let connections = 0;
      const backend = createServer((incoming, outgoing) => {
        let body = "";
        incoming.on("error", () => undefined);
        incoming.on("data", (chunk: Buffer) => {
          body += chunk.toString();
          if (incoming.url === "/upload") Deferred.doneUnsafe(bodyStarted, Effect.void);
        });
        incoming.once("end", () => {
          seen.push(`${incoming.url} ${body}`);
          outgoing.end("ok");
        });
      });
      backend.on("connection", (socket) => {
        connections += 1;
        if (connections === 1)
          socket.once("close", () => Deferred.doneUnsafe(pooledClosed, Effect.void));
      });
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "rest", prefix: "/", target: Effect.succeed(address) }]);
      const warm = yield* request(proxy.port, "/warm", new TextEncoder().encode("warm"));
      expect(warm.status).toBe(200);
      const client = yield* rawClient(
        proxy.port,
        "POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\npartial",
      );
      yield* Deferred.await(bodyStarted);
      yield* Effect.sync(() => client.resetAndDestroy());
      yield* Deferred.await(pooledClosed);
      for (const body of ["alpha", "beta"]) {
        const response = yield* request(proxy.port, "/next", new TextEncoder().encode(body));
        expect(response.status).toBe(200);
      }
      expect(seen).toEqual(["/warm warm", "/next alpha", "/next beta"]);
      expect(connections).toBe(2);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeHttpClient.layerNodeHttp))),
);

it.live("keeps a chunked DELETE body framed on its pooled upstream connection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen: Array<string> = [];
      let connections = 0;
      const backend = createServer((incoming, outgoing) => {
        let body = "";
        incoming.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        incoming.once("end", () => {
          seen.push(`${incoming.method} ${incoming.url} ${body}`);
          outgoing.end("ok");
        });
      });
      backend.on("connection", () => {
        connections += 1;
      });
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "rest", prefix: "/", target: Effect.succeed(address) }]);
      const body = '{"id":1}';
      const deleted = yield* Effect.callback<string, HttpProxyTestError>((resume) => {
        const socket = new Socket();
        let text = "";
        socket.on("data", (chunk: Buffer) => {
          text += chunk.toString("latin1");
        });
        socket.once("close", () => resume(Effect.succeed(text)));
        socket.once("error", (cause) =>
          resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause }))),
        );
        socket.connect(proxy.port, "127.0.0.1", () =>
          socket.write(
            "DELETE /items HTTP/1.1\r\nHost: x\r\nConnection: close\r\n" +
              `Transfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`,
          ),
        );
        return Effect.sync(() => socket.destroy());
      });
      expect(deleted).toMatch(/^HTTP\/1\.1 200 /u);
      const next = yield* request(proxy.port, "/next", new Uint8Array(), {}, "GET");
      expect(next.status).toBe(200);
      expect(seen).toEqual(['DELETE /items {"id":1}', "GET /next "]);
      expect(connections).toBe(1);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeHttpClient.layerNodeHttp))),
);

it.live("reuses pooled upstream connections across thousands of concurrent requests", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let connections = 0;
      const backend = createServer((incoming, outgoing) => {
        incoming.resume();
        incoming.once("end", () => outgoing.end(incoming.url));
      });
      backend.on("connection", () => {
        connections += 1;
      });
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "rest", prefix: "/", target: Effect.succeed(address) }]);
      const responses = yield* Effect.forEach(
        Array.from({ length: 3000 }, (_, index) => index),
        (index) =>
          request(proxy.port, `/rest/v1/items?id=eq.${index}`, new Uint8Array(), {}, "GET").pipe(
            Effect.map((response) => ({
              index,
              status: response.status,
              body: new TextDecoder().decode(response.body),
            })),
          ),
        { concurrency: 16 },
      );
      expect(
        responses.filter(
          ({ index, status, body }) => status !== 200 || body !== `/rest/v1/items?id=eq.${index}`,
        ),
      ).toEqual([]);
      expect(connections).toBeLessThan(100);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeHttpClient.layerNodeHttp))),
);

it.live(
  "does not replay a bodyless non-idempotent request when the upstream drops the connection",
  () => {
    const errors: Array<string> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const backend = droppingBackend(1);
        const address = yield* listen(backend.server);
        const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
        yield* proxy.setRoutes([{ id: "functions", prefix: "/", target: Effect.succeed(address) }]);
        const response = yield* request(proxy.port, "/hello", new Uint8Array());
        expect(response.status).toBe(502);
        expect(backend.connections()).toBe(1);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain("Route functions request failed");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureErrors(errors)),
      ),
    );
  },
);

it.live("gives up after a single retry when the upstream keeps dropping connections", () => {
  const errors: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const backend = droppingBackend(Number.POSITIVE_INFINITY);
      const address = yield* listen(backend.server);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([{ id: "functions", prefix: "/", target: Effect.succeed(address) }]);
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`http://127.0.0.1:${proxy.port}/hello`);
      expect(response.status).toBe(502);
      expect(yield* response.text).toBe("Bad Gateway");
      expect(backend.connections()).toBe(2);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("Route functions request failed");
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureErrors(errors)),
    ),
  );
});

it.live(
  "re-resolves the backend on retry instead of reaching a listener that reused the invalidated address",
  () => {
    const logs: Array<string> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const recovered = createServer((_request, response) => response.end("recovered"));
        const recoveredAddress = yield* listen(recovered);

        let foreignConnections = 0;
        let resolveInvalidated: (() => void) | undefined;
        // One address plays the real backend for the connection that is retried, then the
        // address's next owner for any later one, without an OS-level close/rebind race.
        let role: "backend" | "foreign" = "backend";
        const shared = createTcpServer((socket) => {
          if (role === "backend") {
            role = "foreign";
            socket.destroy();
            resolveInvalidated?.();
          } else {
            foreignConnections += 1;
            socket.destroy();
          }
        });
        const sharedAddress = yield* listen(shared);

        const invalidated = yield* Deferred.make<void>();
        yield* Effect.callback<void, never>((resume) => {
          resolveInvalidated = () => resume(Effect.void);
          return Effect.void;
        }).pipe(Effect.andThen(Deferred.succeed(invalidated, undefined)), Effect.forkScoped);

        let attempts = 0;
        const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
        yield* proxy.setRoutes([
          {
            id: "retry-target",
            prefix: "/",
            target: Effect.gen(function* () {
              attempts += 1;
              if (attempts === 1) return sharedAddress;
              yield* Deferred.await(invalidated);
              return recoveredAddress;
            }),
          },
        ]);

        const client = yield* HttpClient.HttpClient;
        const response = yield* client.get(`http://127.0.0.1:${proxy.port}/hello`);
        expect(response.status).toBe(200);
        expect(yield* response.text).toBe("recovered");
        expect(foreignConnections).toBe(0);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain(
          "Route retry-target GET upstream failed before responding, retrying",
        );
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureWarnings(logs)),
      ),
    );
  },
);

it.live("closes an upgrade naming the route and cause when a target cannot wake", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      yield* proxy.setRoutes([
        {
          id: "realtime",
          prefix: "/socket",
          target: Effect.fail(new ProxyError({ message: "wake failed" })),
        },
      ]);
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => new Socket()),
        (value) => Effect.sync(() => value.destroy()),
      );
      const received: Array<Buffer> = [];
      yield* Effect.callback<void, HttpProxyTestError>((resume) => {
        socket.on("data", (chunk: Buffer) => received.push(chunk));
        // A destroyed upgrade reaches the client as a reset, which closes the socket either way.
        socket.on("error", () => undefined);
        socket.once("close", () => resume(Effect.void));
        socket.connect(proxy.port, "127.0.0.1", () =>
          socket.write(
            "GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
          ),
        );
        return Effect.void;
      }).pipe(Effect.timeout("5 seconds"));
      expect(Buffer.concat(received)).toHaveLength(0);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("Route realtime upgrade failed");
      expect(logs[0]).toContain("wake failed");
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, captureErrors(logs))));
});

it.live("disconnects a pending upstream response quietly when its client closes", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer();
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const released = yield* Deferred.make<void>();
      yield* proxy.setRoutes([
        {
          id: "pending",
          prefix: "/",
          target: Effect.acquireRelease(Effect.succeed(address), () =>
            Deferred.succeed(released, undefined),
          ),
        },
      ]);
      yield* Effect.callback<void, HttpProxyTestError>((resume) => {
        const client = new Socket();
        client.on("error", (cause) =>
          resume(Effect.fail(new HttpProxyTestError({ message: cause.message }))),
        );
        backend.once("request", (_request, response) => {
          response.once("close", () => resume(Effect.void));
          client.destroy();
        });
        client.connect(proxy.port, "127.0.0.1", () =>
          client.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"),
        );
        return Effect.sync(() => client.destroy());
      }).pipe(Effect.timeout("5 seconds"));
      yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));
      expect(logs).toEqual([]);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, captureErrors(logs))));
});

it.live("sends an early upstream rejection while the client is still uploading its body", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((_request, response) => {
        response.writeHead(413, { "content-length": "0" });
        response.end();
      });
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const released = yield* Deferred.make<void>();
      yield* proxy.setRoutes([
        {
          id: "upload",
          prefix: "/",
          target: Effect.acquireRelease(Effect.succeed(address), () =>
            Deferred.succeed(released, undefined),
          ),
        },
      ]);
      const client = yield* Effect.acquireRelease(
        Effect.sync(() => new Socket()),
        (socket) => Effect.sync(() => socket.destroy()),
      );
      const head = yield* Effect.callback<string, HttpProxyTestError>((resume) => {
        let received = "";
        client.on("error", (cause) =>
          resume(Effect.fail(new HttpProxyTestError({ message: cause.message }))),
        );
        client.on("data", (chunk: Buffer) => {
          received += chunk.toString();
          if (received.includes("\r\n\r\n")) resume(Effect.succeed(received));
        });
        client.connect(proxy.port, "127.0.0.1", () =>
          client.write(
            "POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\nhalf-",
          ),
        );
      }).pipe(Effect.timeout("5 seconds"));
      expect(head).toMatch(/^HTTP\/1\.1 413 /);
      expect(yield* Deferred.isDone(released)).toBe(false);
      client.write("body!");
      yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("completes an early chunked rejection when the client stops uploading its body", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((_request, response) => {
        response.writeHead(413);
        response.write("rejected");
        response.end();
      });
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const released = yield* Deferred.make<void>();
      yield* proxy.setRoutes([
        {
          id: "upload",
          prefix: "/",
          target: Effect.acquireRelease(Effect.succeed(address), () =>
            Deferred.succeed(released, undefined),
          ),
        },
      ]);
      const client = yield* Effect.acquireRelease(
        Effect.sync(() => new Socket()),
        (socket) => Effect.sync(() => socket.destroy()),
      );
      const received = yield* Effect.callback<string, HttpProxyTestError>((resume) => {
        let received = "";
        client.on("error", (cause) =>
          resume(Effect.fail(new HttpProxyTestError({ message: cause.message }))),
        );
        client.on("data", (chunk: Buffer) => {
          received += chunk.toString();
          if (received.endsWith("0\r\n\r\n")) resume(Effect.succeed(received));
        });
        client.connect(proxy.port, "127.0.0.1", () =>
          client.write(
            "POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\nhalf-",
          ),
        );
      }).pipe(Effect.timeout("10 seconds"));
      expect(received).toMatch(/^HTTP\/1\.1 413 /);
      expect(received).toContain("rejected");
      yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("stays quiet when a client closes after receiving part of the response", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((incoming, outgoing) => {
        incoming.resume();
        outgoing.writeHead(200, { "content-type": "application/octet-stream" });
        outgoing.write("first-chunk");
      });
      const address = yield* listen(backend);
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const released = yield* Deferred.make<void>();
      yield* proxy.setRoutes([
        {
          id: "streaming",
          prefix: "/",
          target: Effect.acquireRelease(Effect.succeed(address), () =>
            Deferred.succeed(released, undefined),
          ),
        },
      ]);
      const client = yield* Effect.acquireRelease(
        Effect.sync(() => new Socket()),
        (socket) => Effect.sync(() => socket.destroy()),
      );
      yield* Effect.callback<void, HttpProxyTestError>((resume) => {
        // Closing mid-response reaches the client as a reset, which is the disconnect under test.
        client.on("error", () => undefined);
        const onData = (chunk: Buffer) => {
          if (!chunk.includes("first-chunk")) return;
          client.destroy();
          resume(Effect.void);
        };
        client.on("data", onData);
        client.connect(proxy.port, "127.0.0.1", () =>
          client.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"),
        );
        return Effect.sync(() => client.off("data", onData));
      }).pipe(Effect.timeout("5 seconds"));
      yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));
      expect(logs).toEqual([]);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, captureErrors(logs))));
});

it.live("releases a waiting WebSocket target quietly when its client resets", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
      const acquiring = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      yield* proxy.setRoutes([
        {
          id: "socket",
          prefix: "/socket",
          target: Effect.acquireRelease(Deferred.succeed(acquiring, undefined), () =>
            Deferred.succeed(released, undefined),
          ).pipe(Effect.andThen(Effect.never)),
        },
      ]);
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => new Socket()),
        (value) => Effect.sync(() => value.destroy()),
      );
      yield* Effect.callback<void, HttpProxyTestError>((resume) => {
        socket.on("error", (cause) =>
          resume(Effect.fail(new HttpProxyTestError({ message: cause.message }))),
        );
        socket.connect(proxy.port, "127.0.0.1", () => {
          socket.write(
            "GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
          );
          resume(Effect.void);
        });
        return Effect.void;
      });
      yield* Deferred.await(acquiring);
      yield* Effect.sync(() => socket.resetAndDestroy());
      yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));
      expect(logs).toEqual([]);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, captureErrors(logs))));
});

/** Opens a raw client connection that has written `text`. */
const rawClient = (port: number, text: string) =>
  Effect.acquireRelease(
    Effect.callback<Socket, HttpProxyTestError>((resume) => {
      const socket = new Socket();
      const onConnectError = (cause: Error) => {
        socket.destroy();
        resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause })));
      };
      socket.once("error", onConnectError);
      socket.connect(port, "127.0.0.1", () => {
        socket.off("error", onConnectError);
        // Tests reset these connections on purpose.
        socket.on("error", () => undefined);
        socket.write(text);
        resume(Effect.succeed(socket));
      });
      return Effect.sync(() => socket.destroy());
    }),
    (socket) => Effect.sync(() => socket.destroy()),
  );

const upgradeRequest = (path: string) =>
  `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;

/** Sends a raw upgrade request and waits until the proxy closes the connection. */
const rawUpgrade = (port: number, path: string) =>
  rawClient(port, upgradeRequest(path)).pipe(
    Effect.flatMap((socket) =>
      Effect.callback<void>((resume) => {
        socket.once("close", () => resume(Effect.void));
        // Drains any answer so an upstream's graceful end reaches the client as a close.
        socket.resume();
        if (socket.destroyed) resume(Effect.void);
      }),
    ),
    Effect.timeout("5 seconds"),
  );

/** Writes `text`, if any, on a raw client connection and waits for the next response head. */
const responseHead = (socket: Socket, text?: string) =>
  Effect.callback<string, HttpProxyTestError>((resume) => {
    let received = "";
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      received += chunk.toString();
      if (!received.includes("\r\n\r\n")) return;
      cleanup();
      resume(Effect.succeed(received));
    };
    const onClose = () => {
      cleanup();
      resume(Effect.fail(new HttpProxyTestError({ message: "Gateway closed the connection" })));
    };
    socket.on("data", onData);
    socket.once("close", onClose);
    if (socket.destroyed) onClose();
    else if (text !== undefined) socket.write(text);
    return Effect.sync(cleanup);
  }).pipe(Effect.timeout("5 seconds"));

it.live(
  "answers a client that reuses its connection after stalling past the advertised keep-alive",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const proxy = yield* makeHttpProxy({ host: "127.0.0.1", port: 0 });
        const get = "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
        const socket = yield* rawClient(proxy.port, get);
        expect(yield* responseHead(socket)).toMatch(/keep-alive: timeout=5\r\n/iu);
        /* Real time: the idle gap must outlast the runtime's default 6 s close. */
        yield* Effect.sleep("7 seconds");
        expect(yield* responseHead(socket, get)).toMatch(/^HTTP\/1\.1 404 /u);
      }),
    ),
);

it.live(
  "records each request once with its sent status, body bytes and redacted credentials",
  () => {
    const logs: Array<string> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const backend = createServer((request, response) => {
          request.resume();
          if (request.url?.startsWith("/ok")) response.end("hello");
          else {
            response.statusCode = 404;
            response.end("nope");
          }
        });
        const backendAddress = yield* listen(backend);
        const accesses = yield* Queue.unbounded<HttpAccess>();
        const proxy = yield* makeHttpProxy({
          host: "127.0.0.1",
          port: 0,
          onAccess: (access) => Queue.offer(accesses, access),
        });
        yield* proxy.setRoutes([
          {
            id: "api",
            prefix: "/api",
            upstreamPrefix: "/",
            target: Effect.succeed(backendAddress),
          },
          {
            id: "down",
            prefix: "/down",
            target: Effect.fail(new ProxyError({ message: "wake failed" })),
          },
        ]);
        const get = (path: string, headers: Readonly<Record<string, string>> = {}) =>
          request(proxy.port, path, new Uint8Array(), headers, "GET").pipe(
            Effect.map(({ status }) => status),
          );

        const statuses = [
          yield* get("/api/ok?select=*&apikey=sb_secret_x", {
            "user-agent": "proxy-test/1",
            referer: "http://127.0.0.1:54321/x?token=t1&select=*",
          }),
          yield* get("/api/missing"),
          yield* get("/elsewhere"),
          yield* get("/down/thing"),
        ];
        const recorded = yield* Queue.takeN(accesses, 4);

        expect(statuses).toEqual([200, 404, 404, 502]);
        expect(recorded.toSorted((left, right) => left.time - right.time)).toEqual([
          {
            time: expect.any(Number),
            client: "127.0.0.1",
            method: "GET",
            target: "/api/ok?select=*&apikey=redacted",
            protocol: "HTTP/1.1",
            status: 200,
            bytes: 5,
            referer: "http://127.0.0.1:54321/x?token=redacted&select=*",
            userAgent: "proxy-test/1",
            durationMillis: expect.any(Number),
          },
          expect.objectContaining({ target: "/api/missing", status: 404, bytes: 4 }),
          expect.objectContaining({ target: "/elsewhere", status: 404, bytes: 9 }),
          expect.objectContaining({ target: "/down/thing", status: 502, bytes: 11 }),
        ]);

        // A later sentinel request proves none of the four requests above recorded twice.
        const sentinelStatus = yield* get("/api/ok?select=sentinel");
        const sentinel = yield* Queue.take(accesses);
        expect(sentinelStatus).toBe(200);
        expect(sentinel).toMatchObject({ target: "/api/ok?select=sentinel" });
        expect(yield* Queue.size(accesses)).toBe(0);

        yield* request(proxy.port, "/elsewhere", new Uint8Array(), {}, "HEAD");
        const unroutedHead = yield* Queue.take(accesses);
        yield* request(proxy.port, "/down/thing", new Uint8Array(), {}, "HEAD");
        const failedHead = yield* Queue.take(accesses);
        expect(unroutedHead).toMatchObject({ method: "HEAD", status: 404, bytes: 0 });
        expect(failedHead).toMatchObject({ method: "HEAD", status: 502, bytes: 0 });
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeServices.layer, captureErrors(logs)),
      ),
    );
  },
);

it.live("drops both sides quietly when a client half-closes before the handshake", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const upgradeReceived = yield* Deferred.make<void>();
      const upstreamClosed = yield* Deferred.make<void>();
      const silent = createTcpServer((connection) => {
        connection.on("error", () => undefined);
        connection.once("data", () => Deferred.doneUnsafe(upgradeReceived, Effect.void));
        connection.once("close", () => Deferred.doneUnsafe(upstreamClosed, Effect.void));
      });
      const silentAddress = yield* listen(silent);
      const accesses = yield* Queue.unbounded<HttpAccess>();
      const proxy = yield* makeHttpProxy({
        host: "127.0.0.1",
        port: 0,
        onAccess: (access) => Queue.offer(accesses, access),
      });
      yield* proxy.setRoutes([
        { id: "silent", prefix: "/silent", target: Effect.succeed(silentAddress) },
      ]);
      const client = yield* rawClient(proxy.port, upgradeRequest("/silent"));
      yield* Deferred.await(upgradeReceived).pipe(Effect.timeout("5 seconds"));

      client.resume();
      client.end();

      yield* closed(client).pipe(Effect.timeout("5 seconds"));
      yield* Deferred.await(upstreamClosed).pipe(Effect.timeout("5 seconds"));
      expect(yield* Queue.take(accesses)).toMatchObject({ target: "/silent", status: 499 });
      expect(logs).toEqual([]);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, captureErrors(logs))));
});

it.live("records WebSocket upgrades at the handshake with the status sent to the client", () => {
  const logs: Array<string> = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer();
      const sockets = new WebSocketServer({ server: backend });
      const backendAddress = yield* listen(backend, { beforeClose: () => sockets.close() });
      const upgradeReceived = yield* Deferred.make<void>();
      const silent = createTcpServer((connection) => {
        connection.on("error", () => undefined);
        connection.once("data", () => Deferred.doneUnsafe(upgradeReceived, Effect.void));
      });
      const silentAddress = yield* listen(silent);
      // Answers with an interim 1xx before the final handshake status, in separate writes.
      const interim = createTcpServer((connection) => {
        connection.on("error", () => undefined);
        connection.once("data", (chunk: Buffer) => {
          const upgrading = chunk.toString("latin1").startsWith("GET /interim/upgrade ");
          connection.write(
            upgrading
              ? "HTTP/1.1 103 Early Hints\r\nLink: </app.css>; rel=preload\r\n\r\n"
              : "HTTP/1.1 100 Continue\r\n\r\n",
          );
          connection.end(
            upgrading
              ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
              : "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
          );
        });
      });
      const interimAddress = yield* listen(interim);
      // Accepts the upgrade with headers past the proxy's status-reading limit and stays open.
      const padded = createTcpServer((connection) => {
        connection.on("error", () => undefined);
        connection.once("data", () =>
          connection.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Padding: ${"a".repeat(9 * 1024)}\r\n\r\n`,
          ),
        );
      });
      const paddedAddress = yield* listen(padded);
      // Answers with something that is not HTTP and stays open.
      const garbled = createTcpServer((connection) => {
        connection.on("error", () => undefined);
        connection.once("data", () => connection.write("SSH-2.0-OpenSSH_9.9\r\n"));
      });
      const garbledAddress = yield* listen(garbled);
      const accesses = yield* Queue.unbounded<HttpAccess>();
      const proxy = yield* makeHttpProxy({
        host: "127.0.0.1",
        port: 0,
        onAccess: (access) => Queue.offer(accesses, access),
      });
      yield* proxy.setRoutes([
        { id: "ws", prefix: "/socket", target: Effect.succeed(backendAddress) },
        { id: "silent", prefix: "/silent", target: Effect.succeed(silentAddress) },
        { id: "interim", prefix: "/interim", target: Effect.succeed(interimAddress) },
        { id: "padded", prefix: "/padded", target: Effect.succeed(paddedAddress) },
        { id: "garbled", prefix: "/garbled", target: Effect.succeed(garbledAddress) },
        {
          id: "down",
          prefix: "/down",
          target: Effect.fail(new ProxyError({ message: "wake failed" })),
        },
      ]);
      const client = yield* Effect.acquireRelease(
        Effect.callback<WebSocket, HttpProxyTestError>((resume) => {
          const socket = new WebSocket(
            `ws://127.0.0.1:${proxy.port}/socket?apikey=sb_publishable_x&vsn=2.0.0`,
          );
          socket.once("open", () => resume(Effect.succeed(socket)));
          socket.once("error", (cause) =>
            resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause }))),
          );
        }),
        (socket) => Effect.sync(() => socket.terminate()),
      ).pipe(Effect.timeout("5 seconds"));

      const opened = yield* Queue.take(accesses);

      expect(client.readyState).toBe(WebSocket.OPEN);
      expect(opened).toMatchObject({
        method: "GET",
        target: "/socket?apikey=redacted&vsn=2.0.0",
        status: 101,
      });
      expect(opened.bytes).toBeUndefined();

      yield* rawUpgrade(proxy.port, "/elsewhere");
      expect(yield* Queue.take(accesses)).toMatchObject({ target: "/elsewhere", status: 404 });
      yield* rawUpgrade(proxy.port, "/down");
      expect(yield* Queue.take(accesses)).toMatchObject({ target: "/down", status: 502 });
      yield* rawUpgrade(proxy.port, "/interim/forbidden");
      expect(yield* Queue.take(accesses)).toMatchObject({
        target: "/interim/forbidden",
        status: 403,
      });
      yield* rawUpgrade(proxy.port, "/interim/upgrade");
      expect(yield* Queue.take(accesses)).toMatchObject({
        target: "/interim/upgrade",
        status: 101,
      });

      const open = yield* rawClient(proxy.port, upgradeRequest("/padded"));
      expect(yield* Queue.take(accesses)).toMatchObject({ target: "/padded", status: 101 });
      open.destroy();

      const relaying = yield* rawClient(proxy.port, upgradeRequest("/garbled"));
      expect(yield* Queue.take(accesses)).toMatchObject({ target: "/garbled", status: 502 });
      relaying.destroy();

      const leaving = yield* rawClient(proxy.port, upgradeRequest("/silent"));
      yield* Deferred.await(upgradeReceived);
      leaving.destroy();
      expect(yield* Queue.take(accesses)).toMatchObject({ target: "/silent", status: 499 });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeServices.layer, captureErrors(logs))));
});

it.live("records no body bytes for a client that left before its response completed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((request, response) => {
        request.resume();
        response.writeHead(200);
        response.write("first chunk");
      });
      const backendAddress = yield* listen(backend, {
        beforeClose: () => backend.closeAllConnections(),
      });
      const acquiring = yield* Deferred.make<void>();
      const accesses = yield* Queue.unbounded<HttpAccess>();
      const proxy = yield* makeHttpProxy({
        host: "127.0.0.1",
        port: 0,
        onAccess: (access) => Queue.offer(accesses, access),
      });
      yield* proxy.setRoutes([
        {
          id: "waking",
          prefix: "/waking",
          target: Deferred.succeed(acquiring, undefined).pipe(Effect.andThen(Effect.never)),
        },
        { id: "streaming", prefix: "/streaming", target: Effect.succeed(backendAddress) },
      ]);

      const waiting = yield* rawClient(
        proxy.port,
        "GET /waking HTTP/1.1\r\nHost: localhost\r\n\r\n",
      );
      yield* Deferred.await(acquiring);
      waiting.destroy();
      const beforeHeaders = yield* Queue.take(accesses).pipe(Effect.timeout("5 seconds"));
      const reading = yield* rawClient(
        proxy.port,
        "GET /streaming HTTP/1.1\r\nHost: localhost\r\n\r\n",
      );
      yield* Effect.callback<void>((resume) => {
        reading.once("data", () => resume(Effect.void));
      });
      reading.destroy();
      const midBody = yield* Queue.take(accesses).pipe(Effect.timeout("5 seconds"));

      expect(beforeHeaders).toMatchObject({ target: "/waking", status: 499 });
      expect(beforeHeaders.bytes).toBeUndefined();
      expect(midBody).toMatchObject({ target: "/streaming", status: 200 });
      expect(midBody.bytes).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("answers and releases targets while the access sink is stalled", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const backend = createServer((request, response) => {
        request.resume();
        response.end("ok");
      });
      const backendAddress = yield* listen(backend);
      const released = yield* Queue.unbounded<void>();
      const proxy = yield* makeHttpProxy({
        host: "127.0.0.1",
        port: 0,
        onAccess: () => Effect.never,
      });
      yield* proxy.setRoutes([
        {
          id: "api",
          prefix: "/api",
          target: Effect.acquireRelease(Effect.succeed(backendAddress), () =>
            Queue.offer(released, undefined),
          ),
        },
      ]);

      const statuses = yield* Effect.forEach(
        Array.from({ length: 20 }, (_, index) => `/api/${index}`),
        (path) =>
          request(proxy.port, path, new Uint8Array(), {}, "GET").pipe(
            Effect.map(({ status }) => status),
          ),
        { concurrency: 5 },
      ).pipe(Effect.timeout("10 seconds"));

      expect(statuses).toEqual(Array.from({ length: 20 }, () => 200));
      expect(yield* Queue.takeN(released, 20).pipe(Effect.timeout("5 seconds"))).toHaveLength(20);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpClient.layerNodeHttp, NodeServices.layer))),
);

it.live("records and releases a request whose client resets after the full body was sent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const bodySent = yield* Deferred.make<void>();
      const body = new Uint8Array(256 * 1024).fill(65);
      const backend = createServer((request, response) => {
        request.resume();
        response.once("finish", () => Deferred.doneUnsafe(bodySent, Effect.void));
        response.end(body);
      });
      const backendAddress = yield* listen(backend, {
        beforeClose: () => backend.closeAllConnections(),
      });
      const released = yield* Deferred.make<void>();
      const accesses = yield* Queue.unbounded<HttpAccess>();
      const proxy = yield* makeHttpProxy({
        host: "127.0.0.1",
        port: 0,
        onAccess: (access) => Queue.offer(accesses, access),
      });
      yield* proxy.setRoutes([
        {
          id: "api",
          prefix: "/api",
          target: Effect.acquireRelease(Effect.succeed(backendAddress), () =>
            Deferred.succeed(released, undefined),
          ),
        },
      ]);

      // The client stops reading after its first bytes; socket buffers decide how much of the
      // body the proxy flushed before the reset, so the record holds the whole body or no count.
      const client = yield* rawClient(
        proxy.port,
        "GET /api/full HTTP/1.1\r\nHost: localhost\r\n\r\n",
      );
      const firstBytes = Effect.callback<void>((resume) => {
        client.once("data", () => {
          client.pause();
          resume(Effect.void);
        });
      });
      yield* Effect.all([firstBytes, Deferred.await(bodySent)], { concurrency: "unbounded" }).pipe(
        Effect.timeout("5 seconds"),
      );
      client.resetAndDestroy();
      const recorded = yield* Queue.take(accesses).pipe(Effect.timeout("5 seconds"));
      yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"));

      expect(recorded).toMatchObject({ target: "/api/full", status: 200 });
      expect([undefined, body.length]).toContain(recorded.bytes);
      expect(yield* Queue.size(accesses)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const testPair = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const certs = path.join(import.meta.dirname, "..", "tests", "certs");
  return {
    cert: yield* fs.readFileString(path.join(certs, "trusted.crt")),
    key: yield* fs.readFileString(path.join(certs, "localhost.key")),
  };
});

/* Writes `head` over plain TCP or TLS to the proxy at `host` and answers with every byte it sent
   back. */
const exchange = (port: number, head: string, ca?: string, host = "127.0.0.1") =>
  Effect.callback<string, HttpProxyTestError>((resume) => {
    let text = "";
    const socket =
      ca === undefined
        ? new Socket().connect(port, host, () => socket.write(head))
        : tlsConnect({ host, port, ca, servername: "localhost" }, () => socket.write(head));
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
    });
    socket.once("close", () => resume(Effect.succeed(text)));
    socket.once("error", () => resume(Effect.succeed(text)));
    return Effect.sync(() => socket.destroy());
  });

it.live("serves TLS to every peer and plain HTTP on the same port only from loopback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cert, key } = yield* testPair;
      const lan = yield* externalAddress;
      const backend = yield* listen(
        createServer((incoming, outgoing) =>
          outgoing.end(
            `proto=${headerOf(incoming.headers["x-forwarded-proto"])} port=${headerOf(incoming.headers["x-forwarded-port"])}`,
          ),
        ),
      );
      const proxy = yield* makeHttpProxy({ host: "0.0.0.0", port: 0, tls: { cert, key } });
      yield* proxy.setRoutes([
        { id: "api", prefix: "/api", gateway: true, target: Effect.succeed(backend) },
        {
          id: "file",
          prefix: "/email",
          file: () => Effect.succeed(new TextEncoder().encode("file marker")),
        },
      ]);
      const at = (host: string, target = "/x", ...lines: Array<string>) =>
        [`GET ${target} HTTP/1.1`, `Host: ${host}`, ...lines, "Connection: close", "", ""].join(
          "\r\n",
        );
      const local = `127.0.0.1:${proxy.port}`;

      expect(yield* exchange(proxy.port, at(local), cert)).toMatch(/^HTTP\/1\.1 404 /u);
      expect(yield* exchange(proxy.port, at(local, "/api"), cert)).toMatch(
        new RegExp(`proto=https port=${proxy.port}$`, "u"),
      );
      expect(yield* exchange(proxy.port, at("evil.example", "/api"), cert)).toMatch(
        new RegExp(`proto=https port=${proxy.port}$`, "u"),
      );
      expect(yield* exchange(proxy.port, at(local, "/api"))).toMatch(
        new RegExp(`proto=http port=${proxy.port}$`, "u"),
      );
      /* A peer on this host's LAN address gets no plain byte, but TLS from the same address. */
      expect(yield* exchange(proxy.port, at(local, "/api"), undefined, lan)).toBe("");
      expect(yield* exchange(proxy.port, at(local, "/api"), cert, lan)).toMatch(
        new RegExp(`proto=https port=${proxy.port}$`, "u"),
      );
      /* `pg_net` SQL may name the bridge gateway or this host by IP. */
      expect(yield* exchange(proxy.port, at(`172.17.0.1:${proxy.port}`, "/api"))).toMatch(
        new RegExp(`proto=http port=${proxy.port}$`, "u"),
      );
      const browser = ["Origin: http://evil.example", "Sec-Fetch-Site: cross-site"];
      expect(yield* exchange(proxy.port, at(local, "/api", ...browser))).toMatch(
        new RegExp(`proto=http port=${proxy.port}$`, "u"),
      );
      expect(yield* exchange(proxy.port, at(local, "/email/invite"))).toContain("file marker");
      const overTls = yield* exchange(proxy.port, at(local, "/email/invite"), cert);
      expect(overTls).toMatch(/^HTTP\/1\.1 404 /u);
      expect(overTls).not.toContain("file marker");
      for (const head of [
        at(`evil.example:${proxy.port}`, "/api"),
        at("127.0.0.1", "/api"),
        at(`localhost:${proxy.port + 1}`, "/api"),
        at(`evil.example:${proxy.port}`, "/api", "Upgrade: websocket", "Connection: Upgrade"),
      ])
        expect(yield* exchange(proxy.port, head), head).toMatch(/^HTTP\/1\.1 421 /u);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("answers 403 to a non-loopback peer on joined internal routes, and serves loopback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lan = yield* externalAddress;
      const backend = yield* listen(
        createServer((_incoming, outgoing) => outgoing.end("reached the service")),
      );
      const proxy = yield* makeHttpProxy({ host: "0.0.0.0", port: 0 });
      yield* proxy.setRoutes([
        ...(["pgmeta", "analytics", "pooler"] as const).flatMap((service) =>
          (joinRoutes({ service }, "http") ?? []).map((route) => ({
            ...route,
            id: service,
            gateway: true,
            target: Effect.succeed(backend),
          })),
        ),
        { id: "mcp", prefix: "/mcp", gateway: true, target: Effect.succeed(backend) },
      ]);
      const get = (path: string) =>
        `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`;

      for (const path of ["/pg/query", "/analytics/v1/health", "/pooler/v2/tenants"]) {
        expect(yield* exchange(proxy.port, get(path)), path).toContain("reached the service");
        expect(yield* exchange(proxy.port, get(path), undefined, lan), path).toMatch(
          /^HTTP\/1\.1 403 /u,
        );
        expect(yield* exchange(proxy.port, upgradeRequest(path), undefined, lan), path).toBe("");
      }
      expect(yield* exchange(proxy.port, get("/mcp"), undefined, lan)).toContain(
        "reached the service",
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

class RoutedPeerError extends Data.TaggedError("RoutedPeerError")<{ readonly message: string }> {}

/* docker0's IPv4, when sudo works without a password, curl is installed and docker0 holds a /16
   or wider IPv4 network to carve a /24 from. */
const routedPrerequisites = Effect.gen(function* () {
  const sudo = yield* runCommand("sudo", ["-n", "true"]);
  const curl = yield* runCommand("curl", ["--version"]);
  const address = yield* runCommand("ip", ["-4", "-o", "addr", "show", "docker0"]);
  const [, gateway, prefix] = /\binet (\d+\.\d+\.\d+\.\d+)\/(\d+)/u.exec(address.stdout) ?? [];
  if (sudo.code !== 0 || curl.code !== 0 || gateway === undefined || Number(prefix) > 16)
    return undefined;
  return gateway;
}).pipe(Effect.orElseSucceed(() => undefined));

const routedGateway =
  process.platform === "linux"
    ? await Effect.runPromise(routedPrerequisites.pipe(Effect.provide(NodeServices.layer)))
    : undefined;
const ci = Effect.runSync(onCi);

/* A network namespace whose veth peer holds `<a.b>.<n>.5/24` inside docker0's network, `<n>` taken
   from its id, routed to this host by a narrower /24 on `<a.b>.<n>.1`. Its exact netns and links
   are removed when the scope closes, and the close fails when any is left. `exec` runs a command
   inside it as root. */
const routedNamespace = (gateway: string) =>
  Effect.gen(function* () {
    const id = randomUUID().slice(0, 8);
    const namespace = `sbt-${id}`;
    const hostSide = `sbh${id}`;
    const peerSide = `sbp${id}`;
    const [first, second] = gateway.split(".");
    const subnet = `${first}.${second}.${100 + (Number.parseInt(id.slice(0, 2), 16) % 150)}`;
    const inside = ["ip", "netns", "exec", namespace];
    const steps = [
      ["ip", "netns", "add", namespace],
      ["ip", "link", "add", hostSide, "type", "veth", "peer", "name", peerSide],
      ["ip", "link", "set", peerSide, "netns", namespace],
      ["ip", "addr", "add", `${subnet}.1/24`, "dev", hostSide],
      ["ip", "link", "set", hostSide, "up"],
      [...inside, "ip", "addr", "add", `${subnet}.5/24`, "dev", peerSide],
      [...inside, "ip", "link", "set", peerSide, "up"],
      [...inside, "ip", "link", "set", "lo", "up"],
      [...inside, "ip", "route", "add", "default", "via", `${subnet}.1`],
    ];
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* runCommand("sudo", ["-n", "ip", "netns", "del", namespace]);
        yield* runCommand("sudo", ["-n", "ip", "link", "del", hostSide]);
        const namespaces = yield* runCommand("ip", ["netns", "list"]);
        const link = yield* runCommand("ip", ["link", "show", hostSide]);
        if (namespaces.stdout.split("\n").some((line) => line.split(" ")[0] === namespace))
          return yield* Effect.die(`the routed-peer test left netns ${namespace}`);
        if (link.code === 0) return yield* Effect.die(`the routed-peer test left link ${hostSide}`);
      }).pipe(Effect.orDie),
    );
    yield* Effect.forEach(steps, (step) =>
      runCommand("sudo", ["-n", ...step]).pipe(
        Effect.filterOrFail(
          ({ code }) => code === 0,
          ({ stderr }) => new RoutedPeerError({ message: `${step.join(" ")} failed: ${stderr}` }),
        ),
      ),
    );
    return {
      exec: (args: ReadonlyArray<string>) => runCommand("sudo", ["-n", ...inside, ...args]),
    };
  });

/* A routed peer: an address inside docker0's network that this host reaches through
   a narrower route, as a VPN or second bridge would, is not loopback however it is routed. */
it.live.skipIf(process.platform !== "linux" || (routedGateway === undefined && !ci))(
  "gives a routed peer inside the bridge network no plain byte, but TLS",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        if (routedGateway === undefined)
          return yield* Effect.die(
            "the routed-peer test needs `sudo -n`, curl and a /16 or wider docker0 IPv4 on Linux CI",
          );
        const proxy = yield* makeHttpProxy({ host: "0.0.0.0", port: 0, tls: yield* testPair });
        const namespace = yield* routedNamespace(routedGateway);
        const plain = yield* namespace.exec([
          "bash",
          "-c",
          `trap '' PIPE; exec 3<>/dev/tcp/${routedGateway}/${proxy.port} && { printf 'GET /x HTTP/1.0\\r\\nHost: 127.0.0.1:${proxy.port}\\r\\n\\r\\n' >&3 2>/dev/null; IFS= read -r -d '' -t 5 reply <&3; printf '%s %s' "$?" "$reply"; }`,
        ]);
        /* Connected and asked, then closed with nothing read; the close can beat the write. */
        expect(plain.stdout, plain.stderr).toMatch(/^\d+ $/u);
        const secure = yield* namespace.exec([
          "curl",
          "-sk",
          "--max-time",
          "10",
          "-o",
          "/dev/null",
          "-w",
          "%{http_code}",
          `https://${routedGateway}:${proxy.port}/x`,
        ]);
        expect(secure.stdout, secure.stderr).toBe("404");
        /* The same listener still serves loopback in plain. */
        expect(
          yield* exchange(proxy.port, `GET /x HTTP/1.0\r\nHost: 127.0.0.1:${proxy.port}\r\n\r\n`),
        ).toMatch(/^HTTP\/1\.1 404 /u);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  30_000,
);

it.live(
  "answers the readiness route in plain with the armed body, and leaves it to routing otherwise",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cert, key } = yield* testPair;
        let routed = 0;
        const backend = yield* listen(
          createServer((_incoming, outgoing) => {
            routed += 1;
            outgoing.end("routed");
          }),
        );
        const armed = yield* Ref.make<string | undefined>(undefined);
        const proxy = yield* makeHttpProxy({
          host: "127.0.0.1",
          port: 0,
          tls: { cert, key, check: Ref.get(armed) },
        });
        yield* proxy.setRoutes([
          { id: "api", prefix: "/", gateway: true, target: Effect.succeed(backend) },
        ]);
        const local = `127.0.0.1:${proxy.port}`;
        const probe = (method = "GET", host = local) =>
          `${method} ${API_TLS_CHECK_PATH} HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
        const routedTo = (reply: string) =>
          reply.startsWith("HTTP/1.1 200 ") && reply.endsWith("routed");

        expect(routedTo(yield* exchange(proxy.port, probe()))).toBe(true);
        expect(routed).toBe(1);
        yield* Ref.set(armed, "supabase-stack s1 n1");
        const reply = yield* exchange(proxy.port, probe());
        const [head = "", body] = reply.split("\r\n\r\n");
        expect(head).toMatch(/^HTTP\/1\.1 200 /u);
        const headers = head.toLowerCase().split("\r\n");
        expect(headers).toContain("content-type: text/plain; charset=utf-8");
        expect(headers).toContain("x-content-type-options: nosniff");
        expect(headers).toContain("cache-control: no-store");
        expect(body).toBe("supabase-stack s1 n1");
        expect(routed).toBe(1);
        /* Over TLS and for any other method, the path is the gateway's like any other. */
        expect(routedTo(yield* exchange(proxy.port, probe(), cert))).toBe(true);
        expect(routedTo(yield* exchange(proxy.port, probe("POST")))).toBe(true);
        expect(routed).toBe(3);
        expect(yield* exchange(proxy.port, probe("GET", `evil.example:${proxy.port}`))).toMatch(
          /^HTTP\/1\.1 421 /u,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

/* A raw connection, over TLS with `ca`, that sends `head`, collecting what comes back until the
   proxy closes it. */
const held = (port: number, head: string | Buffer, ca?: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const send = () => {
        if (head.length > 0) socket.write(head);
      };
      const socket =
        ca === undefined
          ? new Socket().connect(port, "127.0.0.1", send)
          : tlsConnect({ host: "127.0.0.1", port, ca, servername: "localhost" }, send);
      const received = { text: "" };
      socket.on("data", (chunk: Buffer) => {
        received.text += chunk.toString("latin1");
      });
      socket.on("error", () => socket.destroy());
      return { socket, received };
    }),
    ({ socket }) => Effect.sync(() => socket.destroy()),
  );

const closed = (socket: Socket) =>
  Effect.callback<void>((resume) => {
    if (socket.destroyed) return resume(Effect.void);
    const onClose = () => resume(Effect.void);
    socket.once("close", onClose);
    return Effect.sync(() => socket.off("close", onClose));
  });

/* Resolves once `received` holds `count` replies ending in `body`. */
const replies = (
  connection: Effect.Success<ReturnType<typeof held>>,
  body: string,
  count: number,
) =>
  Effect.callback<string>((resume) => {
    const check = () => {
      if (connection.received.text.split(body).length - 1 >= count)
        resume(Effect.succeed(connection.received.text));
    };
    connection.socket.on("data", check);
    check();
    return Effect.sync(() => connection.socket.off("data", check));
  });

it.live(
  "closes a TLS port's silent, stalled and idle connections on the plain listener's clocks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pair = yield* testPair;
        const deadlines = { headers: 2_000, request: 60_000, idle: 150 };
        const admitted = yield* makeHttpProxy({
          host: "127.0.0.1",
          port: 0,
          tls: { ...pair, deadlines },
        });
        const idle = yield* held(
          admitted.port,
          `GET /x HTTP/1.1\r\nHost: 127.0.0.1:${admitted.port}\r\n\r\n`,
        );
        const stalled = yield* Effect.all([
          held(admitted.port, ""),
          held(admitted.port, "G"),
          held(admitted.port, `GET /x HTTP/1.1\r\nHost: 127.0.0.1:${admitted.port}\r\n`),
          held(admitted.port, Buffer.from([0x16])),
        ]);
        yield* Effect.forEach([...stalled, idle], ({ socket }) => closed(socket), {
          concurrency: "unbounded",
        });
        for (const { received } of stalled) expect(received.text).toBe("");
        expect(idle.received.text).toMatch(/^HTTP\/1\.1 404 /u);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  10_000,
);

it.effect(
  "keeps a TLS port's slow, keep-alive and WebSocket connections past the header deadline",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pair = yield* testPair;
        const slow = yield* Deferred.make<ServerResponse>();
        const backend = createServer((incoming, outgoing) =>
          incoming.url === "/api/slow"
            ? Deferred.doneUnsafe(slow, Effect.succeed(outgoing))
            : outgoing.end("pong"),
        );
        const sockets = new WebSocketServer({ server: backend });
        sockets.on("connection", (socket) =>
          socket.on("message", (message) => socket.send(message)),
        );
        const backendAddress = yield* listen(backend, {
          beforeClose: () => {
            for (const client of sockets.clients) client.terminate();
          },
        });
        const proxy = yield* makeHttpProxy({
          host: "127.0.0.1",
          port: 0,
          tls: { ...pair, deadlines: { headers: 1_000, request: 1_000, idle: 60_000 } },
        });
        yield* proxy.setRoutes([
          { id: "api", prefix: "/api", gateway: true, target: Effect.succeed(backendAddress) },
        ]);
        const request = (target: string) =>
          `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n\r\n`;
        const kept = yield* held(proxy.port, request("/api/x"));
        yield* replies(kept, "pong", 1);
        const waiting = yield* held(proxy.port, request("/api/slow"));
        const response = yield* Deferred.await(slow);
        const client = yield* Effect.acquireRelease(
          Effect.callback<WebSocket, HttpProxyTestError>((resume) => {
            const socket = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/ws`);
            socket.once("open", () => resume(Effect.succeed(socket)));
            socket.once("error", (cause) =>
              resume(Effect.fail(new HttpProxyTestError({ message: cause.message, cause }))),
            );
          }),
          (socket) => Effect.sync(() => socket.terminate()),
        );
        /* Each connection is past its headers, so running out their clocks must close none. */
        yield* TestClock.adjust(1_000);
        response.end("late");
        expect(yield* replies(waiting, "late", 1)).toMatch(/^HTTP\/1\.1 200 /u);
        kept.socket.write(request("/api/x"));
        expect(yield* replies(kept, "pong", 2)).toMatch(/^HTTP\/1\.1 200 /u);
        const echoed = yield* Effect.callback<string>((resume) => {
          client.once("message", (message) =>
            resume(Effect.succeed(Buffer.isBuffer(message) ? message.toString() : "")),
          );
          client.send("still open");
        });
        expect(echoed).toBe("still open");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

/* A keep-alive connection on a TLS port at the plain listener's clocks whose first request,
   `POST /api/hold`, the backend answers only once its body ends; `woken` gates each route target. */
const keepAlive = (
  mode: "plain" | "tls",
  head: (host: string) => string,
  woken: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const pair = yield* testPair;
    const holding = yield* Deferred.make<void>();
    const backend = yield* listen(
      createServer((incoming, outgoing) => {
        if (incoming.url !== "/api/hold") return outgoing.end("pong");
        Deferred.doneUnsafe(holding, Effect.void);
        incoming.resume();
        incoming.once("end", () => outgoing.end("held"));
      }),
    );
    const proxy = yield* makeHttpProxy({
      host: "127.0.0.1",
      port: 0,
      tls: { ...pair, deadlines: { headers: 12_000, request: 300_000, idle: 75_000 } },
    });
    yield* proxy.setRoutes([
      { id: "api", prefix: "/api", gateway: true, target: woken.pipe(Effect.as(backend)) },
    ]);
    const host = `Host: 127.0.0.1:${proxy.port}\r\n`;
    const connection = yield* held(proxy.port, head(host), mode === "tls" ? pair.cert : undefined);
    return { connection, holding, host };
  });

/* Its first body byte, which reaches the backend only after the proxy's request, then the rest
   and the next request's start in one write, which the proxy has read once the held response
   arrives on the same connection. */
const straddling = (mode: "plain" | "tls") =>
  Effect.gen(function* () {
    const { connection, holding, host } = yield* keepAlive(
      mode,
      (host) => `POST /api/hold HTTP/1.1\r\n${host}Content-Length: 4\r\n\r\nb`,
    );
    yield* Deferred.await(holding);
    connection.socket.write("odyGET /api/x HTTP/1.1\r\n");
    yield* replies(connection, "held", 1);
    return { connection, rest: `${host}\r\n` };
  });

/* The connection's next reply, or `closed` when the proxy closes it first. */
const nextReply = (connection: Effect.Success<ReturnType<typeof held>>, body: string, count = 1) =>
  Effect.raceFirst(
    replies(connection, body, count),
    closed(connection.socket).pipe(Effect.as("closed")),
  );

for (const mode of ["plain", "tls"] as const) {
  it.effect(`lets a ${mode} request that started before idle ran out finish its headers`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { connection, rest } = yield* straddling(mode);
        yield* TestClock.adjust(75_000);
        yield* TestClock.adjust(11_999);
        connection.socket.write(rest);
        expect(yield* nextReply(connection, "pong")).toMatch(/HTTP\/1\.1 200 [^]*pong$/u);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    `closes a ${mode} request that started before idle ran out at its header deadline`,
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { connection } = yield* straddling(mode);
          yield* TestClock.adjust(75_000);
          yield* TestClock.adjust(12_000);
          yield* closed(connection.socket);
          expect(connection.received.text).not.toContain("pong");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(`closes an idle ${mode} connection at idle`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { connection } = yield* keepAlive(
          mode,
          (host) => `GET /api/x HTTP/1.1\r\n${host}\r\n`,
        );
        yield* replies(connection, "pong", 1);
        yield* TestClock.adjust(75_000);
        yield* closed(connection.socket);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(`lets a ${mode} request body arrive until its request deadline`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { connection, holding } = yield* keepAlive(
          mode,
          (host) => `POST /api/hold HTTP/1.1\r\n${host}Content-Length: 4\r\n\r\nb`,
        );
        yield* Deferred.await(holding);
        yield* TestClock.adjust(299_999);
        connection.socket.write("ody");
        expect(yield* nextReply(connection, "held")).toMatch(/HTTP\/1\.1 200 [^]*held$/u);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(`closes a ${mode} request whose body stalls at its request deadline`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { connection, holding } = yield* keepAlive(
          mode,
          (host) => `POST /api/hold HTTP/1.1\r\n${host}Content-Length: 4\r\n\r\nb`,
        );
        yield* Deferred.await(holding);
        yield* TestClock.adjust(300_000);
        yield* closed(connection.socket);
        expect(connection.received.text).not.toContain("held");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(`keeps a bodyless ${mode} request waiting on its route past the request deadline`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const wake = yield* Deferred.make<void>();
        const { connection } = yield* keepAlive(
          mode,
          (host) => `GET /api/x HTTP/1.1\r\n${host}\r\n`,
          Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(wake))),
        );
        yield* Deferred.await(asked);
        yield* TestClock.adjust(300_000);
        yield* Deferred.succeed(wake, undefined);
        expect(yield* nextReply(connection, "pong")).toMatch(/HTTP\/1\.1 200 [^]*pong$/u);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    `keeps a ${mode} request whose body arrived waiting on its route past the request deadline`,
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const asked = yield* Deferred.make<void>();
          const wake = yield* Deferred.make<void>();
          const { connection } = yield* keepAlive(
            mode,
            (host) => `POST /api/hold HTTP/1.1\r\n${host}Content-Length: 4\r\n\r\nbody`,
            Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(wake))),
          );
          yield* Deferred.await(asked);
          yield* TestClock.adjust(300_000);
          yield* Deferred.succeed(wake, undefined);
          expect(yield* nextReply(connection, "held")).toMatch(/HTTP\/1\.1 200 [^]*held$/u);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(`closes a ${mode} pipelined request whose body stalls at its request deadline`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { connection, holding } = yield* keepAlive(
          mode,
          (host) =>
            `GET /api/x HTTP/1.1\r\n${host}\r\nPOST /api/hold HTTP/1.1\r\n${host}Content-Length: 4\r\n\r\nb`,
        );
        yield* replies(connection, "pong", 1);
        yield* Deferred.await(holding);
        yield* TestClock.adjust(300_000);
        yield* closed(connection.socket);
        expect(connection.received.text).not.toContain("held");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(`keeps a ${mode} pipelined partial request open for idle`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { connection, host } = yield* keepAlive(
          mode,
          (host) => `GET /api/x HTTP/1.1\r\n${host}\r\nGET /api/x HTTP/1.1\r\n`,
        );
        yield* replies(connection, "pong", 1);
        yield* TestClock.adjust(74_999);
        connection.socket.write(`${host}\r\n`);
        expect(yield* nextReply(connection, "pong", 2)).toMatch(
          /pong[^]*HTTP\/1\.1 200 [^]*pong$/u,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
}

it.live(
  "fails to listen when the certificate and key are not a pair, or it has no IP SAN for 127.0.0.1",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pair = yield* testPair;
        const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
        for (const tls of [
          { cert: pair.cert, key: other.export({ type: "pkcs8", format: "pem" }).toString() },
          { cert: pair.cert, key: "not a pem" },
          { cert: "not a pem", key: pair.key },
          { cert: "", key: "" },
        ]) {
          const error = yield* Effect.flip(makeHttpProxy({ host: "127.0.0.1", port: 0, tls }));
          expect(error.message).toMatch(/^api\.tls: invalid certificate or key: /u);
        }
        /* A matching pair whose certificate names 127.0.0.1 only by CN, beside DNS:localhost. */
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dnsOnly = yield* fs.readFileString(
          path.join(import.meta.dirname, "..", "tests", "certs", "dns-only.crt"),
        );
        const uncovered = yield* Effect.flip(
          makeHttpProxy({ host: "127.0.0.1", port: 0, tls: { cert: dnsOnly, key: pair.key } }),
        );
        expect(uncovered.message).toBe(
          "api.tls: invalid certificate or key: the certificate has no IP subject alternative name for 127.0.0.1 (for example `mkcert localhost 127.0.0.1`)",
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "records a plain request or upgrade refused for its Host like any other, its token redacted",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const accesses = yield* Queue.unbounded<HttpAccess>();
        const proxy = yield* makeHttpProxy({
          host: "127.0.0.1",
          port: 0,
          onAccess: (access) => Queue.offer(accesses, access),
          tls: yield* testPair,
        });
        const head = `GET /email/invite?token=secret HTTP/1.1\r\nHost: evil.example:${proxy.port}\r\nConnection: close\r\n\r\n`;
        expect(yield* exchange(proxy.port, head)).toMatch(/^HTTP\/1\.1 421 /u);
        const access = yield* Queue.take(accesses);
        expect(access).toMatchObject({ status: 421, target: "/email/invite?token=redacted" });
        const upgrade = [
          `GET /socket?token=secret HTTP/1.1`,
          `Host: evil.example:${proxy.port}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n");
        expect(yield* exchange(proxy.port, upgrade)).toMatch(/^HTTP\/1\.1 421 /u);
        expect(yield* Queue.take(accesses)).toMatchObject({
          status: 421,
          target: "/socket?token=redacted",
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "closes a plain upgrade refused for its Host even when the client keeps its side open",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const proxy = yield* makeHttpProxy({
          host: "127.0.0.1",
          port: 0,
          tls: yield* testPair,
        });
        const upgrade = [
          "GET /socket HTTP/1.1",
          `Host: evil.example:${proxy.port}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n");
        const socket = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const client = new Socket({ allowHalfOpen: true });
            client.on("error", () => client.destroy());
            return client.connect(proxy.port, "127.0.0.1", () => client.write(upgrade));
          }),
          (client) => Effect.sync(() => client.destroy()),
        );
        const reply = yield* Effect.callback<string>((resume) => {
          let text = "";
          const onData = (chunk: Buffer) => {
            text += chunk.toString("latin1");
          };
          const onEnd = () => resume(Effect.succeed(text));
          socket.on("data", onData);
          socket.once("end", onEnd);
          return Effect.sync(() => {
            socket.off("data", onData);
            socket.off("end", onEnd);
          });
        });
        expect(reply).toMatch(/^HTTP\/1\.1 421 /u);
        // The first write after FIN can succeed locally. Keep sending until the peer's reset arrives.
        const send = () => {
          if (!socket.destroyed)
            socket.write("still here", (error) => {
              if (!error) send();
            });
        };
        send();
        yield* closed(socket).pipe(Effect.timeout("10 seconds"));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
