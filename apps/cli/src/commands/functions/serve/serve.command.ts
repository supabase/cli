import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import { httpClientLayer } from "../../../auth/http-debug.layer.ts";
import { Argument, Command, Flag } from "effect/cli";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { FUNCTIONS_SERVE_INSPECT_MODES } from "../../../shared/functions/serve.ts";
import { fileWatcherLayer } from "../../../shared/runtime/file-watcher.service.ts";
import { commandSettingsLayer } from "../../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../../command-internal/debug-logger.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import { functionsServe } from "./serve.handler.ts";
import { stackApiLayer } from "../../../command-internal/stack-api.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import {
  STACK_SELECTOR_FLAGS,
  STACK_SELECTOR_FLAG_NAMES,
} from "../../../command-internal/stack-target.ts";
import { withFlagSearchHints, withSearchHints } from "../../../command-internal/search-hints.ts";

const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));
const functionsServeRuntimeLayer = Layer.mergeAll(
  fileWatcherLayer,
  httpClientLayer.pipe(Layer.provide(debugLoggerLayer)),
  cliSettings,
  debugLoggerLayer,
  telemetryStateLayer,
  commandRuntimeLayer(["functions", "serve"]),
  stackApiLayer,
);

const config = {
  noVerifyJwt: Flag.Boolean("no-verify-jwt").pipe(
    Flag.withDescription("Disable JWT verification for the Function."),
    Flag.optional,
  ),
  envFile: Flag.String("env-file").pipe(
    Flag.withDescription(
      "Path to an env file. Overrides supabase/functions/.env and per-Function .env files.",
    ),
    Flag.optional,
  ),
  importMap: Flag.String("import-map").pipe(
    Flag.withDescription("Path to import map file."),
    Flag.optional,
  ),
  noWatch: Flag.Boolean("no-watch").pipe(
    Flag.withDescription("Do not check Function files for changes while serving."),
    Flag.withDefault(false),
  ),
  inspect: Flag.Boolean("inspect").pipe(
    withFlagSearchHints({
      intents: [
        "debug a function with a breakpoint on the first line (not on the stack backend)",
        "attach Chrome DevTools or VS Code to a function (not on the stack backend)",
      ],
      keywords: ["debugger", "breakpoint", "devtools"],
    }),
    Flag.withDescription("Alias of --inspect-mode brk."),
    Flag.withDefault(false),
  ),
  inspectMode: Flag.Literals("inspect-mode", FUNCTIONS_SERVE_INSPECT_MODES).pipe(
    Flag.withDescription("Activate inspector capability for debugging."),
    Flag.optional,
  ),
  inspectMain: Flag.Boolean("inspect-main").pipe(
    Flag.withDescription("Allow inspecting the main worker."),
    Flag.withDefault(false),
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Serve all Functions."),
    Flag.withDefault(true),
    Flag.withHidden,
  ),
} as const;

const commandConfig = {
  ...config,
  functionNames: Argument.String("Function name").pipe(
    Argument.withDescription("Legacy Function names. All Functions are served."),
    Argument.variadic(),
  ),
} as const;

export const functionsServeCommand = Command.make("serve", commandConfig).pipe(
  withSearchHints({
    intents: [
      "serve my edge functions on my machine while developing",
      "test a function locally with variables from an env file",
      "debug a function with breakpoints in DevTools (not on the stack backend)",
    ],
    keywords: ["edge runtime", "deno", "inspector"],
  }),
  withSidebar({ title: "Serve functions locally" }),
  Command.withDescription("Serve all Functions locally."),
  Command.withShortDescription("Serve all Functions locally"),
  Command.withHandler((flags) =>
    functionsServe(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  Command.provide(functionsServeRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(commandConfig),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions({
    operations: [],
    noApiEffectFlags: [
      "no-verify-jwt",
      "env-file",
      "import-map",
      "no-watch",
      "inspect",
      "inspect-mode",
      "inspect-main",
      "all",
      ...STACK_SELECTOR_FLAG_NAMES,
    ],
  }),
);
