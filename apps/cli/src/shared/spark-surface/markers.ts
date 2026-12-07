/** Exit code of a command, or flag, that a Spark project does not support. */
export const SPARK_REFUSAL_EXIT_CODE = 78;
/** Exit code of a supported command run in another surface's form. */
export const SPARK_WRONG_SURFACE_EXIT_CODE = 1;

/** In every refusal, after the quoted command or flag. */
export const SPARK_UNAVAILABLE_MARKER = "is not available on Spark projects.";
/** Starts every message that points at the command's form on this surface. */
export const SPARK_POINTER_MARKER = "This project uses Spark.";
/** Starts the stderr line a proxied command prints before it runs. */
export const SPARK_PROXY_NOTICE_MARKER = "Spark: ran ";
/** Starts the stderr line of a SQL error from Spark, before its five-character code. */
export const SQLSTATE_MARKER = "SQLSTATE ";

/** Message templates; `{name}` is replaced by the value of that name. */
export const SPARK_MESSAGES = {
  unavailableCommand: `"{command}" ${SPARK_UNAVAILABLE_MARKER} Commands available on Spark: {available}.`,
  unavailableFlag: `"--{flag}" ${SPARK_UNAVAILABLE_MARKER}`,
  usePointer: `${SPARK_POINTER_MARKER} Use \`{command}\`.`,
  addFlagPointer: `${SPARK_POINTER_MARKER} Add --spark: \`{command}\`.`,
  proxyNotice: `${SPARK_PROXY_NOTICE_MARKER}\`{command}\``,
  projectRequired: "This project does not use Spark. Run `{command}` to create a Spark project.",
  sqlstate: `${SQLSTATE_MARKER}{code}: {message}`,
  sqlstateHint: "Hint: {hint}",
  flagHelpTitle: "FLAGS SPARK SUPPORTS",
  flagHelpNone: "none",
} as const;

const fill = (template: string, values: Readonly<Record<string, string>>) =>
  template.replace(/\{(\w+)\}/gu, (whole, name: string) => values[name] ?? whole);

export const sparkUnavailableCommand = (command: string, available: ReadonlyArray<string>) =>
  fill(SPARK_MESSAGES.unavailableCommand, { command, available: available.join(", ") });

export const sparkUnavailableFlag = (flag: string) =>
  fill(SPARK_MESSAGES.unavailableFlag, { flag });

/** The namespace surfaces' pointer: `command` is the arm form to run instead. */
export const sparkUsePointer = (command: string) => fill(SPARK_MESSAGES.usePointer, { command });

/** The flag surface's pointer: `command` is the arm form, `--spark` included. */
export const sparkAddFlagPointer = (command: string) =>
  fill(SPARK_MESSAGES.addFlagPointer, { command });

export const sparkProxyNotice = (command: string) => fill(SPARK_MESSAGES.proxyNotice, { command });

/** A Spark command run on a project that has not opted in: `command` is the opt-in form. */
export const sparkProjectRequired = (command: string) =>
  fill(SPARK_MESSAGES.projectRequired, { command });

/** A Spark SQL error as every surface prints it: `SQLSTATE <code>: <message>`, then the hint. */
export const sqlstateText = (error: {
  readonly code: string;
  readonly message: string;
  readonly hint?: string | undefined;
}) =>
  [
    fill(SPARK_MESSAGES.sqlstate, { code: error.code, message: error.message }),
    ...(error.hint === undefined || error.hint === ""
      ? []
      : [fill(SPARK_MESSAGES.sqlstateHint, { hint: error.hint })]),
  ].join("\n");

const SQLSTATE_TEXT = new RegExp(`${SQLSTATE_MARKER}[0-9A-Z]{5}: `, "u");

/** Whether `text` carries a refusal, pointer, proxy notice or Spark SQL error marker. */
export const hasSparkMarker = (text: string) =>
  text.includes(SPARK_UNAVAILABLE_MARKER) ||
  text.includes(SPARK_POINTER_MARKER) ||
  text.includes(SPARK_PROXY_NOTICE_MARKER) ||
  SQLSTATE_TEXT.test(text);
