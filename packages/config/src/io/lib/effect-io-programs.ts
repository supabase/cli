import type { LoadCliConfigOptions } from "../../core/lib/cli-config/config-document.ts";
import * as io from "./io.ts";

export { configJsonPath, configTomlPath, saveCliConfig } from "./io.ts";
export { inferFunctionsManifest } from "./functions-manifest.ts";
export { loadDotEnvFile, loadCliProjectEnvironment } from "./project.ts";
export { findCliProjectPaths, findCliProjectRoot } from "./paths.ts";
export { cliConfigStoreLayer } from "./cli-config.layer.ts";
export { CliConfigStore } from "./cli-config.service.ts";

/** Loads a CLI config document; the internal `cliCompat` option is exposed only via `@supabase/config/internal`. */
export const loadCliConfig: (
  cwd: string,
  options?: LoadCliConfigOptions,
) => ReturnType<typeof io.loadCliConfig> = io.loadCliConfig;

/** Loads a CLI config document from an explicit file path; see {@link loadCliConfig}. */
export const loadCliConfigFile: (
  filePath: string,
  options?: LoadCliConfigOptions,
) => ReturnType<typeof io.loadCliConfigFile> = io.loadCliConfigFile;
