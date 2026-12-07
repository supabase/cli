import { Command, Flag } from "effect/cli";

import { armForm, SPARK_FLAG, sparkRefusal, type ArmId } from "../arm-form.ts";
import { SPARK_MESSAGES, sparkAddFlagPointer, sparkUnavailableFlag } from "../markers.ts";
import { sparkCommandFor, sparkUnsupportedFlags } from "../spark-commands.ts";
import type { HelpSection, SurfaceStrategy } from "../strategy.ts";

const ARM: ArmId = "flag";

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
      return { kind: "refuse", text: sparkRefusal({ ...invocation, namespaced: false }, ARM) };
    const entry = sparkCommandFor(invocation.path);
    if (entry === undefined || entry.set !== "engine-specific" || invocation.help)
      return { kind: "proceed" };
    if (!invocation.sparkFlag)
      return {
        kind: "redirect",
        message: sparkAddFlagPointer(armForm(ARM, entry.command).form),
      };
    const unsupported = sparkUnsupportedFlags(invocation.path, invocation.flags);
    return unsupported.length === 0
      ? { kind: "proceed" }
      : { kind: "refuse", text: unsupported.map(sparkUnavailableFlag).join("\n") };
  },
  helpSections: (commandPath, project) => {
    const entry = project.spark ? sparkCommandFor(commandPath) : undefined;
    if (entry === undefined || entry.sparkFlags === "all") return [];
    // `--engine` is the in-place surface's hidden opt-in; this surface's form is `--spark`.
    const flags = entry.sparkFlags.filter((flag) => flag !== "engine");
    const section: HelpSection = {
      title: SPARK_MESSAGES.flagHelpTitle,
      lines: flags.length === 0 ? [SPARK_MESSAGES.flagHelpNone] : flags.map((flag) => `--${flag}`),
    };
    return [section];
  },
};
