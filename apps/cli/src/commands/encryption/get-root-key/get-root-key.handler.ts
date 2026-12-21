import { Effect } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { mapEncryptionHttpError } from "../encryption.errors.ts";
import type { EncryptionGetRootKeyFlags } from "./get-root-key.command.ts";

const mapGetError = mapEncryptionHttpError({ networkVerb: "retrieve", statusVerb: "get" });

export const encryptionGetRootKey = Effect.fn("encryption.get-root-key")(function* (
  _flags: EncryptionGetRootKeyFlags,
  ref: string,
) {
  const api = yield* CommandPlatformApi;
  const ux = yield* CommandUX;
  const { root_key } = yield* ux.task(
    "Fetching root key...",
    api.v1.getPgsodiumConfig({ ref }).pipe(Effect.catch(mapGetError)),
  );
  return { output: { root_key, message: "" as const } };
});
