import { StackError, type ServiceCreation, type Stack } from "@supabase/stack/effect";
import { functionsHostApiUrl } from "@supabase/stack/internal/composition";
import {
  DateTime,
  Effect,
  Equal,
  Fiber,
  FileSystem,
  Option,
  Path,
  Schema,
  Stream,
  type Scope,
} from "effect";
import { inferFunctionsManifest, type CliConfig } from "@supabase/config/effect/io";
import { Output } from "../../../shared/output/output.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import { ProcessControl } from "../../../shared/runtime/process-control.service.ts";
import { loadConfigFileRef } from "../../../command-internal/config-file-ref.ts";
import { startLocalStackSuggestion } from "../../../command-internal/connect-errors.ts";
import { loadStackConfig, StackConfigError } from "../../../command-internal/stack-config.ts";
import { FUNCTION_SLUG_PATTERN } from "../../../command-internal/config-validate.ts";
import {
  LockResolutionError,
  readSelectionOrBundled,
} from "../../../command-internal/stack-lock.ts";
import {
  FunctionsEnvError,
  resolveFunctionsEnv,
} from "../../../shared/functions/functions-config.ts";
import { LocalDbRunningError } from "../../../command-internal/db-bootstrap/local-db-running.ts";
import { stackOpenReadyProject } from "../../../command-internal/stack-local-database.ts";
import { selectedStackFlags } from "../../../command-internal/stack-target.ts";
import { DebugFlag, OutputFlag } from "../../../command-internal/global-flags.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import type { FunctionsServeFlags } from "../../../shared/functions/serve.ts";
import { logEvent, markerText } from "../../../command-internal/stack-log-events.ts";
import { FunctionsServeStackError } from "./serve.errors.ts";

type Instance = Effect.Success<ReturnType<Stack["services"]["get"]>>;
type FunctionsInstance = Extract<Instance, { readonly service: "functions" }>;
type FunctionsCreation = Extract<ServiceCreation, { readonly service: "functions" }>;

const JwkArray = Schema.fromJsonString(Schema.Array(Schema.Unknown));
const JwksDocument = Schema.fromJsonString(Schema.Struct({ keys: Schema.Array(Schema.Unknown) }));

const serveReason = (cause: { readonly message: string }): FunctionsServeStackError["reason"] => {
  if (Schema.is(StackError)(cause)) return "stack";
  if (Schema.is(LockResolutionError)(cause))
    return cause.reason === "io" ? "runtime" : "invalid-config";
  if (cause instanceof FunctionsEnvError || cause instanceof StackConfigError)
    return "invalid-config";
  // The session only decodes the stack's saved credentials.
  if (cause instanceof Schema.SchemaError) return "state";
  return cause instanceof LocalDbRunningError ? "lifecycle" : "runtime";
};

const runtimeError = (cause: { readonly message: string; readonly suggestion?: string }) =>
  cause instanceof FunctionsServeStackError
    ? cause
    : new FunctionsServeStackError({
        reason: serveReason(cause),
        message: cause.message,
        ...(cause.suggestion === undefined ? {} : { suggestion: cause.suggestion }),
        cause,
      });
const invalidConfig = (message: string) =>
  new FunctionsServeStackError({ reason: "invalid-config", message });

/* The env file, or functions/.env, wins over secrets. Without an env file each enabled function
   also gets its own .env, under its config env. */
const serveEnv = Effect.fn("functions.serve.env")(function* (
  workdir: string,
  envFile: Option.Option<string>,
  project: CliConfig,
  base: Pick<FunctionsCreation["config"], "functionsRoot" | "functions" | "env">,
) {
  const manifest = Option.isSome(envFile)
    ? {}
    : yield* inferFunctionsManifest({ cwd: workdir, config: project, search: false });
  const resolved = yield* resolveFunctionsEnv({
    secrets: base.env ?? {},
    functionsDir: base.functionsRoot,
    envFile,
    functionSlugs: Object.entries(manifest).flatMap(([slug, { enabled }]) =>
      enabled && FUNCTION_SLUG_PATTERN.test(slug) ? [slug] : [],
    ),
    warn: true,
  });
  const functions = { ...base.functions };
  for (const [slug, env] of Object.entries(resolved.functions))
    functions[slug] = { ...functions[slug], env: { ...env, ...functions[slug]?.env } };
  return {
    env: resolved.shared,
    ...(base.functions === undefined && Object.keys(resolved.functions).length === 0
      ? {}
      : { functions }),
  };
});

const follow = Effect.fn("functions.serve.follow")(function* (
  instance: FunctionsInstance,
  launch: Effect.Effect<void, { readonly message: string }, Scope.Scope>,
) {
  const output = yield* Output;
  const stackFlags = yield* selectedStackFlags;
  // The owner may pin a follow's start after the launch begins; a time bound taken before launch
  // keeps its first output.
  const since = DateTime.formatIso(yield* DateTime.now);
  const logs = yield* instance.readLogs({ follow: true, since }).pipe(
    Stream.runForEach((record) => {
      const lost = record.kind === "lost" && record.count !== undefined;
      if (record.kind !== "stdout" && record.kind !== "stderr" && !lost) return Effect.void;
      if (output.format === "stream-json")
        return output.event(
          logEvent({ ...record, service: "functions", instanceId: instance.id }, "live"),
        );
      return record.kind === "stdout" || record.kind === "stderr"
        ? output.raw(`${record.text ?? ""}\n`, record.kind)
        : output.raw(`${markerText(record)}\n`, "stderr");
    }),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* launch.pipe(Effect.withSpan("functions.serve.launch"));
  yield* instance.ready.pipe(Effect.withSpan("functions.serve.waitReady"));
  const url = (yield* instance.credentials()).url;
  if (url === undefined) return yield* invalidConfig("Functions has no public HTTP endpoint.");
  if (output.format === "stream-json") yield* output.result({ instance_id: instance.id, url });
  else yield* output.raw(`Serving Functions at ${url}\n`);
  yield* Effect.raceFirst(
    Fiber.join(logs).pipe(
      Effect.andThen(
        Effect.fail(
          new FunctionsServeStackError({
            reason: "runtime",
            message: "The Functions log stream ended.",
          }),
        ),
      ),
    ),
    instance.followStatus.pipe(
      Stream.runForEach((status) => {
        if (status.currentOperation === "restart") return Effect.void;
        return status.lifecycle === "stopped" ||
          status.health === "unhealthy" ||
          status.error !== undefined
          ? Effect.fail(
              new FunctionsServeStackError({
                reason: "runtime",
                message:
                  status.error?.message ?? "The Functions service stopped or became unhealthy.",
                suggestion: `Run supabase start${stackFlags} to make Functions available again.`,
              }),
            )
          : Effect.void;
      }),
    ),
  );
});

const session = Effect.fn("functions.serve.session")(function* (flags: FunctionsServeFlags) {
  const output = yield* Output;
  const processControl = yield* ProcessControl;
  const settings = yield* CommandSettings;
  const runtime = yield* RuntimeInfo;
  const path = yield* Path.Path;
  const legacyOutput = yield* OutputFlag;
  const debug = yield* DebugFlag;
  if (output.format === "json" || Option.isSome(legacyOutput))
    return yield* new FunctionsServeStackError({
      reason: "flags",
      message: "Functions serve requires text or stream-json output.",
      suggestion: "Use --output-format stream-json for structured live output.",
    });
  if (
    Option.isSome(flags.importMap) ||
    flags.inspect ||
    Option.isSome(flags.inspectMode) ||
    flags.inspectMain
  )
    return yield* new FunctionsServeStackError({
      reason: "flags",
      message: "Import-map and inspector flags are not supported by experimental Functions serve.",
      suggestion: "Remove --import-map, --inspect, --inspect-mode, and --inspect-main.",
    });
  const opened = yield* stackOpenReadyProject;
  if (Option.isNone(opened))
    return yield* new FunctionsServeStackError({
      reason: "lifecycle",
      message: "The local stack is not running.",
      suggestion: startLocalStackSuggestion(settings.workdir),
    });
  const { stack, database } = opened.value;
  /* The stack saved its paths under the real project root, so a symlinked workdir must resolve
     to the same root. */
  const workdir = yield* (yield* FileSystem.FileSystem).realPath(settings.workdir);
  const composition = yield* stack.composition.describe;
  const instances = yield* stack.services.list;
  const members = instances.filter(({ id }) =>
    composition.members.some((member) => member.id === id),
  );
  const existing = members.find((instance) => instance.service === "functions");
  const envFile = Option.map(flags.envFile, (file) => path.resolve(runtime.cwd, file));
  const config = yield* loadStackConfig(workdir, { selection: readSelectionOrBundled });
  const creations = yield* config.creations(stack.id);
  const source = creations.find(
    (creation): creation is FunctionsCreation => creation.service === "functions",
  );
  if (source === undefined) {
    const configFile = yield* loadConfigFileRef(workdir);
    return yield* invalidConfig(
      `Enable edge_runtime in ${configFile.path} before serving Functions.`,
    );
  }
  const cleanupWarning = (message: string, error: { readonly message: string }) =>
    output
      .raw(`${message}: ${error.message}\n`, "stderr")
      .pipe(Effect.andThen(processControl.setExitCode(1)));

  if (existing?.service === "functions") {
    const before = yield* existing.status;
    if (before.config.service !== "functions")
      return yield* invalidConfig("Invalid saved Functions configuration.");
    /* Only a killed `serve --no-watch` leaves `watch` saved; dropping it turns the check back on. */
    const { watch: leftWatch, ...saved } = before.config.config;
    /* Fresh config functions replace saved ones, so a serve that never restored cannot leave stale
       per-function env behind. Debug follows this command's own flag, not the one `start` saved. */
    const { functions: _savedFunctions, debug: _savedDebug, ...savedSettings } = saved;
    const desired = {
      ...savedSettings,
      ...(yield* serveEnv(workdir, envFile, config.source, {
        functionsRoot: saved.functionsRoot,
        env: source.config.env,
        functions: source.config.functions,
      })),
      ...(Option.isSome(flags.noVerifyJwt) ? { verifyJwt: !flags.noVerifyJwt.value } : {}),
      ...(flags.noWatch ? { watch: false } : {}),
      ...(debug ? { debug: true } : {}),
    };
    const changed = leftWatch !== undefined || !Equal.equals(saved, desired);
    yield* Effect.annotateCurrentSpan({
      "functions.instance": "existing",
      "config.changed": changed,
    });
    const launch = changed
      ? Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const mutation = yield* restore(existing.restart({ config: desired })).pipe(
              Effect.forkScoped(),
            );
            // A submitted restart must settle before cleanup reads its persisted configuration.
            yield* Effect.addFinalizer(() =>
              Fiber.await(mutation).pipe(
                Effect.andThen(existing.status),
                Effect.flatMap((current) =>
                  Equal.equals(current.config.config, desired) ||
                  (Equal.equals(current.config.config, saved) && current.lifecycle === "stopped")
                    ? existing.restart({ config: saved })
                    : Effect.void,
                ),
                Effect.catch((error) =>
                  cleanupWarning("Failed to restore Functions configuration", error),
                ),
              ),
            );
            return yield* restore(Fiber.join(mutation));
          }),
        )
      : existing.start;
    yield* follow(existing, launch);
    return;
  }

  for (const instance of instances) {
    if (instance.service !== "functions") continue;
    const status = yield* instance.status;
    if (status.lifecycle !== "stopped" || status.wakeEnabled)
      return yield* new FunctionsServeStackError({
        reason: "lifecycle",
        message: `Standalone Functions instance ${instance.id} is already active.`,
        suggestion: "Stop the stack before starting another Functions serving session.",
      });
  }
  const databaseStatus = yield* database.status;
  if (databaseStatus.config.service !== "database")
    return yield* invalidConfig("Invalid saved database configuration.");
  const identity = yield* stack.credentials.get;
  if (identity === undefined) return yield* invalidConfig("The stack has no saved credentials.");
  yield* Effect.annotateCurrentSpan("functions.instance", "temporary");
  const refreshedJwks = yield* config.remoteJwks((line) => output.raw(line, "stderr"));
  const savedRemoteKeys = yield* Schema.decodeEffect(JwkArray)(identity.remoteJwks);
  const savedJwks = yield* Schema.decodeEffect(JwksDocument)(identity.jwks);
  const localKeys = savedJwks.keys.slice(savedRemoteKeys.length);
  const remoteKeys =
    refreshedJwks === undefined ? [] : yield* Schema.decodeEffect(JwkArray)(refreshedJwks);
  const jwks = yield* Schema.encodeEffect(JwksDocument)({ keys: [...remoteKeys, ...localKeys] });
  const databaseUrl = (yield* database.credentials({ from: "runtime" })).functionsDatabaseUrl;
  if (databaseUrl === undefined) return yield* invalidConfig("The database has no runtime URL.");
  const apiSource = [...members, ...instances].find(
    (instance) =>
      instance.service === "rest" ||
      instance.service === "auth" ||
      instance.service === "storage" ||
      instance.service === "realtime",
  );
  const apiStatus = apiSource === undefined ? undefined : yield* apiSource.status;
  const savedPort = apiStatus?.endpoints.find(({ name }) => name === "http")?.port;
  const requestedPort = source.endpoints?.http?.port;
  const port =
    savedPort ?? (typeof requestedPort === "number" ? requestedPort : config.source.api.port);
  const databaseAddress = URL.parse(databaseUrl);
  if (databaseAddress === null) return yield* invalidConfig("Invalid runtime database URL.");
  const apiUrl =
    apiSource === undefined
      ? `http://${databaseAddress.hostname}:${port}`
      : (yield* apiSource.credentials({ from: "runtime" })).apiUrl;
  if (apiUrl === undefined) return yield* invalidConfig("The stack has no runtime API URL.");
  /* Without an API member, saved api TLS still makes the banner's host API origin
     `https://127.0.0.1:<port>`. */
  const hostApiUrl =
    apiSource === undefined
      ? (yield* stack.apiTls.get) === undefined
        ? undefined
        : `https://127.0.0.1:${port}`
      : functionsHostApiUrl((yield* apiSource.credentials({ from: "host" })).apiUrl);
  const { jwtSecret: _jwtSecret, ...sourceConfig } = source.config;
  const creation: FunctionsCreation = {
    ...source,
    config: {
      ...sourceConfig,
      jwks,
      apiUrl,
      ...(hostApiUrl === undefined ? {} : { hostApiUrl }),
      databaseUrl,
      ...(yield* serveEnv(workdir, envFile, config.source, source.config)),
      ...(Option.isSome(flags.noVerifyJwt) ? { verifyJwt: !flags.noVerifyJwt.value } : {}),
      ...(flags.noWatch ? { watch: false } : {}),
      ...(debug ? { debug: true } : {}),
    },
    endpoints: { ...source.endpoints, http: { port } },
  };
  const temporary = yield* Effect.acquireRelease(
    stack.services.create(creation).pipe(Effect.withSpan("functions.serve.createInstance")),
    (instance) =>
      instance.status.pipe(
        Effect.andThen(instance.destroy),
        Effect.catch((error) => cleanupWarning("Failed to remove temporary Functions", error)),
      ),
  );
  yield* follow(temporary, temporary.start);
});

export const functionsServeStack = Effect.fn("functions.serve.stack")(function* (
  flags: FunctionsServeFlags,
) {
  const telemetry = yield* TelemetryState;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const control = yield* ProcessControl;
      yield* control.holdSignals(["SIGINT", "SIGTERM"]);
      const shutdown = yield* control
        .awaitSignal()
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.raceFirst(Fiber.join(shutdown).pipe(Effect.asVoid), session(flags));
    }),
  ).pipe(Effect.mapError(runtimeError), Effect.ensuring(telemetry.flush));
});
