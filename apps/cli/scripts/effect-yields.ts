import { fileURLToPath } from "node:url";
import { relative, resolve, sep } from "node:path";
import { Effect } from "effect";
import { transformSync } from "amaro";
import * as ts from "tsrs/ast";
import { API, type Checker, SymbolFlags } from "tsrs/async";

const config = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
const workspace = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const effectDeclarations = /\/node_modules\/effect\/dist\/(?:Effect|Cause|Context)\.d\.ts$/;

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

const isEffectCallable = (decl: ts.Node | undefined) =>
  decl !== undefined &&
  effectDeclarations.test(decl.getSourceFile().fileName.replaceAll("\\", "/"));

const effectGenerator = Effect.fnUntraced(function* (
  checker: Checker,
  fn: ts.FunctionExpression | ts.ArrowFunction,
) {
  if (ts.isFunctionExpression(fn) && fn.name) return false;
  const call = fn.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== fn) return false;
  const curried = ts.isCallExpression(call.expression);
  const callee = curried ? call.expression.expression : call.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== "Effect"
  )
    return false;
  const method = callee.name.text;
  if (curried ? method !== "fn" : method !== "gen" && method !== "fnUntraced") return false;
  if (
    curried &&
    (!call.expression.arguments[0] || !ts.isStringLiteral(call.expression.arguments[0]))
  )
    return false;
  return isEffectCallable(yield* declaration(checker, callee.name));
});

const transform = Effect.fn("EffectYields.analyzeFile")(function* (
  checker: Checker,
  source: ts.SourceFile,
  text: string,
) {
  if (!text.includes("yield*")) return text;
  const edits: number[] = [];
  for (const yielded of nodes(source)) {
    if (!ts.isYieldExpression(yielded)) continue;
    const asterisk = yielded.asteriskToken;
    if (!asterisk || text.slice(yielded.getStart(source), asterisk.end) !== "yield*") continue;
    const operand = yielded.expression;
    if (!operand || /[\r\n\u2028\u2029]/.test(text.slice(asterisk.end, operand.getStart(source))))
      continue;
    let fn: ts.Node | undefined = yielded.parent;
    while (fn && !ts.isFunctionLikeDeclaration(fn)) fn = fn.parent;
    if (
      !fn ||
      (!ts.isFunctionExpression(fn) && !ts.isArrowFunction(fn)) ||
      !fn.asteriskToken ||
      fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    )
      continue;
    if (!(yield* effectGenerator(checker, fn))) continue;
    const type = yield* Effect.promise(() => checker.getTypeAtLocation(operand));
    const iterator =
      type &&
      (yield* Effect.promise(() => checker.getPropertiesOfType(type))).find((property) =>
        /^__@iterator@\d+$/.test(property.name),
      );
    const declarations = iterator?.declarations ?? [];
    if (!declarations.length) continue;
    const resolved = yield* Effect.forEach(declarations, (d) => Effect.promise(() => d.resolve()));
    if (!resolved.every(isEffectCallable)) continue;
    // SingleShotGen yields the Effect once and returns the resumed value.
    edits.push(asterisk.getStart(source));
  }
  let output = text;
  for (const offset of edits.sort((a, b) => b - a))
    output = output.slice(0, offset) + " " + output.slice(offset + 1);
  return output;
});

export const effectYieldsPlugin: Bun.BunPlugin = {
  name: "effect-yields",
  setup(build) {
    let api: API | undefined;
    let snapshot: Awaited<ReturnType<API["createSnapshot"]>> | undefined;
    let rewrittenFiles = 0;
    build.onStart(async () => {
      rewrittenFiles = 0;
      api = new API();
      try {
        snapshot = await api.createSnapshot({ openProjects: [config] });
      } catch (error) {
        await api.close();
        api = undefined;
        throw error;
      }
    });
    build.onEnd(async (result) => {
      await api?.close();
      api = undefined;
      snapshot = undefined;
      // Throwing on a failed build would replace its compile errors.
      if (result.success && rewrittenFiles === 0)
        throw new Error("effect-yields rewrote no files; recheck how it matches Effect yields");
    });
    build.onLoad({ filter: /\.[cm]?ts$/ }, ({ path }) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const normalized = resolve(path.replaceAll("\\", sep));
          const rel = relative(workspace, normalized).replaceAll("\\", "/");
          if (!/^(?:apps\/cli\/(?:src|tests\/fixtures)|packages\/[^/]+\/src)\//.test(rel)) return;
          if (/(?:^|\/)(?:templates|generated|node_modules)(?:\/|$)/.test(rel)) return;
          const project = snapshot?.getConfiguredProject(config);
          const source =
            project && (yield* Effect.promise(() => project.program.getSourceFile(normalized)));
          if (!source || !project) return;
          const text = source.text;
          const contents = yield* transform(project.checker, source, text);
          // Strip types into spaces so AOT retains TypeScript line and column locations.
          if (contents === text) return;
          rewrittenFiles += 1;
          return {
            contents: transformSync(contents, { mode: "strip-only" }).code,
            loader: "js" as const,
          };
        }),
      ),
    );
  },
};
