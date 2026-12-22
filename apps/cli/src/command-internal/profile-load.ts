import { Data, Effect, FileSystem, Schema } from "effect";
import { parse as parseYaml } from "yaml";

import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";
import {
  BUILTIN_PROFILE_NAMES,
  apiUrl,
  dashboardUrl,
  isBuiltinProfileName,
  poolerHost,
  projectHost,
} from "./profile.ts";
import { closestWord } from "./target/closest-branch.ts";

/**
 * A profile that fails to load, checked before the workdir check and any other flag
 * validation or API call. Raised during every command's profile resolution.
 */
export class ProfileLoadError extends Data.TaggedError("ProfileLoadError")<{
  readonly message: string;
  /** How to fix it, rendered as the error's `Suggestion:` line. */
  readonly suggestion?: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

/** A loaded profile: a built-in, or a profile file that passed validation. */
export interface LoadedProfile {
  readonly apiUrl: string;
  /**
   * The canonical built-in name or the file's required `name:` field. Credential resolution
   * keys the keyring account on this name.
   */
  readonly name: string;
  readonly projectHost: string;
  /**
   * Empty when absent, disabling the linked pooler MITM domain assertion (never falls back
   * to `supabase.com`).
   */
  readonly poolerHost: string;
  readonly dashboardUrl: string;
  readonly source: "builtin" | "file";
  /** Deprecation warnings to print once the profile is in use; empty for built-ins. */
  readonly warnings: ReadonlyArray<string>;
}

/**
 * Resolves a profile token to its endpoint set, or fails with the CLI's established error
 * text for each deterministic failure class (config-file-not-found, unsupported extension,
 * unreadable file, unknown keys, missing/malformed required fields) — checked before the
 * workdir check, the required-flag check, the mutex check, and any API request. A token that
 * case-insensitively matches a built-in profile name resolves directly; any other non-empty value
 * with no file extension and no `/` or `\` is an unknown profile name; anything else is read as a
 * YAML config-file path.
 */
export function loadProfile(
  token: string,
  fs: FileSystem.FileSystem,
): Effect.Effect<LoadedProfile, ProfileLoadError> {
  return Effect.gen(function* () {
    // Built-in names are all ASCII lower-case, so case-insensitive matching is plain
    // lower-casing.
    const folded = token.toLowerCase();
    const builtin = isBuiltinProfileName(folded);
    yield* Effect.annotateCurrentSpan("profile.source", builtin ? "builtin" : "file");
    if (builtin) {
      return {
        apiUrl: apiUrl(folded),
        name: folded,
        projectHost: projectHost(folded),
        poolerHost: poolerHost(folded),
        dashboardUrl: dashboardUrl(folded),
        source: "builtin" as const,
        warnings: [],
      };
    }

    // An empty token has no config file to read.
    if (token === "") {
      return yield* failRead("no profile config file specified");
    }

    const ext = fileExtension(token);
    // A value with no extension is almost always a mistyped built-in name, not a file path.
    if (ext === "" && !token.includes("/") && !token.includes("\\")) {
      return yield* unknownProfileError(token);
    }
    if (!PROFILE_FILE_EXTS.has(ext)) {
      const quoted = yield* quoteJsonString(ext).pipe(
        Effect.mapError((error) => readError(error.message)),
      );
      return yield* failRead(`unsupported config file type ${quoted}`);
    }

    const content = yield* fs
      .readFileString(token)
      .pipe(
        Effect.catch((error) =>
          failRead(
            error.reason._tag === "NotFound"
              ? `open ${token}: no such file or directory`
              : error.reason._tag === "PermissionDenied"
                ? `open ${token}: permission denied`
                : error.reason._tag === "BadResource"
                  ? `read ${token}: is a directory`
                  : error.message,
          ),
        ),
      );

    let parsed = yield* Effect.try({
      try: (): unknown => parseYaml(content),
      catch: (cause) => readError(`invalid config file: ${parseDetail(cause)}`, YAML_SUGGESTION),
    });
    if (parsed === null || parsed === undefined) {
      parsed = {};
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return yield* readError(
        "invalid config file: expected a YAML mapping at the top level",
        YAML_SUGGESTION,
      );
    }
    // Configuration keys are lowercased before decoding, so `API_URL:`/`Name:` behave like
    // their lowercase spellings, and unknown-key errors report the lowercased form. A
    // same-key case collision uses document order (last wins).
    const config: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      config[key.toLowerCase()] = value;
    }

    // Unknown keys abort decoding, reported sorted.
    const invalidKeys = Object.keys(config)
      .filter((key) => !PROFILE_STRUCT_KEYS.has(key))
      .sort();
    if (invalidKeys.length > 0) {
      return yield* failDecode(`unknown keys: ${invalidKeys.join(", ")}`);
    }

    // Weak scalar decoding + per-field format validation, in field order.
    const decodeErrors: string[] = [];
    const validationErrors: string[] = [];
    const values = new Map<string, string>();
    for (const field of PROFILE_STRING_FIELDS) {
      const raw = config[field.key];
      const weak = weakString(raw);
      if (weak === undefined) {
        const shown = yield* encodeJsonValue(raw).pipe(
          Effect.mapError((error) => readError(error.message)),
        );
        decodeErrors.push(`${field.key}: expected a string, got ${valueTypeName(raw)}: ${shown}`);
        continue;
      }
      values.set(field.key, weak);
      if (weak === "") {
        if (field.required) {
          validationErrors.push(`${field.key} is required`);
        }
        continue;
      }
      if (field.format !== undefined && !FORMAT_TAG_CHECKS[field.format](weak)) {
        validationErrors.push(`${field.key} ${FORMAT_TAG_DESCRIPTIONS[field.format]}`);
      }
    }
    if (decodeErrors.length > 0) {
      return yield* failDecode(decodeErrors.join("\n"));
    }
    if (validationErrors.length > 0) {
      return yield* fail(`invalid profile:\n${validationErrors.join("\n")}`);
    }

    // All required fields passed validation above; pooler_host stays "" when absent.
    return {
      apiUrl: values.get("api_url") ?? "",
      name: values.get("name") ?? "",
      projectHost: values.get("project_host") ?? "",
      poolerHost: values.get("pooler_host") ?? "",
      dashboardUrl: values.get("dashboard_url") ?? "",
      source: "file" as const,
      warnings: [
        ...extensionWarning(token, ext),
        ...ignoredKeysWarning(
          token,
          IGNORED_PROFILE_KEYS.filter((key) => key in config),
        ),
      ],
    };
  }).pipe(Effect.withSpan("Profile.load"));
}

/** Where a profile value came from, for the fix a failing value's error suggests. */
export type ProfileSource =
  | { readonly kind: "flag" }
  | { readonly kind: "env" }
  | { readonly kind: "file"; readonly path: string };

const sourceHint = (source: ProfileSource): string => {
  switch (source.kind) {
    case "flag":
      return "Check the --profile value.";
    case "env":
      return "Check the SUPABASE_PROFILE value.";
    case "file":
      return (
        `This profile comes from the saved profile file ${source.path}. Fix or delete that ` +
        "file, or run `supabase login --profile <name>` to replace it."
      );
  }
};

/** {@link loadProfile}, with a failure's suggestion saying where the value came from. */
export const loadProfileFrom = (
  token: string,
  fs: FileSystem.FileSystem,
  source: ProfileSource,
): Effect.Effect<LoadedProfile, ProfileLoadError> =>
  loadProfile(token, fs).pipe(
    Effect.mapError((error) => {
      const hint = sourceHint(source);
      return new ProfileLoadError({
        message: error.message,
        suggestion: error.suggestion === undefined ? hint : `${error.suggestion} ${hint}`,
      });
    }),
  );

const fail = (message: string) => Effect.fail(new ProfileLoadError({ message }));

const readError = (detail: string, suggestion?: string) =>
  new ProfileLoadError({
    message: `failed to read profile: ${detail}`,
    ...(suggestion === undefined ? {} : { suggestion }),
  });

const failRead = (detail: string) => Effect.fail(readError(detail));

const YAML_SUGGESTION = "Profile files must contain YAML or JSON.";

const BUILTIN_LIST = BUILTIN_PROFILE_NAMES.join(", ");

/** A value that is neither a built-in name nor a file path, with the nearest built-in if any. */
const unknownProfileError = (token: string) => {
  const folded = token.toLowerCase();
  // `staging` and `local` are the short names people reach for.
  const closest =
    closestWord(BUILTIN_PROFILE_NAMES, token, 2) ??
    BUILTIN_PROFILE_NAMES.find((name) => name.endsWith(`-${folded}`));
  const hint = `Use a built-in profile (${BUILTIN_LIST}) or a path to a .yaml, .yml, or .json profile file.`;
  return new ProfileLoadError({
    message: `unknown profile ${JSON.stringify(token)}`,
    suggestion: closest === undefined ? hint : `Did you mean "${closest}"? ${hint}`,
  });
};

const quoteJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

/** JSON rendering of a non-string profile value for decode-error messages. */
const encodeJsonValue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Aggregate decode-error template: multiple failing fields render as one block. */
const failDecode = (detail: string) => fail(`failed to parse profile:\n${detail}`);

/** Recognized config file extensions, checked case-sensitively. */
const PROFILE_FILE_EXTS: ReadonlySet<string> = new Set([
  "json",
  "toml",
  "yaml",
  "yml",
  "properties",
  "props",
  "prop",
  "hcl",
  "tfvars",
  "dotenv",
  "env",
  "ini",
]);

/**
 * Returns everything after the last `.` in the final path segment, including for dot-files
 * (`.yml` → `yml`), where Node's `path.extname` returns `""`.
 */
function fileExtension(token: string): string {
  for (let i = token.length - 1; i >= 0 && token[i] !== "/"; i--) {
    if (token[i] === ".") {
      return token.slice(i + 1);
    }
  }
  return "";
}

/**
 * Keys the CLI accepts but ignores. Deprecated: loading a profile file that sets one warns, and
 * the next major version rejects them as unknown keys.
 */
const IGNORED_PROFILE_KEYS: ReadonlyArray<string> = [
  "docs_url",
  "client_id",
  "studio_image",
  "regions",
];

/** Extensions v4 keeps; every other config extension is deprecated, since all are read as YAML. */
const KEPT_PROFILE_FILE_EXTS: ReadonlySet<string> = new Set(["yaml", "yml", "json"]);

/** A profile path for a one-line warning, with control characters escaped as `\uXXXX`. */
const displayPath = (file: string): string =>
  Array.from(file, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f)
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : char;
  }).join("");

/** The deprecation warning for a profile file extension v4 rejects, if any. */
function extensionWarning(file: string, ext: string): ReadonlyArray<string> {
  if (KEPT_PROFILE_FILE_EXTS.has(ext)) return [];
  return [
    `Profile file ${displayPath(file)}: the .${ext} extension will not be accepted in v4. Rename the file to ` +
      "end in .yaml, .yml, or .json.",
  ];
}

/** The deprecation warning for the ignored keys a profile file sets, if any. */
function ignoredKeysWarning(file: string, keys: ReadonlyArray<string>): ReadonlyArray<string> {
  if (keys.length === 0) return [];
  const one = keys.length === 1;
  return [
    `Profile file ${displayPath(file)}: ${keys.join(", ")} ${one ? "is" : "are"} ignored and will be ` +
      `removed in v4. Delete ${one ? "it" : "them"} from the file.`,
  ];
}

/** Every recognized profile config key. */
const PROFILE_STRUCT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "api_url",
  "dashboard_url",
  "docs_url",
  "project_host",
  "pooler_host",
  "client_id",
  "studio_image",
  "regions",
]);

type FormatTag = "http_url" | "hostname_rfc1123";

interface ProfileStringField {
  readonly key: string;
  readonly required: boolean;
  readonly format?: FormatTag;
}

/**
 * Profile string fields in validation order, which determines the order of error lines.
 * `regions` (a slice) is exempt from weak string decoding and never validated.
 */
const PROFILE_STRING_FIELDS: ReadonlyArray<ProfileStringField> = [
  { key: "name", required: true },
  { key: "api_url", required: true, format: "http_url" },
  { key: "dashboard_url", required: true, format: "http_url" },
  { key: "docs_url", required: false },
  {
    key: "project_host",
    required: true,
    format: "hostname_rfc1123",
  },
  {
    key: "pooler_host",
    required: false,
    format: "hostname_rfc1123",
  },
  { key: "client_id", required: false },
  { key: "studio_image", required: false },
];

const FORMAT_TAG_DESCRIPTIONS: Record<FormatTag, string> = {
  http_url: "must be an http(s) URL",
  hostname_rfc1123: "must be a valid hostname",
};

/** RFC 1123 hostname pattern. */
const HOSTNAME_RFC1123 = /^([a-zA-Z0-9][a-zA-Z0-9-]{0,62})(\.[a-zA-Z0-9][a-zA-Z0-9-]{0,62})*?$/;

const FORMAT_TAG_CHECKS: Record<FormatTag, (value: string) => boolean> = {
  http_url: (value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    return (url.protocol === "http:" || url.protocol === "https:") && url.host.length > 0;
  },
  hostname_rfc1123: (value) => HOSTNAME_RFC1123.test(value),
};

/**
 * Weak string coercion: strings pass through, booleans become `"1"`/`"0"`, numbers are
 * stringified, and `null`/`undefined` decode to `""`. Arrays/objects are unsupported
 * (`undefined`, a decode error).
 */
function weakString(value: unknown): string | undefined {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return undefined;
}

function valueTypeName(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (typeof value === "object" && value !== null) return "object";
  return typeof value;
}

function parseDetail(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
