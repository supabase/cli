import { Context, Option } from "effect";
import { Command } from "effect/cli";

/**
 * What running a command does to state: the user's data and the project's configuration, local or
 * hosted. Caches, telemetry, incidental diagnostic files and short-lived connection credentials
 * don't count.
 *
 * - `read`: changes no state.
 * - `write`: creates or changes state. Whatever it replaces or removes can be set again or rebuilt
 *   from what remains.
 * - `destructive`: deletes or overwrites data that cannot be set again or rebuilt from what
 *   remains.
 */
export type ImpactLevel = "read" | "write" | "destructive";

/** Replaces a command's default impact when its flag is set (a boolean flag, only when true). */
interface ImpactCondition {
  readonly flag: string;
  readonly impact: ImpactLevel;
}

/** A command's impact: the default, and what a flag turns it into. */
export interface CommandImpact {
  readonly default: ImpactLevel;
  readonly when: ReadonlyArray<ImpactCondition>;
}

export interface CommandImpactInput {
  readonly default: ImpactLevel;
  /**
   * The first condition whose flag is set applies; a boolean flag counts only when it is true. A
   * command with a `--dry-run` flag lists `dry-run` first with `read`, so no other flag can make a
   * dry run change state. A command that is destructive by default also lists the flags that delete
   * or overwrite more (`--reset`), so a reader can tell them from its harmless ones.
   */
  readonly when?: ReadonlyArray<ImpactCondition>;
}

class CommandImpactAnnotation extends Context.Service<CommandImpactAnnotation, CommandImpact>()(
  "supabase/CommandImpactAnnotation",
) {}

/**
 * Declares what running the command does to state, readable without running its handler. Every
 * runnable command declares one, including a command that also has subcommands; a group that only
 * holds subcommands declares none. Pass a level when no flag changes it.
 */
export const withImpact = (impact: ImpactLevel | CommandImpactInput) =>
  Command.annotate(
    CommandImpactAnnotation,
    typeof impact === "string"
      ? { default: impact, when: [] }
      : { default: impact.default, when: impact.when ?? [] },
  );

/** The impact a command declared, or none for a group or a command that declares nothing. */
export const readImpact = (command: Command.Command.Any): Option.Option<CommandImpact> =>
  Context.getOption(command.annotations, CommandImpactAnnotation);
