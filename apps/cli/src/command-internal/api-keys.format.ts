import type { ApiKeyResponse_Output } from "@supabase/api/effect";

import { maskSecret } from "./mask-secret.ts";

type ApiKey = typeof ApiKeyResponse_Output.Type;

/** Placeholder returned for a null or missing api key value. */
const API_KEY_MASK = "******";

/** Returns the api key value, or the mask when it's null or absent. */
export function apiKeyValue(value: string | null | undefined): string {
  return value === undefined || value === null ? API_KEY_MASK : value;
}

/**
 * Whether an api key is safe to show without `--reveal`.
 *
 * This is an allowlist: only publishable keys and the legacy `anon` key are public. Any other
 * key, including a key type the API adds later, is treated as secret. A key with no `type` is
 * treated as a legacy key.
 */
export function isPublicApiKey(entry: ApiKey): boolean {
  if (entry.type === "publishable") return true;
  const isLegacy = entry.type === "legacy" || entry.type === undefined || entry.type === null;
  return isLegacy && entry.name === "anon";
}

/**
 * Hides the value of every api key that is not public (see `isPublicApiKey`), keeping the rest
 * of each key as is. A `null` or missing value is left alone, so it stays visible that the API
 * returned no value.
 */
export function maskSecretApiKeys(keys: ReadonlyArray<ApiKey>): Array<ApiKey> {
  return keys.map((entry) =>
    typeof entry.api_key === "string" && !isPublicApiKey(entry)
      ? { ...entry, api_key: maskSecret(entry.api_key) }
      : entry,
  );
}

function envSuffix(entry: ApiKey): string {
  if (entry.type === "publishable" && entry.name === "default") {
    return "PUBLISHABLE";
  }
  return entry.name.toUpperCase();
}

/**
 * Builds `SUPABASE_<SUFFIX>_KEY` env entries from api keys, uppercasing the name (the
 * default publishable key maps to `PUBLISHABLE`). Shared by `branches get` and
 * `projects api-keys`.
 */
export function apiKeysToEnv(keys: ReadonlyArray<ApiKey>): Record<string, string> {
  const envs: Record<string, string> = {};
  for (const entry of keys) {
    const key = `SUPABASE_${envSuffix(entry)}_KEY`;
    envs[key] = apiKeyValue(entry.api_key);
  }
  return envs;
}
