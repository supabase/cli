import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Console, Effect, FileSystem, Path, Runtime, Schema } from "effect";
import { Command } from "effect/cli";

import { postgresRoot } from "../../../cli/root.ts";
import { armForm, ARMS, type ArmId } from "../arm-form.ts";
import { dispatchSurface } from "../dispatch.ts";
import { resolveInvocation } from "../invocation.ts";
import {
  SPARK_MESSAGES,
  SPARK_POINTER_MARKER,
  SPARK_PROXY_NOTICE_MARKER,
  SPARK_REFUSAL_EXIT_CODE,
  SPARK_UNAVAILABLE_MARKER,
  SPARK_WRONG_SURFACE_EXIT_CODE,
} from "../markers.ts";
import { SPARK_COMMANDS } from "../spark-commands.ts";
import type { ProjectInfo, SurfaceStrategy } from "../strategy.ts";
import { namespaceStrategy, type NamespaceOptions } from "./namespace.ts";

const ARM_OPTIONS: ReadonlyArray<readonly [ArmId, NamespaceOptions]> = [
  ["ns-full", { agnostic: "subtree", rootCommand: "redirect" }],
  ["ns-partial", { agnostic: "root", rootCommand: "redirect" }],
  ["ns-proxy", { agnostic: "subtree", rootCommand: "proxy" }],
];

const SPARK_PROJECT: ProjectInfo = { spark: true };
const POSTGRES_PROJECT: ProjectInfo = { spark: false };

const tokens = (form: string) => form.split(" ").slice(1);

const dispatch = (strategy: SurfaceStrategy, argv: ReadonlyArray<string>, project: ProjectInfo) =>
  dispatchSurface(strategy, postgresRoot, argv, project);

const failureOf = (strategy: SurfaceStrategy, argv: ReadonlyArray<string>, project: ProjectInfo) =>
  Effect.flip(dispatch(strategy, argv, project).beforeParse);

interface TableRow {
  readonly form: string;
  readonly accepted: ReadonlyArray<{ readonly form: string }>;
}

const readTable = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* path.fromFileUrl(new URL("../arm-form.table.json", import.meta.url));
  return yield* Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        arms: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Any)),
      }),
    ),
  )(yield* fs.readFileString(file));
}).pipe(Effect.provide(BunServices.layer));

describe.each(ARM_OPTIONS)("namespaceStrategy for %s", (arm, options) => {
  const strategy = namespaceStrategy(options);
  const proxies = options.rootCommand === "proxy";

  it.effect("follows the arm's row of the arm-form table", () =>
    Effect.gen(function* () {
      const row = (yield* readTable).arms[arm] as Record<string, TableRow>;
      expect(Object.keys(row)).toEqual(
        expect.arrayContaining(SPARK_COMMANDS.map((c) => c.command)),
      );
      for (const { command } of SPARK_COMMANDS) {
        const [own, ...others] = row[command]?.accepted.map(({ form }) => form) ?? [];
        expect(own).toBe(row[command]?.form);

        expect(dispatch(strategy, tokens(own ?? ""), SPARK_PROJECT).args).toEqual(
          tokens(own ?? ""),
        );
        expect(
          yield* Effect.exit(dispatch(strategy, tokens(own ?? ""), SPARK_PROJECT).beforeParse),
        ).toMatchObject({ _tag: "Success" });

        for (const root of others) {
          const proxied = dispatch(strategy, tokens(root), SPARK_PROJECT);
          expect(proxied.args).toEqual(tokens(own ?? ""));
        }
        if (!proxies && own !== `supabase ${command}`) {
          const error = yield* failureOf(strategy, command.split(" "), SPARK_PROJECT);
          expect(error.message).toBe(SPARK_MESSAGES.usePointer.replace("{command}", own ?? ""));
          expect(error[Runtime.errorExitCode]).toBe(SPARK_WRONG_SURFACE_EXIT_CODE);
        }
      }
    }),
  );

  it.effect("refuses test db with exit 78, rooted or namespaced", () =>
    Effect.gen(function* () {
      for (const argv of [
        ["test", "db"],
        ["spark", "test", "db"],
      ]) {
        const error = yield* failureOf(strategy, argv, SPARK_PROJECT);
        expect(error.message).toContain(`"supabase ${argv.join(" ")}" ${SPARK_UNAVAILABLE_MARKER}`);
        expect(error.message).toContain(armForm(arm, "db query").form);
        expect(error[Runtime.errorExitCode]).toBe(SPARK_REFUSAL_EXIT_CODE);
      }
    }),
  );

  it.effect("leaves a Postgres project's commands alone and still refuses inside spark", () =>
    Effect.gen(function* () {
      for (const argv of [
        ["test", "db"],
        ["db", "push"],
        ["spark", "init"],
        ["spark", "start", "--help"],
      ]) {
        expect(dispatch(strategy, argv, POSTGRES_PROJECT).args).toEqual(argv);
        expect(
          yield* Effect.exit(dispatch(strategy, argv, POSTGRES_PROJECT).beforeParse),
        ).toMatchObject({ _tag: "Success" });
      }
      const error = yield* failureOf(strategy, ["spark", "test", "db"], POSTGRES_PROJECT);
      expect(error[Runtime.errorExitCode]).toBe(SPARK_REFUSAL_EXIT_CODE);
    }),
  );

  it.effect("keeps a Postgres project's stack out of reach of the spark commands", () =>
    Effect.gen(function* () {
      for (const argv of [
        ["spark", "start"],
        ["spark", "stack", "destroy"],
        ["spark", "db", "push"],
        ["spark", "link"],
      ]) {
        const error = yield* failureOf(strategy, argv, POSTGRES_PROJECT);
        expect(error.message).toBe(
          SPARK_MESSAGES.projectRequired.replace("{command}", armForm(arm, "init").form),
        );
        expect(error.message).not.toContain(SPARK_POINTER_MARKER);
        expect(Runtime.getErrorExitCode(error)).toBe(1);
      }
    }),
  );

  it("places commands under spark and mounts the same values", () => {
    const named = (name: string) => Command.make(name);
    const sparkTree = SPARK_COMMANDS.map((c) => c.command.split(" ")[0] ?? "").map(named);
    const unique = [...new Map(sparkTree.map((c) => [c.name, c])).values()];
    const postgres = ["db", "test"].map(named);
    const mount = (project: ProjectInfo) =>
      strategy.mountTree(
        {
          postgres,
          spark: unique,
          init: { engineFlag: named("init"), sparkFlag: named("init") },
        },
        project,
      );
    const names = (commands: ReadonlyArray<Command.Command.Any>) => commands.map((c) => c.name);
    const group = (commands: ReadonlyArray<Command.Command.Any>) =>
      commands.find((c) => c.name === "spark");
    const children = (commands: ReadonlyArray<Command.Command.Any>) =>
      group(commands)?.subcommands.flatMap((g) => g.commands) ?? [];

    const onSpark = mount(SPARK_PROJECT);
    const agnostic = ["link", "login", "projects", "orgs"];
    if (options.agnostic === "subtree") {
      expect(names(onSpark)).toEqual(["spark"]);
      expect(names(children(onSpark))).toEqual(names(unique));
    } else {
      expect(names(onSpark)).toEqual([...agnostic, "spark"]);
      expect(names(children(onSpark))).toEqual(
        names(unique).filter((name) => !agnostic.includes(name)),
      );
    }
    for (const child of children(onSpark)) expect(unique).toContain(child);

    const onPostgres = mount(POSTGRES_PROJECT);
    expect(names(onPostgres)).toEqual([...names(postgres), "spark"]);
  });

  it("proxies or points at a root command by arm, after a global flag value naming the command", () => {
    const result = strategy.intercept(
      resolveInvocation(postgresRoot, ["--workdir", "db", "--debug", "db", "push", "--linked"]),
      SPARK_PROJECT,
    );
    const form = armForm(arm, "db push").form;
    expect(result).toEqual(
      proxies
        ? {
            kind: "proxy",
            argv: ["--workdir", "db", "--debug", "spark", "db", "push", "--linked"],
            notice: `${SPARK_PROXY_NOTICE_MARKER}\`${form}\``,
          }
        : { kind: "redirect", message: `${SPARK_POINTER_MARKER} Use \`${form}\`.` },
    );
  });

  it.effect.runIf(proxies)(
    "writes the proxy notice to stderr itself, not through the Console the parser buffers",
    () =>
      Effect.gen(function* () {
        const written: Array<string> = [];
        const originalWrite = process.stderr.write.bind(process.stderr);
        process.stderr.write = ((chunk: string | Uint8Array) => {
          written.push(String(chunk));
          return true;
        }) as typeof process.stderr.write;
        const dropped: Console.Console = { ...globalThis.console, error: () => {}, log: () => {} };

        yield* dispatch(strategy, ["start"], SPARK_PROJECT).beforeParse.pipe(
          Effect.provideService(Console.Console, dropped),
          Effect.ensuring(Effect.sync(() => (process.stderr.write = originalWrite))),
        );

        expect(written).toEqual([`${SPARK_PROXY_NOTICE_MARKER}\`supabase spark start\`\n`]);
      }),
  );

  it("names no command of another arm's form in anything a Spark project shows", () => {
    const own = new Set(SPARK_COMMANDS.map((c) => armForm(arm, c.command).form));
    const strings: Array<string> = [];
    const paths = [[], ...SPARK_COMMANDS.map((c) => c.command.split(" ")), ["test", "db"]];
    for (const path of paths) {
      strings.push(
        ...strategy.helpSections(path, SPARK_PROJECT).flatMap((s) => [s.title, ...s.lines]),
      );
      for (const namespaced of [false, true]) {
        const result = strategy.intercept(
          {
            argv: [...(namespaced ? ["spark"] : []), ...path],
            path,
            set:
              path.length === 0
                ? undefined
                : path[0] === "test"
                  ? "unavailable"
                  : "engine-specific",
            namespaced,
            commandIndex: path.length === 0 ? -1 : namespaced ? 1 : 0,
            sparkFlag: false,
            flags: [],
            help: false,
          },
          SPARK_PROJECT,
        );
        if (result.kind === "refuse") strings.push(result.text);
        if (result.kind === "redirect") strings.push(result.message);
        if (result.kind === "proxy") strings.push(result.notice);
      }
    }
    expect(strings.some((text) => text.includes(SPARK_UNAVAILABLE_MARKER))).toBe(true);
    const foreign = ARMS.filter((other) => other !== arm).flatMap((other) =>
      SPARK_COMMANDS.map((c) => armForm(other, c.command).form).filter((form) => !own.has(form)),
    );
    for (const form of new Set(foreign))
      for (const text of strings) expect(text).not.toMatch(new RegExp(`${form}(?![\\w-])`, "u"));
  });
});
