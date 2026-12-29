import type { V3ResultEncodeContext } from "../../command-internal/command-executor.ts";
import {
  encodeSortedJson,
  encodeToml,
  encodeEnv,
  encodeYaml,
} from "../../command-internal/output.encoders.ts";
// `undefined` (field absent) renders as `<nil>`; an array, empty or not, renders as
// `&[]` / `&[a b]` (space-separated, unquoted). GET/POST responses can omit the field;
// PATCH always supplies a concrete array.

interface PrintableStatus {
  readonly v4: readonly string[] | undefined;
  readonly v6: readonly string[] | undefined;
  readonly applied: boolean;
}

function formatStringSlice(value: readonly string[] | undefined): string {
  if (value === undefined) return "<nil>";
  return `&[${value.join(" ")}]`;
}

/** Renders the established three-line status block byte-for-byte. */
export function printNetworkRestrictionsStatus(input: PrintableStatus): string {
  return (
    `DB Allowed IPv4 CIDRs: ${formatStringSlice(input.v4)}\n` +
    `DB Allowed IPv6 CIDRs: ${formatStringSlice(input.v6)}\n` +
    `Restrictions applied successfully: ${input.applied ? "true" : "false"}\n`
  );
}

export function encodeRestrictions(
  {
    output,
    hookData,
  }: {
    output: Readonly<Record<string, unknown>>;
    hookData: Parameters<typeof printNetworkRestrictionsStatus>[0];
  },
  { outputFlag, format }: V3ResultEncodeContext,
) {
  const { message: _message, ...response } = output;
  switch (outputFlag) {
    case "json":
      return encodeSortedJson(response);
    case "yaml":
      return encodeYaml(response);
    case "toml":
      return encodeToml(response) + "\n";
    case "env":
      return encodeEnv(response) + "\n";
    default:
      return format === "text" ? printNetworkRestrictionsStatus(hookData) : undefined;
  }
}
