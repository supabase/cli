import { Command, Flag } from "effect/cli";

import { armForm, SPARK_FLAG, sparkRefusal } from "../arm-form.ts";
import { sparkAddFlagPointer, sparkUnavailableFlag } from "../markers.ts";
import { sparkCommandFor, sparkUnsupportedFlags } from "../spark-commands.ts";
import type { HelpSection, SurfaceStrategy } from "../strategy.ts";

const FLAG_SURFACE = "flag";

/** `--spark` on a Spark command; the handler never reads it, the dispatch point does. */
const sparkFlagConfig = { [SPARK_FLAG]: Flag.Boolean(SPARK_FLAG).pipe(Flag.withDefault(false)) };

/**
 * D: a Spark project's engine-specific commands run with `--spark` and refuse the flags Spark does
 * not support; without it they point at the `--spark` form. Engine-agnostic commands stay plain.
 */
export const flagStrategy: SurfaceStrategy = {
  mountTree: (tree, project) =>
    (project.spark ? tree.spark : tree.postgres).map((command) =>
      command.name === tree.init.sparkFlag.name ? tree.init.sparkFlag : command,
    ),
  decorateCommand: (command, ref) =>
    ref.tree === "spark" &&
    ref.set === "engine-specific" &&
    command.subcommands.length === 0 &&
    sparkCommandFor(ref.path)?.set === "engine-specific"
      ? command.pipe(Command.withSharedFlags(sparkFlagConfig))
      : command,
  intercept: (invocation, project) => {
    if (!project.spark || invocation.set === undefined) return { kind: "proceed" };
    if (invocation.set === "unavailable")
      return { kind: "refuse", text: sparkRefusal({ ...invocation, namespaced: false }) };
    const entry = sparkCommandFor(invocation.path);
    if (entry === undefined || entry.set !== "engine-specific" || invocation.help)
      return { kind: "proceed" };
    if (!invocation.sparkFlag)
      return {
        kind: "redirect",
        message: sparkAddFlagPointer(armForm(FLAG_SURFACE, entry.command).form),
      };
    const unsupported = sparkUnsupportedFlags(invocation.path, invocation.flags);
    return unsupported.length === 0
      ? { kind: "proceed" }
      : { kind: "refuse", text: unsupported.map(sparkUnavailableFlag).join("\n") };
  },
  helpSections: (commandPath, project) => {
    const entry = project.spark ? sparkCommandFor(commandPath) : undefined;
    if (entry === undefined || entry.sparkFlags === "all") return [];
    const section: HelpSection = {
      title: "FLAGS SPARK SUPPORTS",
      lines: entry.sparkFlags.length === 0 ? ["none"] : entry.sparkFlags.map((flag) => `--${flag}`),
    };
    return [section];
  },
};
