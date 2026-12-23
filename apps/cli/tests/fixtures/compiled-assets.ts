import { analyzeForShadow } from "@supabase/pg-delta/sql-order";
import { builtInRoot } from "../../src/cli/root-help.ts";
import { CLI_VERSION } from "../../src/shared/cli/version.ts";
import { Console, Context, Data, Effect, Schema } from "effect";
import { selected } from "./compiled-selected.handler.ts";
import { unselected } from "./compiled-unselected.handler.ts";
import { evaluations } from "./compiled-handler-evaluations.ts";

const embeddedParser = Bun.embeddedFiles.find((file) => file.type === "application/wasm");
if (!embeddedParser) throw new Error("libpg-query.wasm was not embedded in the executable");
const wasmBytes = new Uint8Array(await embeddedParser.slice(0, 4).arrayBuffer());
if (wasmBytes[0] !== 0 || wasmBytes[1] !== 0x61 || wasmBytes[2] !== 0x73 || wasmBytes[3] !== 0x6d)
  throw new Error("the embedded libpg-query asset is not WebAssembly");

const result = await analyzeForShadow([{ name: "0001_select.sql", sql: "select 1;" }]);

class ProbeError extends Data.TaggedError("ProbeError")<{ readonly message: string }> {}
class ProbeService extends Context.Service<ProbeService, { readonly value: string }>()(
  "ProbeService",
) {}
let delegated = 0;
let finalized = false;
const ordinaryGenerator = function* () {
  const first = yield* Effect.succeed(20);
  delegated += 1;
  return yield* Effect.succeed(first + 2);
};
const readService = Effect.fn("compiledAssets.readService")(function* () {
  const service = yield* ProbeService;
  const value = yield* ordinaryGenerator();
  yield* ordinaryGenerator();
  yield* Effect.acquireRelease(Effect.void, () =>
    Effect.sync(() => {
      finalized = true;
    }),
  );
  const diagnosticStack = yield* Effect.sync(() => {
    const diagnostic: Error = new Error("compiled diagnostic position");
    return diagnostic.stack ?? "";
  });
  return { value: `${service.value}:${value}:${delegated}`, diagnosticStack };
});
const resumeAsync = Effect.fnUntraced(function* () {
  yield* Effect.yieldNow;
  return "async";
});
const fail: Effect.Effect<void, ProbeError> = Effect.fail(new ProbeError({ message: "expected" }));
const failure = Effect.gen(function* () {
  yield* fail;
  return "unexpected";
}).pipe(Effect.catchTag("ProbeError", (error) => Effect.succeed(error.message)));

const direct = Effect.gen(function* () {
  const service = yield* ProbeService;
  return yield* new ProbeError({ message: service.value });
}).pipe(Effect.catchTag("ProbeError", (error) => Effect.succeed(error.message)));

const output = await Effect.runPromise(
  Effect.gen(function* () {
    const { value: syncValue, diagnosticStack } = yield* readService();
    const asyncValue = yield* resumeAsync();
    const failureValue = yield* failure;
    const evaluatedBefore = [...evaluations];
    const handler = process.argv[2] === "unselected" ? unselected : selected;
    const selectedValue = yield* handler("result");
    return {
      version: CLI_VERSION,
      helpCommands: builtInRoot(["--help"])?.subcommands.flatMap((group) =>
        group.commands.map((command) => command.name),
      ),
      parserFiles: result.files.length,
      syncValue,
      asyncValue,
      failureValue,
      directFailure: yield* direct,
      diagnosticStack,
      evaluatedBefore,
      evaluatedAfter: [...evaluations],
      selectedValue,
    };
  }).pipe(Effect.provideService(ProbeService, { value: "service" }), Effect.scoped),
);
if (!finalized) throw new Error("finalizer did not run");
Effect.runSync(Console.log(Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(output)));
