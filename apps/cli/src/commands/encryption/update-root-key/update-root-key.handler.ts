import { Effect, Option } from "effect";
import { CommandPlatformApi } from "../../../auth/command-platform-api.service.ts";
import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandProject } from "../../../command-internal/command-project.service.ts";
import { resolveProjectTarget } from "../../../command-internal/target/resolve-project-target.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { Stdin } from "../../../shared/runtime/stdin.service.ts";
import { mapEncryptionHttpError } from "../encryption.errors.ts";
import type { EncryptionUpdateRootKeyFlags } from "./update-root-key.command.ts";

const mapUpdateError = mapEncryptionHttpError({ networkVerb: "update", statusVerb: "update" });
export const encryptionUpdateRootKey = Effect.fn("encryption.update-root-key")(function* (
  flags: EncryptionUpdateRootKeyFlags,
) {
  const ux = yield* CommandUX;
  const api = yield* CommandPlatformApi;
  const stdin = yield* Stdin;
  const ref = yield* resolveProjectTarget(flags);
  const prompt = "Enter a new root key: ";
  let rootKey: string;
  if (stdin.isTTY) {
    rootKey = yield* (yield* Output).promptPassword(prompt);
  } else {
    yield* ux.writeStderr(prompt, { suppressInMachineMode: true });
    rootKey = Option.getOrElse(yield* stdin.readPipedText, () => "");
    yield* ux.writeStdoutLine("");
  }
  // Cancelling the password prompt must not refresh the linked-project cache.
  yield* (yield* CommandProject).register(ref);
  yield* ux.requireHostedMutationConsent({ action: "Replace the project's root encryption key" });
  const { root_key } = yield* ux.task(
    "Updating root key...",
    api.v1.updatePgsodiumConfig({ ref, root_key: rootKey }).pipe(Effect.catch(mapUpdateError)),
  );
  return { output: { root_key, message: "" as const } };
});
