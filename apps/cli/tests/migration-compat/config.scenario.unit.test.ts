import { expect, it } from "@effect/vitest";
import { Effect, Path } from "effect";
import { win32PathLayer } from "../../src/shared/runtime/platform.ts";
import { configOperations } from "./config.scenario.ts";

for (const format of ["json", "stream-json"]) {
  it.effect.each(["preview", "write"])(
    `${format}/pull-%s normalizes only the relative config_path`,
    (mode) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const name = `${format}/pull-${mode}`;
        const normalize = configOperations.cases.find(
          (item) => item.name === name,
        )?.normalizeStdout;
        if (!normalize) return expect.fail(`Missing stdout normalizer for ${name}`);
        const file = path.join("supabase", "config.toml");
        const record = (config_path: string) =>
          JSON.stringify({ config_path, message: file }) + "\n";
        expect(normalize(record(file), "C:\\temp", path)).toBe(record("supabase/config.toml"));
      }).pipe(Effect.provide(win32PathLayer)),
  );
  for (const direction of ["convert", "toml"]) {
    it.effect.each(["preview", "write"])(
      `${format}/${direction}-%s checks the full Windows undo warning`,
      (mode) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const name = `${format}/${direction}-${mode}`;
          const normalize = configOperations.cases.find(
            (item) => item.name === name,
          )?.normalizeStdout;
          if (!normalize) return expect.fail(`Missing stdout normalizer for ${name}`);
          const [src, dest] = direction === "convert" ? ["toml", "jsonc"] : ["jsonc", "toml"];
          const warning = (cmd: string) =>
            JSON.stringify({
              warnings: [`To undo${mode === "preview" ? " after converting" : ""}, run: ${cmd}`],
            });
          const windows = warning(
            `Move-Item -LiteralPath supabase/config.${src}.bak -Destination supabase/config.${src}; if ($?) { Remove-Item -LiteralPath supabase/config.${dest} }`,
          );
          const posix = warning(
            `mv -- supabase/config.${src}.bak supabase/config.${src} && rm -- supabase/config.${dest}`,
          );
          expect(normalize(windows, "C:\\temp", path)).toBe(posix);
          expect(() =>
            normalize(windows.replace("Remove-Item", "Remove"), "C:\\temp", path),
          ).toThrow("PowerShell");
          expect(() => normalize(posix, "C:\\temp", path)).toThrow("PowerShell");
        }).pipe(Effect.provide(win32PathLayer)),
    );
  }
}

it.effect.each(["json/validate", "stream-json/convert-preview"])(
  "%s normalizes serialized config paths without changing unrelated escapes",
  (name) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const normalize = configOperations.cases.find((item) => item.name === name)?.normalizeStdout;
      if (!normalize) return expect.fail(`Missing stdout normalizer for ${name}`);
      const serialize = (file: string) =>
        JSON.stringify({ message: `${file} to ${file}.bak`, content: "a\\b\n" }) + "\n";
      const expected = serialize("<workdir>/supabase/config.toml");
      expect(
        normalize(serialize("C:\\temp\\fixture\\supabase\\config.toml"), "C:\\temp\\fixture", path),
      ).toBe(expected);
      expect(
        normalize(serialize('/private/tmp/"fixture"/supabase/config.toml'), '/tmp/"fixture"', path),
      ).toBe(expected);
    }).pipe(Effect.provide(Path.layer)),
);
