import * as Platform from "../../../shared/runtime/platform.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  Tracer,
} from "effect";

import {
  mockTelemetryStateLayer,
  useTempWorkdir,
} from "../../../../tests/helpers/command-mocks.ts";
import {
  mockContextualAnalytics,
  mockOutput,
  mockProcessControl,
  mockRuntimeInfo,
  processEnvLayer,
} from "../../../../tests/helpers/mocks.ts";
import { OutputFlag, WorkdirFlag } from "../../../command-internal/global-flags.ts";
import { OutputFlagPolicy } from "../../../command-internal/output-flag-policy.ts";
import { commandSearchLayer } from "../../../command-search/command-search.layer.ts";
import { CommandSearch } from "../../../command-search/command-search.service.ts";
import type { SearchIndexLoadError } from "../../../command-search/errors.ts";
import { entry, shardsOf } from "../../../command-search/engine/engine.test-helper.ts";
import { makeCommandSearch } from "../../../command-search/make-command-search.ts";
import type { OutputFormat } from "../../../shared/output/types.ts";
import {
  EventCommandExecuted,
  PropSearchConfident,
  PropSearchResultCount,
} from "../../../shared/telemetry/event-catalog.ts";
import { helpSearchCommand } from "./search.command.ts";
import { formatHelpSearch } from "./search.format.ts";
import { HelpSearchResult } from "./search.result.ts";
import { runHelpSearch } from "./search.test-helper.ts";

const CANARY = "zebracornquux";

const fixtureSearch = Layer.effect(
  CommandSearch,
  makeCommandSearch(
    shardsOf([
      entry("branches create", {
        summary: "Create a preview branch",
        target: "hosted",
        impact: { default: "write" },
        flags: [{ name: "with-data", description: "Clone data from the parent project" }],
        hints: { intents: ["create a preview branch"], keywords: [] },
      }),
      entry("warehouse query", {
        summary: "Query the data warehouse",
        target: "hosted",
        gate: "warehouse",
        stability: "experimental",
        hints: { intents: ["run sql against the warehouse"], keywords: [] },
      }),
      entry("start", {
        summary: "Start the legacy containers",
        target: "local-only",
        selection: "legacy",
        hints: { intents: ["start local development"], keywords: [] },
      }),
      entry("start", {
        summary: "Start the local stack",
        target: "local-only",
        selection: "stack",
        stability: "experimental",
        hints: { intents: ["start local development"], keywords: [] },
      }),
    ]),
  ),
);

/** Commands with a flag that lowers what they change, and one that raises it. */
const impactSearch = Layer.effect(
  CommandSearch,
  makeCommandSearch(
    shardsOf([
      entry("db push", {
        summary: "Push new migrations to the remote database",
        target: "hosted",
        impact: { default: "destructive", when: [{ flag: "dry-run", impact: "read" }] },
        flags: [
          { name: "dry-run", description: "Only print the plan" },
          { name: "include-seed", description: "Also run the seed file" },
        ],
        hints: { intents: ["apply migrations to the remote database"], keywords: [] },
      }),
      entry("functions deploy", {
        summary: "Deploy Edge Functions to the hosted project",
        target: "hosted",
        impact: { default: "write", when: [{ flag: "prune", impact: "destructive" }] },
        flags: [
          { name: "prune", description: "Delete functions that are not in the local project" },
        ],
        hints: { intents: ["deploy functions to the hosted project"], keywords: [] },
      }),
    ]),
  ),
);

const outputFlagPolicy = Layer.succeed(
  OutputFlagPolicy,
  Option.getOrThrow(Context.getOption(helpSearchCommand.annotations, OutputFlagPolicy)),
);

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Option.match(Cause.findErrorOption(exit.cause), {
        onNone: () => "no typed error",
        onSome: (error) => (Predicate.hasProperty(error, "_tag") ? error._tag : "untagged"),
      })
    : "success";

const executedEvent = (analytics: {
  readonly captured: ReadonlyArray<{ event: string; properties: Record<string, unknown> }>;
}) => analytics.captured.find(({ event }) => event === EventCommandExecuted);

const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(HelpSearchResult));
const decodeData = Schema.decodeUnknownEffect(HelpSearchResult);

const workdir = useTempWorkdir("supabase-help-search-int-");

const writeConfig = (toml: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.join(workdir.current, "supabase"), { recursive: true });
    yield* fs.writeFileString(path.join(workdir.current, "supabase", "config.toml"), toml);
  }).pipe(Effect.provide(Platform.layer));

interface RunOptions {
  readonly format?: OutputFormat;
  readonly limit?: number;
  readonly search?: Layer.Layer<CommandSearch, SearchIndexLoadError>;
  readonly outputFlag?: "json";
  readonly env?: Readonly<Record<string, string>>;
}

const run = (words: string, options: RunOptions = {}) =>
  Effect.gen(function* () {
    const out = mockOutput({ format: options.format ?? "json" });
    const analytics = mockContextualAnalytics();
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(spanOptions) {
        const span = new Tracer.NativeSpan(spanOptions);
        spans.push(span);
        return span;
      },
    });
    const exit = yield* runHelpSearch(
      { task: words.split(" "), limit: options.limit ?? 5 },
      options.search ?? fixtureSearch,
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          out.layer,
          analytics.layer,
          mockTelemetryStateLayer,
          mockProcessControl().layer,
          mockRuntimeInfo({ cwd: workdir.current, homeDir: workdir.current }),
          Layer.succeed(WorkdirFlag, Option.none()),
          Layer.succeed(OutputFlag, Option.fromNullishOr(options.outputFlag)),
          processEnvLayer(options.env ?? {}),
          outputFlagPolicy,
          Platform.layer,
          Platform.cryptoLayer,
        ),
      ),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.exit,
    );
    return { exit, out, analytics, spans };
  });

describe("help search", () => {
  it.effect(
    "writes the same HelpSearchResult as json and as the data of the stream-json result",
    () =>
      Effect.gen(function* () {
        const json = yield* run("create a preview branch with data", { format: "json" });
        const stream = yield* run("create a preview branch with data", { format: "stream-json" });

        const fromJson = yield* decodeResult(json.out.stdoutText);
        const [event] = stream.out.events;
        expect(event?.type).toBe("result");
        expect(yield* decodeData(event?.type === "result" ? event.data : undefined)).toEqual(
          fromJson,
        );
        expect(fromJson.matches[0]).toEqual({
          path: ["branches", "create"],
          command: "supabase branches create",
          summary: "Create a preview branch",
          runnable: true,
          target: "hosted",
          effect: "write",
          stability: "stable",
          availability: { enabled: true, requires: null, enable: null },
          flags: [{ name: "with-data", summary: "Clone data from the parent project" }],
        });
      }),
  );

  it.effect("renders text from the result, with no JSON on stdout", () =>
    Effect.gen(function* () {
      const text = yield* run("create a preview branch with data", { format: "text" });
      const json = yield* run("create a preview branch with data", { format: "json" });

      expect(Exit.isSuccess(text.exit)).toBe(true);
      expect(text.out.stdoutText).toBe(formatHelpSearch(yield* decodeResult(json.out.stdoutText)));
    }),
  );

  it.effect.each([
    { case: "no match", words: "bake a cake", matches: 0, confident: false },
    { case: "a match it is not confident of", words: "preview", matches: 1, confident: false },
    { case: "blank words", words: " ", matches: 0, confident: false },
  ])(
    "succeeds with the one result shape for $case, and records its outcome",
    ({ words, matches, confident }) =>
      Effect.gen(function* () {
        const { exit, out, analytics } = yield* run(words);

        expect(Exit.isSuccess(exit)).toBe(true);
        const result = yield* decodeResult(out.stdoutText);
        expect(result.matches).toHaveLength(matches);
        expect(result.confident).toBe(confident);
        expect(executedEvent(analytics)?.properties).toMatchObject({
          [PropSearchResultCount]: matches,
          [PropSearchConfident]: confident,
        });
      }),
  );

  it.effect.each([
    {
      case: "its default",
      words: "apply migrations to the remote database",
      path: ["db", "push"],
      flag: undefined,
      effect: "destructive",
    },
    {
      case: "its default, not a lower one, with a suggested --dry-run",
      words: "apply migrations to the remote database as a dry run",
      path: ["db", "push"],
      flag: "dry-run",
      effect: "destructive",
    },
    {
      case: "a higher one with a suggested --prune",
      words: "deploy functions to the hosted project and prune old ones",
      path: ["functions", "deploy"],
      flag: "prune",
      effect: "destructive",
    },
  ])("reports $case", ({ words, path, flag, effect }) =>
    Effect.gen(function* () {
      const { out } = yield* run(words, { search: impactSearch });

      const match = (yield* decodeResult(out.stdoutText)).matches.find(
        (candidate) => candidate.path.join(" ") === path.join(" "),
      );
      expect(match?.flags.map(({ name }) => name) ?? []).toEqual(flag === undefined ? [] : [flag]);
      expect(match?.effect).toBe(effect);
    }),
  );

  // A word the task shares with `--dry-run` must not label a destructive command `read`.
  it.effect.each([
    { words: "push migrations", path: ["db", "push"] },
    { words: "remove a secret", path: ["secrets", "unset"] },
  ])(
    "labels $path.0 $path.1 destructive for '$words' on the committed surface",
    ({ words, path }) =>
      Effect.gen(function* () {
        const { out } = yield* run(words, { search: commandSearchLayer });

        const match = (yield* decodeResult(out.stdoutText)).matches.find(
          (candidate) => candidate.path.join(" ") === path.join(" "),
        );
        expect(match?.effect).toBe("destructive");
      }),
  );

  it.effect(
    "returns at most --limit matches, branches create first, from the committed surface",
    () =>
      Effect.gen(function* () {
        const { out } = yield* run("create a preview branch", {
          limit: 2,
          search: commandSearchLayer,
        });

        const result = yield* decodeResult(out.stdoutText);
        expect(result.matches).toHaveLength(2);
        expect(result.matches[0]?.path).toEqual(["branches", "create"]);
      }),
  );

  it.effect.each([
    { case: "off", config: "", enabled: false },
    { case: "on", config: "[experimental.warehouse]\nenabled = true\n", enabled: true },
  ])(
    "reports a gated command's availability with its gate $case in the project config",
    ({ config, enabled }) =>
      Effect.gen(function* () {
        yield* writeConfig(`project_id = "demo"\n${config}`);

        const { out } = yield* run("query the warehouse");

        const [match] = (yield* decodeResult(out.stdoutText)).matches;
        expect(match?.path).toEqual(["warehouse", "query"]);
        expect(match?.stability).toBe("experimental");
        expect(match?.availability.enabled).toBe(enabled);
        expect(match?.availability.requires).toBe("experimental.warehouse");
        if (enabled) {
          expect(match?.availability.enable).toBeNull();
        } else {
          expect(match?.availability.enable).toContain("supabase/config.toml");
          expect(match?.availability.enable).toContain("SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED=1");
        }
      }),
  );

  it.effect.each([
    { backend: "legacy", config: "", summary: "Start the legacy containers" },
    {
      backend: "stack",
      config: "[experimental.stack]\nenabled = true\n",
      summary: "Start the local stack",
    },
  ])(
    "returns only the $backend variant of a command under the $backend backend",
    ({ config, summary }) =>
      Effect.gen(function* () {
        yield* writeConfig(`project_id = "demo"\n${config}`);

        const { out } = yield* run("start local development");

        const result = yield* decodeResult(out.stdoutText);
        expect(result.matches.map((match) => match.summary)).toEqual([summary]);
      }),
  );

  it.effect.each([
    { format: "text", words: "query the warehouse", warnings: 1 },
    { format: "json", words: "query the warehouse", warnings: 0 },
    { format: "text", words: "create a preview branch", warnings: 0 },
  ] as const)(
    "succeeds when an opt-in setting cannot be read, with $warnings warning in $format for $words",
    ({ format, words, warnings }) =>
      Effect.gen(function* () {
        const { exit, out } = yield* run(words, {
          format,
          env: { SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "bogus" },
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(out.stderrText.match(/^Warning: /gm) ?? []).toHaveLength(warnings);
        if (format === "json") {
          const [match] = (yield* decodeResult(out.stdoutText)).matches;
          expect(match?.availability.enabled).toBe(false);
        }
      }),
  );

  it.effect("keeps the stack backend when an unrelated opt-in setting cannot be read", () =>
    Effect.gen(function* () {
      yield* writeConfig(`project_id = "demo"\n[experimental.stack]\nenabled = true\n`);

      const { out } = yield* run("start local development", {
        format: "text",
        env: { SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED: "bogus" },
      });

      expect(out.stdoutText).toContain("Start the local stack");
      expect(out.stderrText).toBe("");
    }),
  );

  it.effect.each([
    { format: "text", warnings: 1 },
    { format: "json", warnings: 0 },
  ] as const)(
    "falls back to the default backend's variant when the backend setting cannot be read, with $warnings warning in $format",
    ({ format, warnings }) =>
      Effect.gen(function* () {
        const { exit, out } = yield* run("start local development", {
          format,
          env: { SUPABASE_EXPERIMENTAL_STACK_ENABLED: "bogus" },
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(out.stderrText.match(/^Warning: /gm) ?? []).toHaveLength(warnings);
        if (format === "json") {
          const result = yield* decodeResult(out.stdoutText);
          expect(result.matches.map((match) => match.summary)).toEqual([
            "Start the legacy containers",
          ]);
        }
      }),
  );

  it.effect.each(["json", "stream-json"] as const)(
    "delivers an out-of-range --limit as HelpSearchLimitError in %s, with no result",
    (format) =>
      Effect.gen(function* () {
        const { exit, out } = yield* run("create a preview branch", { format, limit: 11 });

        expect(Exit.isFailure(exit)).toBe(true);
        expect(out.failures.map(({ code }) => code)).toEqual(["HelpSearchLimitError"]);
        expect(out.stdoutText).toBe("");
        expect(out.events.filter(({ type }) => type === "result")).toEqual([]);
      }),
  );

  it.effect("fails an out-of-range --limit in text with nothing on stdout", () =>
    Effect.gen(function* () {
      const { exit, out } = yield* run("create a preview branch", { format: "text", limit: 0 });

      expect(failureTag(exit)).toBe("HelpSearchLimitError");
      expect(out.stdoutText).toBe("");
    }),
  );

  it.effect("rejects -o and points to --output-format", () =>
    Effect.gen(function* () {
      const { exit, out } = yield* run("create a preview branch", {
        format: "text",
        outputFlag: "json",
      });

      expect(failureTag(exit)).toBe("HelpSearchOutputFlagUnsupportedError");
      expect(out.stdoutText).toBe("");
    }),
  );

  it.effect("keeps the task words out of spans, telemetry, stderr and errors", () =>
    Effect.gen(function* () {
      const searched = yield* run(`${CANARY} create a preview branch`, { format: "json" });
      const rejected = yield* run(`${CANARY} create a preview branch`, { limit: 11 });

      // The executed event carries the search outcome only, and only once a search ran.
      const result = yield* decodeResult(searched.out.stdoutText);
      expect(result.matches.length).toBeGreaterThan(0);
      expect(executedEvent(searched.analytics)?.properties).toMatchObject({
        [PropSearchResultCount]: result.matches.length,
        [PropSearchConfident]: result.confident,
      });
      const rejectedEvent = executedEvent(rejected.analytics);
      expect(rejectedEvent).toBeDefined();
      expect(rejectedEvent?.properties).not.toHaveProperty(PropSearchResultCount);
      expect(rejectedEvent?.properties).not.toHaveProperty(PropSearchConfident);

      const handlerSpan = searched.spans.find((span) => span.name === "help.search");
      expect(Object.fromEntries(handlerSpan?.attributes ?? [])).toMatchObject({
        "search.limit": 5,
        "search.result_count": expect.any(Number),
      });
      expect(searched.analytics.captured.length).toBeGreaterThan(0);
      const recorded = JSON.stringify([
        ...[searched, rejected].flatMap(({ spans }) =>
          spans.map((span) => [span.name, Object.fromEntries(span.attributes)]),
        ),
        searched.analytics.captured,
        rejected.analytics.captured,
        searched.out.stderrText,
        rejected.out.failures,
      ]);
      expect(recorded).not.toContain(CANARY);
      // Words the engine matches, and the path it returns, stay out too.
      expect(recorded).not.toMatch(/preview|branches/);
    }),
  );
});
