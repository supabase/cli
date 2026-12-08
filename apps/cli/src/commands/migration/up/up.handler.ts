import { Effect, FileSystem, Match, Option, Path } from "effect";

import { DnsResolverFlag } from "../../../command-internal/global-flags.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { bold } from "../../../command-internal/colors.ts";
import { readDbConfig } from "../../../command-internal/db-config.read.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import { DbConnection } from "../../../command-internal/db-connection.service.ts";
import {
  hostedMutationPreapproval,
  requireTargetMutationConsent,
} from "../../../command-internal/hosted-consent/hosted-consent.ts";
import {
  MigrationApplyError,
  applyMigrationFile,
} from "../../../command-internal/migration-apply.ts";
import {
  findPendingMigrations,
  listLocalMigrationPaths,
  listRemoteMigrations,
  sortMigrationPathsByVersion,
  suggestRevertHistory,
} from "../../../command-internal/migration-history.ts";
import { resolveTargetAndRegisterLinkedProject } from "../../../command-internal/target/resolve-target.ts";
import { flagsForTarget } from "../../../command-internal/target/target-flags.ts";
import { upsertVaultSecrets } from "../../../command-internal/vault.ts";
import type { MigrationUpFlags } from "./up.command.ts";
import { MigrationMissingLocalError, MigrationMissingRemoteError } from "./up.errors.ts";

const suggestIgnoreFlag = (paths: ReadonlyArray<string>): string =>
  "\nRerun the command with --include-all flag to apply these migrations:\n" +
  `${bold(paths.join("\n"))}\n`;

export const migrationUp = Effect.fn("migration.up")(function* (flags: MigrationUpFlags) {
  const ux = yield* CommandUX;
  const resolver = yield* DbConfigResolver;
  const connection = yield* DbConnection;
  const cliSettings = yield* CommandSettings;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dnsResolver = yield* DnsResolverFlag;

  const target = yield* resolveTargetAndRegisterLinkedProject(flags);
  const migrationsDir = path.join(cliSettings.workdir, "supabase", "migrations");

  const cfg = yield* resolver.resolveConnection({
    target,
    dnsResolver,
    password: Option.none(),
    networkBanRemoval: yield* hostedMutationPreapproval,
  });
  const ref = Option.getOrUndefined(cfg.ref ?? Option.none());
  const toml = yield* readDbConfig(fs, path, cliSettings.workdir, ref);
  yield* Effect.annotateCurrentSpan({
    "db.conn_type": target.kind,
    "db.is_local": cfg.isLocal,
  });

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* connection.connect(cfg.conn, {
        isLocal: cfg.isLocal,
        dnsResolver,
      });

      const remote = yield* listRemoteMigrations(session);
      const local = yield* listLocalMigrationPaths(fs, path, migrationsDir);
      const pending = yield* Match.value(findPendingMigrations(local, remote)).pipe(
        Match.discriminatorsExhaustive("kind")({
          "missing-local": (result) =>
            Effect.fail(
              new MigrationMissingLocalError({
                message: "Remote migration versions not found in local migrations directory.",
                suggestion: suggestRevertHistory(result.versions, flagsForTarget(target)),
              }),
            ),
          "missing-remote": (result) => {
            if (!flags.includeAll) {
              return Effect.fail(
                new MigrationMissingRemoteError({
                  message:
                    "Found local migration files to be inserted before the last migration on remote database.",
                  suggestion: suggestIgnoreFlag(result.paths),
                }),
              );
            }
            // Slices the same version-ordered list `result.paths` was taken from; indexing
            // a name-ordered list with this offset would skip a pending migration and
            // re-apply an already-applied one.
            return Effect.succeed([
              ...result.paths,
              ...sortMigrationPathsByVersion(local).slice(remote.length + result.paths.length),
            ]);
          },
          pending: (result) => Effect.succeed(result.paths),
        }),
      );

      const vaultSecrets = toml.vault.filter((secret) => secret.resolved);
      if (pending.length > 0 || vaultSecrets.length > 0) {
        yield* requireTargetMutationConsent(cfg, {
          action: `Apply ${pending.length} ${pending.length === 1 ? "migration" : "migrations"}`,
          details: [
            ...pending.map((migrationPath) => `Apply migration ${path.basename(migrationPath)}`),
            ...(vaultSecrets.length > 0
              ? [
                  `Update ${vaultSecrets.length} vault ${vaultSecrets.length === 1 ? "secret" : "secrets"}`,
                ]
              : []),
          ],
        });
      }

      yield* upsertVaultSecrets(session, toml.vault);

      yield* Effect.annotateCurrentSpan({ "migration.count": pending.length });
      for (const migrationPath of pending) {
        yield* ux.writeStderrLine(`Applying migration ${path.basename(migrationPath)}...`);
        yield* applyMigrationFile(
          session,
          fs,
          path,
          migrationPath,
          (message) => new MigrationApplyError({ message }),
        );
      }

      return {
        output: { applied: pending, message: "Migrations applied" as const },
        hookData: { isLocal: cfg.isLocal },
      };
    }),
  );
});
