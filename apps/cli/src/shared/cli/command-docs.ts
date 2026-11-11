import type { Command } from "effect/cli";
import type { CommandHeader } from "../output/output.layer.ts";
export function findCommand(
  root: Command.Command.Any,
  path: ReadonlyArray<string>,
): Command.Command.Any | undefined {
  let current = root;
  for (const segment of path) {
    let found: Command.Command.Any | undefined;
    for (const group of current.subcommands) {
      for (const cmd of group.commands) {
        if (cmd.name === segment) {
          found = cmd;
          break;
        }
      }
      if (found) break;
    }
    if (!found) return undefined;
    current = found;
  }
  return current;
}

/**
 * The header for the command `tokens` invoke under `root`, matched by name or alias up to the first
 * token that names no subcommand. `undefined` when no described command matches.
 */
export function commandHeaderFor(
  root: Command.Command.Any,
  tokens: ReadonlyArray<string>,
): CommandHeader | undefined {
  let candidates = root.subcommands.flatMap((group) => group.commands);
  let current: Command.Command.Any | undefined;
  const path: Array<string> = [];
  for (const token of tokens) {
    const next = candidates.find((command) => command.name === token || command.alias === token);
    if (next === undefined) break;
    current = next;
    candidates = next.subcommands.flatMap((group) => group.commands);
    path.push(next.name);
  }
  if (current === undefined) return undefined;
  const description = current.shortDescription ?? current.description?.split("\n")[0];
  return description ? { path: path.join(" "), description } : undefined;
}
