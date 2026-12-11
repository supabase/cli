import { expect, it } from "@effect/vitest";
import { Effect, Path } from "effect";
import { storage } from "./storage.scenario.ts";

it.effect.each(["upload/json/200", "download/stream-json/200"])(
  "%s normalizes escaped local paths without changing surrounding bytes",
  (name) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const normalize = storage.cases.find((testCase) => testCase.name === name)?.normalizeStdout;
      if (!normalize) return expect.fail(`Missing stdout normalizer for ${name}`);
      const workdir = '/tmp/storage-"quote"-\\backslash-\nnewline';
      const input = path.join(workdir, "input.txt");
      const output = path.join(workdir, "output.txt");
      const note = JSON.stringify(`keep ${input} and ${output} here`);
      const stdout = `{ "input": ${JSON.stringify(input)},  "output": ${JSON.stringify(output)}, "note": ${note} }\n`;
      expect(normalize(stdout, workdir, path)).toBe(
        `{ "input": "<workdir>/input.txt",  "output": "<workdir>/output.txt", "note": ${note} }\n`,
      );
    }).pipe(Effect.provide(Path.layer)),
);
