import type { CliConfigStore as CliConfigStoreService } from "../io/lib/cli-config.service.ts";
import * as programs from "../io/lib/effect-io-programs.ts";

export * from "./lib/effect-core.ts";

/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const configJsonPath: typeof programs.configJsonPath = programs.configJsonPath;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const configTomlPath: typeof programs.configTomlPath = programs.configTomlPath;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const saveCliConfig: typeof programs.saveCliConfig = programs.saveCliConfig;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const loadCliConfig: typeof programs.loadCliConfig = programs.loadCliConfig;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const loadCliConfigFile: typeof programs.loadCliConfigFile = programs.loadCliConfigFile;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const inferFunctionsManifest: typeof programs.inferFunctionsManifest =
  programs.inferFunctionsManifest;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const loadDotEnvFile: typeof programs.loadDotEnvFile = programs.loadDotEnvFile;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const loadCliProjectEnvironment: typeof programs.loadCliProjectEnvironment =
  programs.loadCliProjectEnvironment;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const findCliProjectPaths: typeof programs.findCliProjectPaths =
  programs.findCliProjectPaths;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const findCliProjectRoot: typeof programs.findCliProjectRoot = programs.findCliProjectRoot;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const cliConfigStoreLayer: typeof programs.cliConfigStoreLayer =
  programs.cliConfigStoreLayer;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export const CliConfigStore: typeof programs.CliConfigStore = programs.CliConfigStore;
/** @deprecated Import from `@supabase/config/effect/io` instead. */
export type CliConfigStore = CliConfigStoreService;
