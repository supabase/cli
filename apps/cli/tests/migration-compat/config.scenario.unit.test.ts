import { expect, it } from "@effect/vitest";
import { Effect, Path } from "effect";
import { configOperations } from "./config.scenario.ts";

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
