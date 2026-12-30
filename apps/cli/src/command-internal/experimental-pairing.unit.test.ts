import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { fileURLToPath } from "node:url";
import * as ts from "tsrs/ast";
import { API, type Checker, SymbolFlags } from "tsrs/async";

function* nodes(root: ts.Node): Generator<ts.Node> {
  yield root;
  const children: ts.Node[] = [];
  root.forEachChild((child) => {
    children.push(child);
  });
  for (const child of children) yield* nodes(child);
}

const declaration = Effect.fnUntraced(function* (checker: Checker, ref: ts.Node) {
  const symbol = yield* Effect.promise(() => checker.getSymbolAtLocation(ref));
  if (!symbol) return undefined;
  const target =
    symbol.flags & SymbolFlags.Alias
      ? yield* Effect.promise(() => checker.getAliasedSymbol(symbol))
      : symbol;
  const handle = target.valueDeclaration;
  return handle && (yield* Effect.promise(() => handle.resolve()));
});

const isPolicyDeclaration = (decl: ts.Node | undefined): boolean =>
  decl !== undefined &&
  ts.isVariableDeclaration(decl) &&
  decl.initializer !== undefined &&
  ts.isCallExpression(decl.initializer) &&
  decl.initializer.expression.getText() === "defineExperimentalAccess";

const policy = Effect.fnUntraced(function* (checker: Checker, member: ts.PropertyAccessExpression) {
  const decl = yield* declaration(checker, member.expression);
  if (!decl || !ts.isVariableDeclaration(decl)) return undefined;
  const key = `${decl.getSourceFile().fileName.split("/src/").pop()}:${decl.name.getText()}`;
  if (isPolicyDeclaration(decl)) return key;
  if (decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
    for (const prop of decl.initializer.properties) {
      if (
        ts.isSpreadAssignment(prop) &&
        isPolicyDeclaration(yield* declaration(checker, prop.expression))
      ) {
        return key;
      }
    }
  }
  return undefined;
});

const handlerInstaller = (arg: ts.Node) =>
  ts.isCallExpression(arg) &&
  ["Command.withHandler", "withManagedHandler"].includes(arg.expression.getText());

const aliasedCheckPolicy = Effect.fnUntraced(function* (checker: Checker, ref: ts.Identifier) {
  const alias = yield* declaration(checker, ref);
  if (
    alias &&
    ts.isVariableDeclaration(alias) &&
    alias.initializer &&
    ts.isPropertyAccessExpression(alias.initializer) &&
    alias.initializer.name.getText() === "check"
  ) {
    return yield* policy(checker, alias.initializer);
  }
  return undefined;
});

// Commands with parent flags merge them before passing a declaration to the executor.
// Only its handler counts, not a check in a presentation hook or other property.
const executorHandler = Effect.fnUntraced(function* (checker: Checker, ref: ts.Node) {
  const decl = yield* declaration(checker, ref);
  if (
    !decl ||
    !ts.isVariableDeclaration(decl) ||
    !decl.initializer ||
    !ts.isObjectLiteralExpression(decl.initializer)
  )
    return undefined;
  for (const prop of decl.initializer.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name.getText() === "handler") return prop.initializer;
  }
  return undefined;
});

function checksIn(
  handler: ts.Node,
  checker: Checker,
  checks: Set<string>,
  followHandler: boolean,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (const node of nodes(handler)) {
      if (ts.isYieldExpression(node) && node.asteriskToken && node.expression) {
        const member = ts.isCallExpression(node.expression)
          ? node.expression.expression
          : node.expression;
        if (ts.isPropertyAccessExpression(member) && member.name.getText() === "check") {
          const key = yield* policy(checker, member);
          if (key) checks.add(key);
        }
        if (ts.isIdentifier(member)) {
          const key = yield* aliasedCheckPolicy(checker, member);
          if (key) checks.add(key);
        }
      }
      if (!followHandler || !ts.isCallExpression(node)) continue;
      const ref =
        node.expression.getText() === "executor.run" && node.arguments[0]
          ? yield* executorHandler(checker, node.arguments[0])
          : node.expression;
      if (!ref) continue;
      if (ts.isArrowFunction(ref)) {
        yield* checksIn(ref, checker, checks, true);
        continue;
      }
      if (!ts.isIdentifier(ref)) continue;
      const decl = yield* declaration(checker, ref);
      if (decl?.getSourceFile().fileName.endsWith(".handler.ts"))
        yield* checksIn(decl, checker, checks, false);
    }
  });
}

// Commands that gate only some flags behind experimental access, so the command itself stays documented as stable.
const FLAG_CONDITIONAL_CHECKS = new Set([
  "commands/projects/create/create.command.ts:requiredExperimentalAccess",
]);

it.effect(
  "pairs experimental annotations with checks and enforces gate placement after handler installation",
  Effect.fn("ExperimentalAccess.inspectPairing")(function* () {
    const config = fileURLToPath(new URL("../../tsconfig.json", import.meta.url));
    const api = yield* Effect.acquireRelease(
      Effect.sync(() => new API()),
      (api) => Effect.promise(() => api.close()),
    );
    const snapshot = yield* Effect.acquireRelease(
      Effect.promise(() => api.createSnapshot({ openProjects: [config] })),
      (snapshot) => Effect.promise(() => snapshot.dispose()),
    );
    const project = snapshot.getConfiguredProject(config)!;
    const files = project.parsedCommandLine.fileNames.filter((file) =>
      file.endsWith(".command.ts"),
    );
    expect(files.length).toBeGreaterThan(0);
    const failures: string[] = [];
    const recognizedPolicies = new Set<string>();
    for (const file of files) {
      const source = (yield* Effect.promise(() => project.program.getSourceFile(file)))!;
      for (const pipe of nodes(source)) {
        if (
          !ts.isCallExpression(pipe) ||
          !ts.isPropertyAccessExpression(pipe.expression) ||
          pipe.expression.name.getText() !== "pipe"
        )
          continue;
        const annotated = new Set<string>();
        const checked = new Set<string>();
        const installers = pipe.arguments.map(handlerInstaller);
        for (const [index, arg] of pipe.arguments.entries()) {
          if (ts.isPropertyAccessExpression(arg)) {
            const member = arg.name.getText();
            if (member === "annotate" || member === "enforce") {
              const key = yield* policy(project.checker, arg);
              if (key) {
                annotated.add(key);
                if (member === "enforce") {
                  checked.add(key);
                  if (!installers[index - 1]) {
                    failures.push(
                      `${file}: ${key}.enforce must immediately follow a handler installer`,
                    );
                  }
                  if (installers.slice(index + 1).some(Boolean)) {
                    failures.push(
                      `${file}: handler installer after ${key}.enforce replaces its gate`,
                    );
                  }
                }
              }
            }
          }
          if (
            ts.isCallExpression(arg) &&
            arg.expression.getText() === "Command.withHandler" &&
            arg.arguments[0]
          ) {
            yield* checksIn(arg.arguments[0], project.checker, checked, true);
          }
        }
        for (const key of new Set([...annotated, ...checked])) {
          recognizedPolicies.add(key);
          const relative = file.split("/src/").pop();
          if (
            !annotated.has(key) &&
            FLAG_CONDITIONAL_CHECKS.has(`${relative}:${key.split(":").pop()}`)
          )
            continue;
          if (annotated.has(key) !== checked.has(key))
            failures.push(
              `${file}: missing ${annotated.has(key) ? "check" : "annotation"} for ${key}`,
            );
        }
      }
    }
    expect(failures).toEqual([]);
    expect(
      recognizedPolicies.size,
      "Recognized experimental policies in the command scan",
    ).toBeGreaterThan(0);
  }),
  // Type-checking the whole CLI project took just over the 5s default on a loaded CI runner.
  30_000,
);
