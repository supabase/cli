import { Effect, Option } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { OutputFlag } from "../../../command-internal/global-flags.ts";
import { requireHostedMutationConsent } from "../../../command-internal/hosted-consent/hosted-consent.ts";
import { Output } from "../../../shared/output/output.service.ts";
import {
  BackupRestoreNetworkError,
  BackupRestoreUnexpectedStatusError,
} from "../backups.errors.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import type { BackupsRestoreFlags } from "./restore.command.ts";

const mapRestoreError = mapHttpError({
  networkError: BackupRestoreNetworkError,
  statusError: BackupRestoreUnexpectedStatusError,
  networkMessage: (cause) => `failed to restore backup: ${cause}`,
  statusMessage: (status, body) => `unexpected restore backup status ${status}: ${body}`,
});

export const backupsRestore = Effect.fn("backups.restore")(function* (
  flags: BackupsRestoreFlags,
  ref: string,
) {
  const output = yield* Output;
  const outputFlag = yield* OutputFlag;
  const api = yield* CommandPlatformApi;

  const recoveryTimeTargetUnix = Option.getOrElse(flags.timestamp, () => 0);

  yield* requireHostedMutationConsent({
    action: Option.isSome(flags.timestamp)
      ? `Restore the database to Unix timestamp ${flags.timestamp.value} (PITR)`
      : "Start a PITR restore without a recovery time target",
  });

  const restoring =
    output.format === "text" ? yield* output.task("Initiating PITR restore...") : undefined;
  yield* api.v1.restorePitrBackup({ ref, recovery_time_target_unix: recoveryTimeTargetUnix }).pipe(
    Effect.tapError(() => restoring?.fail() ?? Effect.void),
    Effect.catch(mapRestoreError),
  );
  yield* restoring?.clear ?? Effect.void;

  return {
    output: { project_ref: ref, message: "Started PITR restore" as const },
    hookData: {
      stderr: Option.isSome(outputFlag) ? outputFlag.value !== "json" : output.format === "text",
    },
  };
});
