import * as Platform from "../../src/shared/runtime/platform.ts";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Buffer } from "node:buffer";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Baseline, normalizeStdout } from "./machine-output.ts";
import { runCase, type ScenarioCase } from "./scenario.ts";
import { migrationHistoryFailures } from "./migration-history.scenario.ts";
import { scenarios } from "./scenarios.ts";
import { configOperations } from "./config.scenario.ts";
import { login } from "./association.scenario.ts";
import { migrationNew } from "./migration-new.scenario.ts";
import { link } from "./link.scenario.ts";
import { normalizeLinkStackOutput } from "./link-stack-output.ts";
import {
  branchesSelector,
  branchesSelectorFailures,
  branchesUpdateStandalone,
} from "./branches-selector.scenario.ts";
import { branchProvisioning } from "./branch-provisioning.scenario.ts";
import { networkRestrictions } from "./network-restrictions.scenario.ts";
import { postgresConfig, postgresConfigMixedFailures } from "./postgres-config.scenario.ts";
import { sslEnforcement } from "./ssl-enforcement.scenario.ts";
import { snippets } from "./snippets.scenario.ts";
import { sso, ssoFailures } from "./sso.scenario.ts";
import { networkBansGet, networkBansRemove } from "./network-bans.scenario.ts";
import { backupsRestore } from "./destructive-projects.scenario.ts";
import { hostedInventory } from "./hosted-inventory.scenario.ts";
import { projectsApiKeys } from "./projects-api-keys.scenario.ts";
import { encryption } from "./encryption.scenario.ts";
import { inventoryVariants } from "./inventory-variants.scenario.ts";
import { projectsList, projectsListRaw } from "./projects-list.scenario.ts";
import {
  functionsDelete,
  functionsDeploy,
  functionsDownload,
  functionsDownloadRemoved,
} from "./functions.scenario.ts";

const binaryUrl = new URL(
  process.platform === "win32" ? "../../dist/supabase.exe" : "../../dist/supabase",
  import.meta.url,
);
/** The branch `region` field as JSON, YAML, TOML and env output encode it. */
const branchRegionField =
  /"region":"us-east-1",|^ *(?:"region": "us-east-1",|region: us-east-1|Region = "us-east-1"|REGION="us-east-1")\n/gm;

const decodeBaseline = Schema.decodeUnknownEffect(Schema.fromJsonString(Baseline));

it.live("refuses to record a baseline in CI before processing arguments", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [fileURLToPath(import.meta.resolve("./record.ts"))], {
        extendEnv: false,
        env: { CI: "true", NO_COLOR: "1" },
      }),
    );
    const [code, stdout, stderr] = yield* Effect.all(
      [child.exitCode, Stream.runCollect(child.stdout), Stream.runCollect(child.stderr)],
      { concurrency: "unbounded" },
    );
    yield* Effect.annotateCurrentSpan({ "process.exit_code": code });
    expect(code).toBe(1);
    expect(Buffer.concat([...stdout, ...stderr]).toString("utf8")).toContain(
      "Baseline recording is local only; CI must verify.",
    );
  }).pipe(
    Effect.withSpan("MigrationCompat.checkRecorderCiGuard"),
    Effect.scoped,
    Effect.provide(Platform.layer),
  ),
);

it.live.each([
  {
    scenario: functionsDelete,
    name: "json/404",
    format: "yaml",
  },
  {
    scenario: functionsDeploy,
    name: "json/upload-failure",
    format: "yaml",
  },
  {
    scenario: functionsDownload,
    name: "json/list-403",
    format: "toml",
  },
  {
    scenario: functionsDownloadRemoved,
    name: "json/all",
    format: "toml",
  },
] as const)(
  "$scenario.name: $name emits the same JSON error with or without -o $format",
  ({ scenario, name, format }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const testCase = scenario.cases.find((entry) => entry.name === name);
      if (testCase === undefined) return expect.fail(`Missing fixture ${scenario.name}/${name}`);
      const actual = yield* runCase(
        yield* path.fromFileUrl(binaryUrl),
        {
          ...scenario,
          argv: [...scenario.argv.map((arg) => (arg === "<format>" ? "json" : arg)), "-o", format],
        },
        { ...testCase, format: "json" },
      );
      const fs = yield* FileSystem.FileSystem;
      const baselinePath = yield* path.fromFileUrl(
        new URL(`${scenario.name}.baseline.json`, import.meta.url),
      );
      const baseline = yield* decodeBaseline(yield* fs.readFileString(baselinePath));
      const expected = baseline.cases[name];
      if (!expected) return expect.fail(`Missing baseline for ${scenario.name}/${name}`);
      expect(actual.exitCode).toBe(expected.exitCode);
      expect(actual.stdout).toBe(expected.stdout);
    }).pipe(Effect.provide(Platform.layer)),
);

const fixtureTest = (testCase: ScenarioCase) =>
  it.live.skipIf(process.platform === "win32" && testCase.history !== undefined);

for (const { code, ...testCase } of migrationHistoryFailures.cases) {
  fixtureTest(testCase)(testCase.name, () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const actual = yield* runCase(
        yield* path.fromFileUrl(binaryUrl),
        migrationHistoryFailures,
        testCase,
      );
      expect(JSON.parse(actual.stdout)).toMatchObject({ _tag: "Error", error: { code } });
    }).pipe(Effect.provide(Platform.layer)),
  );
}

for (const scenario of scenarios) {
  for (const testCase of scenario.cases) {
    fixtureTest(testCase)(
      `${scenario.name}: ${testCase.name} verifies the historical output contract`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baselinePath = yield* path.fromFileUrl(
            new URL(`${scenario.name}.baseline.json`, import.meta.url),
          );
          const baseline = yield* decodeBaseline(yield* fs.readFileString(baselinePath));
          expect(baseline.argv).toEqual(scenario.argv);
          expect(Object.keys(baseline.cases).sort()).toEqual(
            scenario.cases.map(({ name }) => name).sort(),
          );
          const expected = baseline.cases[testCase.name];
          if (!expected)
            return expect.fail(`Missing baseline for ${scenario.name}/${testCase.name}`);
          const actual = yield* runCase(yield* path.fromFileUrl(binaryUrl), scenario, testCase);
          expect(actual.exitCode).toBe(expected.exitCode);
          expect(actual.requests).toEqual(expected.requests);
          if (
            (scenario === snippets &&
              /^(list|download)\/stream-json\/missing-token$/.test(testCase.name)) ||
            (scenario === ssoFailures && testCase.name.endsWith("/stream-json/missing-token")) ||
            (scenario === configOperations &&
              /^stream-json\/(diff|pull|push)-missing-token$/.test(testCase.name))
          ) {
            // Only the sign-up hint moves to stderr. See the approved cases in README.md.
            const [log, error, ...rest] = normalizeStdout(testCase.format, expected.stdout).split(
              "\n",
            );
            const hint = JSON.parse(log ?? "");
            expect(hint).toMatchObject({ type: "log", level: "info", message: expect.any(String) });
            expect(expected.stderr).toBe("");
            expect(actual.stderr).toBe(
              `${hint.message.replace(/127\.0\.0\.1:\d+\/sign-up/, "127.0.0.1:0/sign-up")}\n`,
            );
            expect(rest).toEqual([""]);
            expect(normalizeStdout(testCase.format, actual.stdout)).toBe(`${error}\n`);
            return;
          }
          if (scenario === link && testCase.stack) {
            const compare = ({ stdout, stderr }: Pick<typeof actual, "stdout" | "stderr">) =>
              normalizeLinkStackOutput(
                testCase.format,
                normalizeStdout(testCase.format, stdout),
                stderr,
              );
            expect(compare(actual)).toEqual(compare(expected));
            return;
          }
          if (
            scenario === inventoryVariants &&
            testCase.name === `logs/alias-before-legacy-output/${testCase.format}`
          ) {
            // The executor rejects -o before the handler can warn about --stack-id.
            expect(expected.stderr).toBe(
              "Flag --stack-id has been deprecated, use --stack instead.\n",
            );
            expect(actual.stderr).toBe("");
          } else if (
            scenario === projectsList ||
            scenario === projectsListRaw ||
            (scenario === inventoryVariants && testCase.name.startsWith("projects/"))
          ) {
            /* See README.md's approved `projects list` difference. */
            expect(actual.stderr).toBe(
              expected.stderr.replace("Cannot find project ref. Have you run supabase link?\n", ""),
            );
          } else {
            expect(actual.stderr).toBe(expected.stderr);
          }
          if (scenario === login && testCase.name === `${testCase.format}-profile-write-failure`) {
            // See README.md's approved login difference. Drop only the premature success record.
            const [success, error, end, extra] = normalizeStdout(
              testCase.format,
              expected.stdout,
              testCase.jsonSequence,
            ).split("\n");
            const successCase = baseline.cases[`${testCase.format}-env-token`];
            if (!successCase)
              return expect.fail(`Missing login success baseline for ${testCase.format}`);
            expect(`${success}\n`).toBe(normalizeStdout(testCase.format, successCase.stdout));
            expect(error).toContain('"code":"ProfileSaveError"');
            expect(end).toBe("");
            expect(extra).toBeUndefined();
            expect(normalizeStdout(testCase.format, actual.stdout)).toBe(`${error}\n`);
          } else if (
            (scenario === branchesSelector &&
              testCase.name === `update/${testCase.format}/403/yaml`) ||
            (scenario === branchesSelectorFailures && !testCase.name.endsWith("/pretty"))
          ) {
            // Mixed-format errors now include the same target as plain errors.
            const target =
              '{"kind":"linked","project_ref":"bbbbbbbbbbbbbbbbbbbb","environment":"unverified"}';
            const normalized = (stdout: string) => normalizeStdout(testCase.format, stdout);
            expect(normalized(actual.stdout)).toBe(
              normalized(expected.stdout).replace(/^\{/, `{"target":${target},`),
            );
          } else if (
            scenario === networkRestrictions &&
            /^append\/(json|stream-json)\/empty-(timestamp|both-timestamps|applied-at)$/.test(
              testCase.name,
            )
          ) {
            const historical = normalizeStdout(testCase.format, expected.stdout);
            const updated = '"updated_at":"2026-01-01T00:00:00Z"';
            const applied = '"applied_at":"2026-01-02T00:00:00Z"';
            const timestamp = testCase.name.endsWith("/empty-both-timestamps")
              ? `${updated},${applied}`
              : testCase.name.endsWith("/empty-applied-at")
                ? applied
                : updated;
            const status = '"status":"applied"';
            expect(historical).toContain(`${timestamp},${status}`);
            const reordered = historical.replace(
              `${timestamp},${status}`,
              `${status},${timestamp}`,
            );
            expect([historical, reordered]).toContain(
              normalizeStdout(testCase.format, actual.stdout),
            );
          } else if (
            (scenario === snippets &&
              (/^(list|download)\/(json|stream-json)\/mixed-denied$/.test(testCase.name) ||
                /^list\/(json|stream-json)\/(invalid|toml-error)$/.test(testCase.name))) ||
            (scenario === configOperations &&
              testCase.name === `${testCase.format}/push-mixed-denied`) ||
            (scenario === networkRestrictions &&
              /^(get|replace|append)\/(json|stream-json)\/mixed-denied$/.test(testCase.name)) ||
            ((scenario === postgresConfig || scenario === postgresConfigMixedFailures) &&
              /^(get|update|delete)\/(json|stream-json)\/mixed-denied(\/(json|toml|env))?$/.test(
                testCase.name,
              )) ||
            (scenario === sso &&
              (/^(list|show|add|update|remove)\/(json|stream-json)\/mixed-denied$/.test(
                testCase.name,
              ) ||
                /^show\/(json|stream-json)\/env$/.test(testCase.name))) ||
            (scenario === sslEnforcement &&
              /^(get|update)\/(json|stream-json)\/mixed-denied$/.test(testCase.name)) ||
            (scenario === networkBansGet &&
              /^(json|stream-json)\/(mixed-denied|raw-env|env-denied)$/.test(testCase.name)) ||
            (scenario === networkBansRemove &&
              testCase.name === `${testCase.format}/mixed-denied`) ||
            (scenario === backupsRestore &&
              /^(json|stream-json)\/denied\/(json|yaml)$/.test(testCase.name)) ||
            (scenario === hostedInventory &&
              (testCase.name === "branches/denied/yaml-stream-json" ||
                /^(branches|functions|secrets)\/env\/(json|stream-json)$/.test(testCase.name))) ||
            (scenario === projectsApiKeys &&
              (testCase.name === "json/denied" || testCase.name === "stream-json/denied"))
          ) {
            // Managed failure delivery adds target; all other envelope bytes stay unchanged.
            const historical = normalizeStdout(testCase.format, expected.stdout);
            const target = {
              kind: "linked",
              project_ref: "abcdefghijklmnopqrst",
              environment: "unverified",
            };
            expect(normalizeStdout(testCase.format, actual.stdout)).toBe(
              historical.replace(/^\{/, `{"target":${JSON.stringify(target)},`),
            );
          } else if (
            scenario === projectsApiKeys &&
            testCase.name === `${testCase.format}/unlinked`
          ) {
            // #8116 added a suggestion to ProjectRefNotLinkedError after the capture.
            const historical = normalizeStdout(testCase.format, expected.stdout);
            const message = '"message":"Cannot find project ref. Have you run supabase link?"';
            expect(historical).toContain(message);
            expect(normalizeStdout(testCase.format, actual.stdout)).toBe(
              historical.replace(
                message,
                `${message},"suggestion":"Pass --remote=<ref>, or run supabase link <ref>."`,
              ),
            );
          } else if (scenario === migrationNew && testCase.name.endsWith("/invalid-name")) {
            // See README.md's approved `migration new` difference. Only the diagnostic text changed.
            const oldText = "must not escape the supabase/migrations directory";
            const newText = JSON.stringify(
              'must not contain "/" or "\\"; migrations cannot be nested in subdirectories',
            ).slice(1, -1);
            expect(expected.stdout).toContain(oldText);
            expect(normalizeStdout(testCase.format, actual.stdout, testCase.jsonSequence)).toBe(
              normalizeStdout(
                testCase.format,
                expected.stdout.replace(oldText, newText),
                testCase.jsonSequence,
              ),
            );
          } else if (
            (scenario === branchesSelector && /^update\/.*\/200\//.test(testCase.name)) ||
            (scenario === branchesUpdateStandalone &&
              testCase.name === "update/default/200/json") ||
            (scenario === branchProvisioning &&
              /^create\/((success|mixed)\/(json|stream-json)|legacy\/(json|yaml|toml|env)|agent|pretty-stream)$/.test(
                testCase.name,
              )) ||
            (scenario === hostedInventory &&
              /^branches\/(raw\/)?populated\/(json|stream-json|yaml|toml)$/.test(testCase.name))
          ) {
            // See README.md's approved branch region difference. Only the added field is removed.
            const output = normalizeStdout(testCase.format, actual.stdout, testCase.jsonSequence);
            const historical = output.replace(branchRegionField, "");
            expect(historical).not.toBe(output);
            expect(historical).toBe(
              normalizeStdout(testCase.format, expected.stdout, testCase.jsonSequence),
            );
          } else if (
            scenario === encryption &&
            testCase.name === `get-root-key/${testCase.format}/ok`
          ) {
            // See README.md's approved `encryption get-root-key` difference. Only the key is masked.
            const key = "synthetic-fixture-key";
            const historical = normalizeStdout(
              testCase.format,
              expected.stdout,
              testCase.jsonSequence,
            );
            const current = normalizeStdout(testCase.format, actual.stdout, testCase.jsonSequence);
            expect(historical).toContain(key);
            expect(current).toBe(historical.replace(key, "******"));
          } else {
            expect(normalizeStdout(testCase.format, actual.stdout, testCase.jsonSequence)).toBe(
              normalizeStdout(testCase.format, expected.stdout, testCase.jsonSequence),
            );
          }
        }).pipe(Effect.provide(Platform.layer)),
    );
  }
}
