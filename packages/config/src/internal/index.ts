/**
 * Not covered by semver: exists solely for `apps/cli`'s own use, and can change or vanish in
 * any release without notice. External consumers must use the public entries instead.
 *
 * `loadCliConfig`/`resolveCliConfigValue`/`resolveCliConfigSubtree` below are the same runtime
 * functions `./effect` exports, re-typed here to widen their options parameter to the
 * internal-only `cliCompat` knob.
 */
export { ENV_CAPTURE_REGEX } from "../core/lib/resolve/env.ts";
export { withoutSafeIntegerBounds } from "../core/lib/cli-config/json-schema-document.ts";
export {
  DEFAULT_MIGRATION_CHECK_SEVERITY,
  MIGRATION_CHECK_RULES,
  mapMigrationCheckRules,
  quotePart,
  type MigrationCheckRule,
  type MigrationCheckSeverity,
} from "../core/lib/cli-config/db-migration-checks.ts";
export {
  type AppliedConfigEdit,
  applyConfigEdits,
  type ConfigEdit,
  type ConfigEditOutcome,
  type ConfigEditRefusal,
  type ConfigEditRefusalReason,
  type ConfigEditValue,
  type ConfigRemoval,
  updateJsonDocument,
} from "../shared/config-edit.ts";
export { projectConfigApiBlockKeys } from "../core/lib/project-config/api-attributes.ts";
export { dualScopeProjectConfigPaths } from "../core/lib/project-config/project-config.ts";
export {
  AUTH_HOOK_NAMES,
  unmappedSecretApiPaths,
} from "../core/lib/project-config/registry-auth.ts";
export { projectConfigMappingRows } from "../core/lib/project-config/registry.ts";
export { type ProjectConfigMappingRow } from "../core/lib/project-config/registry-row.ts";
export { type ProjectConfigApiAttributes } from "../core/lib/project-config/api-attributes.ts";
export { type InternalLoadCliConfigOptions } from "../core/lib/cli-config/config-document.ts";
export {
  resolveCliConfigValue,
  resolveCliConfigSubtree,
} from "../core/lib/resolve/resolve-effect.ts";
export {
  decodeMergedCliConfig,
  type DecodeMergedCliConfigOptions,
  loadCliConfig,
  mergeParsedCliConfig,
  type MergedCliConfigDocument,
  parseCliConfigDocumentFile,
  type ParsedCliConfigDocument,
  type ParseMergeCliConfigOptions,
  remoteNameForProjectRef,
  remoteProjectIdEntries,
  createCliConfigDocumentText,
  writeCliConfigDocumentText,
  decodeCliConfigDocumentForValidationEffect,
  type DecodeCliConfigDocumentForValidationEffectOptions,
  parseCliConfigDocument,
  cliConfigFormatForPath,
} from "../io/lib/io.ts";
export { JsoncSyntaxError, parseJsonc } from "../shared/jsonc.ts";
export { PROVIDER_SIGNUP_ALIASES } from "../core/lib/cli-config/provider-signup.ts";
export { CliConfigWriteError } from "../core/lib/errors.ts";
export { findUnknownCliConfigKeys } from "../core/lib/cli-config/unknown-keys.ts";
export {
  scanCliConfigDocument,
  type CliConfigDocumentScan,
  type CliConfigLocation,
} from "../core/lib/cli-config/config-locate.ts";
export { cliConfigSmtpIssues } from "../core/lib/cli-config/auth/email.ts";
export {
  cliConfigExternalProviderIssues,
  EXTERNAL_PROVIDER_IDS,
} from "../core/lib/cli-config/auth/providers.ts";
export {
  cliConfigSmsProviderIssues,
  SMS_PROVIDER_REQUIRED_FIELDS,
} from "../core/lib/cli-config/auth/sms.ts";
export { cliConfigServiceVersionIssues } from "../core/lib/cli-config/local.ts";
export { cliConfigThirdPartyCustomIssues } from "../core/lib/cli-config/auth/third_party.ts";
export { cliConfigMigrationChecksIssues } from "../core/lib/cli-config/db-migration-checks.ts";
export { type CliConfigTableRuleIssue } from "../core/lib/cli-config/table-rule.ts";
export {
  cliConfigStandIn,
  collectCliConfigEnvReferences,
  decodeCliConfigWithoutTableRules,
  resolveCliConfigEnvReferences,
} from "../core/lib/cli-config/without-table-rules.ts";
