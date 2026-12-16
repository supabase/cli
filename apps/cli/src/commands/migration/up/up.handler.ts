import { Effect, FileSystem, Match, Option, Path } from "effect";

import { DnsResolverFlag } from "../../../command-internal/global-flags.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { readDbConfig } from "../../../command-internal/db-config.read.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import { DbConnection } from "../../../command-internal/db-connection.service.ts";
import {
  hostedMutationPreapproval,
  requireTargetMutationConsent,
} from "../../../command-internal/hosted-consent/hosted-consent.ts";
import { MigrationApplyError, applyMigrations } from "../../../command-internal/migration-apply.ts";
import {
  migrationChecksRun,
  preflightMigrationChecks,
} from "../../../command-internal/migration-checks.ts";
import {
  listLocalMigrationPaths,
  listRemoteMigrations,
  suggestRevertHistory,
} from "../../../command-internal/migration-history.ts";
import {
  ERR_MISSING_LOCAL,
  ERR_MISSING_REMOTE,
  findPendingMigrations,
  includeAllPending,
  suggestIgnoreFlag,
} from "../../../command-internal/migration-pending.ts";
import { resolveTargetAndRegisterLinkedProject } from "../../../command-internal/target/resolve-target.ts";
import { flagsForTarget } from "../../../command-internal/target/target-flags.ts";
import { upsertVaultSecrets } from "../../../command-internal/vault.ts";
import type { MigrationUpFlags } from "./up.command.ts";
import { MigrationMissingLocalError, MigrationMissingRemoteError } from "./up.errors.ts";

export const migrationUp = Effect.fn("migration.up")(function* (flags: MigrationUpFlags) {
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
                message: ERR_MISSING_LOCAL,
                suggestion: suggestRevertHistory(result.versions, flagsForTarget(target)),
              }),
            ),
          "missing-remote": (result) => {
            if (!flags.includeAll) {
              return Effect.fail(
                new MigrationMissingRemoteError({
                  message: ERR_MISSING_REMOTE,
                  suggestion: suggestIgnoreFlag(result.paths),
                }),
              );
            }
            return Effect.succeed(includeAllPending(local, remote.length, result.paths));
          },
          ok: (result) => Effect.succeed(result.pending),
        }),
      );

      const checksRun = migrationChecksRun(toml, flags.skipChecks, flagsForTarget(target));
      if (pending.length > 0) yield* preflightMigrationChecks(checksRun);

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
      const checks = yield* applyMigrations(
        session,
        fs,
        path,
        pending,
        (message) => new MigrationApplyError({ message }),
        checksRun,
      );

      return {
        output: {
          applied: pending,
          message: "Migrations applied" as const,
          ...(Option.isSome(checks) ? { checks: checks.value } : {}),
        },
        hookData: { isLocal: cfg.isLocal, upToDate: pending.length === 0 },
      };
    }),
  );
});
