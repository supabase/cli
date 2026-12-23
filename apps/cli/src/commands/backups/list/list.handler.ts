import { Effect } from "effect";

import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { BackupListNetworkError, BackupListUnexpectedStatusError } from "../backups.errors.ts";
import { mapHttpError } from "../../../command-internal/http-errors.ts";
import type { BackupsListFlags } from "./list.command.ts";

const mapListError = mapHttpError({
  networkError: BackupListNetworkError,
  statusError: BackupListUnexpectedStatusError,
  networkMessage: (cause) => `failed to list physical backups: ${cause}`,
  statusMessage: (status, body) => `unexpected list backup status ${status}: ${body}`,
});

export const backupsList = Effect.fn("backups.list")(function* (
  _flags: BackupsListFlags,
  ref: string,
) {
  const output = yield* Output;
  const api = yield* CommandPlatformApi;
  // Spinner is text-mode only; in JSON/stream-json it would leave a dangling `[task] start:`
  // line on stderr with no completion message.
  const fetching = output.format === "text" ? yield* output.task("Fetching backups...") : undefined;
  const response = yield* api.v1.listAllBackups({ ref }).pipe(
    Effect.tapError(() => fetching?.fail() ?? Effect.void),
    Effect.catch(mapListError),
  );
  yield* fetching?.clear ?? Effect.void;

  return { output: { ...response, message: "" as const } };
});
