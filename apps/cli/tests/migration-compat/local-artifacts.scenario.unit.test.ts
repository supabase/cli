import { expect, it } from "@effect/vitest";
import { Effect, Path } from "effect";
import { win32PathLayer } from "../../src/shared/runtime/platform.ts";
import { inspectReport, testNew } from "./local-artifacts.scenario.ts";

for (const format of ["json", "stream-json"]) {
  const record = (data: unknown) =>
    JSON.stringify(format === "json" ? data : { type: "result", data }) + "\n";

  it.effect(`${format} normalizes Windows scaffold paths and preserves other backslashes`, () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = "supabase/tests";
      for (const [name, value] of Object.entries({
        default: { path: `${dir}/compat_test.sql` },
        nested: { path: `${dir}/nested/compat_test.sql` },
        invalid: { error: { message: `must not escape the ${dir} directory` } },
        exists: { error: { message: `${dir}/compat_test.sql already exists.` } },
      })) {
        const normalize = testNew.cases.find(
          (c) => c.name === `${format}/${name}`,
        )?.normalizeStdout;
        if (!normalize) return expect.fail(`Missing normalizer for ${name}`);
        const expected = record({ ...value, other: "a\\b" });
        expect(normalize(expected.replaceAll("/", "\\\\"), "C:\\temp", path)).toBe(expected);
      }
    }).pipe(Effect.provide(win32PathLayer)),
  );

  it.effect(`${format} normalizes the Windows directory and every CSV separator`, () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const normalize = inspectReport.cases.find(
        (c) => c.name === `${format}/success`,
      )?.normalizeStdout;
      if (!normalize) return expect.fail("Missing report normalizer");
      const report = (outputDir: string, sep: string) =>
        record({
          outputDir,
          files: ["bloat.csv", "locks.csv"].map((name) => ({ path: outputDir + sep + name })),
          rules: [{ status: "a\\b" }],
        });
      const input = report("C:\\temp\\2026-12-28", "\\");
      expect(normalize(input, "C:\\temp", path)).toBe(report("<workdir>/<date>", "/"));
    }).pipe(Effect.provide(win32PathLayer)),
  );
}
