/**
 * The single bring-up sequence for the local Postgres container, shared by `supabase start` and
 * `db start`: volume probe, image resolve and network ensure, create (probing a reused volume's
 * data directory before start) and start, health wait (swallowed only for `fromBackup`), setup
 * when the volume is new or its data directory was never initialised (skipped for `fromBackup`),
 * then `initCurrentBranch`. `--ignore-health-check` and rollback are the caller's concern.
 *
 * `resolvePostgresImage` and `setup.jwks` are caller-supplied `Effect`s because `db start`
 * resolves them lazily while `supabase start` threads values it already resolved.
 */

import { Data, Effect, type FileSystem, type Path, Result } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import type * as HttpClient from "effect/http/HttpClient";

import { Output } from "../../shared/output/output.service.ts";
import type { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../../shared/telemetry/error-actionability.ts";
import { aqua } from "../colors.ts";
import { DbConnection } from "../db-connection.service.ts";
import type { DbConnectError } from "../db-connection.errors.ts";
import { CLI_PROJECT_LABEL } from "../docker-ids.ts";
import type { DockerRun } from "../docker-run.service.ts";
import {
  ensureNetwork,
  createContainer,
  volumeExists,
  COMPOSE_PROJECT_LABEL,
  type ContainerCreateError,
  type ContainerOpts,
  type ContainerStartError,
  type NetworkCreateError,
  type VolumeCreateError,
  type VolumeInspectError,
} from "./container-lifecycle.ts";
import {
  runDatabaseWebhooksSetup,
  runFreshDbSetup,
  startInitCurrentBranch,
  type FreshDbSetupInput,
  type StartSetupLocalDatabaseError,
} from "./db-setup.ts";
import type { ImagePrepullError } from "./image-prepull.ts";
import { probePostgresDataDir } from "./pgdata-snapshot.ts";
import { waitForPostgresReady, type HealthCheckTimeoutError } from "./health-check.ts";
import { startInternalDbPassword } from "./internal-db-connection.ts";
import {
  buildPostgresStartContainerSpec,
  type PostgresStartServiceInput,
} from "./postgres.service.ts";
import { CliConfigValues } from "../../config/cli-config-values.service.ts";

const START_STARTING_DATABASE_MESSAGE = "Starting database...\n";
// Printed when an existing volume is reused; unrelated to `--from-backup`.
const START_STARTING_DATABASE_FROM_BACKUP_MESSAGE = "Starting database from backup...\n";

type Spawner = ChildProcessSpawner["Service"];

/**
 * The local Postgres volume already exists and `fromBackup` was passed. Restoring into an
 * already-provisioned volume would silently no-op or mix a restored dump with existing data, so
 * this refuses outright before any container is created. Exported only so the exhaustive
 * actionability guard can inspect its declaration; runtime callers see it via {@link StartDatabaseError}.
 */
class StartBackupVolumeExistsError extends Data.TaggedError("StartBackupVolumeExistsError")<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.stopStack;
  }
}

/** The refusal for `--from-backup` against an existing data volume. */
export const backupVolumeExistsError = () =>
  new StartBackupVolumeExistsError({
    message: "backup volume already exists",
    suggestion: `Run ${aqua("supabase stop --no-backup")} to remove existing docker volumes.`,
  });

/**
 * An existing data volume was initialised by a different Postgres major than the image that will run,
 * which that image cannot open. Refused before `docker start` so the container never crash-loops.
 */
export class StartPostgresMajorMismatchError extends Data.TaggedError(
  "StartPostgresMajorMismatchError",
)<{
  readonly message: string;
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.stopStack;
  }
}

const postgresMajorMismatchError = (dataMajor: number, runningMajor: number) =>
  new StartPostgresMajorMismatchError({
    message: `The local database was initialized by Postgres ${dataMajor}, but this project now runs Postgres ${runningMajor}.`,
    suggestion: `To keep your local data, switch back to Postgres ${dataMajor} and export it with ${aqua("supabase db dump --local --data-only -f local-data.sql")} first. To start fresh, run ${aqua("supabase stop --no-backup")} (all local data is lost), then ${aqua("supabase start")} to recreate the database from your migrations.`,
  });

/** Every failure {@link startDatabase} itself can produce, independent of the caller's own `E`. */
export type StartDatabaseError =
  | NetworkCreateError
  | VolumeInspectError
  | StartBackupVolumeExistsError
  | StartPostgresMajorMismatchError
  | VolumeCreateError
  | ContainerCreateError
  | ContainerStartError
  | ImagePrepullError
  | HealthCheckTimeoutError
  | DbConnectError
  | StartSetupLocalDatabaseError;

export interface StartDatabaseInput<E> {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly workdir: string;
  readonly projectId: string;
  readonly networkId: string;
  readonly hostname: string;
  /** `localDbContainerId(projectId)` — also the connect-target host inside the local Postgres session below. */
  readonly dbContainerId: string;
  readonly dbPort: number;
  readonly containerOpts: ContainerOpts;
  /** Fed straight to `buildPostgresStartContainerSpec` — `fromBackup` (if set) drives both the restore-entrypoint variant and the backup-volume-exists guard below. */
  readonly postgresSpec: Omit<PostgresStartServiceInput, "image">;
  /** Postgres major of the image that will run, compared with an existing data volume's `PG_VERSION`. */
  readonly postgresMajorVersion: number;
  /**
   * Lazy — evaluated right here rather than pre-resolved. See this module's header. Fixed to
   * `ImagePrepullError` (not generic `E`) since both callers' real implementations either never
   * fail or fail with exactly this error, already part of {@link StartDatabaseError}.
   */
  readonly resolvePostgresImage: Effect.Effect<string, ImagePrepullError>;
  readonly dbHealthTimeoutSeconds: number;
  /** Effective `[experimental.webhooks].enabled`, used to converge existing volumes. */
  readonly webhooksEnabled: boolean;
  readonly setup: FreshDbSetupInput<E>;
  /**
   * Reports whether the volume holds no initialised data, for the caller's own rollback logic.
   * Fires `false` for an existing volume once the pre-create refuse guards pass, so rollback never
   * treats a leftover sibling volume as this run's fresh data, then `true` if the container's data
   * directory turns out to be uninitialised.
   */
  readonly onFreshVolumeResolved: (isFreshVolume: boolean) => void;
}

/**
 * See this module's header for the full call order and for why `resolvePostgresImage`/
 * `setup.jwks` are caller-supplied `Effect`s rather than plain values.
 */
export const startDatabase = <E>(
  spawner: Spawner,
  input: StartDatabaseInput<E>,
): Effect.Effect<
  void,
  StartDatabaseError | E,
  | Output
  | DbConnection
  | DockerRun
  | RuntimeInfo
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | CliConfigValues
> =>
  Effect.gen(function* () {
    const output = yield* Output;

    // Must run before the volume or network are created: both `docker volume create` and
    // `docker network create` are idempotent, so creating either first would make "did this
    // volume already exist" unobservable and could leave a network behind for a request the
    // guard below is about to reject.
    const volumeExisted = yield* volumeExists(spawner, input.dbContainerId);
    const fromBackup = input.postgresSpec.fromBackup;
    yield* Effect.annotateCurrentSpan({
      "db.volume_existed": volumeExisted,
      "db.from_backup": fromBackup !== undefined,
    });

    if (volumeExisted && fromBackup !== undefined) {
      // Refused before any container or network is created, and before freshness is published,
      // so rollback cannot prune it.
      return yield* backupVolumeExistsError();
    }

    // Print this before image resolve so a flag-off cold/failed pull still
    // follows the established progress order.
    yield* output.raw(
      volumeExisted ? START_STARTING_DATABASE_FROM_BACKUP_MESSAGE : START_STARTING_DATABASE_MESSAGE,
      "stderr",
    );

    const resolvedPostgresImage = yield* input.resolvePostgresImage;

    input.onFreshVolumeResolved(!volumeExisted);

    // Runs once per `start` run rather than once per container — see `ensureNetwork`'s own doc
    // comment — but kept after the volume probe/guard above, never before it.
    yield* ensureNetwork(spawner, input.networkId, {
      [CLI_PROJECT_LABEL]: input.projectId,
      [COMPOSE_PROJECT_LABEL]: input.projectId,
    });

    const postgresSpec = buildPostgresStartContainerSpec({
      ...input.postgresSpec,
      image: resolvedPostgresImage,
    });
    // A reused volume with no `PG_VERSION` was never initialised, so it still needs the
    // fresh-volume setup. Published before `docker start` so a failed start rolls the volume back.
    // A reused volume initialised by another major is refused here, with `onFreshVolumeResolved`
    // still `false`, so rollback removes the stopped container but never the data volume.
    let dataInitialized = true;
    yield* createContainer(
      spawner,
      postgresSpec,
      input.containerOpts,
      volumeExisted
        ? (containerId) =>
            probePostgresDataDir(spawner, containerId).pipe(
              Effect.flatMap(({ initialized, major }) => {
                if (major !== undefined && major !== input.postgresMajorVersion) {
                  return Effect.fail(postgresMajorMismatchError(major, input.postgresMajorVersion));
                }
                dataInitialized = initialized;
                if (!initialized) input.onFreshVolumeResolved(true);
                return Effect.void;
              }),
            )
        : undefined,
    );
    const isFreshVolume = !volumeExisted || !dataInitialized;
    yield* Effect.annotateCurrentSpan({ "db.fresh_volume": isFreshVolume });

    // A host connect, not Docker's HEALTHCHECK: that needs `docker exec`, which nested or
    // sandboxed Docker cannot do.
    const postgresHealthResult = yield* waitForPostgresReady(
      spawner,
      postgresSpec.containerName,
      {
        host: input.hostname,
        port: input.dbPort,
        user: "postgres",
        password: startInternalDbPassword(input.setup.dbUrl),
        database: "postgres",
      },
      { timeoutSeconds: input.dbHealthTimeoutSeconds, image: resolvedPostgresImage },
    ).pipe(Effect.result);
    if (Result.isFailure(postgresHealthResult)) {
      // Discarded only when `fromBackup` is set — the log dump to stderr already happened
      // inside `waitForPostgresReady` regardless. Any other failure propagates bare; see this
      // module's header for why `--ignore-health-check` is entirely the caller's concern.
      if (fromBackup === undefined) {
        return yield* postgresHealthResult.failure;
      }
    }

    // Skipped entirely when `fromBackup` is set, not merely reduced: no
    // initSchema/ApplyApiPrivileges/vault/roles.sql/MigrateAndSeed on that path at all.
    if (isFreshVolume && fromBackup === undefined) {
      yield* runFreshDbSetup(spawner, {
        fs: input.fs,
        path: input.path,
        workdir: input.workdir,
        projectId: input.projectId,
        networkId: input.networkId,
        hostname: input.hostname,
        dbPort: input.dbPort,
        version: "",
        setup: input.setup,
      });
    } else if (fromBackup === undefined) {
      yield* runDatabaseWebhooksSetup({
        fs: input.fs,
        path: input.path,
        hostname: input.hostname,
        dbPort: input.dbPort,
        dbUrl: input.setup.dbUrl,
        enabled: input.webhooksEnabled,
      });
    }

    // Reached on every path that doesn't already return or fail above: a fresh volume, a
    // non-fresh restart, and a swallowed `fromBackup` health-check timeout.
    yield* startInitCurrentBranch(input.fs, input.path, input.workdir);
  }).pipe(
    Effect.withSpan("DbBootstrap.startDatabase", {
      attributes: { "db.major_version": input.setup.majorVersion },
    }),
  );
