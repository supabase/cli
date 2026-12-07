import type { Command } from "effect/cli";

import {
  extractCommandPath,
  rootFlagTokens,
  valueTakingFlagTokenPredicateForArgv,
} from "../cli/run.ts";
import { commandFlagsFor } from "../cli/subcommand-flag-suggestions.ts";
import { SPARK_FLAG, SPARK_NAMESPACE } from "./arm-form.ts";
import { commandSet } from "./spark-commands.ts";
import type { Invocation } from "./strategy.ts";

const childNamed = (command: Command.Command.Any, token: string) =>
  command.subcommands
    .flatMap((group) => group.commands)
    .find((child) => child.name === token || child.alias === token);

const longName = (token: string) => token.slice(2).split("=", 1)[0] ?? "";

/** `argv` resolved against `root`, the Postgres tree, which names every command a surface mounts. */
export const resolveInvocation = (
  root: Command.Command.Any,
  argv: ReadonlyArray<string>,
): Invocation => {
  const positionals = extractCommandPath(argv);
  const namespaced = positionals[0] === SPARK_NAMESPACE;
  const at = namespaced ? argv.indexOf(SPARK_NAMESPACE) : -1;
  const commandArgv = at === -1 ? argv : [...argv.slice(0, at), ...argv.slice(at + 1)];

  const chain: Array<Command.Command.Any> = [];
  for (const token of namespaced ? positionals.slice(1) : positionals) {
    const next = childNamed(chain.at(-1) ?? root, token);
    if (next === undefined) break;
    chain.push(next);
  }
  const path = chain.map((command) => command.name);
  const leaf = chain.at(-1);
  const own = leaf === undefined ? [] : commandFlagsFor(leaf);
  const ownName = (token: string) =>
    own.find((flag) =>
      token.startsWith("--")
        ? flag.name === longName(token) || flag.aliases.includes(`--${longName(token)}`)
        : flag.aliases.includes(token),
    )?.name;

  let sparkFlag = false;
  let help = false;
  const flags = new Set<string>();
  for (const { token } of rootFlagTokens(
    commandArgv,
    valueTakingFlagTokenPredicateForArgv(root, commandArgv),
  )) {
    if (token.startsWith("--")) {
      const name = longName(token);
      if (name === SPARK_FLAG) sparkFlag = true;
      else if (name === "help") help = true;
      const owned = ownName(token);
      if (owned !== undefined && name !== SPARK_FLAG) flags.add(owned);
      continue;
    }
    for (const short of token.slice(1)) {
      if (short === "h") help = true;
      const owned = ownName(`-${short}`);
      if (owned !== undefined) flags.add(owned);
    }
  }

  return {
    argv,
    path,
    set: path.length === 0 ? undefined : commandSet(path),
    namespaced,
    sparkFlag,
    flags: [...flags],
    help,
  };
};
