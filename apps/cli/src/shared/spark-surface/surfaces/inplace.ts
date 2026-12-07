import { Command } from "effect/cli";

import { sparkRefusal } from "../arm-form.ts";
import { SPARK_UNAVAILABLE_MARKER } from "../markers.ts";
import { commandSet } from "../spark-commands.ts";
import type { SurfaceCommand, SurfaceStrategy } from "../strategy.ts";
import { groupWith } from "../tree.ts";

/** The help mark of a command a Spark project refuses: the refusal's own wording, without its full stop. */
const UNAVAILABLE_HELP_MARK = SPARK_UNAVAILABLE_MARKER.replace(/\.$/u, "");

/**
 * `postgres` and `spark` merged by name at every level: the Postgres commands' names and order,
 * where each supported leaf is its Spark version and each unsupported one stays listed, marked by
 * `decorateCommand`, so `--help` shows what is not available. Spark-only commands follow.
 */
const merged = <R>(
  postgres: ReadonlyArray<SurfaceCommand<R>>,
  spark: ReadonlyArray<SurfaceCommand<R>>,
): ReadonlyArray<SurfaceCommand<R>> => {
  const sparkByName = new Map(spark.map((command) => [command.name, command]));
  const mounted = postgres.map((command) => {
    const own = sparkByName.get(command.name);
    if (own === undefined) return command;
    if (command.subcommands.length === 0 || own.subcommands.length === 0) return own;
    // A group's services include its children's, so they are `R` too.
    const children = (group: SurfaceCommand<R>): ReadonlyArray<SurfaceCommand<R>> =>
      group.subcommands.flatMap((entry) => entry.commands);
    return groupWith(own, merged(children(command), children(own)));
  });
  const names = new Set(mounted.map((command) => command.name));
  return [...mounted, ...spark.filter((command) => !names.has(command.name))];
};

/**
 * The in-place surface: the root commands themselves run on Spark on a Spark project, and the ones
 * Spark does not support are refused. A Postgres project opts in with `init --engine spark`.
 */
export const inplaceStrategy: SurfaceStrategy = {
  mountTree: (tree, project) =>
    project.spark
      ? merged(tree.postgres, tree.spark)
      : tree.postgres.map((command) => (command.name === "init" ? tree.init.engineFlag : command)),
  decorateCommand: (command, ref, project) =>
    project.spark &&
    ref.tree === "postgres" &&
    ref.set === "unavailable" &&
    (ref.path.length === 1 || commandSet(ref.path.slice(0, -1)) !== "unavailable")
      ? command.pipe(
          Command.withShortDescription(
            `${command.shortDescription ?? ""} (${UNAVAILABLE_HELP_MARK})`.trim(),
          ),
        )
      : command,
  intercept: (invocation, project) =>
    project.spark && invocation.set === "unavailable"
      ? { kind: "refuse", text: sparkRefusal(invocation, "inplace") }
      : { kind: "proceed" },
  helpSections: () => [],
};
