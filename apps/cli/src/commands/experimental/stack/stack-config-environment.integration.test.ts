import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer } from "effect";
import type { ServiceCreationInput } from "@supabase/stack/effect";
import { orioledbVersions } from "@supabase/stack/internal/artifacts";
import { runtimeInfoLayer } from "../../../shared/runtime/runtime-info.layer.ts";

import { mockCommandSettings, withEnvVar } from "../../../../tests/helpers/command-mocks.ts";
import { loadStackConfig } from "../../../command-internal/stack-config.ts";
import { createStackConfigProject } from "../../../../tests/helpers/stack-config.ts";
import { cliConfigValuesTestLayer } from "../../../../tests/helpers/config-values-layer.ts";

const project = (
  config: string,
  options: { readonly rootEnv?: string; readonly supabaseEnv?: string } = {},
) =>
  createStackConfigProject(config, {
    prefix: "supabase-stack-config-env-",
    ...options,
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));

const load = (projectRoot: string) =>
  loadStackConfig(projectRoot).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        runtimeInfoLayer,
        mockCommandSettings({ workdir: projectRoot }),
        cliConfigValuesTestLayer,
      ),
    ),
  );

const withEnvironment = <A, E, R>(
  values: Readonly<Record<string, string | undefined>>,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Object.entries(values).reduce((effect, [name, value]) => withEnvVar(name, value, effect), body);

const service = (services: ReadonlyArray<ServiceCreationInput>, name: string) =>
  services.find((entry) => entry.service === name);

describe("loadStackConfig environment overrides", () => {
  it.effect("keeps malformed Functions env out of database and config preparation", () =>
    Effect.gen(function* () {
      const root = yield* project('project_id = "functions-env-malformed"\n');
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${root}/supabase/functions`, { recursive: true });
      yield* fs.writeFileString(`${root}/supabase/functions/.env`, 'BROKEN="unterminated\n');
      const config = yield* load(root);
      const creations = yield* config.creations("functions-env-malformed");
      expect(service(creations, "database")?.service).toBe("database");
    }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );

  it.effect("uses shell > supabase dotenv > project-root dotenv precedence", () =>
    Effect.gen(function* () {
      const root = yield* project(
        `project_id = "stack-config-env-precedence"
[auth]
site_url = "from-config"
`,
        {
          rootEnv: "SUPABASE_AUTH_SITE_URL=root\nAUTH_SITE_URL=root-indirect\n",
          supabaseEnv: "SUPABASE_AUTH_SITE_URL=supabase\nAUTH_SITE_URL=supabase-indirect\n",
        },
      );
      const shell = yield* withEnvVar("SUPABASE_AUTH_SITE_URL", "shell", load(root));
      expect(shell.source.auth.site_url).toBe("shell");
      const indirect = yield* withEnvVar(
        "SUPABASE_AUTH_SITE_URL",
        "env(AUTH_SITE_URL)",
        load(root),
      );
      expect(indirect.source.auth.site_url).toBe("supabase-indirect");
      const empty = yield* withEnvVar("SUPABASE_AUTH_SITE_URL", "", load(root));
      expect(empty.source.auth.site_url).toBe("from-config");
      const dotenv = yield* withEnvVar("SUPABASE_AUTH_SITE_URL", undefined, load(root));
      expect(dotenv.source.auth.site_url).toBe("supabase");
    }),
  );

  it.effect("applies env-only listener ports and leaves omitted ports automatic", () =>
    Effect.gen(function* () {
      const root = yield* project('project_id = "stack-config-env-only-ports"\n');
      const config = yield* withEnvironment(
        {
          SUPABASE_API_PORT: "54321",
          SUPABASE_DB_PORT: "54322",
          SUPABASE_ANALYTICS_PORT: "55555",
        },
        load(root),
      );
      const recipes = yield* config.creations("env-only-ports");
      expect(service(recipes, "database")?.endpoints).toEqual({ sql: { port: 54322 } });
      expect(service(recipes, "rest")?.endpoints).toEqual({ http: { port: 54321 } });
      expect(service(recipes, "analytics")?.endpoints).toEqual({ http: { port: 55555 } });
      const defaults = yield* load(root);
      const defaultRecipes = yield* defaults.creations("automatic-ports");
      expect(service(defaultRecipes, "analytics")?.endpoints).toEqual({
        http: { port: "auto" },
      });
    }),
  );

  it.effect("disables and re-enables Auth through the effective environment layer", () =>
    Effect.gen(function* () {
      const disabledRoot = yield* project('project_id = "stack-config-env-disable"\n', {
        supabaseEnv: "SUPABASE_AUTH_ENABLED=false\n",
      });
      const disabled = yield* load(disabledRoot);
      expect(disabled.source.auth.enabled).toBe(false);
      expect(
        (yield* disabled.creations("disabled")).some(({ service }) => service === "auth"),
      ).toBe(false);

      const enabledRoot = yield* project(
        `project_id = "stack-config-env-enable"
[auth]
enabled = false
`,
      );
      const enabled = yield* withEnvVar("SUPABASE_AUTH_ENABLED", "true", load(enabledRoot));
      expect(enabled.source.auth.enabled).toBe(true);
      expect((yield* enabled.creations("enabled")).some(({ service }) => service === "auth")).toBe(
        true,
      );
    }),
  );

  it.effect("reports malformed environment ports as configuration errors", () =>
    Effect.gen(function* () {
      const root = yield* project('project_id = "stack-config-env-invalid-port"\n');
      const exit = yield* withEnvVar("SUPABASE_API_PORT", "not-a-port", load(root)).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("api.port");
    }),
  );

  it.effect("applies an env-only heap limit next to the bare experimental.stack gate", () =>
    Effect.gen(function* () {
      const root = yield* project(
        'project_id = "stack-config-env-heap"\n[experimental]\nstack = true\n',
      );
      const config = yield* withEnvVar(
        "SUPABASE_EXPERIMENTAL_STACK_PGMETA_HEAP_MB",
        "512",
        load(root),
      );
      expect(config.source.experimental.stack?.enabled).toBe(true);
      const creations = yield* config.creations("stack-config-env-heap");
      expect(service(creations, "pgmeta")?.config).toEqual({ heapMb: 512 });
      expect(service(creations, "studio")?.config).not.toHaveProperty("heapMb");

      const exit = yield* withEnvVar(
        "SUPABASE_EXPERIMENTAL_STACK_PGMETA_HEAP_MB",
        "10",
        load(root),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain("SUPABASE_EXPERIMENTAL_STACK_PGMETA_HEAP_MB");
        expect(String(exit.cause)).toContain("between 64 and 65536 MiB");
      }
    }),
  );

  it.effect("keeps an env() experimental.stack gate next to an env-only heap limit", () =>
    Effect.gen(function* () {
      const root = yield* project(
        'project_id = "stack-config-env-heap-gate"\n[experimental]\nstack = "env(STACK_GATE_HEAP)"\n',
      );
      const heap = (gate: string) =>
        withEnvironment(
          { STACK_GATE_HEAP: gate, SUPABASE_EXPERIMENTAL_STACK_PGMETA_HEAP_MB: "512" },
          load(root),
        );
      const config = yield* heap("true");
      expect(config.source.experimental.stack?.enabled).toBe(true);
      const creations = yield* config.creations("stack-config-env-heap-gate");
      expect(service(creations, "pgmeta")?.config).toEqual({ heapMb: 512 });
      expect(Exit.isFailure(yield* heap("invalid").pipe(Effect.exit))).toBe(true);
    }),
  );

  it.effect("applies the OrioleDB environment override before checking the catalog", () =>
    Effect.gen(function* () {
      const root = yield* project('project_id = "stack-config-env-orioledb"\n');
      const exit = yield* withEnvVar("SUPABASE_DB_ORIOLEDB_VERSION", "17.0.0.000", load(root)).pipe(
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit))
        expect(String(exit.cause)).toContain(
          "db.orioledb_version (or SUPABASE_DB_ORIOLEDB_VERSION) = 17.0.0.000 is not an OrioleDB build this CLI ships",
        );
    }),
  );

  it.effect("rejects OrioleDB S3 settings given only through the environment", () =>
    Effect.gen(function* () {
      const [orioledb = ""] = orioledbVersions();
      const root = yield* project(
        `project_id = "stack-config-env-orioledb-s3"\n[db]\norioledb_version = "${orioledb}"\n`,
      );
      const exit = yield* withEnvVar(
        "SUPABASE_EXPERIMENTAL_S3_HOST",
        "s3.example.test",
        load(root),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit))
        expect(String(exit.cause)).toContain(
          "experimental.s3_host is unsupported by the experimental stack",
        );
    }),
  );
});
