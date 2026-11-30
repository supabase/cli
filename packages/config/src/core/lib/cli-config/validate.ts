import { Cause, Schema } from "effect";
import { CliConfigSchema, RemotesSchema } from "./base.ts";
import { isObject } from "../../../shared/document-value.ts";
import { normalizeDeprecatedProviderSignupKeys } from "./provider-signup.ts";

const decodeCliConfig = Schema.decodeUnknownSync(CliConfigSchema);
const decodeRemotesWithoutChecks = Schema.decodeUnknownSync(RemotesSchema, {
  disableChecks: true,
});

/** Schema's sync decoders wrap a non-`SchemaError` defect in an Error whose `cause` holds the original. */
const unwrapSyncDefect = <A>(decode: () => A): A => {
  try {
    return decode();
  } catch (error) {
    throw error instanceof Error && Cause.isCause(error.cause) ? Cause.squash(error.cause) : error;
  }
};

/**
 * Decodes a complete CLI config document using the same rules as the config
 * loader: the base document is fully checked, while each remote is decoded
 * structurally with business-rule checks disabled until that remote is
 * selected and merged into the effective config. Throws `SchemaError`.
 */
export function validateCliConfig(value: unknown) {
  const folded = normalizeDeprecatedProviderSignupKeys(value).document;
  const document = isObject(folded) ? { ...folded, remotes: {} } : folded;
  const config = unwrapSyncDefect(() => decodeCliConfig(document));
  const remotes = isObject(folded) ? folded.remotes : undefined;
  return { ...config, remotes: unwrapSyncDefect(() => decodeRemotesWithoutChecks(remotes ?? {})) };
}
