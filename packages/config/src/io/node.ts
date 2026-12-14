import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Layer } from "effect";
import { makeCliConfigIo, type FullCliConfigIo } from "./lib/promise-facade.ts";

const cliConfigIo: FullCliConfigIo = makeCliConfigIo(
  Layer.mergeAll(NodeFileSystem.layer, NodePath.layer),
);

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
// Re-exports every pure symbol from `.` (types, schema, errors, etc.) so
// `./io` consumers can name `LoadedCliConfig`/`CliProjectPaths`/etc. without
// a second import from `@supabase/config` — `index.ts`'s own graph is pure,
// so this doesn't drag anything platform-specific into it, and none of its names collide with
// the facade functions above.
export * from "../core/index.ts";
