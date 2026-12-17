import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Path, Record as Rec, Schema } from "effect";
import {
  DEFAULT_CONFIG_FILE,
  experimentalOptInAdvice,
} from "../src/command-internal/config-advice.ts";
import { legacyFeatures, optInGates, type SelectedFeatures } from "../src/cli/feature-gates.ts";
import { rootCommandForFeatures } from "../src/cli/root.ts";
import { apiCommands } from "../src/commands/api/generated.ts";
import {
  extractSearchSurface,
  type SurfaceRoot,
} from "../src/command-search/surface/surface.extract.ts";
import {
  hasDrift,
  MANIFEST_FILE,
  renderSurfaceFiles,
  SURFACE_DIRECTORY,
  surfaceDrift,
  type SurfaceDrift,
} from "../src/command-search/surface/surface.files.ts";

class SearchSurfaceDriftError extends Schema.TaggedError<
  SearchSurfaceDriftError,
  { readonly brand: unique symbol }
>()("SearchSurfaceDriftError", {
  message: Schema.String,
  stale: Schema.Array(Schema.String),
  missing: Schema.Array(Schema.String),
  leftover: Schema.Array(Schema.String),
}) {
  static fromDrift({ stale, missing, leftover }: SurfaceDrift): SearchSurfaceDriftError {
    const parts = [
      stale.length > 0 ? `stale: ${stale.join(", ")}` : undefined,
      missing.length > 0 ? `not committed: ${missing.join(", ")}` : undefined,
      leftover.length > 0 ? `no longer generated: ${leftover.join(", ")}` : undefined,
    ].filter((part) => part !== undefined);
    return new SearchSurfaceDriftError({
      message: `The command search surface in ${SURFACE_DIRECTORY} is out of date (${parts.join("; ")}). Run \`pnpm --filter supabase surface:generate\`.`,
      stale,
      missing,
      leftover,
    });
  }
}

/** Every opt-in feature on, so one tree holds every command a user can reach on that backend. */
const allOn = Rec.keys(optInGates).reduce<SelectedFeatures>(
  (features, feature) => optInGates[feature].optIn(features),
  legacyFeatures,
);

const sourceFor = (selection: SurfaceRoot["selection"]): SurfaceRoot => {
  const features = optInGates.stack[selection === "stack" ? "optIn" : "optOut"](allOn);
  return {
    selection,
    root: rootCommandForFeatures(features),
    gates: Rec.keys(optInGates)
      .filter((feature) => !optInGates[feature].isOff(features))
      .map((feature) => ({
        feature,
        enable: experimentalOptInAdvice(feature, DEFAULT_CONFIG_FILE),
        without: rootCommandForFeatures(optInGates[feature].optOut(features)),
      })),
  };
};

const apiOperations = new Map(
  apiCommands.map(({ command, operationId }) => [command.join(" "), operationId] as const),
);

const readCommitted = Effect.fn("SearchSurface.readCommitted")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = (yield* fs.exists(directory)) ? yield* fs.readDirectory(directory) : [];
  const committed = new Map<string, string>();
  for (const name of names.filter((entry) => !entry.startsWith("."))) {
    committed.set(name, yield* fs.readFileString(path.join(directory, name)));
  }
  yield* Effect.annotateCurrentSpan({ "files.count": committed.size });
  return committed;
});

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const check = process.argv.includes("--check");
  const directory = path.resolve(import.meta.dir, "..", SURFACE_DIRECTORY);

  const shards = yield* extractSearchSurface({
    roots: [sourceFor("legacy"), sourceFor("stack")],
    apiOperations,
  }).pipe(Effect.withSpan("SearchSurface.extract"));
  const expected = yield* renderSurfaceFiles(shards);
  const committed = yield* readCommitted(directory);
  const drift = surfaceDrift(expected, committed);
  yield* Effect.annotateCurrentSpan({
    "shards.count": shards.length,
    "entries.count": shards.reduce((total, { entries }) => total + entries.length, 0),
  });

  if (check) {
    if (hasDrift(drift)) return yield* SearchSurfaceDriftError.fromDrift(drift);
    return yield* Console.log("The command search surface is up to date.");
  }

  yield* fs.makeDirectory(directory, { recursive: true });
  for (const name of drift.leftover) yield* fs.remove(path.join(directory, name));
  for (const { name, source } of expected) {
    yield* fs.writeFileString(path.join(directory, name), source);
  }
  yield* Console.log(
    `Generated: ${SURFACE_DIRECTORY}/ (${shards.length} shards and ${MANIFEST_FILE})`,
  );
});

if (import.meta.main) {
  BunRuntime.runMain(
    main.pipe(Effect.withSpan("SearchSurface.generate"), Effect.provide(BunServices.layer)),
  );
}
