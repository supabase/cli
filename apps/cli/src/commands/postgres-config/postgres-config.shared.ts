import { operationDefinitions } from "@supabase/api/effect";
import { Effect, Option, Schema, SchemaIssue } from "effect";

import { CommandPlatformApi } from "../../auth/command-platform-api.service.ts";
import { block } from "../../command-internal/command-permissions/model.ts";
import { OutputFlag } from "../../command-internal/global-flags.ts";
import type {
  ResultReadyContext,
  V3ResultEncodeContext,
} from "../../command-internal/command-executor.ts";
import { renderGlamourTable } from "../../output/glamour-table.ts";
import { encodeEnv, encodeSortedJson, encodeYaml } from "../../command-internal/output.encoders.ts";
import { formatGeneralFloat } from "../../command-internal/format-float.ts";
import {
  mapHttpError,
  sanitizeErrorBody,
  type NetworkErrorFactory,
  type StatusErrorFactory,
} from "../../command-internal/http-errors.ts";
import {
  PostgresConfigGetNetworkError,
  PostgresConfigGetUnexpectedStatusError,
  PostgresConfigGetUnmarshalError,
} from "./postgres-config.errors.ts";

export type PostgresConfigMap = Record<string, unknown>;

function sortConfigEntries(config: PostgresConfigMap): Array<[string, unknown]> {
  return Object.entries(config).sort(([a], [b]) => a.localeCompare(b));
}

function formatPrettyValue(value: unknown): string {
  if (typeof value === "string") return value;
  // Every number renders using float64 formatting, matching established output, so e.g.
  // 1000000 prints as 1e+06, not 1000000.
  if (typeof value === "number") return formatGeneralFloat(value);
  if (typeof value === "boolean") return String(value);
  if (value === null) return "<nil>";
  return JSON.stringify(value);
}

function renderPostgresConfigTable(config: PostgresConfigMap): string {
  return renderGlamourTable(
    ["Parameter", "Value"],
    sortConfigEntries(config).map(([key, value]) => [key, formatPrettyValue(value)]),
  );
}

function encodeTomlScalar(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    // Every number renders as a float64, so an integral value gets a `.0` suffix (e.g.
    // `max_connections = 100.0`); the shared encodeToml (smol-toml) would emit `100`
    // instead, breaking established output.
    return Number.isInteger(value) ? `${value}.0` : String(value);
  }
  if (value === null) return JSON.stringify("<nil>");
  return JSON.stringify(JSON.stringify(value));
}

// See encodeTomlScalar: this can't delegate to the shared encodeToml without breaking output.
function encodePostgresConfigToml(config: PostgresConfigMap): string {
  const lines = sortConfigEntries(config).map(
    ([key, value]) => `${key} = ${encodeTomlScalar(value)}`,
  );
  return lines.length === 0 ? "" : lines.join("\n") + "\n";
}

// Parses config values as 64-bit integers.
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

// The literal sets that count as boolean values. `1`/`0` also match, but the integer branch
// above claims them first.
const TRUE_LITERALS = new Set(["1", "t", "T", "TRUE", "true", "True"]);
const FALSE_LITERALS = new Set(["0", "f", "F", "FALSE", "false", "False"]);

/**
 * Coerces a `--config key=value` value: integer, then boolean, then string.
 *
 * An integer outside the 64-bit range falls through to the string; boolean matching is
 * case-sensitive over a fixed literal set (`tRuE` stays a string). Integers between `2^53`
 * and `2^63` still lose precision here, since the JSON encoder is `JSON.stringify`, which
 * can't emit exact integers beyond `Number.MAX_SAFE_INTEGER`.
 */
export function parseConfigValue(value: string): string | number | boolean {
  if (/^[+-]?\d+$/.test(value)) {
    const asBigInt = BigInt(value.replace(/^\+/, ""));
    if (asBigInt >= INT64_MIN && asBigInt <= INT64_MAX) {
      return Number.parseInt(value, 10);
    }
    return value;
  }
  if (TRUE_LITERALS.has(value)) return true;
  if (FALSE_LITERALS.has(value)) return false;
  return value;
}

export function normalizeTimeoutConfig(config: PostgresConfigMap): void {
  for (const [key, value] of Object.entries(config)) {
    if (key.endsWith("_timeout") && typeof value !== "string") {
      config[key] = String(value);
    }
  }
}

const decodeJsonObject = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const getStatusMessage = (status: number, body: string) =>
  `unexpected config overrides status ${status}: ${body}`;

const mapGetError = mapHttpError({
  networkError: PostgresConfigGetNetworkError,
  statusError: PostgresConfigGetUnexpectedStatusError,
  networkMessage: (description) => `failed to retrieve Postgres config overrides: ${description}`,
  statusMessage: getStatusMessage,
});

/** `fetchCurrentPostgresConfig`: the project's stored Postgres config overrides. */
export const postgresConfigRead = block("postgres-config-read", [
  { operationId: "v1-get-postgres-config", kind: "required" },
]);

/** `putPostgresConfig`: replaces the project's Postgres config overrides. */
export const postgresConfigWrite = block("postgres-config-write", [
  { operationId: "v1-update-postgres-config", kind: "required" },
]);

/**
 * Reads the stored overrides as the platform returned them. Read-modify-write callers must see
 * every stored key, so the response is not decoded against the typed output schema.
 */
export const fetchCurrentPostgresConfig = Effect.fn("postgres-config.fetch-current")(function* (
  ref: string,
) {
  const api = yield* CommandPlatformApi;

  const response = yield* api
    .executeRaw(operationDefinitions.v1GetPostgresConfig, { ref })
    .pipe(Effect.catch(mapGetError));

  const rawBody = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  if (response.status !== 200) {
    const body = sanitizeErrorBody(rawBody);
    return yield* new PostgresConfigGetUnexpectedStatusError({
      status: response.status,
      body,
      message: getStatusMessage(response.status, body),
    });
  }

  const stored = yield* decodeJsonObject(rawBody).pipe(
    Effect.mapError(
      (error) =>
        new PostgresConfigGetUnmarshalError({
          message: `failed to parse response body: ${error.message}`,
        }),
    ),
  );
  return { ...stored } satisfies PostgresConfigMap;
});

const updateOperation = operationDefinitions.v1UpdatePostgresConfig;
const decodeUpdateInput = Schema.decodeUnknownEffect(updateOperation.inputSchema);

interface ConfigProblems {
  readonly unknownKeys: Array<string>;
  readonly invalidValues: Array<string>;
}

function collectConfigProblems(
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<PropertyKey>,
  config: PostgresConfigMap,
  problems: ConfigProblems,
): void {
  switch (issue._tag) {
    case "Composite":
      for (const nested of issue.issues) collectConfigProblems(nested, path, config, problems);
      return;
    case "Pointer":
      collectConfigProblems(issue.issue, [...path, ...issue.path], config, problems);
      return;
    case "UnexpectedKey":
      problems.unknownKeys.push(path.map(String).join("."));
      return;
    default: {
      const key = path.map(String).join(".");
      const given = config[key];
      const hint =
        issue._tag === "InvalidType" && typeof given === "number"
          ? ` (pass the value with its unit, such as ${given}kB or ${given}ms)`
          : "";
      problems.invalidValues.push(`${key}: ${SchemaIssue.makeFormatterDefault()(issue)}${hint}`);
    }
  }
}

function describeConfigProblems(issue: SchemaIssue.Issue, config: PostgresConfigMap) {
  const problems: ConfigProblems = { unknownKeys: [], invalidValues: [] };
  collectConfigProblems(issue, [], config, problems);
  const messages: Array<string> = [];
  const { unknownKeys } = problems;
  if (unknownKeys.length > 0) {
    const plural = unknownKeys.length > 1;
    messages.push(
      `unknown Postgres config ${plural ? "parameters" : "parameter"}: ${unknownKeys.join(", ")} ` +
        `(if this is a newly supported parameter, upgrade the CLI)`,
    );
  }
  for (const invalid of problems.invalidValues) {
    messages.push(`invalid Postgres config value for ${invalid}`);
  }
  return messages.join("; ");
}

/**
 * Per-operation error wiring for {@link putPostgresConfig}. Both `update` and `delete` issue
 * the same PUT but tag failures with their own error types and message verbs.
 */
export interface PutPostgresConfigErrors<SerErr, NetErr, StatErr, UnmErr> {
  readonly serializeError: (args: { readonly message: string }) => SerErr;
  readonly networkError: NetworkErrorFactory<NetErr>;
  readonly statusError: StatusErrorFactory<StatErr>;
  readonly parseError: (args: { readonly message: string }) => UnmErr;
  readonly networkMessage: (description: string) => string;
  readonly statusMessage: (status: number, body: string) => string;
  readonly parseMessage: (description: string) => string;
}

/**
 * The overrides to PUT, split by provenance. `changes` is what the user asked for;
 * `preserved` is the stored overrides to resend untouched, since the PUT replaces the full map.
 */
export interface PostgresConfigWrite {
  readonly changes: PostgresConfigMap;
  readonly preserved: PostgresConfigMap;
}

/**
 * PUTs the full overrides map. `changes` is validated against the platform's strict request
 * schema, so a bad key or value fails naming the key instead of as an opaque 400; `preserved` is
 * forwarded unvalidated so a stored override this CLI's schema does not know is never dropped.
 * The PUT is never retried: with `restart_database` a resent write restarts the database twice.
 */
export const putPostgresConfig = Effect.fn("postgres-config.put")(function* <
  SerErr,
  NetErr,
  StatErr,
  UnmErr,
>(
  ref: string,
  { changes, preserved }: PostgresConfigWrite,
  errors: PutPostgresConfigErrors<SerErr, NetErr, StatErr, UnmErr>,
) {
  const api = yield* CommandPlatformApi;

  const input = yield* decodeUpdateInput(
    { ...changes, ref },
    { onExcessProperty: "error", errors: "all" },
  ).pipe(
    Effect.mapError((error) =>
      errors.serializeError({ message: describeConfigProblems(error.issue, changes) }),
    ),
  );
  const extraBody = Object.fromEntries(
    Object.entries(preserved).filter(([key]) => !Object.hasOwn(changes, key)),
  );

  const response = yield* api
    .executeRaw(updateOperation, input, { retry: { maxRetries: 0 }, extraBody })
    .pipe(Effect.catch(mapHttpError(errors)));

  const rawBody = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  if (response.status < 200 || response.status >= 300) {
    const body = sanitizeErrorBody(rawBody);
    return yield* Effect.fail(
      new errors.statusError({
        status: response.status,
        body,
        message: errors.statusMessage(response.status, body),
      }),
    );
  }

  const stored = yield* decodeJsonObject(rawBody).pipe(
    Effect.mapError((error) => errors.parseError({ message: errors.parseMessage(error.message) })),
  );
  return { ...stored } satisfies PostgresConfigMap;
});

export const postgresConfigResult = Effect.fnUntraced(function* (config: PostgresConfigMap) {
  const flag = Option.getOrUndefined(yield* OutputFlag);
  return {
    output: { ...config, message: "" },
    hookData: { config, pretty: !flag || flag === "pretty" },
  };
});

type Result = Effect.Success<ReturnType<typeof postgresConfigResult>>;
export const postgresConfigDelivery = {
  output: Schema.Record(Schema.String, Schema.Unknown),
  hooks: {
    onResultReady: ({ hookData }: Result, { ux }: ResultReadyContext) =>
      Effect.gen(function* () {
        if (!hookData.pretty) return;
        yield* ux.writeStderrLine("- Custom Postgres Config -", { suppressInMachineMode: true });
        yield* ux.writeStdout(() => renderPostgresConfigTable(hookData.config));
        yield* ux.writeStderrLine("- End of Custom Postgres Config -", {
          suppressInMachineMode: true,
        });
      }),
    onV3ResultEncode: ({ hookData: { config } }: Result, { outputFlag }: V3ResultEncodeContext) => {
      switch (outputFlag) {
        case "json":
          return encodeSortedJson(config);
        case "yaml":
          return encodeYaml(config);
        case "toml":
          return encodePostgresConfigToml(config);
        case "env":
          return encodeEnv(config) + "\n";
        default:
          return undefined;
      }
    },
  },
};
