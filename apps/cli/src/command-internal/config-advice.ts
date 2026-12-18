import type { ConfigFormat } from "@supabase/config/effect";
import { cliConfigFormatForPath } from "@supabase/config/internal";
import { CliConfigKeys } from "../config/cli-config-keys.ts";
import { escapeControlCharacters } from "../shared/output/escape-control-characters.ts";
import type { ExperimentalFeature } from "../shared/config/experimental-feature.ts";

/** The project config file a message points at: its format and path (absolute once a file is resolved, with control characters escaped for the terminal). */
export interface ConfigFileRef {
  readonly format: ConfigFormat;
  readonly path: string;
}

/** Where `supabase init` writes the config, so the file a project without one will get; the only relative path, since no file is resolved yet. */
export const DEFAULT_CONFIG_FILE: ConfigFileRef = {
  format: "json",
  path: "supabase/config.jsonc",
};

/** The config file at an absolute `configPath`, named by that path; `undefined` reads as no file. */
export const configFileRefFromPath = (configPath: string | undefined): ConfigFileRef =>
  configPath === undefined
    ? DEFAULT_CONFIG_FILE
    : { format: cliConfigFormatForPath(configPath), path: escapeControlCharacters(configPath) };

export const configFileRefOf = (resolvedConfig: {
  readonly hasConfigFile: boolean;
  readonly loaded: { readonly path: string };
}): ConfigFileRef =>
  configFileRefFromPath(resolvedConfig.hasConfigFile ? resolvedConfig.loaded.path : undefined);

/** A setting as advice reads it: `[section] key = value` in TOML, `` `section.key` to `value` `` in JSON. */
export const configSetting = (
  format: ConfigFormat,
  section: string,
  key: string,
  value: string,
): string =>
  format === "json" ? `\`${section}.${key}\` to \`${value}\`` : `[${section}] ${key} = ${value}`;

/** A setting's key as advice names it: `[section].key` in TOML, `section.key` in JSON. */
export const configKey = (format: ConfigFormat, section: string, key: string): string =>
  format === "json" ? `${section}.${key}` : `[${section}].${key}`;

/** The config file name without its directory, as "not declared" notes name it. */
export const configFileName = (configPath: string): string =>
  configPath.split(/[\\/]/).pop() ?? configPath;

/**
 * How to turn an experimental feature on: the setting to edit in the project's config file, or the
 * shell variable. No `configFile` means no project yet, so it also says to run `supabase init`;
 * `shellOverrides` (`NAME=value`) are the variables that hold the feature off.
 */
export const experimentalOptInAdvice = (
  feature: ExperimentalFeature,
  configFile: ConfigFileRef | undefined,
  shellOverrides: ReadonlyArray<string> = [],
): string => {
  const [env] = CliConfigKeys.experimental[feature].enabled.env;
  if (shellOverrides.length > 0) {
    const many = shellOverrides.length > 1;
    return `${shellOverrides.join(" and ")} in your shell turn${many ? "" : "s"} it off; set ${env}=1 instead.`;
  }
  const file = configFile ?? DEFAULT_CONFIG_FILE;
  const setting = configSetting(file.format, `experimental.${feature}`, "enabled", "true");
  const edit = configFile === undefined ? "Run `supabase init` and set" : "Set";
  return `${edit} ${setting} in ${file.path}, or set ${env}=1.`;
};
