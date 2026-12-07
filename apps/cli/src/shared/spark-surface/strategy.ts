import type { Command } from "effect/cli";

import type { CommandSet } from "./spark-commands.ts";

/** What the dispatch point knows of the project before parsing. */
export interface ProjectInfo {
  /** The project opted into Spark (`[experimental.spark] enabled`). */
  readonly spark: boolean;
}

/**
 * A command value a surface may mount. `R` is every service the trees' commands require, so the
 * root still proves each one is discharged.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- a command's name and inputs vary per command; only its services are constrained
export type SurfaceCommand<R> = Command.Command<any, any, any, unknown, R>;

/** The command values a surface arranges; both trees use the root paths (`db query`, `link`). */
export interface SurfaceTree<R> {
  /** The root commands of a Postgres project. */
  readonly postgres: ReadonlyArray<SurfaceCommand<R>>;
  /** Every command of the Spark command table, as it runs on a Spark project. */
  readonly spark: ReadonlyArray<SurfaceCommand<R>>;
  /**
   * `init` for the Postgres tree that also writes the Spark opt-in, with `--engine spark` or with
   * `--spark`. The `init` of `spark` always writes it. These two are not decorated.
   */
  readonly init: {
    readonly engineFlag: SurfaceCommand<R>;
    readonly sparkFlag: SurfaceCommand<R>;
  };
}

/** A node of one of the trees, as `decorateCommand` sees it. */
export interface CommandRef {
  /** Its path from the root, as in `["db", "query"]`. */
  readonly path: ReadonlyArray<string>;
  readonly set: CommandSet;
  readonly tree: "postgres" | "spark";
}

/** The argv `intercept` decides on, resolved against the Postgres tree. */
export interface Invocation {
  readonly argv: ReadonlyArray<string>;
  /** The command named, without a leading `spark` namespace token; empty when none is named. */
  readonly path: ReadonlyArray<string>;
  /** `path`'s set; `undefined` when `path` is empty. */
  readonly set: CommandSet | undefined;
  /** The argv starts with the `spark` namespace token. */
  readonly namespaced: boolean;
  /** The index in `argv` of `path`'s first token; `-1` when `path` is empty. */
  readonly commandIndex: number;
  /** The argv sets `--spark` to true. */
  readonly sparkFlag: boolean;
  /**
   * The command's own flags passed, by long name, a `--no-` negation included; global flags and
   * `--spark` are not listed.
   */
  readonly flags: ReadonlyArray<string>;
  /** `--help` or `-h` is passed. */
  readonly help: boolean;
}

export type InterceptResult =
  | { readonly kind: "proceed" }
  /** Exit 78 with `text`. */
  | { readonly kind: "refuse"; readonly text: string }
  /** Exit 1 with `message`, which starts with the pointer marker. */
  | { readonly kind: "redirect"; readonly message: string }
  /** Exit 1 with `message`: a Spark command on a project that has not opted into Spark. */
  | { readonly kind: "notSpark"; readonly message: string }
  /** Prints `notice` on stderr, then parses and runs `argv` instead. */
  | { readonly kind: "proxy"; readonly argv: ReadonlyArray<string>; readonly notice: string };

/** An extra section of a command's `--help`. */
export interface HelpSection {
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
}

/** How a build exposes Spark; `surface.ts` picks one and the dispatch point calls it. */
export interface SurfaceStrategy {
  /** The root's subcommands. */
  readonly mountTree: <R>(
    tree: SurfaceTree<R>,
    project: ProjectInfo,
  ) => ReadonlyArray<SurfaceCommand<R>>;
  /** Called on every node of both trees, leaves first, before `mountTree`. */
  readonly decorateCommand: <R>(
    command: SurfaceCommand<R>,
    ref: CommandRef,
    project: ProjectInfo,
  ) => SurfaceCommand<R>;
  readonly intercept: (invocation: Invocation, project: ProjectInfo) => InterceptResult;
  /** Sections appended to the help of `commandPath` (the path as typed, without `supabase`). */
  readonly helpSections: (
    commandPath: ReadonlyArray<string>,
    project: ProjectInfo,
  ) => ReadonlyArray<HelpSection>;
}
