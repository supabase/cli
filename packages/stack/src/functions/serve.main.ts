import {
  Cause,
  Config,
  ConfigProvider,
  Console,
  Data,
  Effect,
  Exit,
  Option,
  Schema,
  Stream,
} from "effect";

interface DenoErrorConstructors {
  readonly InvalidWorkerCreation?: abstract new (...args: never[]) => Error;
  readonly InvalidWorkerResponse?: abstract new (...args: never[]) => Error;
  readonly WorkerRequestCancelled?: abstract new (...args: never[]) => Error;
  readonly WorkerAlreadyRetired?: abstract new (...args: never[]) => Error;
}
interface DenoApi {
  readonly env: { get(name: string): string | undefined; toObject(): Record<string, string> };
  readonly errors: DenoErrorConstructors;
  lstat(path: string): Promise<{
    isDirectory: boolean;
    isFile: boolean;
    isSymlink: boolean;
    size: number;
    mtime?: Date | null;
  }>;
  lstatSync(path: string): Awaited<ReturnType<DenoApi["lstat"]>>;
  realPath(path: string): Promise<string>;
  readDir(path: string): AsyncIterable<{ name: string }>;
  readTextFile(path: string): Promise<string>;
  makeTempDirSync(options: { prefix: string }): string;
  readonly version: { deno: string };
  serve(options: {
    handler: (request: Request) => Promise<Response>;
    onListen: () => void;
    onError: (error: unknown) => Response;
  }): void;
}
interface EdgeRuntimeApi {
  applySupabaseTag(request: Request, forwarded: Request): void;
  getRuntimeMetrics(): Promise<unknown>;
  readonly userWorkers: {
    create(options: WorkerCreateOptions): Promise<{ fetch(request: Request): Promise<Response> }>;
  };
}
interface WorkerCreateOptions {
  readonly servicePath: string;
  readonly poolKey?: string;
  readonly memoryLimitMb: number;
  readonly workerTimeoutMs: number;
  readonly noModuleCache: boolean;
  readonly noNpm: boolean;
  readonly envVars: ReadonlyArray<readonly [string, string]>;
  readonly forceCreate: boolean;
  readonly customModuleRoot: string;
  readonly cpuTimeSoftLimitMs: number;
  readonly cpuTimeHardLimitMs: number;
  readonly decoratorType: string;
  readonly maybeEntrypoint: string;
  readonly context: { readonly useReadSyncFileAPI: boolean; readonly importMapPath?: string };
  readonly staticPatterns: ReadonlyArray<string>;
}
declare const Deno: DenoApi;
declare const EdgeRuntime: EdgeRuntimeApi;

import { STATUS_CODE, STATUS_TEXT, toFileUrl } from "./serve-main-deps.ts";
import {
  createWorkerServicePathResolver,
  isDenoConfigPath,
  packageJsonContainedFor,
  resolveFunctionConfig,
  sourceTreeVersion,
  type FunctionConfig,
  type FunctionFileSystem,
  FunctionFileSystemError,
  type FunctionOverrides,
} from "./serve-main-resolver.ts";
import * as jose from "jose";

const EXCLUDED_ENVS = new Set(["HOME", "HOSTNAME", "PATH", "PWD"]);
// edge-runtime's WebCrypto (v1.82.0) rejects P-521 keys, so ES512 is reported as unsupported.
const ASYMMETRIC_JWT_ALGORITHMS = new Set(["RS256", "ES256", "ES384"]);
const bootstrapConfig = Effect.runSync(
  Effect.gen(function* () {
    const read = <A>(config: Config.Config<A>) => config.pipe(Config.option);
    return {
      hostPort: yield* read(Config.String("SUPABASE_INTERNAL_HOST_PORT")),
      hostUrl: yield* read(Config.String("SUPABASE_INTERNAL_HOST_URL")),
      functionsRoot: yield* read(Config.String("SUPABASE_INTERNAL_FUNCTIONS_ROOT")),
      filesRoot: yield* read(Config.String("SUPABASE_INTERNAL_FUNCTIONS_FILES_ROOT")),
      jwtSecret: yield* read(Config.String("SUPABASE_INTERNAL_JWT_SECRET")),
      supabaseUrl: yield* read(Config.String("SUPABASE_URL")),
      wallclock: yield* read(Config.String("SUPABASE_INTERNAL_WALLCLOCK_LIMIT_SEC")),
      publishableKey: yield* read(Config.String("SUPABASE_INTERNAL_PUBLISHABLE_KEY")),
      secretKey: yield* read(Config.String("SUPABASE_INTERNAL_SECRET_KEY")),
      functionsConfig: yield* read(Config.String("SUPABASE_INTERNAL_FUNCTIONS_CONFIG")),
      debug: yield* read(Config.String("SUPABASE_INTERNAL_DEBUG")),
      jwks: yield* read(Config.String("SUPABASE_JWKS")),
      policy: yield* read(Config.String("EDGE_RUNTIME_POLICY")),
    };
  }).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord(Deno.env.toObject(), { preserveEmptyStrings: true }),
    ),
  ),
);
const valueOr = (value: Option.Option<string>, fallback = "") =>
  Option.getOrElse(value, () => fallback);
const HOST_PORT = valueOr(bootstrapConfig.hostPort, "8081");
/* The host's HTTPS API origin when the stack serves TLS, otherwise plain loopback on its port. */
const HOST_URL = valueOr(bootstrapConfig.hostUrl, `http://127.0.0.1:${HOST_PORT}`);
const FUNCTIONS_ROOT = valueOr(bootstrapConfig.functionsRoot);
const JWT_SECRET = valueOr(bootstrapConfig.jwtSecret);
const SUPABASE_URL = valueOr(bootstrapConfig.supabaseUrl, "http://127.0.0.1:54321");
const JWKS_ENDPOINT = new URL("/auth/v1/.well-known/jwks.json", SUPABASE_URL);
const WALLCLOCK_LIMIT_SEC = Number.parseInt(valueOr(bootstrapConfig.wallclock, "400"), 10);
const SUPABASE_PUBLISHABLE_KEY = Option.getOrUndefined(bootstrapConfig.publishableKey);
const SUPABASE_SECRET_KEY = Option.getOrUndefined(bootstrapConfig.secretKey);

const SB_SPECIFIC_ERROR_CODE = {
  BootError: STATUS_CODE.ServiceUnavailable,
  InvalidWorkerResponse: STATUS_CODE.InternalServerError,
  WorkerLimit: 546,
};
const SB_SPECIFIC_ERROR_TEXT = {
  [SB_SPECIFIC_ERROR_CODE.BootError]: "BOOT_ERROR",
  [SB_SPECIFIC_ERROR_CODE.InvalidWorkerResponse]: "WORKER_ERROR",
  [SB_SPECIFIC_ERROR_CODE.WorkerLimit]: "WORKER_LIMIT",
};
const SB_SPECIFIC_ERROR_REASON = {
  [SB_SPECIFIC_ERROR_CODE.BootError]: "Worker failed to boot (please check logs)",
  [SB_SPECIFIC_ERROR_CODE.InvalidWorkerResponse]:
    "Function exited due to an error (please check logs)",
  [SB_SPECIFIC_ERROR_CODE.WorkerLimit]:
    "Worker failed to respond due to a resource limit (please check logs)",
};
const DENO_SB_ERROR_MAP = new Map([
  [Deno.errors.InvalidWorkerCreation, SB_SPECIFIC_ERROR_CODE.BootError],
  [Deno.errors.InvalidWorkerResponse, SB_SPECIFIC_ERROR_CODE.InvalidWorkerResponse],
  [Deno.errors.WorkerRequestCancelled, SB_SPECIFIC_ERROR_CODE.WorkerLimit],
]);
const isWorkerAlreadyRetired = (error: unknown) => {
  const WorkerAlreadyRetired = Deno.errors.WorkerAlreadyRetired;
  return WorkerAlreadyRetired !== undefined && error instanceof WorkerAlreadyRetired;
};

export const RequestErrors = {
  MissingAuthHeader: "UNAUTHORIZED_NO_AUTH_HEADER",
  InvalidLegacyJWT: "UNAUTHORIZED_JWT",
  InvalidAsymmetricJWT: "UNAUTHORIZED_ASYMMETRIC_JWT",
  InvalidTokenFormat: "UNAUTHORIZED_INVALID_JWT_FORMAT",
  UnsupportedTokenAlgorithm: "UNAUTHORIZED_UNSUPPORTED_TOKEN_ALGORITHM",
} as const;
export type RequestErrors = (typeof RequestErrors)[keyof typeof RequestErrors];

interface AuthFailure {
  readonly code: RequestErrors;
  readonly message?: string;
}

const FunctionOverrideSchema = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  verifyJWT: Schema.optionalKey(Schema.Boolean),
  verify_jwt: Schema.optionalKey(Schema.Boolean),
  entrypointPath: Schema.optionalKey(Schema.String),
  entrypoint: Schema.optionalKey(Schema.String),
  importMapPath: Schema.optionalKey(Schema.String),
  import_map: Schema.optionalKey(Schema.String),
  importMapRoot: Schema.optionalKey(Schema.String),
  import_map_root: Schema.optionalKey(Schema.String),
  staticFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  static_files: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const FunctionOverridesSchema = Schema.Record(Schema.String, FunctionOverrideSchema);
const JsonWebKeySetSchema = Schema.declare(
  (value): value is jose.JSONWebKeySet =>
    typeof value === "object" &&
    value !== null &&
    "keys" in value &&
    Array.isArray(value.keys) &&
    value.keys.every((key) => typeof key === "object" && key !== null),
);
const parseConfig = (): FunctionOverrides =>
  Option.match(bootstrapConfig.functionsConfig, {
    onNone: () => ({}),
    onSome: (raw) =>
      Effect.runSync(
        Schema.decodeEffect(Schema.fromJsonString(FunctionOverridesSchema))(raw).pipe(
          Effect.orElseSucceed(() => ({})),
        ),
      ),
  });
const configured: FunctionOverrides = parseConfig();
const DEBUG = Option.getOrUndefined(bootstrapConfig.debug) === "true";
if (DEBUG) {
  const debugConfig = Object.fromEntries(
    Object.entries(configured).map(([name, config]) => [
      name,
      Object.fromEntries(Object.entries(config).filter(([key]) => key !== "env")),
    ]),
  );
  Effect.runSync(Console.log("Functions config:", JSON.stringify(debugConfig, null, 2)));
}

const getResponse = (
  payload: unknown,
  status: number,
  customHeaders: Record<string, string> = {},
) => {
  const headers = { ...customHeaders };
  let body: string | null = null;
  if (payload !== undefined && payload !== null) {
    if (typeof payload === "object") {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(payload);
    } else {
      headers["Content-Type"] = "text/plain";
      body = typeof payload === "string" ? payload : (JSON.stringify(payload) ?? null);
    }
  }
  return new Response(body, { status, headers });
};

/** Lets browsers read router errors on requests that skip the preflight; preflights still fail. */
const ERROR_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey",
  "Access-Control-Expose-Headers": "sb-error-code",
};

const getAuthErrorResponse = ({ code, message = "Invalid JWT" }: AuthFailure) =>
  getResponse({ code, message, msg: message }, STATUS_CODE.Unauthorized, {
    ...ERROR_CORS_HEADERS,
    "sb-error-code": code,
  });

const getWorkerErrorResponse = (error: unknown) => {
  for (const [denoError, sbCode] of DENO_SB_ERROR_MAP.entries()) {
    if (denoError !== undefined && error instanceof denoError) {
      return getResponse(
        {
          code: SB_SPECIFIC_ERROR_TEXT[sbCode],
          message: SB_SPECIFIC_ERROR_REASON[sbCode],
        },
        sbCode,
        ERROR_CORS_HEADERS,
      );
    }
  }
  return getResponse(
    {
      code: STATUS_TEXT[STATUS_CODE.InternalServerError],
      message: "Request failed due to an internal server error",
    },
    STATUS_CODE.InternalServerError,
    ERROR_CORS_HEADERS,
  );
};

export function extractBearerToken(rawToken: string) {
  const parts = rawToken.split(" ");
  return parts.length === 2 && parts[0] === "Bearer" ? parts[1] : null;
}

const getAuthToken = (request: Request): string | AuthFailure => {
  const authHeader = request.headers.get("authorization");
  const compatibility = request.headers.get("sb-api-key")?.replace("Bearer", "").trim();
  if (!authHeader && !compatibility)
    return { code: RequestErrors.MissingAuthHeader, message: "Missing authorization header" };
  const bearer = extractBearerToken(authHeader ?? "");
  const token = !bearer || bearer.startsWith("sb_") ? compatibility : bearer;
  return token ? token : { code: RequestErrors.InvalidTokenFormat, message: "Invalid JWT format" };
};

class BootstrapOperationError extends Data.TaggedError("BootstrapOperationError")<{
  readonly cause: unknown;
}> {}

const localJwks = Effect.runSync(
  Option.match(bootstrapConfig.jwks, {
    onNone: () =>
      Effect.succeedSome<ReturnType<typeof jose.createLocalJWKSet>>(
        jose.createLocalJWKSet({ keys: [] }),
      ),
    onSome: (value) =>
      Effect.gen(function* () {
        const keySet = yield* Schema.decodeEffect(Schema.fromJsonString(JsonWebKeySetSchema))(
          value,
        );
        return yield* Effect.try({
          try: () => jose.createLocalJWKSet(keySet),
          catch: (cause) => new BootstrapOperationError({ cause }),
        });
      }).pipe(Effect.option),
  }),
);
const selectedJwks = Option.getOrElse(localJwks, () => jose.createRemoteJWKSet(JWKS_ENDPOINT));
const foreign = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) => new BootstrapOperationError({ cause }),
  });
const isValidAsymmetricJWT = (jwt: string): Effect.Effect<Option.Option<AuthFailure>> =>
  Effect.gen(function* () {
    yield* foreign(() => jose.jwtVerify(jwt, selectedJwks));
    return Option.none<AuthFailure>();
  }).pipe(Effect.orElseSucceed(() => Option.some({ code: RequestErrors.InvalidAsymmetricJWT })));

function verifyHybridJWT(
  jwtSecret: string,
  jwt: string,
): Effect.Effect<Option.Option<AuthFailure>> {
  return Effect.gen(function* () {
    const algorithm = yield* Effect.try({
      try: () => jose.decodeProtectedHeader(jwt).alg,
      catch: (cause) => new BootstrapOperationError({ cause }),
    });
    if (!algorithm)
      return Option.some({ code: RequestErrors.InvalidTokenFormat, message: "Invalid JWT format" });
    if (algorithm === "HS256")
      return yield* foreign(() => jose.jwtVerify(jwt, new TextEncoder().encode(jwtSecret))).pipe(
        Effect.as(Option.none<AuthFailure>()),
        Effect.orElseSucceed(() => Option.some({ code: RequestErrors.InvalidLegacyJWT })),
      );
    if (ASYMMETRIC_JWT_ALGORITHMS.has(algorithm)) return yield* isValidAsymmetricJWT(jwt);
    return Option.some({
      code: RequestErrors.UnsupportedTokenAlgorithm,
      message: `Unsupported JWT algorithm ${algorithm}`,
    });
  }).pipe(
    Effect.orElseSucceed(() =>
      Option.some({
        code: RequestErrors.InvalidTokenFormat,
        message: "Invalid JWT format",
      }),
    ),
  );
}

const denoFileSystem: FunctionFileSystem = {
  lstat: (path, mode) =>
    (mode === "sync"
      ? Effect.try({
          try: () => Deno.lstatSync(path),
          catch: (cause) => new BootstrapOperationError({ cause }),
        })
      : foreign(() => Deno.lstat(path))
    ).pipe(
      Effect.mapError((cause) => new FunctionFileSystemError({ cause })),
      Effect.map((info) => ({
        isDirectory: info.isDirectory,
        isFile: info.isFile,
        isSymbolicLink: info.isSymlink,
        size: info.size,
        ...(info.mtime ? { modifiedAtMs: info.mtime.getTime() } : {}),
      })),
    ),
  realPath: (path) =>
    foreign(() => Deno.realPath(path)).pipe(
      Effect.mapError((cause) => new FunctionFileSystemError({ cause })),
    ),
  readDirectory: (path) =>
    Stream.suspend(() =>
      Stream.fromAsyncIterable(
        Deno.readDir(path),
        (cause) => new BootstrapOperationError({ cause }),
      ).pipe(Stream.map((entry) => entry.name)),
    ).pipe(
      Stream.runCollect,
      Effect.mapError((cause) => new FunctionFileSystemError({ cause })),
    ),
  readTextFile: (path) =>
    foreign(() => Deno.readTextFile(path)).pipe(
      Effect.mapError((cause) => new FunctionFileSystemError({ cause })),
    ),
};

const functionConfig = (slug: string): Effect.Effect<FunctionConfig | undefined> =>
  resolveFunctionConfig({
    root: FUNCTIONS_ROOT,
    filesRoot: Option.getOrUndefined(bootstrapConfig.filesRoot),
    slug,
    overrides: configured,
    fs: denoFileSystem,
  });
const warnedPlainDenoConfigs = new Set<string>();
// Edge Runtime has no user-worker option to load a Deno config from an arbitrary path.
const warnPlainDenoConfig = (slug: string, config: FunctionConfig): Effect.Effect<void> =>
  config.importMapDiscoveredByRuntime ||
  !isDenoConfigPath(config.importMapPath) ||
  warnedPlainDenoConfigs.has(slug)
    ? Effect.void
    : Effect.sync(() => warnedPlainDenoConfigs.add(slug)).pipe(
        Effect.andThen(
          Console.warn(
            `[functions] ${slug}: ${config.importMapPath} is not the nearest Deno config of ${config.entrypointPath}, so Edge Runtime loads it as a plain import map without comments or jsr:/npm: subpath imports. Move it next to the entrypoint or into a parent directory without a closer deno.json(c).`,
          ),
        ),
      );
const workerServicePath = createWorkerServicePathResolver(() =>
  Deno.makeTempDirSync({ prefix: "supabase-worker-" }),
);

/* `oneshot` retires a worker after one request; every other policy reuses it until the source changes. */
const REUSES_WORKERS = valueOr(bootstrapConfig.policy, "per_worker") !== "oneshot";
/* Walked per request, so a request sent after an edit never reaches a worker built before it. */
const currentSourceVersion = (config: FunctionConfig) =>
  sourceTreeVersion({
    root: FUNCTIONS_ROOT,
    filesRoot: valueOr(bootstrapConfig.filesRoot, FUNCTIONS_ROOT),
    config,
    fs: denoFileSystem,
  });

const shouldUsePackageJsonDiscovery = (config: FunctionConfig): Effect.Effect<boolean> =>
  config.importMapPath
    ? Effect.succeed(false)
    : packageJsonContainedFor({
        root: valueOr(bootstrapConfig.filesRoot, FUNCTIONS_ROOT),
        config,
        fs: denoFileSystem,
      });

interface RequestBodyReader {
  read(): Promise<{ done: true; value?: undefined } | { done: false; value: Uint8Array }>;
}
const requestBodyChunks = (body: RequestBodyReader) =>
  Stream.fromEffectRepeat(
    foreign(() => body.read()).pipe(
      Effect.flatMap((chunk) => (chunk.done ? Cause.done() : Effect.succeed(chunk.value))),
    ),
  );
const drainRequestBody = (body: RequestBodyReader | undefined) =>
  body === undefined ? Effect.void : Stream.runDrain(requestBodyChunks(body)).pipe(Effect.ignore);

export function prepareUserRequest(request: Request, body: RequestBodyReader | undefined): Request {
  const url = new URL(request.url);
  const forwardedHost = request.headers.get("x-forwarded-host");
  if (forwardedHost) url.hostname = forwardedHost;
  // The runtime closes a connection whose request body is unread, which gateways report as 502, so
  // the worker gets its own stream and cancelling it leaves the body for `drainRequestBody`.
  const forwarded = new Request(url.href, {
    method: request.method,
    headers: request.headers,
    body: body === undefined ? null : Stream.toReadableStream(requestBodyChunks(body)),
    signal: request.signal,
    duplex: "half",
  });
  forwarded.headers.delete("sb-api-key");
  EdgeRuntime.applySupabaseTag(request, forwarded);
  return forwarded;
}

Deno.serve({
  handler: (request: Request) =>
    Effect.runPromiseExit(
      Effect.gen(function* () {
        // `worker.fetch` settles its body pipe before resolving, so the drain only reads what the
        // worker abandoned.
        const body = yield* Effect.acquireRelease(
          Effect.sync(() => request.body?.getReader()),
          (body) => Effect.interruptible(drainRequestBody(body)),
        );
        const { pathname } = new URL(request.url);
        if (pathname === "/_internal/health") return getResponse({ message: "ok" }, STATUS_CODE.OK);
        if (pathname === "/_internal/metric")
          return Response.json(yield* foreign(() => EdgeRuntime.getRuntimeMetrics()));
        const functionName = pathname.split("/")[1];
        if (!functionName)
          return getResponse("Function not found", STATUS_CODE.NotFound, ERROR_CORS_HEADERS);
        const config = yield* functionConfig(functionName);
        if (!config)
          return getResponse("Function not found", STATUS_CODE.NotFound, ERROR_CORS_HEADERS);
        yield* warnPlainDenoConfig(functionName, config);
        if (request.method !== "OPTIONS" && config.verifyJWT) {
          const token = getAuthToken(request);
          if (typeof token !== "string") return getAuthErrorResponse(token);
          const authFailure = yield* verifyHybridJWT(JWT_SECRET, token);
          if (Option.isSome(authFailure)) return getAuthErrorResponse(authFailure.value);
        }
        const envVarsObj: Record<string, string> = {
          ...Deno.env.toObject(),
          ...Object.fromEntries(
            Object.entries(config.env ?? {}).filter(([name]) => !name.startsWith("SUPABASE_")),
          ),
          SUPABASE_FUNCTION_SLUG: functionName,
        };
        if (SUPABASE_PUBLISHABLE_KEY)
          envVarsObj.SUPABASE_PUBLISHABLE_KEYS = yield* Schema.encodeEffect(
            Schema.fromJsonString(Schema.Unknown),
          )({ default: SUPABASE_PUBLISHABLE_KEY });
        if (SUPABASE_SECRET_KEY)
          envVarsObj.SUPABASE_SECRET_KEYS = yield* Schema.encodeEffect(
            Schema.fromJsonString(Schema.Unknown),
          )({ default: SUPABASE_SECRET_KEY });
        const envVars = Object.entries(envVarsObj).filter(
          ([name]) => !EXCLUDED_ENVS.has(name) && !name.startsWith("SUPABASE_INTERNAL_"),
        );
        const noNpm = !(yield* shouldUsePackageJsonDiscovery(config));
        const servicePath = workerServicePath(functionName, config);
        /* A tree that cannot be read is not proven unchanged, so that request gets a fresh worker. */
        /* After an edit the old key's worker is not retired, so it can keep its memory until its wall clock limit, if one is set. */
        const poolKey = REUSES_WORKERS
          ? yield* currentSourceVersion(config).pipe(
              Effect.map((version) => `${servicePath}#${version}`),
              Effect.catchTag("FunctionFileSystemError", ({ cause }) =>
                DEBUG
                  ? Console.log(
                      `[functions] ${functionName}: cannot read its source, so this request gets a fresh worker: ${String(cause instanceof BootstrapOperationError ? cause.cause : cause)}`,
                    ).pipe(Effect.as(undefined))
                  : Effect.undefined,
              ),
            )
          : undefined;
        const workerRequest = Effect.gen(function* () {
          const worker = yield* foreign(() =>
            EdgeRuntime.userWorkers.create({
              servicePath,
              ...(poolKey === undefined ? {} : { poolKey }),
              memoryLimitMb: 256,
              workerTimeoutMs: Number.isFinite(WALLCLOCK_LIMIT_SEC)
                ? WALLCLOCK_LIMIT_SEC * 1000
                : 400_000,
              // Edge Runtime's reload mode re-extracts npm packages in place in the shared Deno cache,
              // where concurrent worker boots race on the same files.
              noModuleCache: false,
              noNpm,
              envVars,
              forceCreate: poolKey === undefined,
              customModuleRoot: "",
              cpuTimeSoftLimitMs: 1000,
              cpuTimeHardLimitMs: 2000,
              decoratorType: "tc39",
              maybeEntrypoint: toFileUrl(config.entrypointPath).href,
              context: {
                useReadSyncFileAPI: true,
                ...(config.importMapPath === "" || config.importMapDiscoveredByRuntime
                  ? {}
                  : { importMapPath: config.importMapPath }),
              },
              staticPatterns: config.staticFiles,
            }),
          );
          return yield* foreign(() => worker.fetch(prepareUserRequest(request, body)));
        });
        return yield* workerRequest.pipe(
          Effect.retry({
            times: 1,
            // A retired worker rejects the request before running it, so a bodyless request is safe
            // to replay; a forwarded body cannot be replayed.
            while: ({ cause }) => request.body === null && isWorkerAlreadyRetired(cause),
          }),
          Effect.catchTag("BootstrapOperationError", ({ cause }) =>
            Console.error("[functions] worker error", cause).pipe(
              Effect.andThen(Effect.succeed(getWorkerErrorResponse(cause))),
            ),
          ),
        );
      }).pipe(Effect.scoped),
      { signal: request.signal },
    ).then((exit) => {
      if (Exit.isSuccess(exit)) return exit.value;
      if (request.signal.aborted && Cause.hasInterruptsOnly(exit.cause))
        return new Response(null, { status: 499 });
      throw Cause.squash(exit.cause);
    }),
  onListen: () => {
    const names = Object.keys(configured);
    const examples = names.slice(0, 5).map((name) => ` - ${HOST_URL}/functions/v1/${name}`);
    Effect.runSync(
      Console.log(
        `Serving functions on ${HOST_URL}/functions/v1/<function-name>${examples.length ? `\n${examples.join("\n")}` : ""}\nUsing ${Deno.version.deno}`,
      ),
    );
  },
  onError: () =>
    getResponse(
      {
        code: STATUS_TEXT[500],
        message: "Request failed due to an internal server error",
      },
      500,
      ERROR_CORS_HEADERS,
    ),
});
