import { aqua, yellow } from "../../command-internal/colors.ts";
import { SERVICE_CATALOG } from "../../command-internal/service-catalog.ts";

/**
 * The `--exclude` values' canonical order — distinct from `SERVICE_CATALOG`'s stored order, which
 * is the actual container start sequence. Expressed as `service` keys so the `excludeKey` strings
 * stay single-sourced from the catalog.
 */
const EXCLUDABLE_SERVICE_KEYS_IN_START_ORDER: ReadonlyArray<string> = [
  "gotrue",
  "realtime",
  "storage",
  "imgproxy",
  "kong",
  "mailpit",
  "postgrest",
  "pgMeta",
  "studio",
  "edgeRuntime",
  "logflare",
  "vector",
  "supavisor",
];

const EXCLUDE_KEY_BY_SERVICE = new Map<string, string | undefined>(
  SERVICE_CATALOG.map((entry) => [entry.service, entry.excludeKey]),
);

/**
 * The valid `--exclude` values, in the canonical order above. Postgres has no `excludeKey` (it's
 * never excludable), so `db`/`postgres` are rejected the same as any other unrecognized string.
 */
export const START_EXCLUDABLE_KEYS: ReadonlyArray<string> =
  EXCLUDABLE_SERVICE_KEYS_IN_START_ORDER.map(
    (service) => EXCLUDE_KEY_BY_SERVICE.get(service) ?? "",
  );

export interface StartExcludePartition {
  /** Raw `--exclude` values that matched a `START_EXCLUDABLE_KEYS` entry, in input order. */
  readonly valid: ReadonlyArray<string>;
  /** Raw `--exclude` values that matched nothing, in input order. */
  readonly invalid: ReadonlyArray<string>;
  /** The stderr `WARNING:` text, present only when `invalid` is non-empty. */
  readonly warning?: string;
}

/**
 * Partitions raw `--exclude` values into valid and invalid. An unrecognized value never fails the
 * command — it prints a `WARNING:` to stderr and the command proceeds regardless. The warning's
 * valid-options list is alphabetically sorted, unlike `START_EXCLUDABLE_KEYS`'s canonical order
 * used for the flag's help text.
 */
export function partitionStartExcludeFlags(
  rawValues: ReadonlyArray<string>,
): StartExcludePartition {
  const validKeys = new Set(START_EXCLUDABLE_KEYS);
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const value of rawValues) {
    if (validKeys.has(value)) valid.push(value);
    else invalid.push(value);
  }

  if (invalid.length === 0) return { valid, invalid };

  const sortedValidKeys = [...START_EXCLUDABLE_KEYS].sort();
  const warning =
    `${yellow("WARNING:")} The following container names are not valid to exclude: ` +
    `${aqua(invalid.join(", "))}\n` +
    `Valid containers to exclude are: ${aqua(sortedValidKeys.join(", "))}\n`;
  return { valid, invalid, warning };
}
