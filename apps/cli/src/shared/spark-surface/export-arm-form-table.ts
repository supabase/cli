/**
 * Writes `arm-form.table.json`, the evals' copy of the Spark surface contract (see `armFormTable`).
 * Run as `bun src/shared/spark-surface/export-arm-form-table.ts [output path]` from `apps/cli`; the
 * default output is the checked-in table next to this script.
 */
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path, Schema } from "effect";
import type { Command } from "effect/cli";
import process from "node:process";

import { rootCommandForFeatures } from "../../cli/root.ts";
import { armFormTable } from "./arm-form.ts";

const leafCommands = (
  commands: ReadonlyArray<Command.Command.Any>,
  prefix: ReadonlyArray<string> = [],
): ReadonlyArray<string> =>
  commands.flatMap((command) => {
    if (command.unlisted) return [];
    const path = [...prefix, command.name];
    const children = command.subcommands.flatMap((group) => group.commands);
    return children.length === 0 ? [path.join(" ")] : leafCommands(children, path);
  });

/** The table the export writes, over every listed leaf command of the Postgres tree. */
export const currentArmFormTable = () =>
  armFormTable(
    leafCommands(
      rootCommandForFeatures({ stackBackend: "stack" }).subcommands.flatMap(
        (group) => group.commands,
      ),
    ),
  );

if (import.meta.main) {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const output = process.argv[2] ?? path.join(import.meta.dir, "arm-form.table.json");
      const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(
        currentArmFormTable(),
      );
      yield* fs.writeFileString(output, `${json}\n`);
    }).pipe(Effect.provide(BunServices.layer)),
  );
}
