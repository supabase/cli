import { Clock, Effect, FileSystem, Option, Path, Predicate } from "effect";
import { ChildProcessSpawner } from "effect/process";

import {
  DebugFlag,
  DnsResolverFlag,
  NetworkIdFlag,
} from "../../../command-internal/global-flags.ts";
import { removedFlag } from "../../../command-internal/removed-command.ts";
import { branchClause, detectGitBranch } from "../../../shared/git/git-branch.ts";
import { announceTarget } from "../../../shared/output/command-target.service.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { CliConfigKeys } from "../../../config/cli-config-keys.ts";
import { CliConfigValues } from "../../../config/cli-config-values.service.ts";
import { ProjectRefNotLinkedError } from "../../../config/project-ref.errors.ts";
import { aqua } from "../../../command-internal/colors.ts";
import { startLocalStackSuggestion } from "../../../command-internal/connect-errors.ts";
import {
  readDbConfig,
  resolveDeclarativeDir,
  type DbConfigValues,
} from "../../../command-internal/db-config.read.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import {
  listRemoteMigrations,
  loadLocalVersions,
  migrationVersionFromPath,
} from "../../../command-internal/migration-history.ts";
import { hostedMutationPreapproval } from "../../../command-internal/hosted-consent/hosted-consent.ts";
import {
  resolveTarget,
  type LinkedTarget,
} from "../../../command-internal/target/resolve-target.ts";
import type { RemoteValue } from "../../../command-internal/target/remote-value.ts";
import { resolveRemoteTarget } from "../../../command-internal/target/remote-resolution.ts";
import { warnOnStderr } from "../../../shared/output/stderr-warning.ts";
import {
  renderDbUrlTarget,
  renderLocalTarget,
} from "../../../command-internal/target/target-identity.ts";
import { parseTargetSelector } from "../../../command-internal/target/target-selector.ts";
import { withUnresolvedBranchSuggestion } from "../../../command-internal/target/unresolved-branch-suggestion.ts";
import { getHostname } from "../../../command-internal/hostname.ts";
import { makeDir } from "../../../command-internal/make-dir.ts";
import { DbConnection, type PgConnInput } from "../../../command-internal/db-connection.service.ts";
import {
  rewriteDumpHostForToolContainer,
  toolContainerUsesHostNetwork,
} from "../../../command-internal/postgres-client.run.ts";
import { toPostgresURL } from "../../../command-internal/postgres-url.ts";
import { findDropStatements } from "../../../command-internal/sql-split.ts";
import { buildLocalDbContainerInputs } from "../../../command-internal/db-bootstrap/local-container-inputs.ts";
import { currentStackBackend } from "../../../command-internal/stack-backend.ts";
import { StackApi } from "../../../command-internal/stack-api.ts";
import {
  stackLocalDatabaseConn,
  stackRejectNativeDockerDiffEngine,
} from "../../../command-internal/stack-local-database.ts";
import {
  passedStackSelectorFlag,
  rejectStackSelectorOnLegacy,
  selectedStackFlags,
} from "../../../command-internal/stack-target.ts";
import {
  stackPrepareShadowSource,
  stackWithShadowDatabase,
} from "../../../command-internal/stack-shadow.ts";
import { isLocalDbRunning } from "../../../command-internal/db-bootstrap/local-db-running.ts";
import { waitForPostgresReady } from "../../../command-internal/db-bootstrap/health-check.ts";
import { withShadowDatabase } from "../../../command-internal/db-bootstrap/shadow-cache.ts";
import {
  createShadowDatabase,
  migrateShadowDatabase,
  removeShadowDatabase,
  shadowRunInputFromLocalContainerInputs,
} from "../../../command-internal/db-bootstrap/shadow-database.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import {
  resolveDiffEngine,
  schemaPathsTransitionWarning,
} from "../../../command-internal/diff-engine.ts";
import {
  formatMigrationTimestamp,
  getMigrationPath,
} from "../../../command-internal/migration-file.ts";
import { diffMigra } from "../shared/migra.ts";
import {
  PgDeltaEngine,
  type PgDeltaDatabaseEndpoint,
  type PgDeltaDiffResult,
  type PgDeltaEndpoint,
  type PgDeltaRenderedFile,
} from "../shared/pgdelta-engine.service.ts";
import { parsePgDeltaNextEndpoint } from "../shared/pgdelta-engine.next.layer.ts";
import { LoadPgDeltaSqlFiles } from "../shared/pgdelta-files.ts";
import { writePgDeltaMigrations } from "../shared/pgdelta-migrations.write.ts";
import { type PgDeltaContext, isPgDeltaDebugEnabled } from "../../../command-internal/pgdelta.ts";
import { prepareShadowSource } from "../shared/shadow-source.ts";
import { updateMigrationHistory } from "../pull/pull.sync.ts";
import type { DbDiffFlags } from "./diff.command.ts";
import {
  classifyExplicitRef,
  explicitDeprecationMessages,
  explicitIpv6Error,
  explicitSelectorError,
  unlinkedRemoteSuggestion,
  unresolvedBranchSuggestion,
} from "./diff.explicit.ts";
import {
  DbDiffDbNotRunningError,
  DbDiffEngineConflictError,
  DbDiffExplicitFlagsError,
  DbDiffWriteError,
} from "./diff.errors.ts";
import { diffSchemaPgAdmin } from "./pgadmin-diff.ts";

const warnDiff = `WARNING: The diff tool is not foolproof, so you may need to manually rearrange and modify the generated migration.
Run ${aqua("supabase db reset")} to verify that the new migration does not generate errors.`;

const declarativeBaselineAdvisory = (declarativePath: string | null) => ({
  code: "DeclarativeSchemaNotUsedAsDiffBaseline",
  severity: "info",
  message: "Declarative schema files were not used as the db diff baseline.",
  context: {
    baseline: "supabase/migrations",
    declarativePath,
    fileFlagFiltersObjects: false,
  },
});

const declarativeNextSteps = (suggestMigra: boolean, syncNeedsExperimental: boolean) =>
  `Run ${aqua(`supabase db schema declarative sync${syncNeedsExperimental ? " --experimental" : ""}`)} to generate a migration from them${suggestMigra ? `, or pass ${aqua("--use-migra")} to diff them with migra` : ""}.`;

const declarativeBaselineNote = (displayPath: string, nextSteps: string) =>
  `Note: db diff -f uses supabase/migrations as its baseline. Declarative schema files in ${displayPath} are not part of that baseline. If migrations are empty or outdated, the generated migration may include existing declarative objects. -f names the migration; it does not filter objects. ${nextSteps}\n`;

const declarativeFilesIgnoredNote = (displayPath: string, nextSteps: string) =>
  `Note: db diff compares supabase/migrations with the target database; declarative schema files in ${displayPath} are not read. ${nextSteps}\n`;

/**
 * Records the migrations a local `-f` diff just wrote as applied, since the database they were
 * diffed from already has their changes. Does nothing unless they are the only unapplied local
 * migrations. The files are already on disk, so a failure is a warning, not an error.
 */
const recordLocalMigrations = Effect.fnUntraced(function* (
  conn: PgConnInput,
  workdir: string,
  writtenFiles: ReadonlyArray<string>,
) {
  const connection = yield* DbConnection;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dnsResolver = yield* DnsResolverFlag;
  const written = writtenFiles.map((file) => ({
    path: file,
    version: migrationVersionFromPath(file),
  }));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* connection.connect(conn, { isLocal: true, dnsResolver });
      const applied = yield* listRemoteMigrations(session);
      const local = yield* loadLocalVersions(
        fs,
        path,
        path.join(workdir, "supabase", "migrations"),
      );
      const unapplied = local.filter((version) => !applied.includes(version));
      const onlyWrittenAreUnapplied =
        unapplied.length === written.length &&
        written.every(({ version }) => unapplied.includes(version));
      if (!onlyWrittenAreUnapplied) return;
      yield* updateMigrationHistory(session, fs, path, written).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const versions = written.map(({ version }) => version).join(" ");
            const stackFlags =
              (yield* currentStackBackend).kind === "stack" ? yield* selectedStackFlags : "";
            yield* warnOnStderr(
              `The new migration was not recorded as applied: ${error.message}\nTo record it, run \`supabase migration repair --status applied ${versions}${stackFlags}\``,
            );
          }),
        ),
      );
    }),
  ).pipe(
    // No repair command here: an older migration may be unapplied.
    Effect.catch((error) =>
      warnOnStderr(`The new migration was not recorded as applied: ${error.message}`),
    ),
  );
});

const EXPLICIT_REF_VALUES_MESSAGE = (flag: "--from" | "--to") =>
  `${flag} takes local, migrations, remote, a project ref, a branch name or a postgresql:// URL`;

export const dbDiff = Effect.fn("db.diff")(function* (flags: DbDiffFlags) {
  if (Option.isSome(flags.usePgSchema)) {
    return yield* removedFlag("--use-pg-schema", "Use the default pg-delta engine or --use-migra.");
  }
  const output = yield* Output;
  const resolver = yield* DbConfigResolver;
  const pgDelta = yield* PgDeltaEngine;
  const cliSettings = yield* CommandSettings;
  const project = yield* CommandProject;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeInfo = yield* RuntimeInfo;
  const dnsResolver = yield* DnsResolverFlag;
  const debug = yield* DebugFlag;
  const stackApi = yield* Effect.serviceOption(StackApi);
  const configValues = yield* CliConfigValues;

  return yield* Effect.gen(function* () {
    // The engine flags (`use-migra use-pgadmin use-pg-delta`) are a mutually exclusive group;
    // "set" means the flag was explicitly passed (`Option.isSome`). `use-pg-schema` is rejected
    // unconditionally above, so it never reaches `engineSet`.
    const engineSet: Array<string> = [];
    if (Option.isSome(flags.useMigra)) engineSet.push("use-migra");
    if (Option.isSome(flags.usePgAdmin)) engineSet.push("use-pgadmin");
    if (Option.isSome(flags.usePgDelta)) engineSet.push("use-pg-delta");
    if (engineSet.length > 1) {
      return yield* new DbDiffEngineConflictError({
        message: `if any flags in the group [use-migra use-pgadmin use-pg-delta] are set none of the others can be; [${[...engineSet].sort().join(" ")}] were all set`,
      });
    }
    // `--use-migra=false` / `--use-pgadmin=false` keep the pg-delta default, which the stack
    // backend supports, so only a true value is rejected there.
    const useMigra = Option.getOrElse(flags.useMigra, () => false);
    if (useMigra || Option.getOrElse(flags.usePgAdmin, () => false)) {
      yield* stackRejectNativeDockerDiffEngine(useMigra ? "--use-migra" : "--use-pgadmin");
    }

    // Config is read lazily per path, not unconditionally up front: reading the base config
    // before the ref is known would validate fields a `[remotes.<ref>]` block overrides, which
    // would fail a linked diff that should succeed. Explicit mode loads its own config below.

    // Explicit `--from`/`--to` mode: both required, always pg-delta. An empty value
    // (a shell var expanding to `""`) counts as unset — `--from "" --to ""` falls
    // through to the normal diff, while `--from x --to ""` still errors.
    const from = Option.getOrElse(flags.from, () => "");
    const to = Option.getOrElse(flags.to, () => "");
    const fromSet = from.length > 0;
    const toSet = to.length > 0;
    if (fromSet || toSet) {
      yield* Effect.annotateCurrentSpan({ "diff.mode": "explicit", "diff.engine": "pg-delta" });
      if (!fromSet || !toSet) {
        return yield* new DbDiffExplicitFlagsError({
          message: "must set both --from and --to when using explicit diff mode",
        });
      }
      if (Option.isSome(flags.remote)) {
        return yield* new DbDiffExplicitFlagsError({
          message: "--remote doesn't apply with --from/--to; use --from=remote or --to=remote.",
        });
      }
      yield* rejectStackSelectorOnLegacy;
      const stackFlag = yield* passedStackSelectorFlag;
      if (
        stackFlag !== undefined &&
        !Predicate.isTagged(classifyExplicitRef(from), "Local") &&
        !Predicate.isTagged(classifyExplicitRef(to), "Local")
      ) {
        return yield* new DbDiffExplicitFlagsError({
          message: `${stackFlag} selects a local stack, but neither --from nor --to is local.`,
        });
      }
      const { selection, deprecations } = yield* Effect.fromResult(parseTargetSelector(flags)).pipe(
        Effect.mapError(explicitSelectorError),
      );
      const projectRefTarget =
        selection._tag === "Ref" || selection._tag === "Branch" ? selection : undefined;
      if (Option.isSome(flags.projectRef)) {
        if (projectRefTarget === undefined) {
          return yield* new DbDiffExplicitFlagsError({
            message: "--project-ref takes a project ref or a branch name, not a URL.",
          });
        }
        if (
          classifyExplicitRef(from)._tag !== "Remote" &&
          classifyExplicitRef(to)._tag !== "Remote"
        ) {
          return yield* new DbDiffExplicitFlagsError({
            message:
              "--project-ref only applies when --from or --to is remote; to diff another project, use --from=<ref> or --to=<ref>.",
          });
        }
      }
      for (const message of explicitDeprecationMessages(deprecations)) {
        yield* warnOnStderr(message);
      }
      // The linked ref resolved so far: later config reads and `migrations` catalog exports merge
      // its `[remotes.<ref>]` override; endpoints resolved before any linked ref use the base.
      let mergedLinkedRef: string | undefined;
      // The first migrations endpoint resolved wins: the engine provisions a single migrations
      // shadow/catalog, so only refs resolved before that point should influence it.
      let migrationsToml: DbConfigValues | undefined;
      // The project `remote` names resolves once, so `--from remote --to remote` announces it once.
      let linkedTarget: LinkedTarget | undefined;
      const namedTargets = new Map<string, LinkedTarget>();
      // Each hosted resolution mints a temporary login role that invalidates the previous one for
      // that project, so every ref to a project shares a single connection.
      const hostedEndpoints = new Map<string, PgDeltaDatabaseEndpoint>();
      let loadedCfg:
        | { readonly ref: string | undefined; readonly toml: DbConfigValues }
        | undefined;
      const loadCfg = Effect.fnUntraced(function* () {
        const ref = mergedLinkedRef;
        if (loadedCfg !== undefined && loadedCfg.ref === ref) return loadedCfg.toml;
        const toml = yield* readDbConfig(fs, path, cliSettings.workdir, ref);
        loadedCfg = { ref, toml };
        return toml;
      });
      const hostedTarget = Effect.fnUntraced(function* (
        remote: Exclude<RemoteValue, { readonly _tag: "DbUrl" }>,
      ) {
        if (remote._tag === "Linked") {
          linkedTarget ??= yield* resolveRemoteTarget(remote);
          return linkedTarget;
        }
        const key = remote._tag === "Ref" ? remote.ref : `branch:${remote.name}`;
        const known = namedTargets.get(key);
        if (known !== undefined) return known;
        const resolvedTarget = yield* resolveRemoteTarget(remote);
        namedTargets.set(key, resolvedTarget);
        return resolvedTarget;
      });
      const hostedEndpoint = Effect.fnUntraced(function* (
        remote: Exclude<RemoteValue, { readonly _tag: "DbUrl" }>,
      ) {
        const target = yield* hostedTarget(remote);
        const existing = hostedEndpoints.get(target.ref);
        if (existing !== undefined) return existing;
        yield* project.register(target.ref);
        mergedLinkedRef ??= target.ref;
        // Loaded before the temp-role mint, so a config error surfaces before that side effect.
        yield* loadCfg();
        const resolved = yield* resolver
          .resolveConnection({
            target,
            dnsResolver,
            password: Option.none(),
            networkBanRemoval: yield* hostedMutationPreapproval,
          })
          .pipe(
            Effect.catchTag("DbConfigIpv6Error", (error) => Effect.fail(explicitIpv6Error(error))),
          );
        const endpoint = {
          kind: "database",
          ref: toPostgresURL(resolved.conn),
          connection: resolved.conn,
          connectOptions: { isLocal: resolved.isLocal, dnsResolver },
        } satisfies PgDeltaDatabaseEndpoint;
        hostedEndpoints.set(target.ref, endpoint);
        return endpoint;
      });
      // Each ref resolves in order; the first hosted project's `[remotes.<ref>]` block applies to
      // every config read after it, so a later `local` ref and the trailing context see it.
      const resolveRef = (ref: string, flag: "--from" | "--to") =>
        Effect.gen(function* () {
          const explicit = classifyExplicitRef(ref);
          switch (explicit._tag) {
            case "Local": {
              const backend = yield* currentStackBackend;
              if (backend.kind !== "stack") {
                const cfg = yield* loadCfg();
                const hostConfig = yield* configValues.load({
                  workdir: cliSettings.workdir,
                  projectRef: Option.fromNullishOr(mergedLinkedRef),
                });
                const connection = {
                  host: yield* getHostname(hostConfig),
                  port: cfg.port,
                  user: "postgres",
                  password: cfg.password,
                  database: "postgres",
                };
                yield* announceTarget(renderLocalTarget(connection.host, connection.port));
                return {
                  kind: "database",
                  ref: toPostgresURL(connection),
                  connection,
                  connectOptions: { isLocal: true, dnsResolver },
                } satisfies PgDeltaDatabaseEndpoint;
              }
              if (Option.isNone(stackApi)) {
                return yield* new DbDiffDbNotRunningError({
                  message: "The local stack is not running.",
                  suggestion: startLocalStackSuggestion(cliSettings.workdir),
                });
              }
              const connection = yield* stackLocalDatabaseConn.pipe(
                Effect.provideService(CommandSettings, cliSettings),
                Effect.provideService(StackApi, stackApi.value),
                Effect.mapError(
                  (cause) =>
                    new DbDiffDbNotRunningError({
                      message: cause.message,
                      daemonDown: cause.daemonDown,
                      suggestion: cause.suggestion,
                      cause,
                    }),
                ),
              );
              yield* announceTarget(renderLocalTarget(connection.host, connection.port));
              return {
                kind: "database",
                ref: toPostgresURL(connection),
                connection,
                connectOptions: { isLocal: true, dnsResolver },
              } satisfies PgDeltaDatabaseEndpoint;
            }
            case "Remote":
              if (explicit.viaDeprecatedLinked) {
                yield* warnOnStderr(
                  `${flag} linked is deprecated and will be removed in v4. Use ${flag}=remote instead`,
                );
              }
              return yield* hostedEndpoint(projectRefTarget ?? { _tag: "Linked" }).pipe(
                // Swap the resolver's `--remote=<ref>` hint, which explicit mode rejects. An error
                // without a hint (an auth or API failure) is left as it is.
                Effect.catchTag("ProjectRefNotLinkedError", (error) =>
                  Effect.fail(
                    error.suggestion === undefined
                      ? error
                      : new ProjectRefNotLinkedError({
                          message: error.message,
                          suggestion: unlinkedRemoteSuggestion(flag),
                        }),
                  ),
                ),
              );
            case "Ref":
              return yield* hostedEndpoint(explicit);
            case "Branch":
              return yield* hostedEndpoint(explicit).pipe(
                withUnresolvedBranchSuggestion(unresolvedBranchSuggestion(flag, explicit.name)),
              );
            case "ForeignUrl":
              return yield* new DbDiffExplicitFlagsError({
                message: `${EXPLICIT_REF_VALUES_MESSAGE(flag)}${
                  explicit.ref === undefined
                    ? "."
                    : `; to target that project, use ${flag}=${explicit.ref}.`
                }`,
              });
            case "KeywordDsn":
              return yield* new DbDiffExplicitFlagsError({
                message: `${EXPLICIT_REF_VALUES_MESSAGE(flag)}; convert a connection string to a postgresql:// URL and pass ${flag}=<url>.`,
              });
            case "Migrations":
              // Preserve resolution order: the migrations shadow/catalog config must reflect
              // only refs resolved before this endpoint.
              migrationsToml ??= yield* loadCfg();
              return {
                kind: "migrations",
                ...(mergedLinkedRef !== undefined ? { projectRef: mergedLinkedRef } : {}),
              } satisfies PgDeltaEndpoint;
            case "DbUrl": {
              const { projectEnvValues } = yield* configValues.load({
                workdir: cliSettings.workdir,
                projectRef: Option.fromNullishOr(mergedLinkedRef),
              });
              const endpoint = {
                kind: "database",
                ref: explicit.url,
                // Explicit URLs connect as remote, so TLS is used.
                connectOptions: { isLocal: false, dnsResolver },
              } satisfies PgDeltaDatabaseEndpoint;
              const connection = yield* parsePgDeltaNextEndpoint(endpoint, projectEnvValues);
              yield* announceTarget(renderDbUrlTarget(connection.host, connection.port));
              return { ...endpoint, connection } satisfies PgDeltaDatabaseEndpoint;
            }
          }
        });
      const source = yield* resolveRef(from, "--from");
      const desired = yield* resolveRef(to, "--to");
      const cfg = yield* loadCfg();
      const explicitResolvedConfig = yield* configValues.load({
        workdir: cliSettings.workdir,
        projectRef: Option.fromNullishOr(mergedLinkedRef),
      });
      const explicitCtx: PgDeltaContext = {
        projectId: (yield* explicitResolvedConfig.get(CliConfigKeys.projectId)).value,
        cwd: cliSettings.workdir,
        denoVersion: cfg.denoVersion,
        projectEnv: cfg.projectEnv,
      };
      const result = yield* pgDelta.diffExplicit({
        context: explicitCtx,
        toml: migrationsToml ?? cfg,
        source,
        desired,
        schema: flags.schema,
        formatOptions: Option.getOrElse(cfg.pgDelta.formatOptions, () => ""),
        debug: yield* isPgDeltaDebugEnabled,
        strictCoverage: flags.strictCoverage,
      });
      // Explicit-mode output: `--output` file, or stdout with no trailing newline
      // (pg-delta ends each statement `;\n`). The file write is gated on the value
      // being non-empty, so an empty value (`--output="$OUT"` with OUT unset) falls
      // through to stdout rather than writing SQL into the project directory.
      if (Option.isSome(flags.output) && flags.output.value.length > 0) {
        const target = path.resolve(cliSettings.workdir, flags.output.value);
        // Create parent dirs first, so a nested `--output tmp/diff.sql` doesn't
        // fail when `tmp/` doesn't exist yet.
        yield* makeDir(fs, path.dirname(target)).pipe(
          Effect.mapError((cause) => new DbDiffWriteError({ message: cause.message })),
        );
        yield* fs
          .writeFileString(target, result.sql)
          .pipe(Effect.mapError((cause) => new DbDiffWriteError({ message: cause.message })));
        return {
          output: {
            diff: result.sql,
            file: target,
            schemas: flags.schema,
            engine: "pg-delta",
            message: "Diff written.",
          },
        };
      }
      return {
        output: {
          diff: result.sql,
          file: null,
          schemas: flags.schema,
          engine: "pg-delta",
          message: "Diff generated.",
        },
      };
    }

    const usePgAdmin = Option.getOrElse(flags.usePgAdmin, () => false);

    // Native path: resolve the target, provision a live shadow source, then diff.
    const diffTarget = yield* resolveTarget(flags);

    // The config is read before `resolver.resolveConnection()` below, so the "Loading config
    // override" print and merged-config validation happen before the actual connection work
    // (TCP probe / temp-role mint). Only the linked target merges a remote block.
    const linkedRef = diffTarget.kind === "linked" ? diffTarget.ref : undefined;
    if (linkedRef !== undefined) {
      // Cached the moment the ref is known, not after `cfg`/`localInputs` below (both
      // fallible) resolve, so the project cache is still written even if a later step fails.
      yield* project.register(linkedRef);
    }
    const cfg = yield* readDbConfig(fs, path, cliSettings.workdir, linkedRef);
    if (cfg.appliedRemote !== undefined) {
      yield* output.raw(`Loading config override: [remotes.${cfg.appliedRemote}]\n`, "stderr");
    }
    const resolvedConfig = yield* configValues.load({
      workdir: cliSettings.workdir,
      projectRef: Option.fromNullishOr(linkedRef),
    });

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const networkIdFlag = yield* NetworkIdFlag;
    // Built before `resolver.resolveConnection()` below, not just before the "Creating shadow
    // database..." banner: this performs a second config load (distinct from `cfg` above) with
    // its own validation, which can print a warning or fail outright. All config loading should
    // happen before a linked target's temp-role mint over the Management API, so a config error
    // surfaces before that network side effect, not after.
    const localInputs = yield* buildLocalDbContainerInputs(
      spawner,
      cliSettings.workdir,
      networkIdFlag,
      runtimeInfo.platform,
      debug,
      // So the shadow's own container spec (image/JWT secret/root key/db.settings/service
      // enabled-for-setup flags) reflects the matching `[remotes.<ref>]` override too, same
      // as `cfg` above (`readDbConfig(..., linkedRef)`).
      linkedRef,
    );

    const resolved = yield* resolver.resolveConnection({
      target: diffTarget,
      dnsResolver,
      password: Option.none(),
      networkBanRemoval: yield* hostedMutationPreapproval,
    });
    const targetUrl = toPostgresURL(resolved.conn);
    const ctx: PgDeltaContext = {
      projectId: (yield* resolvedConfig.get(CliConfigKeys.projectId)).value,
      cwd: cliSettings.workdir,
      denoVersion: cfg.denoVersion,
      projectEnv: cfg.projectEnv,
    };
    const formatOptions = Option.getOrElse(cfg.pgDelta.formatOptions, () => "");

    const onStackBackend = (yield* currentStackBackend).kind === "stack";
    const pgDeltaSetting = yield* resolvedConfig.get(CliConfigKeys.experimental.pgdelta.enabled);
    const pgDeltaDefault = onStackBackend || pgDeltaSetting.value;
    const useDelta = resolveDiffEngine({
      useMigra,
      usePgAdmin,
      pgDeltaDefault,
    });
    // pg-delta ignores schema_paths when building its migrations baseline.
    if (useDelta && cfg.schemaPaths !== undefined && cfg.schemaPaths.length > 0) {
      yield* output.raw(schemaPathsTransitionWarning(cfg.configFile), "stderr");
    }

    // pgAdmin's own text-mode status lines go to stdout, not stderr, unlike the migra/pg-delta
    // path's diagnostics below. In machine output modes these are diagnostics, not payload, so
    // they redirect to stderr instead of being dropped, matching the sibling banner below.
    const emitStatus = (line: string) =>
      output.raw(`${line}\n`, output.format === "text" ? "stdout" : "stderr");

    // Shared by both branches below — resolving the image is the actual provisioning work each
    // branch's own "Creating shadow database..." banner announces, so every call site emits its
    // banner first and only then invokes this.
    const resolveShadowRunInput = Effect.fnUntraced(function* () {
      const stackBackend = (yield* currentStackBackend).kind === "stack";
      const resolvedShadowImage = stackBackend
        ? "stack-ephemeral"
        : yield* localInputs.resolvePostgresImage;
      return shadowRunInputFromLocalContainerInputs(
        localInputs,
        resolvedShadowImage,
        cfg,
        fs,
        path,
      );
    });

    const engine = usePgAdmin ? "pgadmin" : useDelta ? "pg-delta" : "migra";
    yield* Effect.annotateCurrentSpan("diff.engine", engine);
    const diffResult: {
      readonly sql: string;
      readonly files: ReadonlyArray<PgDeltaRenderedFile> | undefined;
      readonly hazards?: PgDeltaDiffResult["hazards"];
    } = yield* Effect.gen(function* () {
      if (usePgAdmin) {
        // The running-db check runs after the config load + target resolve above, and — unlike
        // every other engine on this command — runs for `--linked`/`--db-url` too, not just the
        // local target. Uses `ctx.projectId` (already remote-merge-resolved), not the raw
        // `cliSettings.projectId` env reader, so it reflects a resolved remote merge.
        const running = yield* isLocalDbRunning(
          spawner,
          fs,
          path,
          cliSettings.workdir,
          ctx.projectId,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new DbDiffDbNotRunningError({
                message: cause.message,
                daemonDown: cause.daemonDown,
                suggestion: cause.suggestion,
              }),
          ),
        );
        if (!running) {
          return yield* new DbDiffDbNotRunningError({
            message: "The local stack is not running.",
            suggestion: startLocalStackSuggestion(cliSettings.workdir),
          });
        }
        yield* emitStatus("Creating shadow database...");
        const shadowBase = yield* resolveShadowRunInput();
        const shadowConnConfig: PgConnInput = {
          host: shadowBase.hostname,
          port: shadowBase.shadowPort,
          user: "postgres",
          password: shadowBase.password,
          database: "postgres",
        };
        // Register cleanup atomically with shadow creation; preparation stays interruptible.
        const sql = yield* Effect.acquireUseRelease(
          createShadowDatabase(spawner, shadowBase),
          (handle) =>
            Effect.gen(function* () {
              yield* waitForPostgresReady(spawner, handle.containerId, shadowConnConfig, {
                timeoutSeconds: shadowBase.healthTimeoutSeconds,
              });
              yield* migrateShadowDatabase(spawner, {
                fs,
                path,
                workdir: cliSettings.workdir,
                projectId: shadowBase.projectId,
                container: handle.containerId,
                networkId: shadowBase.networkId,
                connConfig: shadowConnConfig,
                setup: shadowBase.setup,
              });
              yield* emitStatus("Diffing local database with current migrations...");
              const differHost = (host: string) =>
                toolContainerUsesHostNetwork(shadowBase.networkId)
                  ? host
                  : rewriteDumpHostForToolContainer(host, {
                      platform: runtimeInfo.platform,
                      usesHostNetwork: false,
                    });
              return yield* diffSchemaPgAdmin({
                // `source`/`target` are inverted relative to the migra/pg-delta path below:
                // `source` is the user's db, `target` is the shadow.
                source: toPostgresURL({ ...resolved.conn, host: differHost(resolved.conn.host) }),
                // Hardcoded, not built via `toPostgresURL`: this ignores
                // `SUPABASE_SERVICES_HOSTNAME`/`[db] password` by design, not a bug to fix.
                target: `postgresql://postgres:postgres@${differHost("127.0.0.1")}:${shadowBase.shadowPort}/postgres`,
                schema: flags.schema,
                projectEnvValues: cfg.projectEnv,
                projectId: shadowBase.projectId,
                networkId: shadowBase.networkId,
                extraHosts: shadowBase.extraHosts,
                emitStatus,
              });
            }),
          (handle) => removeShadowDatabase(spawner, handle.containerId),
        );
        return { sql, files: undefined };
      }
      yield* output.raw("Creating shadow database...\n", "stderr");
      const migrationMode: "legacy" | "pgdelta-next" = useDelta ? "pgdelta-next" : "legacy";
      const shadowInput = {
        ...(yield* resolveShadowRunInput()),
        targetLocal: resolved.isLocal,
        migrationMode,
        // `cfg.schemaPathPatterns`, not `localInputs.context.config.db.migrations.schema_paths`:
        // the latter is the raw `@supabase/config` field, which never applies the
        // `SUPABASE_DB_MIGRATIONS_SCHEMA_PATHS` env override that `cfg` (`readDbConfig`) resolves.
        schemaPaths: cfg.schemaPathPatterns,
        pgDelta: cfg.pgDelta,
      };
      const runDiff = (
        shadow: Pick<typeof shadowInput, never> & {
          readonly sourceUrl: string;
          readonly targetUrlOverride?: string;
        },
      ) =>
        Effect.gen(function* () {
          const target = shadow.targetUrlOverride ?? targetUrl;
          yield* output.raw(
            flags.schema.length > 0
              ? `Diffing schemas: ${flags.schema.join(",")}\n`
              : "Diffing schemas...\n",
            "stderr",
          );
          if (useDelta) {
            const result = yield* pgDelta.diffDatabase({
              context: ctx,
              source: {
                kind: "database",
                ref: shadow.sourceUrl,
                connectOptions: { isLocal: true, dnsResolver: "native" },
              },
              target: {
                kind: "database",
                ref: target,
                ...(shadow.targetUrlOverride === undefined ? { connection: resolved.conn } : {}),
                connectOptions: {
                  isLocal: shadow.targetUrlOverride !== undefined || resolved.isLocal,
                  dnsResolver,
                },
              },
              schema: flags.schema,
              formatOptions,
              debug: yield* isPgDeltaDebugEnabled,
              strictCoverage: flags.strictCoverage,
            });
            return { sql: result.sql, files: result.files, hazards: result.hazards };
          }
          const sql = yield* diffMigra(ctx, {
            source: shadow.sourceUrl,
            target,
            schema: flags.schema,
            connectOptions: { isLocal: resolved.isLocal, dnsResolver },
          });
          return { sql, files: undefined };
        });
      // `withShadowDatabase` (`shadow-cache.ts`) owns the interrupt-safe lifecycle and the
      // cache seam — a plain create/remove pair when `SUPABASE_SHADOW_CACHE` is explicitly
      // disabled (the cache is on by default). The key's webhooks policy must mirror what
      // `prepareShadowSource` selects for this mode (legacy migrate forces `pg_net` on,
      // next follows config), or the two engines could restore each other's tars.
      const stackBackend = (yield* currentStackBackend).kind === "stack";
      return stackBackend
        ? yield* stackWithShadowDatabase(shadowInput, (handle) =>
            stackPrepareShadowSource(handle, shadowInput).pipe(Effect.flatMap(runDiff)),
          )
        : yield* withShadowDatabase(
            spawner,
            shadowInput,
            (handle) =>
              Effect.gen(function* () {
                const shadow = yield* prepareShadowSource(spawner, handle, shadowInput);
                return yield* runDiff(shadow);
              }),
            { webhooks: migrationMode === "pgdelta-next" ? "config" : "enabled" },
          );
    }).pipe(Effect.withSpan("db.diff.shadowDatabase"));
    const out = diffResult.sql;

    // The pgAdmin path skips the branch banner and drop-statement scan below entirely.
    if (!usePgAdmin) {
      // Detect the branch from the resolved workdir, not the caller's CWD, so
      // `supabase --workdir … db diff` reports the project's branch, not the
      // directory the command was invoked from.
      const branch = yield* detectGitBranch(cliSettings.workdir);
      yield* output.raw(
        `Finished ${aqua("supabase db diff")}${branchClause(branch, aqua)}.\n\n`,
        "stderr",
      );
    }

    // The file-write + drop-statement warning below is bypassed by the pgadmin path.
    const drops: ReadonlyArray<string> = usePgAdmin
      ? []
      : diffResult.hazards !== undefined
        ? diffResult.hazards.dataLoss.map((action) => action.sql)
        : findDropStatements(out);
    const writtenFiles: Array<string> = [];
    yield* Effect.annotateCurrentSpan({
      "schema.count": flags.schema.length,
      "diff.drop_statement_count": drops.length,
    });
    let ignoredDeclarativeAdvisory: ReturnType<typeof declarativeBaselineAdvisory> | undefined;
    const fileRequested = Option.isSome(flags.file) && flags.file.value.length > 0;
    const writesMigration = out.length >= 2 && fileRequested;
    // `db diff -f` after editing declarative files is the migra-era workflow pg-delta no longer
    // serves, so only `-f` runs get a text note; local runs keep the structured advisory.
    if (useDelta && (fileRequested || resolved.isLocal)) {
      // This is an informational, best-effort probe only. Declarative files are
      // intentionally not inputs to normal db diff, so an unreadable or changing
      // directory must never turn a previously successful diff into a failure.
      const declarativeDir = resolveDeclarativeDir(path, cfg.pgDelta);
      const declarativeDirAbsolute = path.resolve(cliSettings.workdir, declarativeDir);
      const hasDeclarativeSql = yield* Effect.gen(function* () {
        if (!(yield* fs.exists(declarativeDirAbsolute))) return false;
        return (yield* LoadPgDeltaSqlFiles(fs, path, declarativeDirAbsolute)).length > 0;
      }).pipe(Effect.orElseSucceed(() => false));
      if (hasDeclarativeSql) {
        const isAbsolute = path.isAbsolute(declarativeDir);
        const displayPath = isAbsolute
          ? "the configured declarative schema directory"
          : declarativeDir.split("\\").join("/");
        ignoredDeclarativeAdvisory = declarativeBaselineAdvisory(isAbsolute ? null : displayPath);
        // A per-run `--use-pg-delta` says nothing about what `--use-migra` or `declarative sync`
        // would resolve, so fall back to what the config file declares.
        const pgDeltaEnabled =
          pgDeltaSetting.origin.tier === "flag"
            ? yield* resolvedConfig.fileDeclared.pipe(
                Effect.map((declared) => declared.config.experimental.pgdelta?.enabled ?? true),
                Effect.orElseSucceed(() => pgDeltaSetting.value),
              )
            : pgDeltaSetting.value;
        // Mirrors migra's declarative source precedence (`loadDeclaredSchemas`), which applies
        // only to local targets: schema_paths first, then this dir while pg-delta stays enabled
        // in config, then supabase/schemas. The stack backend rejects migra outright.
        const migraReadsDeclarativeDir =
          resolved.isLocal &&
          cfg.schemaPathPatterns.length === 0 &&
          (pgDeltaEnabled ||
            declarativeDirAbsolute === path.resolve(cliSettings.workdir, "supabase", "schemas"));
        const suggestMigra = migraReadsDeclarativeDir && !onStackBackend;
        if (fileRequested) {
          // `declarative sync` gates on the base config, which a `[remotes.<ref>]` override may
          // contradict, so suggest the always-accepted flag whenever an override was applied.
          const nextSteps = declarativeNextSteps(
            suggestMigra,
            !pgDeltaEnabled || cfg.appliedRemote !== undefined,
          );
          yield* output.raw(
            writesMigration
              ? declarativeBaselineNote(displayPath, nextSteps)
              : declarativeFilesIgnoredNote(displayPath, nextSteps),
            "stderr",
          );
        }
      }
    }
    if (out.length < 2) {
      yield* output.raw("No schema changes found\n", "stderr");
      // The file write is gated on the value being non-empty, so an empty
      // `--file=""` (e.g. an unset shell var) falls through to stdout rather than
      // writing a `<timestamp>_.sql` migration with no name.
    } else if (Option.isSome(flags.file) && flags.file.value.length > 0) {
      const fileName = flags.file.value;
      // Plans spanning transaction boundaries need one migration per ordered unit.
      const planFiles = diffResult.files ?? [];
      if (planFiles.length > 1) {
        const writtenUnits = yield* writePgDeltaMigrations(fs, path, {
          workdir: cliSettings.workdir,
          baseMillis: yield* Clock.currentTimeMillis,
          name: fileName,
          files: planFiles.map((file) => ({
            name:
              file.suffix !== undefined && file.suffix !== null
                ? file.suffix.replace(/^_/u, "")
                : file.name,
            sql: file.sql,
            transactionMode: file.transactionMode,
          })),
        }).pipe(Effect.mapError((cause) => new DbDiffWriteError({ message: cause.message })));
        for (const unit of writtenUnits) writtenFiles.push(unit.path);
      } else {
        const timestamp = formatMigrationTimestamp(yield* Clock.currentTimeMillis);
        const migrationPath = getMigrationPath(path, cliSettings.workdir, timestamp, fileName);
        // Create parent dirs per written path, so a nested `--file snapshots/remote`
        // name creates `<ts>_snapshots/` first.
        yield* makeDir(fs, path.dirname(migrationPath)).pipe(
          Effect.mapError((cause) => new DbDiffWriteError({ message: cause.message })),
        );
        yield* fs
          .writeFileString(migrationPath, out)
          .pipe(Effect.mapError((cause) => new DbDiffWriteError({ message: cause.message })));
        writtenFiles.push(migrationPath);
      }
      // Only pg-delta always diffs the live database; migra can diff declarative files whose
      // changes the database does not have.
      if (diffTarget.kind === "local" && useDelta) {
        yield* recordLocalMigrations(resolved.conn, cliSettings.workdir, writtenFiles);
      }
      yield* output.raw(`${warnDiff}\n`, "stderr");
    }
    return {
      hookData: { hasHazards: diffResult.hazards !== undefined },
      output: {
        diff: out,
        // `file` keeps the first written path for released consumers that read the string field
        // (null when nothing was written); `files` lists every written migration path in write
        // order (a pg-delta plan writes one file per unit), mirroring pull's `schemaFiles`.
        file: writtenFiles[0] ?? null,
        files: writtenFiles,
        schemas: flags.schema,
        engine,
        dropStatements: drops,
        ...(ignoredDeclarativeAdvisory === undefined
          ? {}
          : { advisories: [ignoredDeclarativeAdvisory] }),
        message: "Diff complete.",
      },
    };
  });
});
