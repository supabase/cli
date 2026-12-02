// TODO(CLI-3314): delete with the deprecated IO exports of `./effect`.
export const deprecatedEffectIoNames: ReadonlySet<string> = new Set([
  "CliConfigStore",
  "cliConfigStoreLayer",
  "configJsonPath",
  "configTomlPath",
  "findCliProjectPaths",
  "findCliProjectRoot",
  "inferFunctionsManifest",
  "loadCliConfig",
  "loadCliConfigFile",
  "loadCliProjectEnvironment",
  "loadDotEnvFile",
  "saveCliConfig",
]);
