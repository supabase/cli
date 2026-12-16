import { Effect, FileSystem, Option, Path, Ref } from "effect";

import { DnsResolverFlag } from "../../../command-internal/global-flags.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { aqua, bold, yellow } from "../../../command-internal/colors.ts";
import { readDbConfig } from "../../../command-internal/db-config.read.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import { DbConnection } from "../../../command-internal/db-connection.service.ts";
import { dropUserSchemas, MigrationDropError } from "../../../command-internal/drop-objects.ts";
import {
  hostedMutationPreapproval,
  requireTargetMutationConsent,
} from "../../../command-internal/hosted-consent/hosted-consent.ts";
import { migrateAndSeed } from "../../../command-internal/migrate-and-seed.ts";
import {
  MigrationChecksDeferral,
  type MigrationChecksBlockedError,
  MigrationChecksSkipped,
  migrationChecksRun,
  preflightMigrationChecks,
} from "../../../command-internal/migration-checks.ts";
import {
  listRemoteMigrations,
  withTargetFlags,
} from "../../../command-internal/migration-history.ts";
import { resolveTargetAndRegisterLinkedProject } from "../../../command-internal/target/resolve-target.ts";
import { flagsForTarget } from "../../../command-internal/target/target-flags.ts";
import { upsertVaultSecrets } from "../../../command-internal/vault.ts";
import type { MigrationDownFlags } from "./down.command.ts";
import { MigrationLastTooLargeError, MigrationLastZeroError } from "./down.errors.ts";

export const migrationDown = Effect.fn("migration.down")(function* (flags: MigrationDownFlags) {
  const ux = yield* CommandUX;
  const resolver = yield* DbConfigResolver;
  const connection = yield* DbConnection;
  const cliSettings = yield* CommandSettings;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dnsResolver = yield* DnsResolverFlag;

  const target = yield* resolveTargetAndRegisterLinkedProject(flags);

  // Resolves before `--last` validation, so an unlinked/invalid target error
  // surfaces before the `--last must be greater than 0` error.
  const cfg = yield* resolver.resolveConnection({
    target,
    dnsResolver,
    password: Option.none(),
    networkBanRemoval: yield* hostedMutationPreapproval,
  });

  if (flags.last === 0) {
    return yield* new MigrationLastZeroError({ message: "--last must be greater than 0" });
  }

  const ref = Option.getOrUndefined(cfg.ref ?? Option.none());
  const toml = yield* readDbConfig(fs, path, cliSettings.workdir, ref);
  const targetFlags = flagsForTarget(target);
  // Before the schemas are dropped, so a setting the checks reject cannot leave them empty.
  yield* preflightMigrationChecks(migrationChecksRun(toml, flags.skipChecks, targetFlags));

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* connection.connect(cfg.conn, {
        isLocal: cfg.isLocal,
        dnsResolver,
      });

      const remote = yield* listRemoteMigrations(session);
      const total = remote.length;
      const version = remote[total - flags.last - 1];
      if (total <= flags.last || version === undefined) {
        return yield* new MigrationLastTooLargeError({
          message: `--last must be smaller than total applied migrations: ${total}`,
          suggestion: `Try ${aqua(withTargetFlags("supabase db reset", flagsForTarget(target)))} if you want to revert all migrations.`,
        });
      }

      yield* requireTargetMutationConsent(cfg, {
        action: `Reset the database to version ${version}`,
        details: [
          "Reverts the following migrations:",
          ...remote.slice(total - flags.last).map((reverted) => ` • ${bold(reverted)}`),
          `${yellow("WARNING:")} you will lose all data in this database.`,
        ],
      });

      yield* ux.writeStderrLine(`Resetting database to version: ${version}`);
      yield* Effect.annotateCurrentSpan({
        "db.is_local": cfg.isLocal,
        "migration.version": version,
        "migration.last": flags.last,
      });
      yield* dropUserSchemas(session, {
        target,
        isLocal: cfg.isLocal,
        mapError: (message, suggestion) =>
          new MigrationDropError({
            message,
            ...(suggestion !== undefined ? { suggestion } : {}),
          }),
        rerun: `run ${aqua(
          withTargetFlags(`supabase db reset --version ${version}`, flagsForTarget(target)),
        )} to finish resetting to version ${version}`,
      });
      yield* upsertVaultSecrets(session, toml.vault);
      const deferredChecks = yield* Ref.make(Option.none<MigrationChecksBlockedError>());
      const checks = yield* migrateAndSeed(session, fs, path, cliSettings.workdir, version, {
        migrationsEnabled: toml.migrationsEnabled,
        seed: toml.seed,
        // `version` is always non-empty here, so `migrateAndSeed`'s empty-version
        // branch never triggers regardless of these three flags.
        experimental: false,
        pgDeltaEnabled: false,
        schemaPaths: [],
        checks: toml,
        checksTargetFlags: targetFlags,
      }).pipe(
        Effect.provideService(MigrationChecksSkipped, flags.skipChecks),
        Effect.provideService(MigrationChecksDeferral, deferredChecks),
      );
      // Reported after seeding, as a local reset reports it once the services are back.
      const blocked = yield* Ref.get(deferredChecks);
      if (Option.isSome(blocked)) return yield* blocked.value;

      return {
        output: {
          version,
          last: flags.last,
          message: "Migrations reverted" as const,
          ...(Option.isSome(checks) ? { checks: checks.value } : {}),
        },
      };
    }),
  );
});
