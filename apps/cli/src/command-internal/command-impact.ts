import { Context, Option } from "effect";
import { Command } from "effect/cli";

/**
 * What running a command does to state.
 *
 * - `read`: changes no state.
 * - `write`: creates or changes state, and the change can be undone or redone, or the lost data
 *   can be rebuilt from what remains.
 * - `destructive`: deletes data, or overwrites it so it cannot be recovered.
 */
export type ImpactLevel = "read" | "write" | "destructive";

/** Replaces a command's default impact when its flag is passed. */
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
   * The first condition whose flag is passed applies. A command with a `--dry-run` flag lists
   * `dry-run` first with `read`, so no other flag can make a dry run change state.
   */
  readonly when?: ReadonlyArray<ImpactCondition>;
}

class CommandImpactAnnotation extends Context.Service<CommandImpactAnnotation, CommandImpact>()(
  "supabase/CommandImpactAnnotation",
) {}

/**
 * Declares what running the leaf does to state, readable without running its handler. Pass a level
 * when no flag changes it.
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
