import { CliConfigSchema } from "@supabase/config";
import { PROVIDER_SIGNUP_ALIASES } from "@supabase/config/internal";
import {
  DEFAULT_LOCAL_DATABASE_PASSWORD,
  DEFAULT_POSTGRES_ROOT_KEY,
} from "@supabase/stack/defaults";
import { Option, Schema } from "effect";

import { sanitizeProjectId } from "../shared/config/project-id.ts";
import { resolveSeedSqlPath } from "../shared/config/seed-path.ts";
import type { CliConfigFlagDeclaration } from "./cli-config-flags.ts";
import {
  commaListCodec,
  globListCodec,
  boolCodec,
  heapMbCodec,
  literalCodec,
  positiveIntCodec,
  stringCodec,
  type CliConfigCodec,
  type CliConfigKeyContext,
} from "./cli-config-key.ts";

/** A hand-written registry entry for a key the schema walk cannot produce. */
export interface CliConfigKeyDef {
  readonly path: string;
  /** The document path as segments when a segment may itself contain `.`; defaults to `path` split on `.`. */
  readonly segments?: ReadonlyArray<string>;
  readonly codec: CliConfigCodec<unknown>;
  /** Consumers read `Option<X>`; absent keys default to `None`. */
  readonly optional?: true;
  readonly default?: unknown;
  readonly defaultFrom?: (ctx: CliConfigKeyContext) => unknown;
  /** `[0]` canonical; omitted derives `SUPABASE_` + UPPER_SNAKE(path). */
  readonly env?: ReadonlyArray<string>;
  /** Never overridable from the environment. */
  readonly noEnv?: true;
  readonly secret?: true;
  /** Not a config document path: the document is never consulted. */
  readonly document?: false;
  readonly envScope?: "linkedTarget";
  /** `materialize` writes the default into the decoded config when no tier supplies a value. */
  readonly materializeDefault?: true;
}

const decodeStorageFileSizeLimit = Schema.decodeUnknownOption(
  CliConfigSchema.fields.storage.to.fields.file_size_limit.to,
);

/** Schema leaves whose codec differs from the one derived from their decoded type. */
export const CLI_CONFIG_CODEC_OVERRIDES: Readonly<Record<string, CliConfigCodec<unknown>>> = {
  "db.seed.sql_paths": globListCodec,
  "db.migrations.schema_paths": globListCodec,
  "edge_runtime.policy": literalCodec(["per_worker", "oneshot"]),
  "api.db_pool": positiveIntCodec,
  "experimental.stack.pgmeta.heap_mb": heapMbCodec,
  "experimental.stack.storage.heap_mb": heapMbCodec,
  "experimental.stack.studio.heap_mb": heapMbCodec,
  "storage.file_size_limit": {
    ...stringCodec,
    fromConfig: (value) => Option.getOrUndefined(decodeStorageFileSizeLimit(value)),
    expected: "a string or a finite number of bytes",
  },
  "auth.password_requirements": literalCodec([
    "",
    "letters_digits",
    "lower_upper_letters_digits",
    "lower_upper_letters_digits_symbols",
  ]),
};

/**
 * Schema leaves the registry cannot encode as a key, with the reason. Registry construction throws
 * for any other leaf without a codec.
 */
export const CLI_CONFIG_SCHEMA_EXCLUDED: Readonly<Record<string, string>> = {
  "experimental.inspect.rules": "a list of tables, not strings; read from the document",
  "experimental.orioledb_version":
    "removed; only an empty value is accepted and the loader drops it",
};

/**
 * Schema leaves whose env names derive from other paths, `[0]` canonical; an empty list means no
 * env override. The preferred provider switch claims the name so it beats the legacy one.
 */
export const CLI_CONFIG_ENV_NAME_PATHS: Readonly<Record<string, ReadonlyArray<string>>> = {
  ...Object.fromEntries(
    PROVIDER_SIGNUP_ALIASES.flatMap(
      ({ path, preferred, legacy }): ReadonlyArray<readonly [string, ReadonlyArray<string>]> => {
        const preferredPath = [...path, preferred].join(".");
        const legacyPath = [...path, legacy].join(".");
        return [
          [legacyPath, [preferredPath, legacyPath]],
          [preferredPath, []],
        ];
      },
    ),
  ),
  // The bare `SUPABASE_EXPERIMENTAL_<FEATURE>` names predate the `[experimental.<feature>]` tables.
  "experimental.stack.enabled": ["experimental.stack.enabled", "experimental.stack"],
  "experimental.compute.enabled": ["experimental.compute.enabled", "experimental.compute"],
};

/** Schema tables (dotted paths) whose keys take no `SUPABASE_*` override, with the reason. */
export const CLI_CONFIG_NO_ENV_TABLES: Readonly<Record<string, string>> = {
  "local.services":
    "local stack service versions and container limits are set in the config file (versions also in supabase/supabase.lock) only",
};

/** Removed `SUPABASE_*` config overrides with the key and variable that replace them; a non-empty value fails config resolution. */
export const CLI_CONFIG_REMOVED_ENV_NAMES: Readonly<
  Record<string, { readonly path: string; readonly replacement: string }>
> = {
  SUPABASE_EXPERIMENTAL_ORIOLEDB_VERSION: {
    path: "db.orioledb_version",
    replacement: "SUPABASE_DB_ORIOLEDB_VERSION",
  },
};

const emptyString = () => "";

/**
 * Optional schema leaves that consumers read as a plain value with a default: the project id
 * derives from the workdir, and each auth hook's `uri` and `secrets` read as `""`.
 */
export const CLI_CONFIG_CONTEXT_DEFAULTS = {
  project_id: (ctx) => ctx.path.basename(ctx.workdir),
  "auth.hook.mfa_verification_attempt.uri": emptyString,
  "auth.hook.mfa_verification_attempt.secrets": emptyString,
  "auth.hook.password_verification_attempt.uri": emptyString,
  "auth.hook.password_verification_attempt.secrets": emptyString,
  "auth.hook.custom_access_token.uri": emptyString,
  "auth.hook.custom_access_token.secrets": emptyString,
  "auth.hook.send_sms.uri": emptyString,
  "auth.hook.send_sms.secrets": emptyString,
  "auth.hook.send_email.uri": emptyString,
  "auth.hook.send_email.secrets": emptyString,
  "auth.hook.before_user_created.uri": emptyString,
  "auth.hook.before_user_created.secrets": emptyString,
} as const satisfies Readonly<Record<string, (ctx: CliConfigKeyContext) => unknown>>;

/** Canonical flag names (and short aliases) that override a key; `key.flag` accepts only these. */
export const CLI_CONFIG_FLAGS = {
  "linkedDb.password": { names: ["password"], aliases: ["p"] },
  "db.seed.enabled": { names: ["include-seed", "no-seed"] },
  "db.seed.sql_paths": { names: ["sql-paths"] },
  "experimental.pgdelta.enabled": { names: ["use-pg-delta"] },
} as const satisfies Readonly<Record<string, CliConfigFlagDeclaration>>;

const prefixed = (ctx: CliConfigKeyContext, pattern: unknown): unknown =>
  typeof pattern === "string" ? resolveSeedSqlPath(ctx.path, pattern) : pattern;

/** Schema leaves whose resolved value is the raw one made relative to `supabase/`. */
export const CLI_CONFIG_NORMALIZERS: Readonly<
  Record<string, (value: unknown, ctx: CliConfigKeyContext) => unknown>
> = {
  project_id: (value) => (typeof value === "string" ? sanitizeProjectId(value) : value),
  "db.seed.sql_paths": (value, ctx) =>
    Array.isArray(value) ? value.map((item) => prefixed(ctx, item)) : value,
  "db.migrations.schema_paths": (value, ctx) =>
    Array.isArray(value) ? value.map((item) => prefixed(ctx, item)) : value,
  "experimental.pgdelta.declarative_schema_path": (value, ctx) => prefixed(ctx, value),
};

const STATIC_SECTION_GATES: ReadonlyArray<ReadonlyArray<string>> = [
  ["experimental", "webhooks"],
  ["storage", "image_transformation"],
  ["db", "ssl_enforcement"],
  ["auth", "captcha"],
  ["auth", "email", "smtp"],
  ["auth", "passkey"],
  ["auth", "webauthn"],
];

const SMS_PROVIDER_SECTIONS: ReadonlySet<string> = new Set([
  "twilio_verify",
  "messagebird",
  "textlocal",
  "vonage",
]);

/** Optional schema sections whose env overrides apply while the section is absent, with the reason. */
export const CLI_CONFIG_SECTION_ENV_EXEMPT: Readonly<Record<string, string>> = {
  "auth.sessions":
    "a plain struct in the document model: its keys exist whether or not it is written",
  "db.settings":
    "a plain struct in the document model: its keys exist whether or not it is written",
  "db.migrations.checks":
    'every rule defaults to "warn" without the section, so an env severity must apply while it is absent',
  "db.migrations.checks.exclude":
    "an absent section means no exclusions, so an env exclusion list must apply while it is absent",
  "experimental.pgdelta":
    "enabled defaults to true without the section, so the env rollback must apply while it is absent",
  "experimental.stack":
    "the feature is switched on by env alone, so the env override must apply while the section is absent",
  "experimental.stack.pgmeta":
    "the heap override applies from env alone, so it must apply while the section is absent",
  "experimental.stack.storage":
    "the heap override applies from env alone, so it must apply while the section is absent",
  "experimental.stack.studio":
    "the heap override applies from env alone, so it must apply while the section is absent",
  "experimental.compute":
    "the feature is switched on by env alone, so the env override must apply while the section is absent",
  "experimental.warehouse":
    "enabled is optional, so the env override must apply while the section is absent",
  "experimental.environments":
    "the feature is switched on by env alone, so the env override must apply while the section is absent",
  "experimental.traces":
    "the feature is switched on by env alone, so the env override must apply while the section is absent",
  local: "the listen address applies from env alone, so it must apply while the section is absent",
};

/** The optional section a key's env override requires, when its path sits under one. */
export const envRequiresSectionFor = (
  segments: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  for (const gate of STATIC_SECTION_GATES) {
    if (segments.length > gate.length && gate.every((part, index) => segments[index] === part)) {
      return gate;
    }
  }
  const [root, group, name] = segments;
  if (name === undefined || segments.length < 4) return undefined;
  if (root === "auth" && group === "third_party" && name === "custom") {
    return segments.length > 4 ? segments.slice(0, 4) : undefined;
  }
  const dynamic =
    (root === "auth" && group === "hook") ||
    (root === "auth" && group === "sms" && SMS_PROVIDER_SECTIONS.has(name)) ||
    (root === "auth" && group === "external" && name !== "apple");
  return dynamic ? [root, group, name] : undefined;
};

/** Keys read from the raw document that the schema does not model. */
export const CLI_CONFIG_DOCUMENT_KEYS: ReadonlyArray<CliConfigKeyDef> = [
  {
    path: "db.password",
    codec: stringCodec,
    default: DEFAULT_LOCAL_DATABASE_PASSWORD,
    noEnv: true,
  },
  {
    path: "db.root_key",
    codec: stringCodec,
    default: DEFAULT_POSTGRES_ROOT_KEY,
    secret: true,
  },
  { path: "auth.external_url", codec: stringCodec, optional: true },
  { path: "auth.passkey.enabled", codec: boolCodec, default: false },
  { path: "auth.webauthn.rp_id", codec: stringCodec, default: "" },
  { path: "auth.webauthn.rp_display_name", codec: stringCodec, default: "" },
  { path: "auth.webauthn.rp_origins", codec: commaListCodec, default: [] },
];

/** Keys with no document path: the linked project's database password. */
export const CLI_CONFIG_LINKED_KEYS: ReadonlyArray<CliConfigKeyDef> = [
  {
    path: "linkedDb.password",
    codec: stringCodec,
    optional: true,
    env: ["SUPABASE_DB_PASSWORD"],
    document: false,
    envScope: "linkedTarget",
  },
];

interface CliConfigFamilyField {
  readonly name: string;
  readonly codec: CliConfigCodec<unknown>;
  readonly optional?: true;
  readonly default?: unknown;
  readonly secret?: true;
}

export type CliConfigFamilyId =
  | "authExternal"
  | "authEmailTemplate"
  | "authEmailNotification"
  | "authHook"
  | "authThirdPartyCustom";

export interface CliConfigFamilyDef {
  readonly id: CliConfigFamilyId;
  /** Dotted path of the table whose entries are named by the family. */
  readonly prefix: string;
  readonly fields: ReadonlyArray<CliConfigFamilyField>;
}

/** Tables keyed by an arbitrary name; env names are `SUPABASE_` + the path with the name upper-cased. */
export const CLI_CONFIG_FAMILIES: ReadonlyArray<CliConfigFamilyDef> = [
  {
    id: "authExternal",
    prefix: "auth.external",
    fields: [
      { name: "enabled", codec: boolCodec, default: false },
      { name: "client_id", codec: stringCodec, default: "" },
      { name: "secret", codec: stringCodec, optional: true, secret: true },
      { name: "url", codec: stringCodec, default: "" },
      { name: "redirect_uri", codec: stringCodec, default: "" },
      { name: "skip_nonce_check", codec: boolCodec, default: false },
      { name: "email_optional", codec: boolCodec, default: false },
    ],
  },
  {
    id: "authEmailTemplate",
    prefix: "auth.email.template",
    fields: [
      { name: "subject", codec: stringCodec, optional: true },
      { name: "content_path", codec: stringCodec, default: "" },
      { name: "content", codec: stringCodec, optional: true },
    ],
  },
  {
    id: "authEmailNotification",
    prefix: "auth.email.notification",
    fields: [
      { name: "enabled", codec: boolCodec, default: false },
      { name: "subject", codec: stringCodec, optional: true },
      { name: "content_path", codec: stringCodec, default: "" },
      { name: "content", codec: stringCodec, optional: true },
    ],
  },
  {
    id: "authHook",
    prefix: "auth.hook",
    fields: [
      { name: "enabled", codec: boolCodec, default: false },
      { name: "uri", codec: stringCodec, default: "" },
      { name: "secrets", codec: stringCodec, default: "", secret: true },
    ],
  },
  {
    id: "authThirdPartyCustom",
    prefix: "auth.third_party.custom",
    fields: [
      { name: "enabled", codec: boolCodec, default: false },
      { name: "issuer_url", codec: stringCodec, optional: true },
    ],
  },
];

/**
 * `SUPABASE_*` variables the CLI reads that are not config overrides, with their owner. A derived
 * config env name must never equal one of these.
 */
export const CLI_NON_CONFIG_ENV_NAMES: Readonly<Record<string, string>> = {
  SUPABASE_ACCESS_TOKEN: "platform auth",
  SUPABASE_ACTIVE_HELP: "shell completion",
  SUPABASE_ANON_KEY: "functions runtime env",
  SUPABASE_API_MAX_RETRIES: "platform api retries",
  SUPABASE_API_URL: "platform profile",
  SUPABASE_BASELINE: "pgdata snapshot marker file name",
  SUPABASE_CA_SKIP_VERIFY: "telemetry signal",
  SUPABASE_CLI_BINARY_OVERRIDE: "launcher",
  SUPABASE_CLI_VERSION: "build-time define",
  SUPABASE_CLI_POSTHOG_HOST: "telemetry",
  SUPABASE_CLI_POSTHOG_KEY: "telemetry",
  SUPABASE_COMPLETION_DESCRIPTIONS: "shell completion",
  SUPABASE_DASHBOARD_URL: "platform profile",
  SUPABASE_DB_URL: "functions runtime env",
  SUPABASE_DEBUG: "global flag",
  SUPABASE_ENV: "dotenv file selector",
  SUPABASE_EVAL: "telemetry",
  SUPABASE_EXPERIMENTAL: "global flag",
  SUPABASE_EXPERIMENTAL_MIGRATION_CHECKS: "init migration checks opt-in",
  SUPABASE_EXPERIMENTAL_RELAY_LOGIN: "relay login switch",
  SUPABASE_FOO_BAR: "documentation example",
  SUPABASE_FUNCTIONS_DIR: "functions deploy constant",
  SUPABASE_FUNCTIONS_SERVE_MAIN_TEMPLATE: "functions serve",
  SUPABASE_FUNCTION_SLUG: "functions runtime env",
  SUPABASE_HOME: "global state directory",
  SUPABASE_INSTALL_METHOD: "upgrade notice",
  SUPABASE_INTERNAL_DEBUG: "internal",
  SUPABASE_INTERNAL_FUNCTIONS_CONFIG: "internal",
  SUPABASE_INTERNAL_HOST_PORT: "internal",
  SUPABASE_INTERNAL_IMAGE_REGISTRY: "internal",
  SUPABASE_INTERNAL_JWT_SECRET: "internal",
  SUPABASE_INTERNAL_PUBLISHABLE_KEY: "internal",
  SUPABASE_INTERNAL_SECRET_KEY: "internal",
  SUPABASE_INTERNAL_WALLCLOCK_LIMIT_SEC: "internal",
  SUPABASE_JWKS: "functions runtime env",
  SUPABASE_JWT_SECRET: "functions runtime env",
  SUPABASE_NETWORK_ID: "global flag",
  SUPABASE_NO_KEYRING: "credential storage",
  SUPABASE_NO_UPDATE_NOTIFIER: "upgrade notice",
  SUPABASE_OTLP_ENDPOINT: "telemetry",
  SUPABASE_OTLP_HEADERS: "telemetry",
  SUPABASE_POSTGRES_URL: "functions runtime env",
  SUPABASE_PROFILE: "platform profile",
  SUPABASE_PROJECT_HOST: "platform profile",
  SUPABASE_PUBLIC_URL: "functions runtime env",
  SUPABASE_PUBLISHABLE_KEY: "functions runtime env",
  SUPABASE_PUBLISHABLE_KEYS: "functions runtime env",
  SUPABASE_SCANNER_BUFFER_SIZE: "seed scanner",
  SUPABASE_SECRET_KEY: "functions runtime env",
  SUPABASE_SECRET_KEYS: "functions runtime env",
  SUPABASE_SERVICES_HOSTNAME: "functions runtime env",
  SUPABASE_SERVICE_KEY: "functions runtime env",
  SUPABASE_SERVICE_ROLE_KEY: "functions runtime env",
  SUPABASE_SHADOW_CACHE: "shadow database cache",
  SUPABASE_SHADOW_DEBUG: "shadow database",
  SUPABASE_SSL_DEBUG: "telemetry signal",
  SUPABASE_STACK: "global flag",
  SUPABASE_TELEMETRY_DEBUG: "telemetry",
  SUPABASE_TELEMETRY_DISABLED: "telemetry",
  SUPABASE_TELEMETRY_POSTHOG_HOST: "telemetry",
  SUPABASE_TELEMETRY_POSTHOG_KEY: "telemetry",
  SUPABASE_TRACE_FILE: "telemetry",
  SUPABASE_URL: "functions runtime env",
  SUPABASE_USE_SLIM_IMAGES: "image selection",
  SUPABASE_WORKDIR: "global flag",
  SUPABASE_YES: "global flag",
};
