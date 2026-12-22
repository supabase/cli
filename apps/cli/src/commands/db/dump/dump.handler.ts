import { Config, Effect, FileSystem, Option, Path, Predicate, Ref } from "effect";
import type { Stack } from "@supabase/stack/effect";

import { CommandSettings } from "../../../config/command-settings.service.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import { hostedMutationPreapproval } from "../../../command-internal/hosted-consent/hosted-consent.ts";
import { resolveTarget } from "../../../command-internal/target/resolve-target.ts";
import { loadProjectEnvValues, readDbConfig } from "../../../command-internal/db-config.read.ts";
import { parseConnectionString } from "../../../command-internal/db-config.parse.ts";
import { resolveDbImage } from "../../../command-internal/db-image.ts";
import { pgDumpFailureSuggestion } from "../../../command-internal/connect-errors.ts";
import { bold, yellow } from "../../../command-internal/colors.ts";
import { maskSecret } from "../../../command-internal/mask-secret.ts";
import { DnsResolverFlag, NetworkIdFlag } from "../../../command-internal/global-flags.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import { Tty } from "../../../shared/runtime/tty.service.ts";
import { mutuallyExclusiveFlagsMessage } from "../../../shared/cli/flag-groups.ts";
import { Output } from "../../../shared/output/output.service.ts";
import type { DbDumpFlags } from "./dump.command.ts";
import {
  DbDumpMutuallyExclusiveFlagsError,
  DbDumpOpenFileError,
  DbDumpRequiresDataOnlyError,
  DbDumpRunError,
} from "./dump.errors.ts";
import {
  buildDataDumpEnv,
  buildRoleDumpEnv,
  buildSchemaDumpEnv,
  expandScript,
} from "../../../command-internal/pg-dump.env.ts";
import {
  pgDumpClientExitMessage,
  streamPgDumpWithClient,
} from "../../../command-internal/pg-dump.run.ts";
import {
  dumpConnForHostClient,
  rewriteDumpHostForToolContainer,
  toolContainerUsesHostNetwork,
} from "../../../command-internal/postgres-client.run.ts";
import { currentStackBackend } from "../../../command-internal/stack-backend.ts";
import {
  stackProjectDatabasePin,
  stackOpenReadyProject,
  stackRequireProjectRuntime,
} from "../../../command-internal/stack-local-database.ts";
import { databaseArtifactPin } from "@supabase/stack/internal/artifacts";
import { resolveBundledPostgresRuntime } from "../../../command-internal/bundled-postgres-client.ts";
import { supabaseEnvStringWithProjectFallback } from "../../../command-internal/supabase-env.ts";
import { orNoPoolerFallback, runWithPoolerFallback } from "../shared/pooler-fallback.ts";
import {
  dumpDataScript,
  dumpRoleScript,
  dumpSchemaScript,
} from "../../../command-internal/pg-dump.scripts.ts";

/**
 * Mutually-exclusive flag groups, in the established check order (the group
 * keys are sorted alphabetically). Each group's flags are in registration
 * order, matching the `[group]` in the error text; the set of violating
 * flags is alphabetised separately by `mutuallyExclusiveFlagsMessage`.
 */
const DUMP_EXCLUSIVE_GROUPS = [
  ["keep-comments", "data-only"],
  ["role-only", "data-only"],
  ["schema", "role-only"],
] as const;

const DUMP_FILE_MODE = 0o644;

/** Map a filesystem error to the `--file` open-failure error. */
const toOpenFileError = (cause: { readonly message: string }) =>
  new DbDumpOpenFileError({ message: `failed to open dump file: ${cause.message}` });

export const dbDump = Effect.fn("db.dump")(function* (flags: DbDumpFlags) {
  const output = yield* Output;
  const resolver = yield* DbConfigResolver;
  const cliSettings = yield* CommandSettings;
  const telemetryState = yield* TelemetryState;
  const linkedProjectCache = yield* LinkedProjectCache;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dnsResolver = yield* DnsResolverFlag;
  const networkIdFlag = yield* NetworkIdFlag;
  const tty = yield* Tty;
  const runtimeInfo = yield* RuntimeInfo;

  // Captured so the post-run finalizer can cache the project after the command's
  // own API calls.
  const linkedRefForCache = yield* Ref.make<string | undefined>(undefined);

  yield* Effect.gen(function* () {
    const projectEnv = yield* loadProjectEnvValues(fs, path, cliSettings.workdir);

    // Resolves grouped boolean flags' effective values (default false) for code paths
    // that need the value, not just presence.
    const dataOnly = Option.getOrElse(flags.dataOnly, () => false);
    const roleOnly = Option.getOrElse(flags.roleOnly, () => false);
    const keepComments = Option.getOrElse(flags.keepComments, () => false);

    // 1. `data-only` is required when `--use-copy`/`--exclude` are set, keyed on
    //    presence not value — `--use-copy --data-only=false` still passes.
    if ((flags.useCopy || flags.exclude.length > 0) && Option.isNone(flags.dataOnly)) {
      return yield* new DbDumpRequiresDataOnlyError({
        message: `required flag(s) "data-only" not set`,
      });
    }

    // 2. Mutually-exclusive flag groups. "Set" means explicitly set: an
    //    Option is set when `Some`, a boolean when explicitly `true`, a
    //    string-slice when non-empty.
    const isSet = (name: (typeof DUMP_EXCLUSIVE_GROUPS)[number][number]): boolean => {
      switch (name) {
        case "data-only":
          return Option.isSome(flags.dataOnly);
        case "role-only":
          return Option.isSome(flags.roleOnly);
        case "keep-comments":
          return Option.isSome(flags.keepComments);
        case "schema":
          return flags.schema.length > 0;
      }
    };
    for (const group of DUMP_EXCLUSIVE_GROUPS) {
      const set = group.filter(isSet);
      if (set.length > 1) {
        return yield* new DbDumpMutuallyExclusiveFlagsError({
          message: mutuallyExclusiveFlagsMessage(group, set),
        });
      }
    }

    // 3. Resolve the target (`--remote` or an alias, else local) and connect to it.
    const target = yield* resolveTarget(flags);
    // The linked-project cache is refreshed unconditionally afterward, even on a
    // connection-resolution failure.
    if (target.kind === "linked") {
      yield* Ref.set(linkedRefForCache, target.ref);
    }
    const connectionInput = {
      target,
      dnsResolver,
      password: flags.password,
      hasPasswordFlag: true,
      networkBanRemoval: yield* hostedMutationPreapproval,
      dryRun: flags.dryRun,
    };
    const { conn, isLocal, ref: resolvedRef } = yield* resolver.resolveConnection(connectionInput);
    const db = isLocal ? "local" : "remote";
    // On the linked path, re-read config with the resolved ref so a matching
    // `[remotes.<ref>]` block overrides `db.major_version` for the pg_dump image.
    const linkedRef = Option.getOrUndefined(resolvedRef ?? Option.none());
    // Guards a `None` from a non-linked path from clobbering the up-front capture.
    if (linkedRef !== undefined) {
      yield* Ref.set(linkedRefForCache, linkedRef);
    }

    // Read before the dry-run print so an invalid merged config fails rather than
    // silently printing a script.
    const tomlValues = yield* readDbConfig(fs, path, cliSettings.workdir, linkedRef);

    const backend = yield* currentStackBackend;
    const managedProject =
      backend.kind === "stack" && target.kind === "local"
        ? yield* stackOpenReadyProject.pipe(
            Effect.mapError(
              (cause) =>
                new DbDumpRunError({
                  message: cause.message,
                  ...("suggestion" in cause && cause.suggestion !== undefined
                    ? { suggestion: cause.suggestion }
                    : {}),
                  cause,
                }),
            ),
            Effect.map(Option.getOrUndefined),
          )
        : undefined;
    const managedStack: Stack | undefined = managedProject?.stack;
    const stackRuntime =
      backend.kind === "stack" && target.kind === "local"
        ? yield* stackRequireProjectRuntime
        : undefined;
    const bundledRuntime =
      backend.kind === "stack" && managedStack === undefined
        ? yield* resolveBundledPostgresRuntime(stackRuntime, runtimeInfo.platform, runtimeInfo.arch)
        : undefined;
    const useNativeClient = bundledRuntime?.kind === "native";
    const networkId = Option.getOrUndefined(networkIdFlag);
    const envNetworkId = yield* supabaseEnvStringWithProjectFallback(
      "SUPABASE_NETWORK_ID",
      projectEnv,
    );
    const dumpUsesHostNetwork =
      backend.kind === "stack"
        ? toolContainerUsesHostNetwork(networkId)
        : toolContainerUsesHostNetwork(
            networkId !== undefined && networkId.length > 0
              ? networkId
              : envNetworkId.length === 0
                ? undefined
                : envNetworkId,
          );
    // Loopback inside a bridge-networked tool container is the container itself; stack
    // targets are published by a host-side proxy that the Docker VM loopback never sees.
    // A managed stack runs pg_dump through its own command runtime against its own endpoint.
    const rewriteLoopbackTarget =
      backend.kind === "stack" ? managedStack === undefined : !dumpUsesHostNetwork;
    const dumpConn = useNativeClient
      ? target.kind === "local"
        ? dumpConnForHostClient(conn)
        : conn
      : rewriteLoopbackTarget
        ? {
            ...conn,
            host: rewriteDumpHostForToolContainer(conn.host, {
              platform: runtimeInfo.platform,
              usesHostNetwork: dumpUsesHostNetwork,
            }),
          }
        : conn;
    // A local stack's client matches its saved database build; any other target uses the
    // configured major's default pin.
    const databasePin =
      backend.kind === "stack"
        ? yield* Effect.gen(function* () {
            const saved = target.kind === "local" ? yield* stackProjectDatabasePin : undefined;
            return saved ?? (yield* databaseArtifactPin(String(tomlValues.majorVersion)));
          }).pipe(Effect.mapError((cause) => new DbDumpRunError({ message: cause.message, cause })))
        : undefined;
    const dumpMajor = tomlValues.majorVersion;
    const dumpClient =
      databasePin === undefined
        ? { kind: "container" as const }
        : managedStack !== undefined
          ? {
              kind: "stack" as const,
              stack: managedStack,
              command: roleOnly ? ("pg_dumpall" as const) : ("pg_dump" as const),
              pin: databasePin,
            }
          : {
              kind: "bundled" as const,
              command: roleOnly ? ("pg_dumpall" as const) : ("pg_dump" as const),
              pin: databasePin,
              runtime: bundledRuntime,
            };

    // 4. Pick the mode-specific script + env. --schema/-s and --exclude/-x arrive here
    //    already CSV-parsed by `parseSchemaFlags`.
    const opt = {
      schema: flags.schema,
      keepComments,
      excludeTable: flags.exclude,
      columnInsert: !flags.useCopy,
      remote: !isLocal,
    };
    // The script + diagnostic verb are connection-independent; the env is rebuilt
    // per connection so the pooler-fallback retry can target a different host.
    const mode = dataOnly
      ? ({
          verb: "data",
          noun: "data",
          script: dumpDataScript,
          buildEnv: buildDataDumpEnv,
        } as const)
      : roleOnly
        ? ({
            verb: "roles",
            noun: "roles",
            script: dumpRoleScript,
            buildEnv: buildRoleDumpEnv,
          } as const)
        : ({
            verb: "schemas",
            noun: "schema",
            script: dumpSchemaScript,
            buildEnv: buildSchemaDumpEnv,
          } as const);
    const managedDumpConn =
      managedProject === undefined
        ? undefined
        : yield* parseConnectionString(
            yield* managedProject.database.credentials({ from: "runtime" }).pipe(
              Effect.mapError((cause) => new DbDumpRunError({ message: cause.message, cause })),
              Effect.map((credentials) => credentials.databaseUrl ?? ""),
            ),
          );
    if (managedProject !== undefined && managedDumpConn === undefined)
      return yield* new DbDumpRunError({
        message: "The local stack runtime database URL is unavailable.",
      });
    const modeEnv = mode.buildEnv(managedDumpConn ?? dumpConn, opt);

    // Keys off `path.length > 0`, not flag presence: `--file ""` means stdout, no
    // file opened.
    const fileFlag = Option.filter(flags.file, (file) => file.length > 0);

    // 5. Dry-run: print the env-expanded script to stdout (no container).
    if (flags.dryRun) {
      yield* output.raw("DRY RUN: *only* printing the pg_dump script to console.\n", "stderr");
      yield* output.raw(`Dumping ${mode.verb} from ${db} database...\n`, "stderr");
      // An empty password is left as is, so masking doesn't hide that there is none.
      const password = modeEnv["PGPASSWORD"];
      const printedEnv =
        flags.reveal || password === undefined || password === ""
          ? modeEnv
          : { ...modeEnv, PGPASSWORD: maskSecret(password) };
      yield* output.raw(`${expandScript(mode.script, printedEnv)}\n`);
      // Still prints "Dumped <schema|data|roles> to <abs>." on dry-run, without creating/truncating
      // the file.
      if (Option.isSome(fileFlag)) {
        const dryRunFile = path.resolve(cliSettings.workdir, fileFlag.value);
        yield* output.raw(`Dumped ${mode.noun} to ${bold(dryRunFile)}.\n`, "stderr");
      }
      return;
    }

    // Resolved before opening `--file`; the dry-run path above never reaches here.
    const image =
      dumpClient.kind === "container"
        ? (yield* resolveDbImage(
            fs,
            path,
            cliSettings.workdir,
            dumpMajor,
            Option.getOrUndefined(tomlValues.orioledbVersion),
          )).image
        : "";

    // Resolves a relative `--file` against the workdir (e.g. --workdir /repo -f
    // out.sql → /repo/out.sql).
    const resolvedFile = Option.map(fileFlag, (file) => path.resolve(cliSettings.workdir, file));

    // PowerShell interposes a pipe for `>`/`|` and re-encodes what it reads with the
    // legacy console code page, mangling multi-byte UTF-8; TTYs, disk-file handles, and
    // MSYS/mintty pipes are byte-faithful and never warn.
    const trackNonAscii =
      runtimeInfo.platform === "win32" &&
      tty.stdoutIsPipe &&
      Option.isNone(resolvedFile) &&
      Option.getOrElse(yield* Config.option(Config.String("MSYSTEM")), () => "") === "" &&
      Option.getOrUndefined(yield* Config.option(Config.String("TERM_PROGRAM"))) !== "mintty";
    let sawNonAscii = false;

    // Open (create + truncate) the output file up front so an unwritable
    // `--file` path fails before the dump runs.
    if (Option.isSome(resolvedFile)) {
      yield* fs
        .writeFile(resolvedFile.value, new Uint8Array(0), { mode: DUMP_FILE_MODE })
        .pipe(Effect.mapError(toOpenFileError));
    }

    yield* Effect.annotateCurrentSpan({
      "db.dump.mode": mode.verb,
      "db.is_local": isLocal,
      "db.dump.dry_run": flags.dryRun,
    });

    // 6. Diagnostic to stderr (printed for both real and dry-run paths).
    yield* output.raw(`Dumping ${mode.verb} from ${db} database...\n`, "stderr");

    // 7. Streams pg_dump's stdout straight to the destination (file or stdout) at
    //    constant memory, chunk by chunk, via `streamPgDump`.
    const runContainer = (env: Readonly<Record<string, string>>) =>
      Option.isSome(resolvedFile)
        ? // `--file`: (re)truncate then append-stream. Truncating per attempt
          // ensures the file ends up holding only the successful attempt's
          // output when a pooler retry runs.
          fs.writeFile(resolvedFile.value, new Uint8Array(0), { mode: DUMP_FILE_MODE }).pipe(
            Effect.mapError(toOpenFileError),
            Effect.andThen(
              Effect.scoped(
                Effect.gen(function* () {
                  const file = yield* fs
                    .open(resolvedFile.value, { flag: "a" })
                    .pipe(Effect.mapError(toOpenFileError));
                  return yield* streamPgDumpWithClient({
                    image,
                    script: mode.script,
                    env,
                    onStdout: (chunk) =>
                      file.writeAll(chunk).pipe(Effect.mapError(toOpenFileError)),
                    projectEnvValues: projectEnv,
                    client: dumpClient,
                    forceHostNetwork: backend.kind === "stack",
                  });
                }),
              ),
            ),
          )
        : // stdout: write each chunk straight to stdout (binary-safe, no decode).
          // On a pooler retry the partial first-attempt bytes are left on
          // stdout (a pipe can't be rewound); streaming matches that.
          streamPgDumpWithClient({
            image,
            script: mode.script,
            env,
            onStdout: trackNonAscii
              ? (chunk) =>
                  Effect.suspend(() => {
                    for (let i = 0; !sawNonAscii && i < chunk.length; i += 1) {
                      if (chunk[i]! > 0x7f) sawNonAscii = true;
                    }
                    return output.rawBytes(chunk);
                  })
              : (chunk) => output.rawBytes(chunk),
            projectEnvValues: projectEnv,
            client: dumpClient,
            forceHostNetwork: backend.kind === "stack",
          });

    // 7b. IPv6 → IPv4-pooler retry, shared with `db pull`: a linked dump can reach the
    //     direct host from the CLI process yet fail inside the container on an
    //     IPv6-only Docker network. Falls back to `None` on any resolution error so the
    //     original pg_dump failure surfaces instead of a fallback-setup error.
    const result = yield* runContainer(modeEnv).pipe(
      Effect.flatMap((dumped) =>
        runWithPoolerFallback({
          result: dumped,
          connType: target.kind,
          host: conn.host,
          isLocal,
          projectHost: cliSettings.projectHost,
          resolvePooler: () => orNoPoolerFallback(resolver.resolvePoolerFallback(connectionInput)),
          runWithConn: (c) => runContainer(mode.buildEnv(c, opt)),
          reprintOnRetry: output.raw(`Dumping ${mode.verb} from ${db} database...\n`, "stderr"),
        }),
      ),
      Effect.withSpan("db.dump.run"),
      Effect.catchIf(
        (error) =>
          Predicate.isTagged(error, "DockerRunError") &&
          stackRuntime === "native" &&
          runtimeInfo.platform === "win32",
        (error) =>
          Effect.fail(
            new DbDumpRunError({
              message: error.message,
              suggestion: "Install Docker Desktop to dump a native stack on Windows.",
            }),
          ),
      ),
    );

    // 8. The dump has already been streamed to the destination by `runContainer`
    //    (to `--file` or stdout) as pg_dump produced it.

    // 9. A nonzero exit classifies `result.stderr` (the retry's stderr when a retry
    //    ran, otherwise the original) into an actionable suggestion, e.g. IPv6
    //    connectivity.
    if (result.exitCode !== 0) {
      const suggestion = pgDumpFailureSuggestion(result.stderr);
      return yield* new DbDumpRunError({
        message: pgDumpClientExitMessage(dumpClient, result.exitCode),
        ...(suggestion === undefined ? {} : { suggestion }),
      });
    }

    // Report the absolute output path on stderr.
    if (Option.isSome(resolvedFile)) {
      yield* output.raw(`Dumped ${mode.noun} to ${bold(resolvedFile.value)}.\n`, "stderr");
    }

    if (sawNonAscii) {
      yield* output.raw(
        `${yellow("WARNING:")} The dump contains non-ASCII characters. ` +
          "Some Windows shells (notably Windows PowerShell 5.1) corrupt them when redirecting " +
          "or piping output. If the result looks garbled, re-run with --file (e.g. -f dump.sql) " +
          "to write the dump directly to disk.\n",
        "stderr",
      );
    }
  }).pipe(
    // Cache the linked project (telemetry groups) in post-run, after the
    // command's own API calls, then flush telemetry. The cache layer no-ops
    // when the file exists / no token / non-200.
    Effect.ensuring(
      Effect.flatMap(Ref.get(linkedRefForCache), (ref) =>
        ref !== undefined ? linkedProjectCache.cache(ref) : Effect.void,
      ),
    ),
    Effect.ensuring(telemetryState.flush),
  );
});
