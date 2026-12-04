import type { FullCliConfigIo } from "./lib/promise-facade.ts";

// Resolved by bundlers targeting `browser` for the `@supabase/config/io` subpath; there is no
// browser-safe file-IO implementation, so browser consumers must use the pure `@supabase/config`
// entrypoint instead.
//
// Exports the same names as `bun.ts`/`node.ts` so bundlers resolve named imports, and each
// export only rejects once invoked — so a bundle that imports this module without calling into it
// doesn't crash at module evaluation.
function unavailableInBrowser(): Promise<never> {
  return Promise.reject(
    new Error(
      '@supabase/config/io is not available in browser bundles; import the pure surface from "@supabase/config" instead.',
    ),
  );
}

// Typed against `FullCliConfigIo` so this can't structurally diverge from the real facades' shape.
const cliConfigIo: FullCliConfigIo = {
  loadCliConfig: unavailableInBrowser,
  findCliProjectRoot: unavailableInBrowser,
  findCliProjectPaths: unavailableInBrowser,
  loadCliConfigFile: unavailableInBrowser,
  loadCliProjectEnvironment: unavailableInBrowser,
  saveCliConfig: unavailableInBrowser,
  inferFunctionsManifest: unavailableInBrowser,
  configJsonPath: unavailableInBrowser,
  configTomlPath: unavailableInBrowser,
  loadDotEnvFile: unavailableInBrowser,
};

export const loadCliConfig = cliConfigIo.loadCliConfig;
export const findCliProjectRoot = cliConfigIo.findCliProjectRoot;
export const findCliProjectPaths = cliConfigIo.findCliProjectPaths;
export const loadCliConfigFile = cliConfigIo.loadCliConfigFile;
export const loadCliProjectEnvironment = cliConfigIo.loadCliProjectEnvironment;
export const saveCliConfig = cliConfigIo.saveCliConfig;
export const inferFunctionsManifest = cliConfigIo.inferFunctionsManifest;
export const configJsonPath = cliConfigIo.configJsonPath;
export const configTomlPath = cliConfigIo.configTomlPath;
export const loadDotEnvFile = cliConfigIo.loadDotEnvFile;
export type { CliConfigIo } from "./lib/promise-facade.ts";
// Re-exports every pure symbol from `.` so `./io` consumers don't need a second import; this
// stays platform-free since `index.ts`'s own graph is pure.
export * from "../core/index.ts";
