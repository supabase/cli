import { createContext, SourceTextModule } from "node:vm";
import {
  Data,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Schema,
  Stream,
} from "effect";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { defaultFunctionsBootstrap } from "./generated/serve-main-bundle.ts";

type ServeOptions = {
  readonly handler: (request: Request) => Promise<Response>;
  readonly onListen: () => void;
  readonly onError: (error: unknown) => Response;
};

class MissingFixture extends Data.TaggedError("MissingFixture") {}
// oxlint-disable-next-line effecttsgo/extends-native-error -- stands in for Deno.errors.WorkerAlreadyRetired, matched by instanceof at the sandbox boundary.
class WorkerAlreadyRetired extends Error {}
// oxlint-disable-next-line effecttsgo/extends-native-error -- stands in for Deno.errors.InvalidWorkerResponse, matched by instanceof at the sandbox boundary.
class InvalidWorkerResponse extends Error {}

type TestWorker = { fetch(request: Request): Promise<Response> };

/** Lets a test list the fake functions root, move its file's modification time, and see what a worker was created with. */
type SourceFixture = {
  readonly env?: Record<string, string>;
  readonly modifiedAt: () => Date;
  readonly onCreate: (options: Record<string, unknown>) => void;
  /* More names in the functions root: `f<number>.ts` can be read, any other is gone by the time it is stat'ed. */
  readonly names?: ReadonlyArray<string>;
  readonly stats?: Array<{ readonly path: string; readonly mode: "sync" | "async" }>;
  /* Sync stats of these block for 1 ms each, on a clock that nothing else moves. */
  readonly slow?: ReadonlyArray<string>;
  /* Makes every directory listing fail, as an unreadable source tree does. */
  readonly unreadable?: boolean;
  readonly logs?: Array<ReadonlyArray<unknown>>;
};

const namedFile = /^\/functions\/f\d+\.ts$/u;

const serveSandboxed = (
  functionsConfig: string,
  createWorker: () => TestWorker,
  source?: SourceFixture,
) =>
  Effect.gen(function* () {
    const envRecord: Record<string, string> = {
      SUPABASE_INTERNAL_FUNCTIONS_ROOT: "/functions",
      SUPABASE_INTERNAL_FUNCTIONS_CONFIG: functionsConfig,
      ...source?.env,
    };
    const bundled = defaultFunctionsBootstrap;
    let serveOptions: ServeOptions | undefined;
    let nowMs = 0;
    const stat = (path: string, mode: "sync" | "async") => {
      source?.stats?.push({ path, mode });
      if (mode === "sync" && source?.slow?.some((name) => path.endsWith(`/${name}`))) nowMs += 1;
      const isDirectory = path === "/functions" || path === "/functions/hello";
      const isFile = namedFile.test(path) || path === "/functions/hello/index.ts";
      if (!isDirectory && !isFile) throw new MissingFixture();
      return {
        isDirectory,
        isFile,
        isSymlink: false,
        size: 1,
        mtime: source?.modifiedAt() ?? null,
      };
    };
    const sandbox = {
      Deno: {
        env: {
          get: (name: string) => envRecord[name],
          toObject: () => envRecord,
        },
        errors: { WorkerAlreadyRetired, InvalidWorkerResponse },
        lstat: (path: string) => Promise.resolve().then(() => stat(path, "async")),
        lstatSync: (path: string) => stat(path, "sync"),
        realPath: (path: string) => Promise.resolve(path),
        readDir: (path: string) =>
          Stream.toAsyncIterable(
            source === undefined
              ? Stream.empty
              : source.unreadable
                ? Stream.fail(new Error("EACCES: permission denied, readdir '/functions'"))
                : Stream.fromIterable(
                    path === "/functions"
                      ? [...(source.names ?? []), "hello"].map((name) => ({ name }))
                      : path === "/functions/hello"
                        ? [{ name: "index.ts" }]
                        : [],
                  ),
          ),
        makeTempDirSync: () => "/tmp/worker",
        version: { deno: "test" },
        serve: (options: ServeOptions) => {
          serveOptions = options;
        },
      },
      ...(source === undefined
        ? {}
        : {
            Date: new Proxy(Date, {
              get: (target, key) => (key === "now" ? () => nowMs : Reflect.get(target, key)),
            }),
          }),
      EdgeRuntime: {
        applySupabaseTag: () => undefined,
        userWorkers: {
          create: (options: Record<string, unknown>) => {
            source?.onCreate(options);
            return Promise.resolve(createWorker());
          },
        },
      },
      AbortController,
      AbortSignal,
      Headers,
      ReadableStream,
      Request,
      Response,
      URL,
      console:
        source?.logs === undefined
          ? console
          : { ...console, log: (...args: ReadonlyArray<unknown>) => source.logs?.push(args) },
      crypto,
      CryptoKey,
      Uint8Array,
      ArrayBuffer,
      atob,
      btoa,
      setTimeout,
      clearTimeout,
      TextEncoder,
      TextDecoder,
      structuredClone,
    };
    const module = new SourceTextModule(bundled, {
      context: createContext(sandbox),
      identifier: "serve.main.sandboxed.bundle.js",
    });
    yield* Effect.tryPromise(() =>
      module.link(() => {
        throw new Error("Bundled service unexpectedly imported another module");
      }),
    );
    yield* Effect.tryPromise(() => module.evaluate());
    if (serveOptions === undefined)
      return yield* Effect.die("Bundled service did not register a server");
    return serveOptions.handler;
  });

const upload = (chunks = 4) => {
  const progress = { readToEnd: false, cancelled: false };
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (sent === chunks) {
        progress.readToEnd = true;
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(new Uint8Array(1024));
    },
    cancel: () => {
      progress.cancelled = true;
    },
  });
  return { body, progress };
};

describe("stack-owned functions bootstrap", () => {
  it.live("produces an executable offline service with the expected runtime contract", () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>());
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stack-bootstrap-" });
      const directory = path.join(root, "hello");
      const entrypoint = path.join(directory, "index.ts");
      yield* fs.makeDirectory(directory);
      yield* fs.writeFileString(entrypoint, "export default 1");
      const stat = (filename: string) =>
        fs.stat(filename).pipe(
          Effect.map((info) => ({
            isDirectory: info.type === "Directory",
            isFile: info.type === "File",
            isSymlink: false,
            size: Number(info.size),
            mtime: Option.getOrNull(info.mtime),
          })),
        );
      const tree = new Map([
        [directory, yield* stat(directory)],
        [entrypoint, yield* stat(entrypoint)],
      ]);
      const secret = "bootstrap-test-secret";
      const envRecord: Record<string, string> = {
        SUPABASE_INTERNAL_FUNCTIONS_ROOT: root,
        SUPABASE_INTERNAL_JWT_SECRET: secret,
        KEEP: "yes",
      };
      let createOptions: Record<string, unknown> | undefined;
      let received: Request | undefined;
      let serveOptions: ServeOptions | undefined;
      type TestWorker = { fetch(request: Request): Promise<Response> };
      let fetchCalls = 0;
      const worker: TestWorker = {
        fetch: (request: Request) => {
          fetchCalls += 1;
          received = request;
          return Promise.resolve(new Response(request.body));
        },
      };
      let pendingCreation: Promise<TestWorker> | undefined;
      const workerReady = yield* Deferred.make<TestWorker>();
      const createStarted = yield* Deferred.make<void>();
      const bundled = defaultFunctionsBootstrap;
      const sandbox = {
        Deno: {
          env: {
            get: (name: string) => envRecord[name],
            toObject: () => envRecord,
          },
          lstat: (filename: string) => run(stat(filename)),
          lstatSync: (filename: string) => {
            const info = tree.get(filename);
            if (info === undefined) throw new MissingFixture();
            return info;
          },
          readDir: (filename: string) =>
            Stream.toAsyncIterable(
              Stream.fromIterableEffect(Effect.promise(() => run(fs.readDirectory(filename)))).pipe(
                Stream.map((name) => ({ name })),
              ),
            ),
          realPath: (filename: string) => run(fs.realPath(filename)),
          readTextFile: (filename: string) => run(fs.readFileString(filename)),
          errors: {},
          serve: (options: ServeOptions) => {
            serveOptions = options;
          },
        },
        EdgeRuntime: {
          applySupabaseTag: () => undefined,
          userWorkers: {
            create: (options: Record<string, unknown>) => {
              createOptions = options;
              const creation = pendingCreation;
              return creation === undefined
                ? Promise.resolve(worker)
                : run(Deferred.succeed(createStarted, undefined)).then(() => creation);
            },
          },
        },
        AbortController,
        ReadableStream,
        Request,
        Response,
        URL,
        console,
        crypto,
        CryptoKey,
        Uint8Array,
        ArrayBuffer,
        atob,
        btoa,
        setTimeout,
        clearTimeout,
        TextEncoder,
        TextDecoder,
        structuredClone,
      };

      const module = new SourceTextModule(bundled, {
        context: createContext(sandbox),
        identifier: "serve.main.bundle.js",
      });
      yield* Effect.tryPromise(() =>
        module.link(() => {
          throw new Error("Bundled service unexpectedly imported another module");
        }),
      );
      yield* Effect.tryPromise(() => module.evaluate());

      if (serveOptions === undefined)
        return yield* Effect.die("Bundled service did not register a server");
      const registered = serveOptions;

      const health = yield* Effect.tryPromise(() =>
        registered.handler(new Request("http://127.0.0.1/_internal/health")),
      );
      const body = yield* Effect.tryPromise(() => health.json());
      expect({ status: health.status, body }).toEqual({
        status: 200,
        body: { message: "ok" },
      });
      const token = yield* Effect.tryPromise(() =>
        new SignJWT({ sub: "bootstrap-test" })
          .setProtectedHeader({ alg: "HS256" })
          .sign(new TextEncoder().encode(secret)),
      );
      const invoke = (jwt: string) =>
        Effect.tryPromise(() =>
          registered.handler(
            new Request("http://127.0.0.1/hello", {
              headers: { Authorization: `Bearer ${jwt}` },
            }),
          ),
        );
      const valid = yield* Effect.tryPromise(() =>
        registered.handler(
          new Request("http://127.0.0.1/hello", {
            method: "POST",
            body: "hello",
            headers: {
              Authorization: `Bearer ${token}`,
              "x-forwarded-host": "forwarded.example",
            },
          }),
        ),
      );
      expect(valid.status).toBe(200);
      expect(yield* Effect.tryPromise(() => valid.text())).toBe("hello");
      expect(received?.url).toBe("http://forwarded.example/hello");
      expect(createOptions).toMatchObject({
        memoryLimitMb: 256,
        noModuleCache: false,
        noNpm: true,
        forceCreate: false,
        poolKey: expect.stringMatching(/\/hello#[0-9a-z]+$/u),
        staticPatterns: [],
      });
      expect(createOptions?.envVars).toEqual(
        expect.arrayContaining([
          ["KEEP", "yes"],
          ["SUPABASE_FUNCTION_SLUG", "hello"],
        ]),
      );
      const wrongToken = yield* Effect.tryPromise(() =>
        new SignJWT({ sub: "bootstrap-test" })
          .setProtectedHeader({ alg: "HS256" })
          .sign(new TextEncoder().encode("wrong-secret")),
      );
      const invalidSignature = yield* invoke(wrongToken);
      expect(invalidSignature.status).toBe(401);
      expect(invalidSignature.headers.get("access-control-allow-origin")).toBe("*");
      expect(invalidSignature.headers.get("access-control-expose-headers")).toBe("sb-error-code");
      expect(yield* Effect.tryPromise(() => invalidSignature.json())).toMatchObject({
        code: "UNAUTHORIZED_JWT",
      });
      const malformed = yield* invoke("invalid");
      expect(malformed.status).toBe(401);
      expect(yield* Effect.tryPromise(() => malformed.json())).toMatchObject({
        code: "UNAUTHORIZED_INVALID_JWT_FORMAT",
      });
      pendingCreation = run(Deferred.await(workerReady));
      const previousFetchCalls = fetchCalls;
      const pending = registered.handler(
        new Request("http://127.0.0.1/hello", {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        }),
      );
      yield* Deferred.await(createStarted);
      controller.abort();
      const aborted = yield* Effect.tryPromise(() => pending);
      expect(aborted.status).toBe(499);
      yield* Deferred.succeed(workerReady, worker);
      yield* Deferred.await(workerReady);
      expect(fetchCalls).toBe(previousFetchCalls);
      const metricExit = yield* Effect.exit(
        Effect.tryPromise(() =>
          registered.handler(new Request("http://127.0.0.1/_internal/metric")),
        ),
      );
      expect(Exit.isFailure(metricExit)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  });

  it.live("starts with malformed optional functions config", () =>
    Effect.gen(function* () {
      const bundled = defaultFunctionsBootstrap;
      const envRecord: Record<string, string> = { SUPABASE_INTERNAL_FUNCTIONS_CONFIG: "{" };
      let serveOptions: ServeOptions | undefined;
      const sandbox = {
        Deno: {
          env: {
            get: (name: string) => envRecord[name],
            toObject: () => envRecord,
          },
          errors: {},
          serve: (options: ServeOptions) => {
            serveOptions = options;
          },
        },
        EdgeRuntime: {
          applySupabaseTag: () => undefined,
          userWorkers: {
            create: () => Promise.resolve({ fetch: () => Promise.resolve(new Response("ok")) }),
          },
        },
        AbortController,
        Request,
        Response,
        URL,
        console,
        crypto,
        CryptoKey,
        Uint8Array,
        ArrayBuffer,
        atob,
        btoa,
        setTimeout,
        clearTimeout,
        TextEncoder,
        TextDecoder,
        structuredClone,
      };
      const module = new SourceTextModule(bundled, {
        context: createContext(sandbox),
        identifier: "serve.main.malformed-config.bundle.js",
      });
      yield* Effect.tryPromise(() =>
        module.link(() => {
          throw new Error("Bundled service unexpectedly imported another module");
        }),
      );
      yield* Effect.tryPromise(() => module.evaluate());
      if (serveOptions === undefined)
        return yield* Effect.die("Bundled service did not register a server");
      const registered = serveOptions;
      const response = yield* Effect.tryPromise(() =>
        registered.handler(new Request("http://127.0.0.1/_internal/health")),
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.tryPromise(() => response.json())).toEqual({ message: "ok" });
      const missing = yield* Effect.tryPromise(() =>
        registered.handler(new Request("http://127.0.0.1/missing")),
      );
      expect(missing.status).toBe(404);
      expect(missing.headers.get("access-control-allow-origin")).toBe("*");
      const crashed = registered.onError(new Error("boom"));
      expect(crashed.status).toBe(500);
      expect(crashed.headers.get("access-control-allow-origin")).toBe("*");
      expect(yield* Effect.tryPromise(() => missing.text())).toBe("Function not found");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["ES256", "ES384"])(
    "falls back to remote JWKs for malformed local key entries (%s)",
    (alg) =>
      Effect.gen(function* () {
        const run = Effect.runPromiseWith(yield* Effect.context());
        const { publicKey, privateKey } = yield* Effect.tryPromise(() => generateKeyPair(alg));
        const publicJwk = yield* Effect.tryPromise(() => exportJWK(publicKey));
        const remoteJwks = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          keys: [{ ...publicJwk, kid: "test-key" }],
        });
        const token = yield* Effect.tryPromise(() =>
          new SignJWT({ sub: "bootstrap-test" })
            .setProtectedHeader({ alg, kid: "test-key" })
            .sign(privateKey),
        );
        const bundled = defaultFunctionsBootstrap;
        const envRecord: Record<string, string> = {
          SUPABASE_INTERNAL_FUNCTIONS_ROOT: "/functions",
          SUPABASE_INTERNAL_JWT_SECRET: "secret",
          SUPABASE_INTERNAL_FUNCTIONS_CONFIG: '{"hello":{"verifyJWT":true}}',
          SUPABASE_JWKS: '{"keys":[null]}',
        };
        let serveOptions: ServeOptions | undefined;
        let fetchCalls = 0;
        const sandbox = {
          Deno: {
            env: {
              get: (name: string) => envRecord[name],
              toObject: () => envRecord,
            },
            errors: {},
            lstat: (path: string) => {
              const isDirectory = path === "/functions" || path === "/functions/hello";
              const isFile = path === "/functions/hello/index.ts";
              return run(
                isDirectory || isFile
                  ? Effect.succeed({ isDirectory, isFile, isSymlink: false })
                  : Effect.fail(new MissingFixture()),
              );
            },
            realPath: (path: string) => run(Effect.succeed(path)),
            readDir: () => Stream.toAsyncIterable(Stream.empty),
            makeTempDirSync: () => "/tmp/worker",
            version: { deno: "test" },
            serve: (options: ServeOptions) => {
              serveOptions = options;
            },
          },
          EdgeRuntime: {
            applySupabaseTag: () => undefined,
            userWorkers: {
              create: () => Promise.resolve({ fetch: () => Promise.resolve(new Response("ok")) }),
            },
          },
          AbortController,
          AbortSignal,
          Headers,
          Request,
          Response,
          URL,
          console,
          crypto,
          CryptoKey,
          Uint8Array,
          ArrayBuffer,
          atob,
          btoa,
          fetch: () =>
            run(
              Effect.sync(() => {
                fetchCalls += 1;
                return new Response(remoteJwks, {
                  headers: { "content-type": "application/json" },
                });
              }),
            ),
          setTimeout,
          clearTimeout,
          TextEncoder,
          TextDecoder,
          structuredClone,
        };
        const module = new SourceTextModule(bundled, {
          context: createContext(sandbox),
          identifier: "serve.main.malformed-jwks.bundle.js",
        });
        yield* Effect.tryPromise(() =>
          module.link(() => {
            throw new Error("Bundled service unexpectedly imported another module");
          }),
        );
        yield* Effect.tryPromise(() => module.evaluate());
        if (serveOptions === undefined)
          return yield* Effect.die("Bundled service did not register a server");
        const registered = serveOptions;
        const response = yield* Effect.tryPromise(() =>
          registered.handler(
            new Request("http://127.0.0.1/hello", {
              headers: { Authorization: `Bearer ${token}` },
            }),
          ),
        );
        expect(response.status).toBe(200);
        expect(fetchCalls).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("retired worker dispatch", () => {
    // Every create() hands out a distinct worker: worker n always rejects with failures[n - 1] when
    // one is given, otherwise it answers with its own number so the response names the worker.
    const serve = (failures: ReadonlyArray<Error>) =>
      Effect.gen(function* () {
        let creates = 0;
        const handler = yield* serveSandboxed('{"hello":{"verifyJWT":false}}', () => {
          const worker = ++creates;
          const failure = failures[worker - 1];
          return {
            fetch: (request: Request) => {
              if (failure !== undefined) return Promise.reject(failure);
              return request
                .text()
                .then((body) => new Response(`fn-ok worker-${worker} ${request.method} ${body}`));
            },
          };
        });
        return { handler, creates: () => creates };
      });

    it.live("serves a bodyless request with a fresh worker after WorkerAlreadyRetired", () =>
      Effect.gen(function* () {
        const { handler, creates } = yield* serve([new WorkerAlreadyRetired()]);
        const response = yield* Effect.tryPromise(() =>
          handler(new Request("http://127.0.0.1/hello")),
        );
        expect(response.status).toBe(200);
        expect(yield* Effect.tryPromise(() => response.text())).toBe("fn-ok worker-2 GET ");
        expect(creates()).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live("does not retry a second consecutive WorkerAlreadyRetired", () =>
      Effect.gen(function* () {
        const { handler, creates } = yield* serve([
          new WorkerAlreadyRetired(),
          new WorkerAlreadyRetired(),
        ]);
        const response = yield* Effect.tryPromise(() =>
          handler(new Request("http://127.0.0.1/hello")),
        );
        expect(response.status).toBe(500);
        expect(creates()).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live("does not retry other worker failures", () =>
      Effect.gen(function* () {
        const { handler, creates } = yield* serve([new InvalidWorkerResponse()]);
        const response = yield* Effect.tryPromise(() =>
          handler(new Request("http://127.0.0.1/hello")),
        );
        expect(response.status).toBe(500);
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        expect(yield* Effect.tryPromise(() => response.json())).toMatchObject({
          code: "WORKER_ERROR",
        });
        expect(creates()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live("does not replay a request whose body was already forwarded", () =>
      Effect.gen(function* () {
        const { handler, creates } = yield* serve([new WorkerAlreadyRetired()]);
        const response = yield* Effect.tryPromise(() =>
          handler(new Request("http://127.0.0.1/hello", { method: "POST", body: "payload" })),
        );
        expect(response.status).toBe(500);
        expect(yield* Effect.tryPromise(() => response.json())).toMatchObject({
          code: "Internal Server Error",
        });
        expect(creates()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("request body ownership", () => {
    it.live("reads the rest of a request body the worker abandons", () =>
      Effect.gen(function* () {
        const handler = yield* serveSandboxed('{"hello":{"verifyJWT":false}}', () => ({
          fetch: (request: Request) => {
            const reader = request.body?.getReader();
            return Promise.resolve(reader?.read()).then(() => {
              // Not awaited: if the body were shared with the incoming request again, Bun
              // would never settle this cancel and the test would hang instead of failing.
              void reader?.cancel();
              return new Response("rejected", { status: 400 });
            });
          },
        }));
        const { body, progress } = upload();

        const response = yield* Effect.tryPromise(() =>
          handler(new Request("http://127.0.0.1/hello", { method: "POST", body, duplex: "half" })),
        );

        expect(progress).toEqual({ readToEnd: true, cancelled: false });
        expect(response.status).toBe(400);
        expect(yield* Effect.tryPromise(() => response.text())).toBe("rejected");
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("settles an aborted request while the abandoned body read is pending", () => {
      const { promise: readPending, resolve: markReadPending } = Promise.withResolvers<void>();
      const pendingRead = Promise.withResolvers<void>().promise;
      const controller = new AbortController();
      return Effect.gen(function* () {
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>({
          pull: (streamController) => {
            pulls += 1;
            if (pulls === 1) {
              streamController.enqueue(new Uint8Array([1]));
              return;
            }
            markReadPending();
            return pendingRead;
          },
        });
        const handler = yield* serveSandboxed('{"hello":{"verifyJWT":false}}', () => ({
          fetch: () => Promise.resolve(new Response("rejected", { status: 400 })),
        }));
        const pending = handler(
          new Request("http://127.0.0.1/missing", {
            method: "POST",
            body,
            duplex: "half",
            signal: controller.signal,
          }),
        );

        yield* Effect.tryPromise(() => readPending);
        controller.abort();

        const response = yield* Effect.tryPromise(() => pending);
        expect(response.status).toBe(499);
      }).pipe(Effect.provide(NodeServices.layer));
    });

    it.live.each([
      ["an invalid token", "/hello", 401],
      ["an unknown function", "/missing", 404],
    ] as const)("reads the whole upload before rejecting %s", ([, path, status]) =>
      Effect.gen(function* () {
        const handler = yield* serveSandboxed('{"hello":{"verifyJWT":true}}', () => ({
          fetch: () => Promise.resolve(new Response("should not run")),
        }));
        const { body, progress } = upload();

        const response = yield* Effect.tryPromise(() =>
          handler(
            new Request(`http://127.0.0.1${path}`, {
              method: "POST",
              body,
              duplex: "half",
              headers: { Authorization: "Bearer invalid" },
            }),
          ),
        );

        expect(progress).toEqual({ readToEnd: true, cancelled: false });
        expect(response.status).toBe(status);
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  });
});

const dateAt = (epochMs: number) => DateTime.toDateUtc(DateTime.makeUnsafe(epochMs));

describe("stack-owned functions bootstrap worker reuse", () => {
  const serve = (
    env: Record<string, string>,
    fixture: Pick<SourceFixture, "unreadable" | "logs" | "names" | "stats" | "slow"> = {},
  ) =>
    Effect.gen(function* () {
      let modifiedAtMs = 1_767_225_600_000;
      const created: Array<Record<string, unknown>> = [];
      const handler = yield* serveSandboxed(
        '{"hello":{"verifyJWT":false}}',
        () => ({ fetch: () => Promise.resolve(new Response("ok")) }),
        {
          ...fixture,
          env,
          modifiedAt: () => dateAt(modifiedAtMs),
          onCreate: (options) => created.push(options),
        },
      );
      const invoke = Effect.tryPromise(() => handler(new Request("http://127.0.0.1/hello")));
      return {
        invoke,
        created,
        edit: Effect.sync(() => {
          modifiedAtMs += 1000;
        }),
      };
    });

  it.live("asks for the same worker until the source changes, then for a new one", () =>
    Effect.gen(function* () {
      const { invoke, created, edit } = yield* serve({});
      yield* invoke;
      yield* invoke;
      expect(created.map((options) => options.forceCreate)).toEqual([false, false]);
      expect(created[0]?.poolKey).toEqual(expect.stringMatching(/^\/functions\/hello#[0-9a-z]+$/u));
      expect(created[1]?.poolKey).toBe(created[0]?.poolKey);

      yield* edit;
      yield* invoke;
      expect(created[2]?.poolKey).not.toBe(created[0]?.poolKey);
      expect(created[2]?.forceCreate).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("awaits one stat in 32 of a large folder and stats no ignored entry", () =>
    Effect.gen(function* () {
      const stats: Array<{ readonly path: string; readonly mode: "sync" | "async" }> = [];
      const { invoke } = yield* serve(
        {},
        {
          names: ["node_modules", ".git", ...Array.from({ length: 256 }, (_, i) => `f${i}.ts`)],
          stats,
        },
      );
      yield* invoke;
      const paths = stats.map(({ path }) => path);
      expect(paths).not.toContain("/functions/node_modules");
      expect(paths).not.toContain("/functions/.git");
      expect(stats.filter(({ path }) => namedFile.test(path)).map(({ mode }) => mode)).toEqual(
        Array.from({ length: 256 }, (_, i) => (i % 32 === 0 ? "async" : "sync")),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("awaits the rest of the walk once sync stats turn slow, even after many fast ones", () =>
    Effect.gen(function* () {
      const stats: Array<{ readonly path: string; readonly mode: "sync" | "async" }> = [];
      const names = Array.from({ length: 256 }, (_, i) => `f${i}.ts`);
      /* One slow stat per batch is tolerated; from f200 on every one is slow. */
      const slow = names.filter((_, i) => i % 32 === 1 || i >= 200);
      const { invoke } = yield* serve({}, { names, stats, slow });
      yield* invoke;
      expect(stats.filter(({ path }) => namedFile.test(path)).map(({ mode }) => mode)).toEqual(
        names.map((_, i) => (i % 32 === 0 || i > 201 ? "async" : "sync")),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("gives a fresh worker when a file is gone by its sync stat", () =>
    Effect.gen(function* () {
      const stats: Array<{ readonly path: string; readonly mode: "sync" | "async" }> = [];
      const { invoke, created } = yield* serve({}, { names: ["f0.ts", "gone.ts"], stats });
      const response = yield* invoke;
      expect(stats).toContainEqual({ path: "/functions/gone.ts", mode: "sync" });
      expect(response.status).toBe(200);
      expect(created[0]).not.toHaveProperty("poolKey");
      expect(created[0]?.forceCreate).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("sets no pool key under oneshot, where a worker serves one request", () =>
    Effect.gen(function* () {
      const { invoke, created } = yield* serve({ EDGE_RUNTIME_POLICY: "oneshot" });
      yield* invoke;
      expect(created[0]).not.toHaveProperty("poolKey");
      expect(created[0]?.forceCreate).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("gives a fresh worker when the source cannot be read, and says why in debug mode", () =>
    Effect.gen(function* () {
      const logs: Array<ReadonlyArray<unknown>> = [];
      const { invoke, created } = yield* serve(
        { SUPABASE_INTERNAL_DEBUG: "true" },
        { unreadable: true, logs },
      );
      yield* invoke;
      expect(created[0]).not.toHaveProperty("poolKey");
      expect(created[0]?.forceCreate).toBe(true);
      expect(logs).toContainEqual([
        "[functions] hello: cannot read its source, so this request gets a fresh worker: Error: EACCES: permission denied, readdir '/functions'",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
