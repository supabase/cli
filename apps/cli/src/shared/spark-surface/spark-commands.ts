/** Where a command stands on a Spark project. */
export type CommandSet = "engine-specific" | "engine-agnostic" | "unavailable";

export interface SparkCommand {
  /** The command path after `supabase`, as in `db query`. */
  readonly command: string;
  readonly set: Exclude<CommandSet, "unavailable">;
  /** The command's own flags a Spark project accepts; `all` where the Postgres command itself runs. */
  readonly sparkFlags: ReadonlyArray<string> | "all";
}

const TARGET_FLAGS = ["linked", "local", "project-ref", "remote"] as const;

/**
 * Every command a Spark project supports, with the flags Spark supports. Anything not listed, or
 * listed as a group above it, is unavailable on Spark.
 */
export const SPARK_COMMANDS = [
  {
    command: "init",
    set: "engine-specific",
    sparkFlags: [
      "engine",
      "force",
      "interactive",
      "with-intellij-settings",
      "with-vscode-settings",
      "with-vscode-workspace",
    ],
  },
  {
    command: "start",
    set: "engine-specific",
    sparkFlags: ["eager", "exclude", "frozen", "preparation", "runtime", "stack", "stack-id"],
  },
  { command: "stop", set: "engine-specific", sparkFlags: ["all", "stack", "stack-id"] },
  {
    command: "status",
    set: "engine-specific",
    sparkFlags: ["env", "override-name", "stack", "stack-id"],
  },
  {
    command: "db query",
    set: "engine-specific",
    sparkFlags: ["file", "read-only", ...TARGET_FLAGS],
  },
  { command: "db push", set: "engine-specific", sparkFlags: [...TARGET_FLAGS] },
  { command: "db diff", set: "engine-specific", sparkFlags: ["file", "schema", ...TARGET_FLAGS] },
  { command: "db pull", set: "engine-specific", sparkFlags: ["schema", ...TARGET_FLAGS] },
  { command: "db reset", set: "engine-specific", sparkFlags: [] },
  { command: "migration new", set: "engine-specific", sparkFlags: [] },
  { command: "migration list", set: "engine-specific", sparkFlags: [...TARGET_FLAGS] },
  { command: "migration fetch", set: "engine-specific", sparkFlags: [...TARGET_FLAGS] },
  { command: "gen types", set: "engine-specific", sparkFlags: ["lang", "schema", ...TARGET_FLAGS] },
  { command: "stack destroy", set: "engine-specific", sparkFlags: ["stack", "stack-id"] },
  { command: "link", set: "engine-agnostic", sparkFlags: ["project-ref"] },
  { command: "login", set: "engine-agnostic", sparkFlags: "all" },
  { command: "projects", set: "engine-agnostic", sparkFlags: "all" },
  { command: "orgs", set: "engine-agnostic", sparkFlags: "all" },
] as const satisfies ReadonlyArray<SparkCommand>;

export type SparkCommandName = (typeof SPARK_COMMANDS)[number]["command"];

const commandsIn = (set: SparkCommand["set"]): ReadonlyArray<SparkCommandName> =>
  SPARK_COMMANDS.flatMap((entry) => (entry.set === set ? [entry.command] : []));

export const SPARK_ENGINE_SPECIFIC = commandsIn("engine-specific");
export const SPARK_ENGINE_AGNOSTIC = commandsIn("engine-agnostic");

const tokensOf = (entry: SparkCommand) => entry.command.split(" ");

const startsWith = (path: ReadonlyArray<string>, prefix: ReadonlyArray<string>) =>
  prefix.length <= path.length && prefix.every((token, index) => path[index] === token);

/** The table entry for `path`, or for the group it belongs to (`projects list` is `projects`'s). */
export const sparkCommandFor = (path: ReadonlyArray<string>): SparkCommand | undefined =>
  SPARK_COMMANDS.find((entry) => startsWith(path, tokensOf(entry)));

/**
 * `path`'s set. A group that holds supported commands (`db`) takes its first command's set, so
 * naming it is never refused; every other path is unavailable.
 */
export const commandSet = (path: ReadonlyArray<string>): CommandSet =>
  (sparkCommandFor(path) ?? SPARK_COMMANDS.find((entry) => startsWith(tokensOf(entry), path)))
    ?.set ?? "unavailable";

export const isSparkUnavailable = (path: ReadonlyArray<string>): boolean =>
  commandSet(path) === "unavailable";

/** Of the command's own `flags`, the ones Spark does not support. */
export const sparkUnsupportedFlags = (
  path: ReadonlyArray<string>,
  flags: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const supported = sparkCommandFor(path)?.sparkFlags ?? [];
  return supported === "all" ? [] : flags.filter((flag) => !supported.includes(flag));
};
