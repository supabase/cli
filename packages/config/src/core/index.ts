/**
 * Pure, browser/edge-safe entrypoint. Must never export an Effect-returning
 * function, nor pull `@effect/platform-*` or `node:`/`bun:` modules into its
 * transitive graph. Effect-core `FileSystem`/`Path` TAG references reachable
 * from this graph are fine — they're inert without a platform layer provided.
 * File IO and Effect-native services live at `@supabase/config/io` and
 * `@supabase/config/effect/io`.
 */
export {
  CliConfigSchema,
  toCliConfigJsonSchema,
  type CliConfig,
  type CliConfigJson,
} from "./lib/cli-config/base.ts";
export {
  CliConfigFileConflictError,
  CliConfigSchemaVersionError,
  CliConfigParseError,
  CliConfigRemovedKeyError,
  CliProjectEnvParseError,
  DuplicateRemoteProjectIdError,
  InvalidRemoteProjectIdError,
  ProjectConfigParseError,
} from "./lib/errors.ts";
export type { ConfigFormat } from "../shared/config-format.ts";
export {
  type LoadedCliConfig,
  type LoadCliConfigOptions,
  type CliConfigValueOrigin,
  type CliConfigValueSource,
  type SaveCliConfigOptions,
  encodeCliConfigToJson,
  encodeCliConfigToToml,
  cliConfigValueSourceAt,
} from "./lib/cli-config/config-document.ts";
export {
  edgeFunctionDenoConfigFileName,
  edgeFunctionEntrypointFileName,
  edgeFunctionsDirectoryName,
  type FunctionsManifest,
  type ResolvedFunctionConfig,
} from "./lib/functions-manifest-model.ts";
export type {
  LoadCliProjectEnvironmentOptions,
  CliProjectEnvironment,
} from "./lib/project-environment.ts";
export {
  type ResolvedCliConfigValue,
  resolveCliConfigValue,
  resolveCliConfigSubtree,
} from "./lib/resolve/resolve.ts";
export type { CliProjectPaths, FindCliProjectPathsOptions } from "./lib/project-environment.ts";
export { CLI_CONFIG_SCHEMA_URL, PROJECT_CONFIG_SCHEMA_URL } from "../shared/schema-metadata.ts";
export {
  type EffectiveConfig,
  type SparseCliConfig,
  getDefaultCliConfig,
  omitDefaultValues,
  subtractCliConfig,
} from "./lib/cli-config/sparse.ts";
export {
  type CliConfigWithRawPresence,
  type ConfigAbsencePolicy,
  type ProjectConfig,
  type ReadonlyJsonValue,
  type ToProjectConfigSource,
  attachApiResponse,
  comparableProjectConfigPaths,
  fromApiProjectConfig,
  fromConfigDocument,
  isComparableProjectConfigPath,
  toProjectConfig,
  unmappedApiFields,
} from "./lib/project-config/project-config.ts";
export { validateCliConfig } from "./lib/cli-config/validate.ts";
export {
  ProjectConfigSchema,
  toProjectConfigJsonSchema,
} from "./lib/project-config/project-schema.ts";
export {
  type ConfigChange,
  type ConfigChangeClass,
  type ConfigChangeCounts,
  type ConfigChangeSet,
  type DiffProjectConfigOptions,
  diffProjectConfig,
} from "./lib/project-config/config-diff.ts";
