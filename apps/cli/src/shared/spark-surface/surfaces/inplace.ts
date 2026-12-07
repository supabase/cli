import { Command } from "effect/cli";

import { sparkRefusal } from "../arm-form.ts";
import { SPARK_UNAVAILABLE_MARKER } from "../markers.ts";
import type { SurfaceCommand, SurfaceStrategy, SurfaceTree } from "../strategy.ts";

/** The help mark of a command a Spark project refuses: the refusal's own wording, without its full stop. */
const UNAVAILABLE_HELP_MARK = SPARK_UNAVAILABLE_MARKER.replace(/\.$/u, "");

/**
 * A Spark project's root: the Postgres tree's names and order, where each supported command is its
 * Spark version and each unsupported one stays listed, marked by `decorateCommand`, so `--help`
 * shows what is not available. Spark-only commands follow.
 */
const sparkProjectRoot = <R>(tree: SurfaceTree<R>): ReadonlyArray<SurfaceCommand<R>> => {
  const sparkByName = new Map(tree.spark.map((command) => [command.name, command]));
  const mounted = tree.postgres.map((command) => sparkByName.get(command.name) ?? command);
  const names = new Set(mounted.map((command) => command.name));
  return [...mounted, ...tree.spark.filter((command) => !names.has(command.name))];
};

/**
 * The in-place surface: the root commands themselves run on Spark on a Spark project, and the ones
 * Spark does not support are refused. A Postgres project opts in with `init --engine spark`.
 */
export const inplaceStrategy: SurfaceStrategy = {
  mountTree: (tree, project) =>
    project.spark
      ? sparkProjectRoot(tree)
      : tree.postgres.map((command) => (command.name === "init" ? tree.init.engineFlag : command)),
  decorateCommand: (command, ref, project) =>
    project.spark && ref.tree === "postgres" && ref.set === "unavailable" && ref.path.length === 1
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
