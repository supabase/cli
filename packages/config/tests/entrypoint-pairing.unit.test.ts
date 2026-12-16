import { describe, expect, expectTypeOf, test } from "vitest";
import { Context, Layer, type Effect } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { deprecatedEffectIoNames } from "./deprecated-effect-io-names.ts";
import type * as plainCore from "../src/core/index.ts";
import type * as effectCore from "../src/core/effect.ts";
import type * as plainConvert from "../src/convert/index.ts";
import type * as effectConvert from "../src/convert/effect.ts";
import type * as effectIo from "../src/io/effect.ts";
import type * as plainIoBun from "../src/io/bun.ts";
import type * as plainIoNode from "../src/io/node.ts";
import type * as plainIoBrowser from "../src/io/browser.ts";

type Namespace = Readonly<Record<string, unknown>>;

interface Entry {
  readonly key: string;
  readonly area: string | null;
  readonly flavour: "plain" | "effect";
  readonly sources: ReadonlyArray<string>;
}

function conditionTargets(node: unknown): string[] {
  if (typeof node === "string") {
    return [node];
  }
  return typeof node === "object" && node !== null
    ? Object.values(node).flatMap(conditionTargets)
    : [];
}

function sourceFile(target: string): string {
  return target.replace(/^\.\/(?:src|dist)\//, "").replace(/\.(?:js|d\.ts)$/, ".ts");
}

function classify(key: string, node: unknown): Entry {
  const sources = [...new Set(conditionTargets(node).map(sourceFile))];
  if (key === ".") {
    return { key, area: null, flavour: "plain", sources };
  }
  if (key === "./effect") {
    return { key, area: null, flavour: "effect", sources };
  }
  const match = /^\.\/(effect\/)?([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/.exec(key);
  const area = match?.[2];
  if (area === undefined || area === "effect" || area === "internal") {
    throw new Error(`exports key ${key} is not "." or a single kebab-case area segment`);
  }
  return { key, area, flavour: match?.[1] === undefined ? "plain" : "effect", sources };
}

const entries = Object.entries(packageJson.exports)
  .filter(([key]) => key !== "./internal" && !key.endsWith(".json"))
  .map(([key, node]) => classify(key, node));

const twinKey = (entry: Entry) =>
  entry.area === null
    ? entry.flavour === "plain"
      ? "./effect"
      : "."
    : entry.flavour === "plain"
      ? `./effect/${entry.area}`
      : `./${entry.area}`;

const namespaces = new Map<string, Namespace>();
for (const source of new Set(entries.flatMap((entry) => entry.sources))) {
  namespaces.set(source, await import(/* @vite-ignore */ `../src/${source}`));
}

const namespaceOf = (source: string): Namespace => {
  const namespace = namespaces.get(source);
  if (namespace === undefined) {
    throw new Error(`no namespace loaded for ${source}`);
  }
  return namespace;
};

const isServiceKeyOrLayer = (value: unknown) => Context.isKey(value) || Layer.isLayer(value);

const pairs = entries
  .filter((entry) => entry.flavour === "plain")
  .map((plain) => ({
    plain,
    effect: entries.find((candidate) => candidate.key === twinKey(plain)),
  }));

const plainRoot = entries.find((entry) => entry.key === ".");

describe("package.json exports pairing", () => {
  test("every entry is driven by a real, loaded module", () => {
    expect(entries.map((entry) => entry.key)).toEqual(
      expect.arrayContaining([
        ".",
        "./effect",
        "./io",
        "./effect/io",
        "./convert",
        "./effect/convert",
      ]),
    );
    expect(entries.every((entry) => entry.sources.length > 0)).toBe(true);
    expect([...namespaces.values()].every((ns) => Object.keys(ns).length > 0)).toBe(true);
  });

  test.each(entries.map((entry) => [entry.key, entry] as const))(
    "%s has its twin in the exports map",
    (_key, entry) => {
      expect(entries.map((candidate) => candidate.key)).toContain(twinKey(entry));
    },
  );

  describe.each(
    pairs.map(({ plain, effect }) => [`${plain.key} <-> ${effect?.key}`, plain, effect] as const),
  )("%s", (_label, plain, effect) => {
    test("every plain operation has a same-named Effect export", () => {
      expect(effect).toBeDefined();
      const missing = plain.sources.flatMap((plainSource) =>
        (effect?.sources ?? []).flatMap((effectSource) =>
          Object.keys(namespaceOf(plainSource))
            .filter((name) => !(name in namespaceOf(effectSource)))
            .map((name) => `${plainSource} -> ${effectSource}: ${name}`),
        ),
      );
      expect(missing).toEqual([]);
    });

    test("every Effect export outside the core has a plain counterpart, a service key or a Layer", () => {
      const coreNames = (plainRoot?.sources ?? []).flatMap((source) =>
        Object.keys(namespaceOf(source)),
      );
      const orphans = (effect?.sources ?? []).flatMap((effectSource) =>
        plain.sources.flatMap((plainSource) =>
          Object.entries(namespaceOf(effectSource))
            .filter(([name]) => !coreNames.includes(name) && !(name in namespaceOf(plainSource)))
            .filter(([, value]) => !isServiceKeyOrLayer(value))
            // TODO(CLI-3314): `./effect` drops its deprecated IO exports.
            .filter(([name]) => effect?.key !== "./effect" || !deprecatedEffectIoNames.has(name))
            .map(([name]) => `${effectSource}: ${name}`),
        ),
      );
      expect(orphans).toEqual([]);
    });
  });
});

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type Callable = (...args: never[]) => unknown;

type CallableMismatches<Plain, Effect> = {
  [K in keyof Plain & keyof Effect]: Plain[K] extends Callable
    ? Effect[K] extends Callable
      ? never
      : K
    : Effect[K] extends Callable
      ? K
      : never;
}[keyof Plain & keyof Effect];

type ParameterMismatches<Plain, Effect> = {
  [K in keyof Plain & keyof Effect]: Plain[K] extends (...args: infer PlainArgs) => unknown
    ? Effect[K] extends (...args: infer EffectArgs) => unknown
      ? Equal<PlainArgs, EffectArgs> extends true
        ? never
        : K
      : never
    : never;
}[keyof Plain & keyof Effect];

type ReturnKindMismatches<Plain, Effect> = {
  [K in keyof Plain & keyof Effect]: Plain[K] extends (...args: never[]) => infer PlainReturn
    ? [PlainReturn] extends [Effect.Effect<unknown, unknown, unknown>]
      ? K
      : Equal<Plain[K], Effect[K]> extends true
        ? never
        : Effect[K] extends (...args: never[]) => infer EffectReturn
          ? [EffectReturn] extends [Effect.Effect<unknown, unknown, unknown>]
            ? never
            : K
          : never
    : never;
}[keyof Plain & keyof Effect];

const typeCheckedSources = [
  "core/index.ts",
  "core/effect.ts",
  "convert/index.ts",
  "convert/effect.ts",
  "io/bun.ts",
  "io/node.ts",
  "io/browser.ts",
  "io/effect.ts",
];

describe("paired operations take the same parameters", () => {
  test("the type-level checks cover every module behind the exports map", () => {
    expect([...typeCheckedSources].sort()).toEqual(
      [...new Set(entries.flatMap((entry) => entry.sources))].sort(),
    );
  });

  test("a callable export is callable on both sides", () => {
    expectTypeOf<CallableMismatches<typeof plainCore, typeof effectCore>>().toEqualTypeOf<never>();
    expectTypeOf<
      CallableMismatches<typeof plainConvert, typeof effectConvert>
    >().toEqualTypeOf<never>();
    expectTypeOf<CallableMismatches<typeof plainIoBun, typeof effectIo>>().toEqualTypeOf<never>();
    expectTypeOf<CallableMismatches<typeof plainIoNode, typeof effectIo>>().toEqualTypeOf<never>();
    expectTypeOf<
      CallableMismatches<typeof plainIoBrowser, typeof effectIo>
    >().toEqualTypeOf<never>();
  });

  test("operations that differ by flavour return an Effect only on the Effect side", () => {
    expectTypeOf<
      ReturnKindMismatches<typeof plainCore, typeof effectCore>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      ReturnKindMismatches<typeof plainConvert, typeof effectConvert>
    >().toEqualTypeOf<never>();
    expectTypeOf<ReturnKindMismatches<typeof plainIoBun, typeof effectIo>>().toEqualTypeOf<never>();
    expectTypeOf<
      ReturnKindMismatches<typeof plainIoNode, typeof effectIo>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      ReturnKindMismatches<typeof plainIoBrowser, typeof effectIo>
    >().toEqualTypeOf<never>();
  });

  test("core: . and ./effect", () => {
    expectTypeOf<ParameterMismatches<typeof plainCore, typeof effectCore>>().toEqualTypeOf<never>();
  });

  test("convert: ./convert and ./effect/convert", () => {
    expectTypeOf<
      ParameterMismatches<typeof plainConvert, typeof effectConvert>
    >().toEqualTypeOf<never>();
  });

  // TODO(CLI-3314): `./io`'s `inferFunctionsManifest` takes `cwd`, not `{ cwd }`.
  test("io: every ./io condition target and ./effect/io", () => {
    expectTypeOf<
      ParameterMismatches<typeof plainIoBun, typeof effectIo>
    >().toEqualTypeOf<"inferFunctionsManifest">();
    expectTypeOf<
      ParameterMismatches<typeof plainIoNode, typeof effectIo>
    >().toEqualTypeOf<"inferFunctionsManifest">();
    expectTypeOf<
      ParameterMismatches<typeof plainIoBrowser, typeof effectIo>
    >().toEqualTypeOf<"inferFunctionsManifest">();
  });
});
