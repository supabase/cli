import { Schema } from "effect";
import { CliConfigSchema, RemotesSchema } from "./base.ts";
import { isObject } from "../../../shared/document-value.ts";
import { normalizeDeprecatedProviderSignupKeys } from "./provider-signup.ts";

const decodeCliConfig = Schema.decodeUnknownSync(CliConfigSchema);
const decodeRemotesWithoutChecks = Schema.decodeUnknownSync(RemotesSchema, {
  disableChecks: true,
});

/**
 * Decodes a complete CLI config document using the same rules as the config
 * loader: the base document is fully checked, while each remote is decoded
 * structurally with business-rule checks disabled until that remote is
 * selected and merged into the effective config. Throws `SchemaError`.
 */
export function validateCliConfig(value: unknown) {
  const folded = normalizeDeprecatedProviderSignupKeys(value).document;
  const document = isObject(folded) ? { ...folded, remotes: {} } : folded;
  const config = decodeCliConfig(document);
  const remotes = isObject(folded) ? folded.remotes : undefined;
  return { ...config, remotes: decodeRemotesWithoutChecks(remotes ?? {}) };
}
