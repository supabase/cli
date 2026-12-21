import { analyzeForShadow } from "@supabase/pg-delta/sql-order";
import { CLI_VERSION } from "../../src/shared/cli/version.ts";
import { Console, Context, Data, Effect, Schema } from "effect";

const result = await analyzeForShadow([{ name: "0001_select.sql", sql: "select 1;" }]);
if (result.files.length !== 1)
  throw new Error("analyzeForShadow did not process the expected statement");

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

const output = await Effect.runPromise(
  Effect.gen(function* () {
    const { value: syncValue, diagnosticStack } = yield* readService();
    const asyncValue = yield* resumeAsync();
    const failureValue = yield* failure;
    return {
      version: CLI_VERSION,
      parserLoaded: true,
      syncValue,
      asyncValue,
      failureValue,
      diagnosticStack,
    };
  }).pipe(Effect.provideService(ProbeService, { value: "service" }), Effect.scoped),
);
if (!finalized) throw new Error("finalizer did not run");
Effect.runSync(Console.log(Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(output)));
