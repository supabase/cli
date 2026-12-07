import { type Command, GlobalFlag } from "effect/cli";

import { ROOT_GLOBAL_FLAGS } from "../../command-internal/global-flags.ts";
import { BOOLEAN_FLAG_VALUES } from "../cli/agent-output.ts";
import { commandFlagsFor, flagsOf, type CommandFlag } from "../cli/subcommand-flag-suggestions.ts";
import { SPARK_FLAG, SPARK_NAMESPACE } from "./arm-form.ts";
import { commandSet } from "./spark-commands.ts";
import type { Invocation } from "./strategy.ts";

const GLOBAL_FLAGS = flagsOf(
  [...GlobalFlag.BuiltIns, ...ROOT_GLOBAL_FLAGS].map(({ flag }) => flag),
);
/** The literals a boolean flag reads as false, as the parser's boolean primitive does. */
const FALSE_VALUES: ReadonlySet<string> = new Set(["false", "no", "off", "0", "n"]);
const NEGATIVE_NUMBER = /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;

/** The parser reads `token` as a flag; `-`, `--` and negative numbers are not. */
const isOption = (token: string) =>
  token.startsWith("-") && token.length > 1 && token !== "--" && !NEGATIVE_NUMBER.test(token);

const childNamed = (command: Command.Command.Any, token: string) =>
  command.subcommands
    .flatMap((group) => group.commands)
    .find((child) => child.name === token || child.alias === token);

interface Resolved {
  readonly flag: CommandFlag;
  /** The flag is one of `owner`'s own, not a global one. */
  readonly owner: Command.Command.Any | undefined;
  /** Spelled as its `--no-` negation. */
  readonly negated: boolean;
}

/** `token` (`--name` or `-c`) as `command`'s parser resolves it: its own flags, then the globals. */
const resolveFlag = (command: Command.Command.Any, token: string): Resolved | undefined => {
  const matches = (flag: CommandFlag) =>
    token.startsWith("--")
      ? flag.name === token.slice(2) || flag.aliases.includes(token)
      : flag.aliases.includes(token);
  const negates = (flag: CommandFlag) => flag.arity === "switch" && token === `--no-${flag.name}`;
  for (const [flags, owner] of [
    [commandFlagsFor(command), command],
    [GLOBAL_FLAGS, undefined],
  ] as const) {
    const own = flags.find(matches);
    if (own !== undefined) return { flag: own, owner, negated: false };
    const negated = flags.find(negates);
    if (negated !== undefined) return { flag: negated, owner, negated: true };
  }
  return undefined;
};

/**
 * `argv` resolved against `root`, the Postgres tree, which names every command a surface mounts.
 * It reads flags as the parser does: a value flag takes `=value` or the next token, a boolean one
 * `=value` or a following boolean literal, `--no-<name>` negates, and in `-abc=value` every letter
 * is a flag and only the last takes the value.
 */
export const resolveInvocation = (
  root: Command.Command.Any,
  argv: ReadonlyArray<string>,
): Invocation => {
  const path: Array<string> = [];
  let current = root;
  let resolving = true;
  let namespaced = false;
  let commandIndex = -1;
  let sparkFlag = false;
  let help = false;
  const passed: Array<{ readonly name: string; readonly owner: Command.Command.Any }> = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") break;
    if (!isOption(token)) {
      if (!resolving) continue;
      if (path.length === 0 && !namespaced && token === SPARK_NAMESPACE) {
        namespaced = true;
        continue;
      }
      const child = childNamed(current, token);
      if (child === undefined) {
        resolving = false;
        continue;
      }
      if (commandIndex === -1) commandIndex = index;
      path.push(child.name);
      current = child;
      continue;
    }

    const next = argv[index + 1];
    /** Reads one flag occurrence; whether it takes the next token as its value. */
    const occurrence = (name: string, inline: string | undefined, last: boolean): boolean => {
      const literal =
        last && inline === undefined && next !== undefined && BOOLEAN_FLAG_VALUES.has(next)
          ? next
          : undefined;
      if (name === `--${SPARK_FLAG}` || name === `--no-${SPARK_FLAG}`) {
        const value = inline ?? literal ?? "true";
        sparkFlag = name === `--${SPARK_FLAG}` && !FALSE_VALUES.has(value);
        return literal !== undefined;
      }
      const resolved = resolveFlag(current, name);
      if (resolved === undefined) return false;
      if (resolved.flag.name === "help") help = true;
      if (resolved.owner !== undefined) passed.push({ name: resolved.flag.name, owner: current });
      if (!last || inline !== undefined) return false;
      switch (resolved.flag.arity) {
        case "value":
          return next !== undefined && !isOption(next) && next !== "--";
        case "switch":
          return literal !== undefined;
        case "optional-value":
          return false;
      }
    };

    const equals = token.indexOf("=");
    const names = token.slice(0, equals === -1 ? undefined : equals);
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    let consumesNext = false;
    if (names.startsWith("--")) consumesNext = occurrence(names, inline, true);
    else {
      const letters = names.slice(1).split("");
      letters.forEach((letter, position) => {
        const last = position === letters.length - 1;
        consumesNext = occurrence(`-${letter}`, last ? inline : undefined, last);
      });
    }
    if (consumesNext) index += 1;
  }

  return {
    argv,
    path,
    set: path.length === 0 ? undefined : commandSet(path),
    namespaced,
    commandIndex,
    sparkFlag,
    flags: [...new Set(passed.filter(({ owner }) => owner === current).map(({ name }) => name))],
    help,
  };
};
