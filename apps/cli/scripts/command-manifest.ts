import { Effect } from "effect";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../", import.meta.url));
const namespace = "command-manifest";
const handler = /\.handler\.ts$/;

// Keep the command's original binding in the parser. A literal require lets Bun bundle the
// implementation while postponing its evaluation until the selected command calls the binding.
// Handler modules can export only functions; keep constants and classes in a sibling module.
const handlerManifest = Effect.fn("Build.handlerManifest")(function* (path: string) {
  const contents = yield* Effect.promise(() => Bun.file(path).text());
  const exports = new Bun.Transpiler({ loader: "ts" }).scan(contents).exports;
  const bindings = exports.map((name) => {
    if (!/^[$A-Z_a-z][$\w]*$/.test(name) || name === "default")
      throw new Error(`${path}: unsupported handler export ${name}`);
    return `export const ${name} = (...args) => require("handler-implementation").${name}(...args);`;
  });
  return { contents: bindings.join("\n"), loader: "js" as const };
});

/** Generates the CLI's handler bindings from the command modules reached by the build. */
export const commandManifestPlugin: Bun.BunPlugin = {
  name: namespace,
  setup(build) {
    build.onResolve({ filter: handler, namespace: "file" }, ({ importer, path, kind }) => {
      if (kind !== "import-statement") return;
      const file = resolve(dirname(importer), path);
      if (
        !file.startsWith(cli + "src" + sep) &&
        !file.startsWith(cli + "tests" + sep + "fixtures" + sep)
      )
        return;
      return { path: file, namespace };
    });
    build.onLoad({ filter: handler, namespace }, ({ path }) =>
      Effect.runPromise(handlerManifest(path)),
    );
    build.onResolve({ filter: /^handler-implementation$/, namespace }, ({ importer }) => ({
      path: importer,
      namespace: "file",
    }));
  },
};
