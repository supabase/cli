import { Context, Data, Effect, FileSystem, Layer, Path } from "effect";
import { type DatabaseInstance, type Stack } from "@supabase/stack/effect";
import { initialization, type InitializationCommand } from "@supabase/stack/commands";
import { type ArtifactSelection } from "@supabase/stack/internal/artifacts";
import { Output } from "../shared/output/output.service.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";
import { parseConnectionString } from "./db-config.parse.ts";
import type { DbConnectError } from "./db-connection.errors.ts";
import { DbConnection } from "./db-connection.service.ts";
import { dbConnectionLayer } from "./db-connection.sql-pg.layer.ts";
import {
  applyDatabaseOverlay,
  type ApplyDatabaseOverlayInput,
  type DbSetupError,
  ensureStackWebhookSchema,
  type SetupDatabaseOptions,
} from "./db-bootstrap/db-setup.ts";
import type { MigrationVaultError, VaultSecret } from "./vault.ts";

const DATABASE_SERVICES = ["auth", "storage", "realtime"] as const;
type DatabaseService = (typeof DATABASE_SERVICES)[number];

const isDatabaseService = (service: string): service is DatabaseService =>
  DATABASE_SERVICES.some((candidate) => candidate === service);

/** Selects the services whose database schemas the catalog provisions. */
export const catalogDatabaseServices = (
  services: ReadonlyArray<{ readonly service: string }>,
): ReadonlyArray<DatabaseService> =>
  services.flatMap(({ service }) => (isDatabaseService(service) ? [service] : []));

interface ServiceCredentials {
  readonly databaseUrl: string;
  readonly authDatabaseUrl: string;
  readonly storageDatabaseUrl: string;
}

export class StackCatalogSetupError extends Data.TaggedError("StackCatalogSetupError")<{
  readonly message: string;
  readonly suggestion?: string;
  readonly cause?: unknown;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.dbFinding;
  }
}

interface StackCatalogOverlay {
  readonly webhooks?: SetupDatabaseOptions["webhooks"];
  readonly webhooksEnabled: boolean;
  readonly apiAutoExposeNewTables: ApplyDatabaseOverlayInput["apiAutoExposeNewTables"];
  readonly vault: ReadonlyArray<VaultSecret>;
  readonly workdir: string;
  readonly announceRoles?: boolean;
}

export interface StackCatalogSetupInput {
  readonly target: {
    readonly stack: Stack;
    readonly database: DatabaseInstance;
    readonly databaseServices: ReadonlyArray<DatabaseService>;
    readonly selection: ArtifactSelection;
  };
  /** Project SQL for a first setup; omitted when only the catalog changes. */
  readonly overlay?: StackCatalogOverlay;
}

const catalogError = (cause: unknown, suggestion?: string): StackCatalogSetupError =>
  cause instanceof StackCatalogSetupError
    ? cause
    : new StackCatalogSetupError({
        message: cause instanceof Error ? cause.message : String(cause),
        ...(suggestion === undefined ? {} : { suggestion }),
        cause,
      });

/* Containers reach host listeners through this alias; @supabase/stack does not export it. */
const CONTAINER_HOST_ALIAS = "host.supabase.internal";

/* Postgrex logs this when a host firewall drops a job's traffic to its own database endpoint. */
const hostFirewallSuggestion = (databaseUrl: string, message: string): string | undefined => {
  const url = URL.parse(databaseUrl);
  if (url?.hostname !== CONTAINER_HOST_ALIAS) return undefined;
  const endpoint = `${url.hostname}:${url.port}`;
  return message.includes(`tcp connect (${endpoint}): timeout`)
    ? `Containers could not reach ${endpoint}; check that the host firewall (for example ufw) allows traffic from containers to the host: https://github.com/supabase/cli/blob/develop/apps/cli/docs/stack-commands.md#host-firewall`
    : undefined;
};

/** The advice a failed catalog setup carries, if the failure is one. */
export const catalogSuggestion = (cause: unknown): string | undefined =>
  cause instanceof StackCatalogSetupError ? cause.suggestion : undefined;

type StackCatalogSetupFailure =
  | StackCatalogSetupError
  | DbSetupError
  | MigrationVaultError
  | DbConnectError;

const credential = (
  credentials: Readonly<Record<string, string>>,
  name: string,
): Effect.Effect<string, StackCatalogSetupError> => {
  const value = credentials[name];
  return value === undefined
    ? Effect.fail(new StackCatalogSetupError({ message: `database credential ${name} is missing` }))
    : Effect.succeed(value);
};

const serviceCommand = (
  service: DatabaseService,
  databaseId: string,
  credentials: ServiceCredentials,
  storagePath: string,
  selection: ArtifactSelection,
): InitializationCommand => {
  switch (service) {
    case "auth":
      return initialization.auth({
        pin: selection.auth,
        databaseId,
        databaseUrl: credentials.authDatabaseUrl,
      });
    case "storage":
      return initialization.storage({
        pin: selection.storage,
        databaseId,
        databaseUrl: credentials.storageDatabaseUrl,
        filePath: storagePath,
      });
    case "realtime":
      return initialization.realtime({
        pin: selection.realtime,
        databaseId,
        databaseUrl: credentials.databaseUrl,
      });
  }
};

const applyCatalog = Effect.fn("StackCatalogSetup.apply")(function* (
  input: StackCatalogSetupInput,
) {
  const dbConn = yield* DbConnection;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.annotateCurrentSpan("service.count", input.target.databaseServices.length);
  const runtimeCredentials = yield* input.target.database
    .credentials({ from: "runtime" })
    .pipe(Effect.mapError(catalogError));
  const hostCredentials = yield* input.target.database
    .credentials({ from: "host" })
    .pipe(Effect.mapError(catalogError));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const runtimeDatabaseUrl = yield* credential(runtimeCredentials, "databaseUrl");
      const authDatabaseUrl = yield* credential(runtimeCredentials, "authDatabaseUrl");
      const storageDatabaseUrl = yield* credential(runtimeCredentials, "storageDatabaseUrl");
      const hostDatabaseUrl = yield* credential(hostCredentials, "databaseUrl");
      const serviceCredentials: ServiceCredentials = {
        databaseUrl: runtimeDatabaseUrl,
        authDatabaseUrl,
        storageDatabaseUrl,
      };
      const storagePath = yield* fs
        .makeTempDirectoryScoped({ prefix: "supabase-stack-catalog-storage-" })
        .pipe(Effect.mapError(catalogError));

      yield* Effect.forEach(
        input.target.databaseServices,
        (service) => {
          const command = serviceCommand(
            service,
            input.target.database.id,
            serviceCredentials,
            storagePath,
            input.target.selection,
          );
          return input.target.stack.commands.run(command).pipe(
            Effect.asVoid,
            Effect.mapError((cause) =>
              catalogError(cause, hostFirewallSuggestion(command.databaseUrl, cause.message)),
            ),
            Effect.withSpan("StackCatalogSetup.initializeCatalogService", {
              attributes: { service, operation: "initialize" },
            }),
          );
        },
        { concurrency: "unbounded", discard: true },
      );

      const connection = yield* parseConnectionString(hostDatabaseUrl);
      if (connection === undefined)
        return yield* new StackCatalogSetupError({
          message: "failed to parse database URL for catalog overlay",
        });
      const session = yield* dbConn.connect(connection, {
        isLocal: true,
        dnsResolver: "native",
      });
      const sqlPath = yield* fs
        .makeTempDirectoryScoped({ prefix: "supabase-stack-catalog-sql-" })
        .pipe(Effect.mapError(catalogError));
      yield* ensureStackWebhookSchema(session, fs, path, sqlPath);
      const { overlay } = input;
      if (overlay === undefined) return;
      const projectSession = yield* dbConn.connect(
        { ...connection, user: "postgres" },
        { isLocal: true, dnsResolver: "native" },
      );
      yield* applyDatabaseOverlay(projectSession, fs, path, overlay.workdir, {
        webhooksEnabled: overlay.webhooksEnabled,
        apiAutoExposeNewTables: overlay.apiAutoExposeNewTables,
        vault: overlay.vault,
        webhooks: overlay.webhooks,
        announceRoles: overlay.announceRoles,
      }).pipe(Effect.withSpan("StackCatalogSetup.applyOverlay"));
    }),
  );
});

export class StackCatalogSetup extends Context.Service<
  StackCatalogSetup,
  {
    readonly apply: (
      input: StackCatalogSetupInput,
    ) => Effect.Effect<void, StackCatalogSetupFailure, Output | FileSystem.FileSystem | Path.Path>;
  }
>()("supabase/cli/StackCatalogSetup") {}

export const stackCatalogSetupLayer = Layer.effect(
  StackCatalogSetup,
  Effect.gen(function* () {
    const dbConn = yield* DbConnection;
    return StackCatalogSetup.of({
      apply: (input) => applyCatalog(input).pipe(Effect.provideService(DbConnection, dbConn)),
    });
  }),
).pipe(Layer.provide(dbConnectionLayer));
