import { Command } from "effect/cli";

import type { SurfaceCommand } from "./strategy.ts";

/**
 * A new group named and described like `template`, holding only `children`. Unlike
 * `Command.withSubcommands` on `template`, the template's other subcommands do not stay reachable.
 */
export const groupWith = <R>(
  template: Command.Command.Any,
  children: ReadonlyArray<SurfaceCommand<R>>,
): SurfaceCommand<R> => {
  const base = Command.make(template.name).pipe(
    Command.withShortDescription(template.shortDescription ?? ""),
    Command.withDescription(template.description ?? ""),
    Command.annotateMerge(template.annotations),
  );
  const aliased =
    template.alias === undefined ? base : base.pipe(Command.withAlias(template.alias));
  return aliased.pipe(Command.withSubcommands(children));
};

type Entry<R> =
  | SurfaceCommand<R>
  | { readonly group: string; readonly commands: ReadonlyArray<SurfaceCommand<R>> };

/**
 * `commands` with `visit` applied to every node, children before their group. A group whose
 * children changed is rebuilt with the same names, so its own flags still parse; a group-level
 * `Command.provide` would not reach the rebuilt children, so groups never carry one.
 */
export const mapTree = <R>(
  commands: ReadonlyArray<SurfaceCommand<R>>,
  visit: (command: SurfaceCommand<R>, path: ReadonlyArray<string>) => SurfaceCommand<R>,
  parent: ReadonlyArray<string> = [],
): ReadonlyArray<SurfaceCommand<R>> =>
  commands.map((command) => {
    const path = [...parent, command.name];
    let changed = false;
    const entries: Array<Entry<R>> = [];
    for (const group of command.subcommands) {
      // A group's services include its children's, so they are `R` too.
      const children: ReadonlyArray<SurfaceCommand<R>> = group.commands;
      const mapped = mapTree(children, visit, path);
      if (mapped.some((child, index) => child !== children[index])) changed = true;
      if (group.group === undefined) entries.push(...mapped);
      else entries.push({ group: group.group, commands: mapped });
    }
    return visit(changed ? command.pipe(Command.withSubcommands(entries)) : command, path);
  });
