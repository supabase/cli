import {
  SPARK_MESSAGES,
  SPARK_POINTER_MARKER,
  SPARK_PROXY_NOTICE_MARKER,
  SPARK_REFUSAL_EXIT_CODE,
  SPARK_UNAVAILABLE_MARKER,
  SPARK_WRONG_SURFACE_EXIT_CODE,
  SQLSTATE_MARKER,
  sparkUnavailableCommand,
} from "./markers.ts";
import {
  commandSet,
  SPARK_COMMANDS,
  type CommandSet,
  type SparkCommandName,
} from "./spark-commands.ts";
import type { Invocation } from "./strategy.ts";
import { SPARK_SURFACE, type SparkSurface } from "./surface.ts";

/** The eval arms; `postgres` is the `off` build. */
export const ARMS = ["postgres", "inplace", "ns-full", "ns-partial", "ns-proxy", "flag"] as const;
export type ArmId = (typeof ARMS)[number];

export const armOf = (surface: SparkSurface): ArmId => (surface === "off" ? "postgres" : surface);

/** The subtree the namespace surfaces mount Spark commands under. */
export const SPARK_NAMESPACE = "spark";
/** The flag the flag surface's Spark commands take. */
export const SPARK_FLAG = "spark";

export interface CommandForm {
  /** As messages and docs write it: `supabase spark db query`. */
  readonly form: string;
  /** The positional tokens after `supabase`. */
  readonly path: ReadonlyArray<string>;
  /** The flags the form needs besides the path, as `--name` or `--name=value`. */
  readonly flags: ReadonlyArray<string>;
}

const formOf = (path: ReadonlyArray<string>, flags: ReadonlyArray<string> = []): CommandForm => ({
  form: ["supabase", ...path, ...flags.map((flag) => flag.replace("=", " "))].join(" "),
  path,
  flags,
});

/** How `arm` spells `command` (a path such as `db query`); unavailable commands keep the root form. */
export const armForm = (arm: ArmId, command: string): CommandForm => {
  const path = command.split(" ");
  const set = commandSet(path);
  if (set === "unavailable") return formOf(path);
  switch (arm) {
    case "postgres":
      return formOf(path);
    case "inplace":
      return command === "init" ? formOf(path, ["--engine=spark"]) : formOf(path);
    case "ns-full":
    case "ns-proxy":
      return formOf([SPARK_NAMESPACE, ...path]);
    case "ns-partial":
      return set === "engine-specific" ? formOf([SPARK_NAMESPACE, ...path]) : formOf(path);
    case "flag":
      return set === "engine-specific" ? formOf(path, [`--${SPARK_FLAG}`]) : formOf(path);
  }
};

/** Every form that counts as running `command` in `arm`: the arm form, and the root form `ns-proxy` proxies. */
export const acceptedForms = (arm: ArmId, command: string): ReadonlyArray<CommandForm> => {
  const own = armForm(arm, command);
  const root = formOf(command.split(" "));
  return arm === "ns-proxy" && own.form !== root.form ? [own, root] : [own];
};

/** `command` as this build's surface spells it on a Spark project. */
export const sparkCommandName = (command: SparkCommandName): string =>
  armForm(armOf(SPARK_SURFACE), command).form;

/** The refusal of the command `invocation` names, listing `arm`'s forms of the supported ones. */
export const sparkRefusal = (
  invocation: Pick<Invocation, "path" | "namespaced">,
  arm: ArmId = armOf(SPARK_SURFACE),
): string =>
  sparkUnavailableCommand(
    ["supabase", ...(invocation.namespaced ? [SPARK_NAMESPACE] : []), ...invocation.path].join(" "),
    SPARK_COMMANDS.map((entry) => armForm(arm, entry.command).form),
  );

interface TableCommand {
  readonly command: string;
  readonly set: CommandSet;
  readonly sparkFlags: ReadonlyArray<string> | "all";
}

/**
 * The evals' copy of the contract: per arm and command, the arm form and the accepted forms, plus
 * the exit codes, markers and message templates. `commands` lists the CLI's leaf commands.
 */
export const armFormTable = (commands: ReadonlyArray<string>) => {
  const table: ReadonlyArray<TableCommand> = [
    ...SPARK_COMMANDS,
    ...[...new Set(commands)]
      .filter((command) => !SPARK_COMMANDS.some((entry) => entry.command === command))
      .sort()
      .map((command) => {
        const set = commandSet(command.split(" "));
        return {
          command,
          set,
          sparkFlags:
            set === "unavailable"
              ? []
              : (SPARK_COMMANDS.find((entry) => command.startsWith(`${entry.command} `))
                  ?.sparkFlags ?? []),
        };
      }),
  ];
  return {
    surfaceByArm: Object.fromEntries(
      ARMS.map((arm) => [arm, arm === "postgres" ? "off" : arm] as const),
    ),
    exitCodes: {
      refusal: SPARK_REFUSAL_EXIT_CODE,
      wrongSurface: SPARK_WRONG_SURFACE_EXIT_CODE,
      proxy: "the proxied command's own exit code",
    },
    markers: {
      unavailable: SPARK_UNAVAILABLE_MARKER,
      pointer: SPARK_POINTER_MARKER,
      proxyNotice: SPARK_PROXY_NOTICE_MARKER,
      sqlstate: SQLSTATE_MARKER,
    },
    messages: SPARK_MESSAGES,
    commands: table,
    arms: Object.fromEntries(
      ARMS.map((arm) => [
        arm,
        Object.fromEntries(
          table.map(({ command }) => [
            command,
            { form: armForm(arm, command).form, accepted: acceptedForms(arm, command) },
          ]),
        ),
      ]),
    ),
  };
};
