import { Command } from "effect/cli";

import { armForm, SPARK_NAMESPACE, sparkRefusal, type ArmId } from "../arm-form.ts";
import { sparkProjectRequired, sparkProxyNotice, sparkUsePointer } from "../markers.ts";
import { commandSet, SPARK_OPT_IN_COMMAND } from "../spark-commands.ts";
import type { Invocation, InterceptResult, SurfaceCommand, SurfaceStrategy } from "../strategy.ts";

export interface NamespaceOptions {
  /** Where the engine-agnostic commands go: under `spark`, or left at the root. */
  readonly agnostic: "subtree" | "root";
  /** What a root command with a Spark equivalent does: point at it, or run it. */
  readonly rootCommand: "redirect" | "proxy";
}

/** The arm whose forms these options spell; the one combination no arm uses spells like `ns-partial`. */
const armOf = ({ agnostic, rootCommand }: NamespaceOptions): ArmId =>
  agnostic === "root" ? "ns-partial" : rootCommand === "proxy" ? "ns-proxy" : "ns-full";

const sparkGroup = <R>(children: ReadonlyArray<SurfaceCommand<R>>): SurfaceCommand<R> =>
  Command.make(SPARK_NAMESPACE).pipe(
    Command.withShortDescription("Run commands on a Spark project"),
    Command.withSubcommands(children),
  );

/**
 * The namespace surfaces: Spark commands live under `spark`, which re-mounts the same command
 * values; on a Spark project the root's commands with a Spark equivalent point at it or run it.
 */
export const namespaceStrategy = (options: NamespaceOptions): SurfaceStrategy => {
  const arm = armOf(options);
  const formOf = (path: ReadonlyArray<string>) => armForm(arm, path.join(" ")).form;
  const inSubtree = (command: SurfaceCommand<unknown>) =>
    options.agnostic === "subtree" || commandSet([command.name]) === "engine-specific";
  const staysAtRoot = (command: SurfaceCommand<unknown>) => !inSubtree(command);

  /** A supported command named in a form other than this arm's: the arm's form is not the invoked one. */
  const wrongForm = (invocation: Invocation) =>
    formOf(invocation.path) !==
    ["supabase", ...(invocation.namespaced ? [SPARK_NAMESPACE] : []), ...invocation.path].join(" ");

  return {
    mountTree: (tree, project) => [
      ...(project.spark ? tree.spark.filter(staysAtRoot) : tree.postgres),
      sparkGroup(tree.spark.filter(inSubtree)),
    ],
    decorateCommand: (command) => command,
    intercept: (invocation, project): InterceptResult => {
      if (invocation.set === undefined) return { kind: "proceed" };
      if (invocation.set === "unavailable")
        return invocation.namespaced || project.spark
          ? { kind: "refuse", text: sparkRefusal(invocation, arm) }
          : { kind: "proceed" };
      if (!project.spark) {
        // The Spark versions of these commands would run against this project's Postgres stack.
        const optIn = invocation.path.join(" ") === SPARK_OPT_IN_COMMAND;
        return !invocation.namespaced || optIn || invocation.help
          ? { kind: "proceed" }
          : { kind: "notSpark", message: sparkProjectRequired(formOf([SPARK_OPT_IN_COMMAND])) };
      }
      if (!wrongForm(invocation)) return { kind: "proceed" };
      if (invocation.namespaced || options.rootCommand === "redirect")
        return { kind: "redirect", message: sparkUsePointer(formOf(invocation.path)) };
      const at = invocation.commandIndex;
      return {
        kind: "proxy",
        argv: [...invocation.argv.slice(0, at), SPARK_NAMESPACE, ...invocation.argv.slice(at)],
        notice: sparkProxyNotice(formOf(invocation.path)),
      };
    },
    helpSections: () => [],
  };
};
