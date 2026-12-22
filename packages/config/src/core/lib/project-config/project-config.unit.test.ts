import { describe, expect, test } from "vitest";
import { CliConfigSchema } from "../cli-config/base.ts";
import type { LoadedCliConfig } from "../cli-config/config-document.ts";
import { ProjectConfigParseError } from "../errors.ts";
import { isSecretPath, secretPathPatterns } from "../resolve/secret-paths.ts";
import { getDefaultCliConfig, omitDefaultValues, subtractCliConfig } from "../cli-config/sparse.ts";
import type { EffectiveConfig } from "../cli-config/sparse.ts";
import { DateTime, Schema } from "effect";
import {
  attachApiResponse,
  comparableProjectConfigPaths,
  DISABLED_SENTINEL_PRUNES,
  fromApiProjectConfig,
  fromConfigDocument,
  isComparableProjectConfigPath,
  toProjectConfig,
  unmappedApiFields,
  type ProjectConfig,
  type ReadonlyJsonValue,
} from "./project-config.ts";
import { DOCUMENT_ONLY_LOCAL_PATHS } from "./hosted-sections.ts";

const decodeCliConfig = Schema.decodeUnknownSync(CliConfigSchema);

/**
 * A realistic v2 `data.attributes` payload exercising every mapped section plus at least one
 * known-but-unmapped field per section, one whole unmapped section (`new_service`), and two
 * metadata-shaped keys (`$weird`, `_private`) inside `api`.
 */
const fullAttributesFixture: Record<string, unknown> = {
  database: {
    major_version: 17,
    ssl_enforced: true,
    network_restrictions: {
      entitlement: "allowed",
      status: "applied",
      allowed_cidrs: [
        { address: "1.2.3.4/32", type: "v4" },
        { address: "::/0", type: "v6" },
      ],
      updated_at: "2026-01-01T00:00:00Z",
      applied_at: "2026-01-01T00:05:00Z",
    },
    postgres_settings: {
      effective_cache_size: "4GB",
      statement_timeout: "30000ms",
      max_connections: -1,
      track_commit_timestamp: true,
      log_checkpoints: true,
    },
  },
  pooler: {
    pool_mode: "transaction",
    ignore_startup_parameters: "extra_float_digits",
    server_idle_timeout: 600,
    server_lifetime: 3600,
    query_wait_timeout: 120,
    reserve_pool_size: 5,
    default_pool_size: 15,
    max_client_conn: 200,
  },
  auth: {
    disable_signup: true,
    external_github_enabled: true,
    smtp_pass: "supersecret",
    external_github_secret: "ghsecret",
    some_new_setting: true,
  },
  api: {
    db_schema: "public,graphql_public",
    db_extra_search_path: "public,extensions",
    max_rows: -5,
    db_pool_acquisition_timeout: 10,
    db_pool: null,
    brand_new_field: 123,
    $weird: 1,
    _private: 2,
  },
  realtime: {
    private_only: true,
    max_concurrent_users: 10,
    max_events_per_second: 5,
    max_bytes_per_second: 5,
    max_channels_per_client: 5,
    max_joins_per_second: 5,
    max_presence_events_per_second: 5,
    max_payload_size_in_kb: 5,
    presence_enabled: true,
    suspend: false,
    connection_pool: 5,
    postgres_changes_pool: null,
  },
  storage: {
    file_size_limit: 52428800,
    features: {
      image_transformation: { enabled: true },
      s3_protocol: { enabled: true },
      purge_cache: { enabled: false },
      iceberg_catalog: { enabled: true, max_namespaces: 5, max_tables: 10, max_catalogs: 2 },
      vector_buckets: { enabled: true, max_buckets: 3, max_indexes: 4 },
    },
    capabilities: { list_v2: true, iceberg_catalog: false },
    upstream_target: "main",
    migration_version: "v1",
  },
  new_service: { foo: "bar" },
};

const expectedFullMappedOutput = {
  api: {
    schemas: ["public", "graphql_public"],
    enabled: true,
    extra_search_path: ["public", "extensions"],
    max_rows: 0,
  },
  db: {
    major_version: 17,
    ssl_enforcement: { enabled: true },
    settings: {
      effective_cache_size: "4GB",
      statement_timeout: "30000ms",
      track_commit_timestamp: true,
      max_connections: 0,
    },
    network_restrictions: {
      allowed_cidrs: ["1.2.3.4/32"],
      allowed_cidrs_v6: ["::/0"],
    },
    pooler: {
      pool_mode: "transaction",
      default_pool_size: 15,
      max_client_conn: 200,
    },
  },
  storage: {
    file_size_limit: "50MiB",
    image_transformation: { enabled: true },
    s3_protocol: { enabled: true },
    analytics: { enabled: true, max_namespaces: 5, max_tables: 10, max_catalogs: 2 },
    vector: { enabled: true, max_buckets: 3, max_indexes: 4 },
  },
  auth: {
    enable_signup: false,
    external: { github: { enabled: true } },
  },
};

function apiEnvelope(attributes: Record<string, unknown>): unknown {
  return { data: { type: "project_config", id: "abcdefghijklmnopqrst", attributes } };
}

describe("fromConfigDocument", () => {
  test("projecting the default config keeps exactly the hosted sections", () => {
    const projected = fromConfigDocument(getDefaultCliConfig());
    // `compute` survives as `{}` (an originally-empty container isn't pruned); `realtime` is
    // absent entirely since all of its fields are `DOCUMENT_ONLY_LOCAL_PATHS` entries, always
    // materialized, so the section-emptied-by-exclusion prune removes it.
    expect(Object.keys(projected).sort()).toEqual([
      "api",
      "auth",
      "compute",
      "db",
      "experimental",
      "storage",
    ]);
    expect(projected.compute).toEqual({});
    // Local-only sections never appear, however they're spelled on `CliConfig`.
    for (const droppedKey of [
      "project_id",
      "studio",
      "edge_runtime",
      "analytics",
      "functions",
      "local_smtp",
      "remotes",
    ]) {
      expect(Object.hasOwn(projected, droppedKey)).toBe(false);
    }
  });

  test("a sparse EffectiveConfig input yields only the section it carries", () => {
    const projected = fromConfigDocument({ api: { max_rows: 100 } });
    expect(projected).toEqual({ api: { max_rows: 100 } });
    expect(Object.hasOwn(projected, "db")).toBe(false);
    expect(Object.hasOwn(projected, "auth")).toBe(false);
  });

  test("an empty EffectiveConfig input yields an empty projection", () => {
    expect(fromConfigDocument({})).toEqual({});
  });

  test.each([
    {
      scenario: "a sparse email enabled = false",
      operand: { auth: { email: { enabled: false } } },
      section: "email",
      expected: false,
    },
    {
      scenario: "a sparse sms enabled = true",
      operand: { auth: { sms: { enabled: true } } },
      section: "sms",
      expected: true,
    },
    {
      scenario: "a decoded email whose only provider key is enabled = false",
      operand: decodeCliConfig({ auth: { email: { enabled: false } } }),
      section: "email",
      expected: false,
    },
    {
      scenario: "a decoded sms whose only provider key is enabled = true",
      operand: decodeCliConfig({
        auth: {
          sms: {
            enabled: true,
            twilio: {
              enabled: true,
              account_sid: "AC123",
              message_service_sid: "MG123",
              auth_token: "token",
            },
          },
        },
      }),
      section: "sms",
      expected: true,
    },
    {
      scenario: "an email enabled = false next to enable_signup = true",
      operand: { auth: { email: { enabled: false, enable_signup: true } } },
      section: "email",
      expected: false,
    },
    {
      scenario: "an sms enabled = true next to enable_signup = false",
      operand: { auth: { sms: { enabled: true, enable_signup: false } } },
      section: "sms",
      expected: true,
    },
  ] as const)(
    "projects $scenario to enable_signup = $expected and drops enabled",
    ({ operand, section, expected }) => {
      const projected = fromConfigDocument(operand);
      expect(projected.auth?.[section]?.enable_signup).toBe(expected);
      expect(projected.auth?.[section]).not.toHaveProperty("enabled");
    },
  );

  test("result carries no _apiResponse own property", () => {
    const projected = fromConfigDocument(getDefaultCliConfig());
    expect(Object.getOwnPropertyNames(projected)).not.toContain("_apiResponse");
  });

  test("composes with omitDefaultValues to an empty overlay for a fully-default config", () => {
    expect(omitDefaultValues(fromConfigDocument(getDefaultCliConfig()))).toEqual({});
    expect(omitDefaultValues(fromConfigDocument(decodeCliConfig({})))).toEqual({});
  });

  test("deep-copies rather than sharing the subtree reference", () => {
    const config = getDefaultCliConfig();
    const projected = fromConfigDocument(config);
    // `api`/`db` are freshly built but no longer whole-equal to `config`'s (several fields get
    // stripped — see the dedicated describe block below), so `storage.s3_protocol`, an
    // always-materialized nested object none of those exclusions touch, is the equality probe.
    expect(projected.api).not.toBe(config.api);
    expect(projected.db).not.toBe(config.db);
    expect(projected.storage?.s3_protocol).not.toBe(config.storage.s3_protocol);
    expect(projected.storage?.s3_protocol).toEqual(config.storage.s3_protocol);
    expect(projected.auth?.captcha).not.toBe(config.auth.captcha);
    expect(projected.auth?.captcha).toEqual(config.auth.captcha);
  });

  test("omits every x-secret leaf from the projected sections", () => {
    const withSecrets = decodeCliConfig({
      auth: {
        captcha: { enabled: true, provider: "hcaptcha", secret: "captcha-secret" },
        email: {
          smtp: {
            enabled: true,
            host: "smtp.example.com",
            port: 587,
            user: "smtp-user",
            pass: "smtp-secret",
            admin_email: "admin@example.com",
          },
        },
        external: { github: { enabled: true, client_id: "id", secret: "github-secret" } },
      },
      experimental: { s3_access_key: "access-key", s3_secret_key: "s3-secret" },
    });

    const projected = fromConfigDocument(withSecrets);

    expect(projected.auth?.captcha?.secret).toBeUndefined();
    expect(projected.auth?.captcha?.provider).toBe("hcaptcha");
    expect(projected.auth?.email?.smtp?.pass).toBeUndefined();
    expect(projected.auth?.email?.smtp?.host).toBe("smtp.example.com");
    expect(projected.auth?.external?.github?.secret).toBeUndefined();
    expect(projected.auth?.external?.github?.client_id).toBe("id");
    // Both experimental S3 fields are `secret()`-annotated, not just `s3_secret_key`.
    expect(projected.experimental?.s3_secret_key).toBeUndefined();
    expect(projected.experimental?.s3_access_key).toBeUndefined();

    // Never merely enumerable-hidden — genuinely absent, own or otherwise.
    expect(Object.hasOwn(projected.auth?.captcha ?? {}, "secret")).toBe(false);
  });

  // Without this round trip, a fractional/out-of-range port would disagree with what the API arm
  // reports for the same pushed state.
  test("a fractional smtp.port is omitted (String->parseUint16 round trip), the rest of the block survives", () => {
    const projected = fromConfigDocument({
      auth: {
        email: {
          smtp: {
            enabled: true,
            host: "smtp.example.com",
            port: 25.5,
            user: "u",
            admin_email: "a@b.c",
            sender_name: "S",
          },
        },
      },
    });
    expect(projected.auth?.email?.smtp).toEqual({
      enabled: true,
      host: "smtp.example.com",
      user: "u",
      admin_email: "a@b.c",
      sender_name: "S",
    });
  });

  test("an integer smtp.port survives the round trip unchanged", () => {
    const projected = fromConfigDocument({
      auth: { email: { smtp: { enabled: true, host: "smtp.example.com", port: 25 } } },
    });
    expect(projected.auth?.email?.smtp?.port).toBe(25);
  });

  test("an out-of-range smtp.port (past 65535) is omitted, matching the API arm's own bound", () => {
    const projected = fromConfigDocument({
      auth: { email: { smtp: { enabled: true, host: "smtp.example.com", port: 70_000 } } },
    });
    expect(Object.hasOwn(projected.auth?.email?.smtp ?? {}, "port")).toBe(false);
  });

  test("prunes an empty container left behind by secret stripping, rather than keeping it as litter", () => {
    // `auth.captcha` here is a sparse literal (a decoded document would materialize
    // `enabled`/`provider` defaults and mask this case); `auth.site_url` keeps `auth` itself
    // non-empty. Once `secret` is stripped, `captcha` has zero keys left and must be pruned rather
    // than surviving as `{}` litter, which `subtractCliConfig` would otherwise keep forever as
    // phantom drift against a baseline that never declared `captcha` at all.
    const projected = fromConfigDocument({
      auth: { site_url: "https://example.com", captcha: { secret: "captcha-secret" } },
    });
    expect(Object.hasOwn(projected.auth ?? {}, "captcha")).toBe(false);
    expect(projected.auth).toEqual({ site_url: "https://example.com" });
  });

  test("a section that only contains a secret disappears entirely from the projection", () => {
    // Unlike the nested case above, the entire `experimental` section (both declared fields are
    // `secret()`-annotated) has nothing left after stripping, so pruning must bubble all the way
    // up through the per-section loop, not just the internal recursion.
    const projected = fromConfigDocument({
      experimental: { s3_access_key: "access-key", s3_secret_key: "s3-secret" },
    });
    expect(Object.hasOwn(projected, "experimental")).toBe(false);
    expect(projected).toEqual({});
  });

  // Schema-derived, exhaustive counterpart to the hand-picked test above: enumerates every
  // `x-secret` path pattern the schema declares, builds one probe document that populates every
  // pattern reachable through a hosted section, and asserts none of them survive
  // `fromConfigDocument`.
  test("no x-secret path from the schema's own pattern list survives fromConfigDocument, exhaustively", () => {
    // `fromConfigDocument` only ever copies these seven sections, so a secret pattern rooted
    // anywhere else (`remotes.*`, `studio.*`, …) is unreachable through it and excluded here.
    const HOSTED_TOP_LEVEL_KEYS = new Set([
      "api",
      "auth",
      "db",
      "realtime",
      "storage",
      "compute",
      "experimental",
    ]);

    const reachablePatterns = secretPathPatterns.filter((pattern) =>
      HOSTED_TOP_LEVEL_KEYS.has(pattern[0] ?? ""),
    );
    expect(reachablePatterns.length).toBeGreaterThan(0);

    const WILDCARD_KEY = "probe_key";
    const concretePaths = reachablePatterns.map((pattern) =>
      pattern.map((segment) => (segment === "*" ? WILDCARD_KEY : segment)),
    );

    for (const path of concretePaths) {
      expect(isSecretPath(path)).toBe(true);
    }

    function setAtPath(root: Record<string, unknown>, path: ReadonlyArray<string>): void {
      let current = root;
      for (let index = 0; index < path.length - 1; index += 1) {
        const segment = path[index] as string;
        const existing = current[segment];
        if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
          current[segment] = {};
        }
        current = current[segment] as Record<string, unknown>;
      }
      current[path[path.length - 1] as string] = "SECRET_PROBE_VALUE";
    }

    function readAtPath(root: unknown, path: ReadonlyArray<string>): unknown {
      let current = root;
      for (const segment of path) {
        if (current === null || typeof current !== "object" || Array.isArray(current)) {
          return undefined;
        }
        current = (current as Record<string, unknown>)[segment];
      }
      return current;
    }

    const probeDocument: Record<string, unknown> = {};
    // A benign sibling one level up keeps its parent container non-empty, so a passing assertion
    // below proves the secret leaf was removed rather than the whole subtree disappearing for an
    // unrelated reason. Skipped when the sibling path is itself secret-shaped (e.g. `db.vault.*`
    // matches every key under `db.vault`).
    const survivingSiblingPaths: Array<ReadonlyArray<string>> = [];
    for (const path of concretePaths) {
      setAtPath(probeDocument, path);
      const parentPath = path.slice(0, -1);
      if (parentPath.length === 0) {
        continue;
      }
      const siblingPath = [...parentPath, "__probe_sibling__"];
      if (!isSecretPath(siblingPath)) {
        setAtPath(probeDocument, siblingPath);
        survivingSiblingPaths.push(siblingPath);
      }
    }
    expect(survivingSiblingPaths.length).toBeGreaterThan(0);

    const projected = fromConfigDocument(probeDocument);

    for (const path of concretePaths) {
      expect(readAtPath(projected, path)).toBeUndefined();
    }
    for (const siblingPath of survivingSiblingPaths) {
      expect(readAtPath(projected, siblingPath)).toBe("SECRET_PROBE_VALUE");
    }
  });

  test("canonicalizes duration and byte-size document spellings to match the API side's canonical form", () => {
    const document = decodeCliConfig({
      auth: {
        sessions: { timebox: "24h", inactivity_timeout: "1h" },
        email: { max_frequency: "60s" },
        mfa: { phone: { max_frequency: "5s" } },
        sms: { max_frequency: "5s" },
      },
      storage: { file_size_limit: "52428800" },
    });

    const projected = fromConfigDocument(document);

    expect(projected.auth?.sessions?.timebox).toBe("24h0m0s");
    expect(projected.auth?.sessions?.inactivity_timeout).toBe("1h0m0s");
    expect(projected.auth?.email?.max_frequency).toBe("1m0s");
    expect(projected.auth?.mfa?.phone?.max_frequency).toBe("5s");
    expect(projected.auth?.sms?.max_frequency).toBe("5s");
    expect(projected.storage?.file_size_limit).toBe("50MiB");
  });
});

describe("fromConfigDocument — CLI-only field exclusion (CLI-2316)", () => {
  function readAtPath(root: unknown, path: ReadonlyArray<string>): unknown {
    let current = root;
    for (const segment of path) {
      if (current === null || typeof current !== "object" || Array.isArray(current)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
    }
    return current;
  }

  test("excludes local ports, db.pooler.{enabled,port}, and the whole db.migrations/seed subtrees", () => {
    const document = decodeCliConfig({
      api: { port: 9999, external_url: "http://example.com", max_rows: 42 },
      db: {
        port: 9999,
        shadow_port: 8888,
        health_timeout: "5m",
        pooler: {
          enabled: true,
          port: 7777,
          pool_mode: "session",
          default_pool_size: 5,
          max_client_conn: 50,
        },
        migrations: { enabled: false, schema_paths: ["a.sql"] },
        seed: { enabled: false, sql_paths: ["b.sql"] },
        settings: { max_connections: 5 },
      },
    });

    const projected = fromConfigDocument(document);

    expect(Object.hasOwn(projected.api ?? {}, "port")).toBe(false);
    expect(Object.hasOwn(projected.api ?? {}, "external_url")).toBe(false);
    expect(Object.hasOwn(projected.api ?? {}, "tls")).toBe(false);
    expect(Object.hasOwn(projected.db ?? {}, "port")).toBe(false);
    expect(Object.hasOwn(projected.db ?? {}, "shadow_port")).toBe(false);
    expect(Object.hasOwn(projected.db ?? {}, "health_timeout")).toBe(false);
    expect(Object.hasOwn(projected.db?.pooler ?? {}, "enabled")).toBe(false);
    expect(Object.hasOwn(projected.db?.pooler ?? {}, "port")).toBe(false);
    expect(Object.hasOwn(projected.db ?? {}, "migrations")).toBe(false);
    expect(Object.hasOwn(projected.db ?? {}, "seed")).toBe(false);
    // Siblings prove the exclusion is targeted, not a section-wide wipe: `pool_mode`/
    // `default_pool_size`/`max_client_conn` are real hosted facts that must stay comparable,
    // unlike `enabled`/`port`, which the API never reports at all.
    expect(projected.api?.max_rows).toBe(42);
    expect(projected.db?.settings?.max_connections).toBe(5);
    expect(projected.db?.pooler).toEqual({
      pool_mode: "session",
      default_pool_size: 5,
      max_client_conn: 50,
    });
  });

  test("excludes the whole realtime section — it survives on neither arm", () => {
    const document = decodeCliConfig({
      realtime: { enabled: false, ip_version: "IPv6", max_header_length: 1 },
    });
    const projected = fromConfigDocument(document);
    // Unlike `compute`, which survives as `{}`, this section disappears entirely: every field is
    // excluded, so it was emptied by this exclusion, the same prune rule as a secret-stripped
    // section.
    expect(Object.hasOwn(projected, "realtime")).toBe(false);
  });

  test("excludes local-only experimental fields while experimental.webhooks (genuinely pushed) survives", () => {
    const document = decodeCliConfig({
      experimental: {
        stack: true,
        s3_host: "bucket.s3.example.com",
        s3_region: "us-east-1",
        pgdelta: { enabled: true },
        inspect: { rules: [{ name: "r1" }] },
        webhooks: { enabled: true },
      },
    });
    const projected = fromConfigDocument(document);
    expect(Object.hasOwn(projected.experimental ?? {}, "stack")).toBe(false);
    expect(Object.hasOwn(projected.experimental ?? {}, "compute")).toBe(false);
    expect(Object.hasOwn(projected.experimental ?? {}, "s3_host")).toBe(false);
    expect(Object.hasOwn(projected.experimental ?? {}, "s3_region")).toBe(false);
    expect(Object.hasOwn(projected.experimental ?? {}, "pgdelta")).toBe(false);
    expect(Object.hasOwn(projected.experimental ?? {}, "inspect")).toBe(false);
    expect(projected.experimental?.webhooks).toEqual({ enabled: true });
  });

  test("db.major_version and db.pooler.{pool_mode,default_pool_size,max_client_conn} populate on BOTH arms (PR #6451 correction)", () => {
    // These 4 fields have no `config push` write path, but `ProjectConfig`'s real consumers are
    // `config diff`/`config pull`; excluding them from the document arm would make them
    // permanently unmanaged for every stock project, blocking `config pull` from ever syncing the
    // platform's real values down. They must stay symmetric across both arms.
    const documentSide = fromConfigDocument(
      decodeCliConfig({ db: { major_version: 15, pooler: { pool_mode: "session" } } }),
    );
    expect(documentSide.db?.major_version).toBe(15);
    // `default_pool_size`/`max_client_conn` are schema-decoded defaults (20/100), present because
    // the whole `pooler` struct materializes on decode, not because this document declared them.
    expect(documentSide.db?.pooler).toEqual({
      pool_mode: "session",
      default_pool_size: 20,
      max_client_conn: 100,
    });

    const apiSide = fromApiProjectConfig({
      database: { major_version: 17 },
      pooler: { pool_mode: "session", default_pool_size: 15, max_client_conn: 200 },
    });
    expect(apiSide.db?.major_version).toBe(17);
    expect(apiSide.db?.pooler).toEqual({
      pool_mode: "session",
      default_pool_size: 15,
      max_client_conn: 200,
    });
  });

  test("db.pooler.enabled and db.pooler.port are absent from BOTH arms — v2GetProjectConfig reports neither", () => {
    const documentSide = fromConfigDocument(
      decodeCliConfig({ db: { pooler: { enabled: true, port: 54329 } } }),
    );
    // `pooler` itself survives (other fields decode to schema defaults); only `enabled`/`port`
    // are excluded from it.
    expect(Object.hasOwn(documentSide.db?.pooler ?? {}, "enabled")).toBe(false);
    expect(Object.hasOwn(documentSide.db?.pooler ?? {}, "port")).toBe(false);
    expect(documentSide.db?.pooler?.pool_mode).toBe("transaction");

    // The API arm never populates these either: `v2GetProjectConfig`'s `pooler` struct has no
    // `enabled`/`port` field to map from.
    const apiSide = fromApiProjectConfig({
      pooler: { enabled: true, port: 54329, pool_mode: "session" },
    });
    expect(Object.hasOwn(apiSide.db?.pooler ?? {}, "enabled")).toBe(false);
    expect(Object.hasOwn(apiSide.db?.pooler ?? {}, "port")).toBe(false);
    expect(apiSide.db?.pooler).toEqual({ pool_mode: "session" });
  });

  // Exhaustive counterpart to the hand-picked tests above, iterating `DOCUMENT_ONLY_LOCAL_PATHS`
  // itself; hand-written (not probe-generated like the x-secret exhaustiveness test above) since
  // these paths mix whole-subtree and scalar-leaf entries of different types. The `toBeDefined`
  // check below on `document` is a partial guard: it catches a typo'd or renamed path in the
  // constant, but not the probe forgetting to set a correctly-spelled one, since most entries are
  // always-materialized with a schema default regardless.
  test("no DOCUMENT_ONLY_LOCAL_PATHS entry survives fromConfigDocument, exhaustively", () => {
    expect(DOCUMENT_ONLY_LOCAL_PATHS.length).toBeGreaterThan(0);

    const document = decodeCliConfig({
      api: {
        port: 1,
        external_url: "http://example.com",
        tls: { enabled: true },
        max_rows: 42,
      },
      db: {
        port: 1,
        shadow_port: 2,
        health_timeout: "5m",
        major_version: 15,
        orioledb_version: "1.0",
        pooler: { enabled: true, port: 7777, pool_mode: "session" },
        migrations: { enabled: false },
        seed: { enabled: false },
        settings: { max_connections: 5 },
      },
      auth: {
        email: { enabled: true },
        sms: { enabled: true },
        third_party: {
          workos: { enabled: true, issuer_url: "https://workos.example" },
          custom: { keycloak: { enabled: true, issuer_url: "http://localhost:8080/realms/demo" } },
        },
      },
      realtime: { enabled: false, ip_version: "IPv6", max_header_length: 1 },
      experimental: {
        compute: true,
        environments: { enabled: true },
        warehouse: { enabled: true },
        stack: true,
        traces: { enabled: true },
        orioledb_version: "",
        s3_host: "host",
        s3_region: "region",
        pgdelta: { enabled: true },
        inspect: { rules: [{ name: "r1" }] },
        webhooks: { enabled: true },
      },
      local: { services: { auth: { version: "bundled" } } },
    });

    const projected = fromConfigDocument(document);

    for (const path of DOCUMENT_ONLY_LOCAL_PATHS) {
      expect(readAtPath(document, path)).toBeDefined();
      expect(readAtPath(projected, path)).toBeUndefined();
    }

    expect(projected.api?.max_rows).toBe(42);
    expect(projected.db?.settings?.max_connections).toBe(5);
    expect(projected.experimental?.webhooks).toEqual({ enabled: true });
    expect(projected.auth?.third_party?.workos?.issuer_url).toBe("https://workos.example");
    // Proves the exclusion is per-field, not a `db.pooler`- or `db`-wide wipe: these are declared
    // right alongside the excluded `pooler.enabled`/`pooler.port` above.
    expect(projected.db?.major_version).toBe(15);
    expect(projected.db?.pooler?.pool_mode).toBe("session");
  });

  // Guards against a comparable (registry-mapped) path, or any of its ancestors, ever being a
  // `DOCUMENT_ONLY_LOCAL_PATHS` member: a future registry row added beneath an excluded prefix
  // would silently become uncomparable the same way `major_version`/`pooler` once did.
  test("no comparableProjectConfigPaths entry (or its ancestors) is ever a DOCUMENT_ONLY_LOCAL_PATHS member", () => {
    expect(comparableProjectConfigPaths.length).toBeGreaterThan(0);

    function isExcludedOrAncestorExcluded(path: ReadonlyArray<string>): boolean {
      return DOCUMENT_ONLY_LOCAL_PATHS.some((excluded) => {
        if (excluded.length > path.length) {
          return false;
        }
        return excluded.every((segment, index) => segment === path[index]);
      });
    }

    const violations = comparableProjectConfigPaths.filter(isExcludedOrAncestorExcluded);
    expect(violations).toEqual([]);
  });
});

describe("fromApiProjectConfig — envelope unwrapping", () => {
  test("the full envelope, bare data object, and bare attributes all produce equal results", () => {
    const attributes = { api: { max_rows: 5 } };
    const fromEnvelope = fromApiProjectConfig(apiEnvelope(attributes));
    const fromBareData = fromApiProjectConfig({
      type: "project_config",
      id: "abcdefghijklmnopqrst",
      attributes,
    });
    const fromBareAttributes = fromApiProjectConfig(attributes);

    expect(fromEnvelope).toEqual({ api: { max_rows: 5 } });
    expect(fromBareData).toEqual(fromEnvelope);
    expect(fromBareAttributes).toEqual(fromEnvelope);
  });

  test.each([
    [null, "null"],
    ["x", "string"],
    [42, "number"],
  ])("throws ProjectConfigParseError for non-object input %p", (input, description) => {
    let thrown: unknown;
    try {
      fromApiProjectConfig(input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).message).toBe(
      `Could not read the project config from the Management API response: expected an object, got ${description}`,
    );
  });

  test("throws ProjectConfigParseError for a non-object array input", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig([]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).message).toBe(
      "Could not read the project config from the Management API response: expected an object, got an array",
    );
  });

  test("throws ProjectConfigParseError with a cause and a message naming the offending path for a known-key type mismatch", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ api: { max_rows: "high" } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    const error = thrown as ProjectConfigParseError;
    expect(error.cause).toBeDefined();
    // Fails at the lenient-schema decode itself, before any registry `transform` runs, so the
    // message comes from the schema-error formatter, not the registry's own `expectNumber` wording.
    expect(error.apiPath).toEqual(["api", "max_rows"]);
    expect(error.message).toContain(
      "Could not read the project config from the Management API response: at data.attributes.api.max_rows:",
    );
    expect(error.detail).toBeDefined();
  });

  // A malformed envelope must throw rather than silently fall through to "bare attributes".
  test.each([
    [{ data: { attributes: 5 } }, "data.attributes is not an object"],
    [{ data: 5 }, "data is not an object"],
    [{ attributes: "x" }, "attributes is not an object"],
  ])("throws ProjectConfigParseError for a malformed envelope %j", (input, detail) => {
    let thrown: unknown;
    try {
      fromApiProjectConfig(input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).message).toBe(
      `Could not read the project config from the Management API response: malformed envelope — ${detail}`,
    );
  });
});

describe("fromApiProjectConfig — api section", () => {
  test("a comma-separated db_schema becomes schemas[] and enables the Data API", () => {
    const result = fromApiProjectConfig({ api: { db_schema: "public, graphql_public" } });
    expect(result.api).toEqual({ schemas: ["public", "graphql_public"], enabled: true });
  });

  // An explicit `db_schema: ""` and the platform's `pg_pgrst_no_exposed_schemas` marker are the
  // remote's disable sentinels, so only `enabled: false` is reported; an absent `db_schema` does
  // not gate the siblings.
  test.each(["", "pg_pgrst_no_exposed_schemas"])(
    "db_schema %j disables the Data API and omits the sibling fields",
    (dbSchema) => {
      const result = fromApiProjectConfig({
        api: { db_schema: dbSchema, db_extra_search_path: "public", max_rows: 100 },
      });
      expect(result.api).toEqual({ enabled: false });
    },
  );

  test("max_rows is clamped to zero when negative", () => {
    const result = fromApiProjectConfig({ api: { max_rows: -5 } });
    expect(result.api?.max_rows).toBe(0);
  });

  // NaN has no JSON literal, so it can only be programmatic caller input, not a real API response;
  // the pre-decode walk rejects it with the caller-misuse reason before any row narrows it.
  test("a NaN max_rows is rejected pre-decode as a non-JSON primitive", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ api: { max_rows: Number.NaN } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    expect((thrown as ProjectConfigParseError).message).toContain("non-JSON primitive");
  });

  // ±Infinity is JSON-reachable, so it passes the pre-decode walk, but `expectInteger`'s own
  // finite check still rejects it on a mapped field, this time with the api_response reason.
  test("an Infinity max_rows decodes past the pre-decode walk but still throws api_response via expectInteger", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ api: { max_rows: Number.POSITIVE_INFINITY } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    // `reason` is absent here, which is itself the api_response classification (the documented
    // default), not merely "not caller_misuse".
    expect((thrown as ProjectConfigParseError).reason ?? "api_response").toBe("api_response");
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["api", "max_rows"]);
    expect(thrown).toHaveProperty(
      "message",
      expect.stringContaining(
        "at data.attributes.api.max_rows: expected a finite number, got number",
      ),
    );
    expect(thrown).not.toHaveProperty("detail");
  });
});

describe("fromApiProjectConfig — schema decode failure message", () => {
  test("a struct-typed field failing the lenient schema itself names the offending path and carries a fuller detail", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ database: { major_version: "not-a-number" } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    const error = thrown as ProjectConfigParseError;
    expect(error.apiPath).toEqual(["database", "major_version"]);
    expect(error.message).toContain(
      "Could not read the project config from the Management API response: at data.attributes.database.major_version:",
    );
    expect(error.detail).toBeDefined();
    expect(error.detail).toContain("major_version");
    expect(error.suggestion).toContain("upgrading the Supabase CLI");
  });
});

describe("fromApiProjectConfig — db section", () => {
  test("major_version passes through identically", () => {
    const result = fromApiProjectConfig({ database: { major_version: 17 } });
    expect(result.db?.major_version).toBe(17);
  });

  test("ssl_enforced maps to db.ssl_enforcement.enabled", () => {
    const result = fromApiProjectConfig({ database: { ssl_enforced: true } });
    expect(result.db?.ssl_enforcement).toEqual({ enabled: true });
  });

  test("postgres_settings passthrough and uint clamp", () => {
    const result = fromApiProjectConfig({
      database: {
        postgres_settings: {
          max_connections: -1,
          statement_timeout: "30000ms",
        },
      },
    });
    expect(result.db?.settings).toEqual({
      max_connections: 0,
      statement_timeout: "30000ms",
    });
  });

  test("splits the type-tagged allowed_cidrs array into v4/v6 arrays", () => {
    const result = fromApiProjectConfig({
      database: {
        network_restrictions: {
          allowed_cidrs: [
            { address: "1.2.3.4/32", type: "v4" },
            { address: "::/0", type: "v6" },
          ],
        },
      },
    });
    expect(result.db?.network_restrictions).toEqual({
      allowed_cidrs: ["1.2.3.4/32"],
      allowed_cidrs_v6: ["::/0"],
    });
  });

  // Not a gap: a consumed path prunes its whole subtree at apiPath granularity, so a
  // platform-added key nested inside a consumed array element is never itemized by
  // `unmappedApiFields` — full fidelity lives in `_apiResponse` instead.
  test("an extra key inside a consumed allowed_cidrs entry maps fine, is absent from unmappedApiFields, and survives in _apiResponse", () => {
    const result = fromApiProjectConfig({
      database: {
        network_restrictions: {
          allowed_cidrs: [{ address: "1.2.3.4/32", type: "v4", comment: "office" }],
        },
      },
    });
    // Both allowed_cidrs/allowed_cidrs_v6 rows read the same apiPath and filter by `type`, so a
    // v4-only entry still produces an empty v6 array.
    expect(result.db?.network_restrictions).toEqual({
      allowed_cidrs: ["1.2.3.4/32"],
      allowed_cidrs_v6: [],
    });
    expect(unmappedApiFields(result)).toEqual({});
    expect(result._apiResponse?.["database"]).toEqual({
      network_restrictions: {
        allowed_cidrs: [{ address: "1.2.3.4/32", type: "v4", comment: "office" }],
      },
    });
  });

  test.each([
    ["missing address", { type: "v4" }],
    ["missing type", { address: "1.2.3.4/32" }],
    ["unrecognized type", { address: "1.2.3.4/32", type: "v5" }],
    ["a bare string entry", "1.2.3.4/32"],
  ])(
    "throws ProjectConfigParseError rather than silently dropping a malformed allowed_cidrs entry (%s)",
    (_description, entry) => {
      expect(() =>
        fromApiProjectConfig({
          database: { network_restrictions: { allowed_cidrs: [entry] } },
        }),
      ).toThrow(ProjectConfigParseError);
    },
  );

  test("pool_mode 'transaction' is mapped onto db.pooler.pool_mode", () => {
    const result = fromApiProjectConfig({ pooler: { pool_mode: "transaction" } });
    expect(result.db?.pooler).toEqual({ pool_mode: "transaction" });
  });

  test("pool_mode 'statement' is omitted from typed output and from unmappedApiFields, but stays in _apiResponse", () => {
    const result = fromApiProjectConfig({ pooler: { pool_mode: "statement" } });
    expect(result.db?.pooler).toBeUndefined();
    expect(unmappedApiFields(result)).toEqual({});
    expect(result._apiResponse).toEqual({ pooler: { pool_mode: "statement" } });
  });

  test("session_replication_role 'origin' maps onto db.settings.session_replication_role", () => {
    const result = fromApiProjectConfig({
      database: { postgres_settings: { session_replication_role: "origin" } },
    });
    expect(result.db?.settings).toEqual({ session_replication_role: "origin" });
  });

  // Mirrors the pool_mode "statement" case, but this path is consumed by a registry row, so an
  // out-of-enum value is omitted from typed output without surfacing in unmappedApiFields.
  test("an unrecognized session_replication_role is omitted from typed output and from unmappedApiFields, but stays in _apiResponse", () => {
    const result = fromApiProjectConfig({
      database: { postgres_settings: { session_replication_role: "weird" } },
    });
    expect(result.db).toBeUndefined();
    expect(unmappedApiFields(result)).toEqual({});
    expect(result._apiResponse).toEqual({
      database: { postgres_settings: { session_replication_role: "weird" } },
    });
  });
});

describe("fromApiProjectConfig — storage section", () => {
  test("file_size_limit is formatted as a BytesSize string", () => {
    const result = fromApiProjectConfig({ storage: { file_size_limit: 52428800 } });
    expect(result.storage?.file_size_limit).toBe("50MiB");
  });

  // Significant-digit (`%.4g`-equivalent) formatting cases.
  test.each([
    [1500, "1.465KiB"],
    [1234567890, "1.15GiB"],
  ])(
    "file_size_limit %i bytes formats with correct significant digits as %s",
    (bytes, expected) => {
      const result = fromApiProjectConfig({ storage: { file_size_limit: bytes } });
      expect(result.storage?.file_size_limit).toBe(expected);
    },
  );

  test("features.iceberg_catalog maps to storage.analytics", () => {
    const result = fromApiProjectConfig({
      storage: {
        features: {
          iceberg_catalog: { enabled: true, max_namespaces: 5, max_tables: 10, max_catalogs: 2 },
        },
      },
    });
    expect(result.storage?.analytics).toEqual({
      enabled: true,
      max_namespaces: 5,
      max_tables: 10,
      max_catalogs: 2,
    });
  });

  test("features.vector_buckets maps to storage.vector", () => {
    const result = fromApiProjectConfig({
      storage: {
        features: {
          vector_buckets: { enabled: true, max_buckets: 3, max_indexes: 4 },
        },
      },
    });
    expect(result.storage?.vector).toEqual({ enabled: true, max_buckets: 3, max_indexes: 4 });
  });
});

describe("fromApiProjectConfig — realtime section", () => {
  test("zero rows are mapped: no realtime key, every field surfaces as unmapped", () => {
    const attributes = {
      private_only: true,
      max_concurrent_users: 10,
      max_events_per_second: 5,
      max_bytes_per_second: 5,
      max_channels_per_client: 5,
      max_joins_per_second: 5,
      max_presence_events_per_second: 5,
      max_payload_size_in_kb: 5,
      presence_enabled: true,
      suspend: false,
      connection_pool: 5,
      postgres_changes_pool: null,
    };
    const result = fromApiProjectConfig({ realtime: attributes });
    expect(Object.hasOwn(result, "realtime")).toBe(false);
    expect(unmappedApiFields(result)).toEqual({ realtime: attributes });
  });
});

describe("fromApiProjectConfig — auth section", () => {
  test("a bool-typed GoTrue key with a wrong-typed value throws with the apiPath", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { disable_signup: "yes" } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    const boolMismatch = thrown as ProjectConfigParseError;
    expect(boolMismatch.apiPath).toEqual(["auth", "disable_signup"]);
    expect(boolMismatch.message).toBe(
      "Could not read the project config from the Management API response: at data.attributes.auth.disable_signup: expected a boolean, got string",
    );
    expect(boolMismatch.suggestion).toContain("upgrading the Supabase CLI");
  });

  test("a string-typed GoTrue key with a number throws with the apiPath", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { site_url: 123 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    const stringMismatch = thrown as ProjectConfigParseError;
    expect(stringMismatch.apiPath).toEqual(["auth", "site_url"]);
    expect(stringMismatch.message).toBe(
      "Could not read the project config from the Management API response: at data.attributes.auth.site_url: expected a string, got number",
    );
  });

  test("disable_signup inverts to auth.enable_signup", () => {
    const result = fromApiProjectConfig({ auth: { disable_signup: true } });
    expect(result.auth?.enable_signup).toBe(false);
  });

  test("mailer_autoconfirm inverts to auth.email.enable_confirmations", () => {
    const result = fromApiProjectConfig({ auth: { mailer_autoconfirm: true } });
    expect(result.auth?.email?.enable_confirmations).toBe(false);
  });

  test("sms_autoconfirm inverts to auth.sms.enable_confirmations", () => {
    const result = fromApiProjectConfig({ auth: { sms_autoconfirm: true } });
    expect(result.auth?.sms?.enable_confirmations).toBe(false);
  });

  test("rate_limit_otp renames to auth.rate_limit.sign_in_sign_ups", () => {
    const result = fromApiProjectConfig({ auth: { rate_limit_otp: 30 } });
    expect(result.auth?.rate_limit).toEqual({ sign_in_sign_ups: 30 });
  });

  test("sessions_timebox (hours) converts to a duration string", () => {
    const result = fromApiProjectConfig({ auth: { sessions_timebox: 2 } });
    expect(result.auth?.sessions?.timebox).toBe("2h0m0s");
  });

  test("smtp_max_frequency (seconds) converts to a duration string", () => {
    const result = fromApiProjectConfig({ auth: { smtp_max_frequency: 60 } });
    expect(result.auth?.email?.max_frequency).toBe("1m0s");
  });

  test("smtp_host null disables SMTP and omits host", () => {
    const result = fromApiProjectConfig({ auth: { smtp_host: null } });
    expect(result.auth?.email?.smtp).toEqual({ enabled: false });
  });

  test("a non-empty smtp_host enables SMTP and maps the host", () => {
    const result = fromApiProjectConfig({ auth: { smtp_host: "smtp.example.com" } });
    expect(result.auth?.email?.smtp).toEqual({ enabled: true, host: "smtp.example.com" });
  });

  test("smtp_port parses a numeric string (when SMTP is enabled)", () => {
    // Gated on an enabled smtp_host, like every SMTP sibling.
    const result = fromApiProjectConfig({
      auth: { smtp_host: "smtp.example.com", smtp_port: "2500" },
    });
    expect(result.auth?.email?.smtp).toEqual({
      enabled: true,
      host: "smtp.example.com",
      port: 2500,
    });
  });

  test("an unparsable smtp_port is omitted", () => {
    const result = fromApiProjectConfig({ auth: { smtp_port: "notaport" } });
    expect(result.auth).toBeUndefined();
  });

  test.each(["smtp_host", "smtp_port"] as const)(
    "a non-string, non-null %s throws rather than silently reporting a default",
    (apiKey) => {
      expect(() => fromApiProjectConfig({ auth: { [apiKey]: 12345 } })).toThrow(
        ProjectConfigParseError,
      );
    },
  );

  test("password_required_characters maps the letters_digits charset literal", () => {
    const result = fromApiProjectConfig({
      auth: {
        password_required_characters:
          "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789",
      },
    });
    expect(result.auth?.password_requirements).toBe("letters_digits");
  });

  test("an unrecognized password_required_characters charset is omitted", () => {
    const result = fromApiProjectConfig({
      auth: { password_required_characters: "totally-unknown-charset" },
    });
    expect(result.auth).toBeUndefined();
  });

  test("sms_provider selects exactly one provider's enabled flag", () => {
    const result = fromApiProjectConfig({ auth: { sms_provider: "twilio" } });
    expect(result.auth?.sms).toEqual({
      twilio: { enabled: true },
      twilio_verify: { enabled: false },
      messagebird: { enabled: false },
      textlocal: { enabled: false },
      vonage: { enabled: false },
    });
  });

  test("a named provider with a null identity attribute is unconfigured, never enabled", () => {
    const result = fromApiProjectConfig({
      auth: { sms_provider: "twilio", external_phone_enabled: false, sms_twilio_account_sid: null },
    });
    expect(result.auth?.sms).toEqual({
      enable_signup: false,
      twilio: { enabled: false },
      twilio_verify: { enabled: false },
      messagebird: { enabled: false },
      textlocal: { enabled: false },
      vonage: { enabled: false },
    });
  });

  test.each([
    ["twilio", "sms_twilio_account_sid"],
    ["twilio_verify", "sms_twilio_verify_account_sid"],
    ["messagebird", "sms_messagebird_originator"],
    ["textlocal", "sms_textlocal_sender"],
    ["vonage", "sms_vonage_from"],
  ] as const)("%s is enabled only with its identity attribute set", (provider, key) => {
    const auth = { sms_provider: provider, external_phone_enabled: true };
    const identified = fromApiProjectConfig({ auth: { ...auth, [key]: "id" } });
    expect(identified.auth?.sms?.[provider]?.enabled).toBe(true);
    for (const blank of ["", null]) {
      const result = fromApiProjectConfig({ auth: { ...auth, [key]: blank } });
      expect(result.auth?.sms?.[provider]?.enabled).toBe(false);
    }
  });

  test("an identity attribute without sms_provider names no provider", () => {
    const result = fromApiProjectConfig({ auth: { sms_twilio_account_sid: "AC1" } });
    expect(result.auth?.sms).toEqual({ twilio: { account_sid: "AC1" } });
  });

  test("external_github_enabled maps to auth.external.github.enabled", () => {
    const result = fromApiProjectConfig({ auth: { external_github_enabled: true } });
    expect(result.auth?.external?.github).toEqual({ enabled: true });
  });

  test("apple client_id folds in the additional_client_ids sibling", () => {
    const result = fromApiProjectConfig({
      auth: {
        external_apple_client_id: "a",
        external_apple_additional_client_ids: "b,c",
      },
    });
    expect(result.auth?.external?.apple?.client_id).toBe("a,b,c");
  });

  test("sms_test_otp parses the env-map string into a record", () => {
    const result = fromApiProjectConfig({ auth: { sms_test_otp: "15551234567=123456" } });
    expect(result.auth?.sms?.test_otp).toEqual({ "15551234567": "123456" });
  });

  test("figma maps like any other non-apple/google provider", () => {
    const apiSide = fromApiProjectConfig({
      auth: {
        external_figma_enabled: true,
        external_figma_client_id: "figma-id",
        external_figma_secret: "figma-secret",
        external_figma_email_optional: true,
      },
    });
    expect(apiSide.auth?.external?.figma).toEqual({
      enabled: true,
      client_id: "figma-id",
      email_optional: true,
    });

    const documentSide = fromConfigDocument(
      decodeCliConfig({
        auth: {
          external: {
            figma: { enabled: true, client_id: "figma-id", secret: "figma-secret" },
          },
        },
      }),
    );
    // The document arm copies the whole decoded provider struct (minus the secret leaf) verbatim,
    // not just the two fields declared above.
    expect(documentSide.auth?.external?.figma).toEqual({
      enabled: true,
      client_id: "figma-id",
      url: "",
      redirect_uri: "",
      skip_nonce_check: false,
      email_optional: false,
    });
  });

  test("sms_otp_length/sms_otp_exp map to auth.sms.otp_length/otp_expiry", () => {
    const apiSide = fromApiProjectConfig({ auth: { sms_otp_length: 6, sms_otp_exp: 60 } });
    expect(apiSide.auth?.sms?.otp_length).toBe(6);
    expect(apiSide.auth?.sms?.otp_expiry).toBe(60);

    const documentSide = fromConfigDocument(
      decodeCliConfig({ auth: { sms: { otp_length: 8, otp_expiry: 120 } } }),
    );
    expect(documentSide.auth?.sms?.otp_length).toBe(8);
    expect(documentSide.auth?.sms?.otp_expiry).toBe(120);
  });

  // Twilio-only: no `sms_twilio_verify_content_sid` API counterpart.
  test("sms_twilio_content_sid maps to auth.sms.twilio.content_sid, gated the same as its siblings", () => {
    const apiSide = fromApiProjectConfig({
      auth: { sms_provider: "twilio", sms_twilio_content_sid: "HXreal00000000000000000000000000" },
    });
    expect(apiSide.auth?.sms?.twilio?.content_sid).toBe("HXreal00000000000000000000000000");

    const explicitlyUnset = fromApiProjectConfig({
      auth: { sms_provider: "", sms_twilio_content_sid: "HXreal00000000000000000000000000" },
    });
    expect(Object.hasOwn(explicitlyUnset.auth?.sms?.twilio ?? {}, "content_sid")).toBe(false);

    const documentSide = fromConfigDocument(
      decodeCliConfig({
        auth: {
          sms: {
            twilio: {
              enabled: true,
              account_sid: "AC1",
              message_service_sid: "MG1",
              content_sid: "HX1",
              auth_token: "at1",
            },
          },
        },
      }),
    );
    expect(documentSide.auth?.sms?.twilio?.content_sid).toBe("HX1");
  });
});

describe("fromApiProjectConfig — secrets (ADR 0019 rule 5)", () => {
  test.each([
    ["smtp_pass", ["auth", "email", "smtp", "pass"]],
    ["external_github_secret", ["auth", "external", "github", "secret"]],
    ["sms_twilio_auth_token", ["auth", "sms", "twilio", "auth_token"]],
    ["hook_send_email_secrets", ["auth", "hook", "send_email", "secrets"]],
    ["security_captcha_secret", ["auth", "captcha", "secret"]],
  ])(
    "%s is absent from typed output and unmappedApiFields, but present in _apiResponse",
    (apiKey) => {
      const result = fromApiProjectConfig({ auth: { [apiKey]: "the-secret-value" } });
      expect(result.auth).toBeUndefined();
      expect(unmappedApiFields(result)).toEqual({});
      expect((result._apiResponse as Record<string, unknown>).auth).toEqual({
        [apiKey]: "the-secret-value",
      });
    },
  );

  // None of these four have a registry row at all, so they'd otherwise leak their HMAC digest into
  // `unmappedApiFields`; the orphan list treats each as consumed anyway.
  test.each([
    "external_figma_secret",
    "external_slack_secret",
    "hook_after_user_created_secrets",
    "nimbus_oauth_client_secret",
  ])(
    "a secret-shaped GoTrue key with no registry row (%s) is still absent from unmappedApiFields",
    (apiKey) => {
      const result = fromApiProjectConfig({ auth: { [apiKey]: "the-secret-value" } });
      expect(unmappedApiFields(result)).toEqual({});
      expect((result._apiResponse as Record<string, unknown>).auth).toEqual({
        [apiKey]: "the-secret-value",
      });
    },
  );
});

describe("fromApiProjectConfig — null convention", () => {
  // `stringRow` declares a `transform` specifically so it can treat `null` as "omit" itself,
  // rather than throwing via `expectString`.
  test("auth.site_url null is omitted via stringRow's own transform", () => {
    const result = fromApiProjectConfig({ auth: { site_url: null } });
    expect(result.auth).toBeUndefined();
  });

  test("api.db_pool null has no counterpart row at all (still omitted)", () => {
    const result = fromApiProjectConfig({ api: { db_pool: null } });
    expect(result.api).toBeUndefined();
    expect(unmappedApiFields(result)).toEqual({ api: { db_pool: null } });
  });
});

describe("fromApiProjectConfig — unknown/API-ahead fields", () => {
  test("a fake field inside a known section, an unknown auth key, and a whole new section all decode without failing", () => {
    const attributes = {
      api: { max_rows: 5, brand_new_field: "future" },
      auth: { some_new_setting: true },
      new_service: { foo: "bar" },
    };
    expect(() => fromApiProjectConfig(attributes)).not.toThrow();
    const result = fromApiProjectConfig(attributes);

    // Never on the typed output.
    expect(result.api).toEqual({ max_rows: 5 });
    expect(Object.hasOwn(result, "new_service")).toBe(false);

    // Always reachable via unmappedApiFields and _apiResponse.
    expect(unmappedApiFields(result)).toEqual({
      api: { brand_new_field: "future" },
      auth: { some_new_setting: true },
      new_service: { foo: "bar" },
    });
    expect(result._apiResponse).toEqual(attributes);
  });
});

describe("fromApiProjectConfig — _apiResponse (ADR 0019 rules 1/3/4)", () => {
  test("is an own, non-enumerable, frozen deep clone of the unwrapped attributes", () => {
    const attributes = { api: { max_rows: 5 } };
    const result = fromApiProjectConfig(apiEnvelope(attributes));

    expect(Object.getOwnPropertyNames(result)).toContain("_apiResponse");
    expect(Object.keys(result)).not.toContain("_apiResponse");
    expect(result._apiResponse).toEqual(attributes);
    expect(result._apiResponse).not.toBe(attributes);
    expect(result._apiResponse?.api).not.toBe(attributes.api);
    expect(Object.isFrozen(result._apiResponse)).toBe(true);
    expect(Object.isFrozen(result._apiResponse?.api)).toBe(true);
  });

  test("mutating the caller's input after the call does not affect the attached _apiResponse", () => {
    const attributes: { api: { max_rows: number } } = { api: { max_rows: 5 } };
    const result = fromApiProjectConfig(attributes);
    attributes.api.max_rows = 999;
    expect(result._apiResponse).toEqual({ api: { max_rows: 5 } });
  });

  test("is invisible to JSON.stringify, object spread, and Object.assign", () => {
    const result = fromApiProjectConfig({ api: { max_rows: 5 } });

    expect(JSON.stringify(result)).not.toContain("_apiResponse");
    const spread = { ...result };
    expect(Object.hasOwn(spread, "_apiResponse")).toBe(false);
    const assigned = Object.assign({}, result);
    expect(Object.hasOwn(assigned, "_apiResponse")).toBe(false);
  });

  test("subtractCliConfig never surfaces _apiResponse in its result", () => {
    const result = fromApiProjectConfig({ api: { max_rows: 5 } });
    const overlay = subtractCliConfig(result, {});
    expect(Object.getOwnPropertyNames(overlay)).not.toContain("_apiResponse");
  });
});

describe("fromApiProjectConfig — clone/freeze robustness (CLI-2230)", () => {
  // Attaching `_apiResponse` clones and freezes the raw attributes; these payload shapes must
  // throw the package's own `ProjectConfigParseError`, not a raw uncaught error.
  test("a pathologically deep raw attributes payload throws ProjectConfigParseError, not an uncaught RangeError", () => {
    let deeplyNested: Record<string, unknown> = { leaf: "value" };
    for (let i = 0; i < 100; i += 1) {
      deeplyNested = { nested: deeplyNested };
    }
    expect(() => fromApiProjectConfig({ new_service: deeplyNested })).toThrow(
      ProjectConfigParseError,
    );
  });

  test("a self-referential (cyclic) raw attributes payload throws ProjectConfigParseError, not an uncaught RangeError", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(() => fromApiProjectConfig({ new_service: cyclic })).toThrow(ProjectConfigParseError);
  });

  test("a function-valued unmapped field throws ProjectConfigParseError, not an uncaught DOMException", () => {
    expect(() => fromApiProjectConfig({ new_service: { fn: () => 1 } })).toThrow(
      ProjectConfigParseError,
    );
  });
});

describe("attachApiResponse", () => {
  test("restores _apiResponse lost across a spread, as a new object", () => {
    const result = fromApiProjectConfig({ api: { max_rows: 5 } });
    const spread: ProjectConfig = { ...result };
    expect(spread._apiResponse).toBeUndefined();

    const restored = attachApiResponse(spread, { api: { max_rows: 5 } });
    expect(restored).not.toBe(spread);
    expect(restored.api).toEqual({ max_rows: 5 });
    expect(restored._apiResponse).toEqual({ api: { max_rows: 5 } });
    expect(unmappedApiFields(restored)).toEqual({});
  });

  test("restores _apiResponse lost across structuredClone", () => {
    const result = fromApiProjectConfig({ api: { max_rows: 5 }, new_field: "x" });
    const cloned: ProjectConfig = structuredClone(result);
    expect(cloned._apiResponse).toBeUndefined();

    const restored = attachApiResponse(cloned, { api: { max_rows: 5 }, new_field: "x" });
    expect(unmappedApiFields(restored)).toEqual({ new_field: "x" });
  });

  test("throws ProjectConfigParseError rather than silently substituting {} for a non-object config", () => {
    let thrown: unknown;
    try {
      // @ts-expect-error — exercising the runtime guard against a non-object config.
      attachApiResponse("not an object", { api: { max_rows: 5 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).message).toContain("got string");
  });
});

describe("fromApiProjectConfig — composition with the sparse core", () => {
  test("subtracting a mapped result from itself yields an empty overlay", () => {
    const result = fromApiProjectConfig(fullAttributesFixture);
    expect(subtractCliConfig(result, result)).toEqual({});
  });

  test("a mapped ProjectConfig is assignable to EffectiveConfig without a cast", () => {
    const asEffectiveConfig: EffectiveConfig = fromApiProjectConfig(fullAttributesFixture);
    expect(asEffectiveConfig).toEqual(expectedFullMappedOutput);
  });

  test("maps every exercised section of a realistic fixture to the expected typed output", () => {
    const result = fromApiProjectConfig(fullAttributesFixture);
    expect(result).toEqual(expectedFullMappedOutput);
  });
});

describe("document/API duration and byte-size convergence", () => {
  test("a document spelling and the equivalent API encoding converge on identical strings and subtract to {} for those fields", () => {
    const documentSide = fromConfigDocument(
      decodeCliConfig({
        auth: { sessions: { timebox: "24h" }, email: { max_frequency: "60s" } },
        storage: { file_size_limit: "52428800" },
      }),
    );
    const apiSide = fromApiProjectConfig({
      auth: { sessions_timebox: 24, smtp_max_frequency: 60 },
      storage: { file_size_limit: 52428800 },
    });

    expect(documentSide.auth?.sessions?.timebox).toBe(apiSide.auth?.sessions?.timebox);
    expect(documentSide.auth?.email?.max_frequency).toBe(apiSide.auth?.email?.max_frequency);
    expect(documentSide.storage?.file_size_limit).toBe(apiSide.storage?.file_size_limit);

    const isolate = (config: ProjectConfig) => ({
      auth: {
        sessions: { timebox: config.auth?.sessions?.timebox },
        email: { max_frequency: config.auth?.email?.max_frequency },
      },
      storage: { file_size_limit: config.storage?.file_size_limit },
    });
    expect(subtractCliConfig(isolate(documentSide), isolate(apiSide))).toEqual({});
    expect(subtractCliConfig(isolate(apiSide), isolate(documentSide))).toEqual({});
  });
});

describe("toProjectConfig", () => {
  test("the { cliConfig } arm dispatches to fromConfigDocument", () => {
    const config = getDefaultCliConfig();
    expect(toProjectConfig({ cliConfig: config })).toEqual(fromConfigDocument(config));
  });

  test("the { apiResponse } arm dispatches to fromApiProjectConfig", () => {
    expect(toProjectConfig({ apiResponse: fullAttributesFixture })).toEqual(
      fromApiProjectConfig(fullAttributesFixture),
    );
  });

  test("throws ProjectConfigParseError rather than a raw TypeError when neither own key is present", () => {
    let thrown: unknown;
    try {
      // @ts-expect-error — exercising the runtime guard against a source with neither own key.
      toProjectConfig({});
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).message).toContain("got neither");
  });

  test("throws ProjectConfigParseError when both own keys are present", () => {
    let thrown: unknown;
    try {
      toProjectConfig({ cliConfig: getDefaultCliConfig(), apiResponse: fullAttributesFixture });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).message).toContain("got both");
  });
});

describe("comparableProjectConfigPaths / isComparableProjectConfigPath", () => {
  test("contains representative mapped paths and excludes secret rows and realtime", () => {
    const hasPath = (target: ReadonlyArray<string>) =>
      comparableProjectConfigPaths.some(
        (path) =>
          path.length === target.length && path.every((segment, i) => segment === target[i]),
      );

    expect(hasPath(["api", "max_rows"])).toBe(true);
    expect(hasPath(["auth", "enable_signup"])).toBe(true);
    expect(hasPath(["auth", "captcha", "secret"])).toBe(false);
    expect(hasPath(["auth", "email", "smtp", "pass"])).toBe(false);
    expect(comparableProjectConfigPaths.some((path) => path[0] === "realtime")).toBe(false);
  });

  test("isComparableProjectConfigPath agrees with comparableProjectConfigPaths' membership", () => {
    expect(isComparableProjectConfigPath(["api", "max_rows"])).toBe(true);
    expect(isComparableProjectConfigPath(["auth", "enable_signup"])).toBe(true);
    expect(isComparableProjectConfigPath(["auth", "captcha", "secret"])).toBe(false);
    expect(isComparableProjectConfigPath(["realtime", "enabled"])).toBe(false);
    expect(isComparableProjectConfigPath(["not", "a", "real", "path"])).toBe(false);
  });

  test("comparableProjectConfigPaths does NOT rescue a diff against a document operand that never declared the sub-section at all", () => {
    // The API side maps `email.smtp.enabled` unconditionally, even when the document operand's
    // `auth` section is present but never mentions `[auth.email.smtp]` at all.
    // `auth.email.smtp.enabled` is a comparable leaf, yet it still survives as phantom drift,
    // since `subtractCliConfig` keeps a value verbatim whenever its baseline counterpart is
    // absent — restricting to comparable paths only catches whole-section false positives, not
    // this finer-grained one.
    const apiSide = fromApiProjectConfig({ auth: { smtp_host: "" } });
    const documentSide = fromConfigDocument({ auth: { site_url: "https://example.com" } });

    expect(isComparableProjectConfigPath(["auth", "email", "smtp", "enabled"])).toBe(true);
    expect(documentSide).toEqual({ auth: { site_url: "https://example.com" } });

    const overlay = subtractCliConfig(apiSide, documentSide);
    expect(overlay).toEqual({ auth: { email: { smtp: { enabled: false } } } });
  });
});

describe("unmappedApiFields", () => {
  test("is {} for a file-sourced ProjectConfig (no _apiResponse at all)", () => {
    const fileSourced: ProjectConfig = fromConfigDocument(getDefaultCliConfig());
    expect(unmappedApiFields(fileSourced)).toEqual({});
  });

  test("reports known-but-unmapped fields and omits mapped fields and secrets", () => {
    const result = fromApiProjectConfig(fullAttributesFixture);
    const unmapped = unmappedApiFields(result);

    // Known-but-unmapped fields survive.
    expect(unmapped.api).toMatchObject({ db_pool_acquisition_timeout: 10 });
    expect(unmapped.pooler).toMatchObject({ server_lifetime: 3600 });
    expect(unmapped.storage).toMatchObject({
      capabilities: { list_v2: true },
      upstream_target: "main",
    });
    expect(unmapped.database).toMatchObject({ postgres_settings: { log_checkpoints: true } });
    expect(unmapped.realtime).toBeDefined();

    // Mapped fields never show up as unmapped.
    expect(unmapped.api).not.toHaveProperty("db_schema");
    expect(unmapped.database).not.toHaveProperty("major_version");

    // Secret keys stay absent even from the unmapped report.
    expect(unmapped.auth).not.toHaveProperty("smtp_pass");
    expect(unmapped.auth).not.toHaveProperty("external_github_secret");
  });

  test("API-ahead keys shaped like our metadata convention ($x/_x) surface as unmapped, since raw API attributes never legitimately carry it", () => {
    const result = fromApiProjectConfig(fullAttributesFixture);
    const unmapped = unmappedApiFields(result);

    expect(unmapped.api).toMatchObject({ $weird: 1, _private: 2 });
  });

  test("returns {} when every field in _apiResponse is fully mapped", () => {
    const result = fromApiProjectConfig({ api: { max_rows: 5 } });
    expect(unmappedApiFields(result)).toEqual({});
  });

  // `walkUnmapped`'s own depth guard is no longer reachable through the public API on its own:
  // every path that attaches `_apiResponse` now shares the same depth bound at construction time,
  // so a payload deep enough always fails earlier — see the clone/freeze robustness tests above.
  // The guard remains as defense in depth.
});

describe("review round: numeric and provider narrowing (CLI-2230)", () => {
  test("a fractional value on an integer-typed field throws with its apiPath", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ api: { max_rows: 1.5 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["api", "max_rows"]);
    expect((thrown as ProjectConfigParseError).message).toContain("integer");
  });

  test("fractional session hours map faithfully (no whole-hour rounding)", () => {
    const result = fromApiProjectConfig({ auth: { sessions_timebox: 1.5 } });
    // A standalone mapping must represent the hosted value, not round it.
    expect(result.auth?.sessions?.timebox).toBe("1h30m0s");
  });

  test("a non-string apple client_id throws instead of silently omitting", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { external_apple_client_id: 123 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual([
      "auth",
      "external_apple_client_id",
    ]);
  });

  test("a non-string apple additional_client_ids throws instead of being ignored", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({
        auth: { external_apple_client_id: "main", external_apple_additional_client_ids: 5 },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual([
      "auth",
      "external_apple_additional_client_ids",
    ]);
  });

  test("a digit-less document duration stays verbatim instead of rewriting to 0s", () => {
    // A strict duration parse rejects "s"; the canonicalizer therefore leaves it
    // untouched rather than silently reading it as zero.
    const projected = fromConfigDocument({ auth: { sessions: { timebox: "s" } } });
    expect(projected.auth?.sessions?.timebox).toBe("s");
  });
});

describe("review round: aliasing, unknown-empty sections, path encoding (CLI-2230)", () => {
  test("object elements inside hosted arrays are copied, not aliased", () => {
    // `api.schemas` is used as a probe for the array-of-objects copy path: a `Record<string,
    // unknown>` operand is assignable to `EffectiveConfig` (every property optional) without a
    // cast, and `fromConfigDocument` itself runs no schema validation on its input.
    const element = { nested: "value" };
    const probe: Record<string, unknown> = { api: { schemas: [element] } };
    const projected = fromConfigDocument(probe);
    const copied = projected.api?.schemas?.[0];
    expect(copied).toEqual(element);
    expect(copied).not.toBe(element);
  });

  test("an unknown empty section survives into unmappedApiFields", () => {
    const result = fromApiProjectConfig({ brand_new_service: {} });
    expect(unmappedApiFields(result)).toEqual({ brand_new_service: {} });
  });

  test("a raw key that would collide with a registry path under join-encoding stays unmapped", () => {
    // A NUL between "auth" and "site_url" must not collide with the consumed path ["auth",
    // "site_url"]: pathKey JSON-encodes the segment array instead of joining on a delimiter.
    const collidingKey = ["auth", "site_url"].join(String.fromCharCode(0));
    const result = fromApiProjectConfig({ [collidingKey]: "x" });
    expect(unmappedApiFields(result)).toEqual({ [collidingKey]: "x" });
  });

  test("a non-string password_required_characters throws with its apiPath", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { password_required_characters: 123 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual([
      "auth",
      "password_required_characters",
    ]);
  });

  test("an unrecognized password character-class string still omits the field", () => {
    // An enum member this package version doesn't model — same bucket as pool_mode "statement":
    // absent from typed output and unmappedApiFields, reachable via _apiResponse.
    const result = fromApiProjectConfig({ auth: { password_required_characters: "abc" } });
    expect(Object.hasOwn(result, "auth")).toBe(false);
    expect(unmappedApiFields(result)).toEqual({});
  });
});

describe("review round: oauth_server rows, known-empty pruning, DAG walk (CLI-2230)", () => {
  test("oauth_server settings map, including the authorization path rename", () => {
    const result = fromApiProjectConfig({
      auth: {
        oauth_server_enabled: true,
        oauth_server_allow_dynamic_registration: false,
        oauth_server_authorization_path: "/oauth/authorize",
      },
    });
    expect(result.auth?.oauth_server).toEqual({
      enabled: true,
      allow_dynamic_registration: false,
      authorization_url_path: "/oauth/authorize",
    });
  });

  test("known-but-empty containers are pruned from unmappedApiFields", () => {
    const result = fromApiProjectConfig({ database: { postgres_settings: {} }, auth: {} });
    expect(unmappedApiFields(result)).toEqual({});
  });

  test("a shared-reference DAG is rejected in bounded time with a typed error", () => {
    // ~40 shared levels × 2 properties ≈ 2^41 tree paths within the depth bound; the visit cap
    // must reject this as pathological instead of hanging. Real JSON from the network never
    // shares references.
    let node: Record<string, unknown> = { leaf: true };
    for (let level = 0; level < 40; level++) {
      node = { a: node, b: node };
    }
    const startedAt = performance.now();
    expect(() => fromApiProjectConfig({ shared_dag: node })).toThrow(ProjectConfigParseError);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  test("a non-string sms_test_otp throws with its apiPath", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { sms_test_otp: 123 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["auth", "sms_test_otp"]);
  });

  test("a non-string captcha provider throws; a recognized one maps; an unknown string omits", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { security_captcha_provider: 7 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);

    const recognized = fromApiProjectConfig({ auth: { security_captcha_provider: "hcaptcha" } });
    expect(recognized.auth?.captcha?.provider).toBe("hcaptcha");

    const unknown = fromApiProjectConfig({ auth: { security_captcha_provider: "novelcaptcha" } });
    expect(Object.hasOwn(unknown, "auth")).toBe(false);
  });
});

describe("review round: pre-decode depth guard, caller-misuse reason, readonly metadata (CLI-2230)", () => {
  test("a pathologically deep value under auth throws typed before schema decode", () => {
    let node: Record<string, unknown> = { leaf: true };
    for (let level = 0; level < 200; level++) {
      node = { nested: node };
    }
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { some_future_key: node } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
  });

  test("a null dispatcher source throws the typed caller-misuse error, not a TypeError", () => {
    let thrown: unknown;
    try {
      toProjectConfig(null as unknown as Parameters<typeof toProjectConfig>[0]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    expect((thrown as ProjectConfigParseError).suggestion).toBeUndefined();
  });

  test("neither/both dispatcher sources carry the caller-misuse reason without the upgrade suggestion", () => {
    for (const source of [{}, { cliConfig: {}, apiResponse: {} }]) {
      let thrown: unknown;
      try {
        toProjectConfig(source as unknown as Parameters<typeof toProjectConfig>[0]);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
      expect((thrown as ProjectConfigParseError).suggestion).toBeUndefined();
    }
  });

  test("malformed API payloads keep the api_response semantics (no caller-misuse reason)", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig(42);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBeUndefined();
    expect((thrown as ProjectConfigParseError).suggestion).toBeDefined();
  });

  test("_apiResponse is readonly at compile time and frozen at runtime", () => {
    const result = fromApiProjectConfig({ api: { max_rows: 5 } });
    const metadata = result._apiResponse;
    expect(metadata).toBeDefined();
    expect(Object.isFrozen(metadata)).toBe(true);
    expect(() => {
      // @ts-expect-error — the frozen metadata must not be assignable; the
      // runtime counterpart is the strict-mode TypeError asserted here.
      metadata["foo"] = "bar";
    }).toThrow(TypeError);
  });
});

describe("review round: deep-readonly metadata, integer frequencies, provider narrowing (CLI-2230)", () => {
  test("nested _apiResponse arrays are readonly under a readonly-preserving guard and frozen at runtime", () => {
    // `Array.isArray` narrows to a mutable `any[]` view (microsoft/TypeScript#17002); a
    // readonly-preserving guard like this one is needed for mutation to not compile. Runtime
    // deep-freeze backstops the guard.
    const isReadonlyJsonArray = (
      value: ReadonlyJsonValue | undefined,
    ): value is ReadonlyArray<ReadonlyJsonValue> => Array.isArray(value);

    const result = fromApiProjectConfig({ some_new_top: ["a", "b"] });
    const nested = result._apiResponse?.["some_new_top"];
    if (!isReadonlyJsonArray(nested)) {
      throw new Error("expected some_new_top to narrow to a readonly array");
    }
    expect(Object.isFrozen(nested)).toBe(true);
    // @ts-expect-error — a readonly-narrowed nested array has no push.
    expect(() => nested.push("c")).toThrow(TypeError);
  });

  test("a fractional *_max_frequency throws (the contract types it isInt)", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { smtp_max_frequency: 1.5 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["auth", "smtp_max_frequency"]);
  });

  test("a non-string sms_provider throws with its apiPath", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { sms_provider: 7 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["auth", "sms_provider"]);
  });
});

describe("review round: operand guards, empty-entry preservation, duration bounds (CLI-2230)", () => {
  test("a non-object fromConfigDocument operand throws the typed caller-misuse error", () => {
    for (const operand of [null, undefined, ["not", "a", "config"]]) {
      let thrown: unknown;
      try {
        fromConfigDocument(operand as unknown as Parameters<typeof fromConfigDocument>[0]);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    }
  });

  test("record entries whose values are empty structs by design survive projection", () => {
    const projected = fromConfigDocument({
      storage: { analytics: { buckets: { reports: {} } } },
    });
    expect(projected.storage?.analytics?.buckets).toEqual({ reports: {} });
  });

  test("sections the copy itself emptied still disappear", () => {
    const withOnlySecret = decodeCliConfig({
      auth: { captcha: { enabled: true, provider: "hcaptcha", secret: "captcha-secret" } },
    });
    const projected = fromConfigDocument({ auth: { captcha: withOnlySecret.auth.captcha } });
    // captcha kept its non-secret fields; only the secret leaf is gone.
    expect(projected.auth?.captcha).toEqual({ enabled: true, provider: "hcaptcha" });
  });

  test("session-hour values beyond the formatter's range throw with their apiPath", () => {
    for (const hours of [1e300, 1e22, -1e300, -1e22]) {
      let thrown: unknown;
      try {
        fromApiProjectConfig({ auth: { sessions_timebox: hours } });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).apiPath).toEqual(["auth", "sessions_timebox"]);
    }
    // A sane value still maps.
    const result = fromApiProjectConfig({ auth: { sessions_timebox: 24 } });
    expect(result.auth?.sessions?.timebox).toBe("24h0m0s");
  });

  test("negative session hours render with their sign, like the legacy apply", () => {
    // `durationString` prepends the sign and the document schema keeps timebox a plain string, so
    // a signed hosted value maps instead of throwing.
    expect(fromApiProjectConfig({ auth: { sessions_timebox: -1 } }).auth?.sessions?.timebox).toBe(
      "-1h0m0s",
    );
    expect(
      fromApiProjectConfig({ auth: { sessions_inactivity_timeout: -1.5 } }).auth?.sessions
        ?.inactivity_timeout,
    ).toBe("-1h30m0s");
    // Document-side canonicalization converges on the same spelling.
    const projected = fromConfigDocument({ auth: { sessions: { timebox: "-1h" } } });
    expect(projected.auth?.sessions?.timebox).toBe("-1h0m0s");
  });
});

describe("review round: sibling validation, formatter overflow, prototype lookups (CLI-2230)", () => {
  test("a malformed additional_client_ids throws even when the main client id is null", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({
        auth: { external_apple_client_id: null, external_apple_additional_client_ids: 5 },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual([
      "auth",
      "external_apple_additional_client_ids",
    ]);
    // A null anchor with a valid sibling still omits the field entirely.
    const omitted = fromApiProjectConfig({
      auth: { external_apple_client_id: null, external_apple_additional_client_ids: "b,c" },
    });
    expect(Object.hasOwn(omitted, "auth")).toBe(false);
  });

  test("a document duration too large for the formatter stays verbatim", () => {
    const projected = fromConfigDocument({
      auth: { sessions: { timebox: "1000000000000000000000h" } },
    });
    expect(projected.auth?.sessions?.timebox).toBe("1000000000000000000000h");
  });

  test("prototype-inherited charset keys are omitted, not resolved", () => {
    for (const key of ["constructor", "__proto__", "toString"]) {
      const result = fromApiProjectConfig({ auth: { password_required_characters: key } });
      expect(Object.hasOwn(result, "auth")).toBe(false);
    }
  });

  test("a document file_size_limit that overflows through its suffix stays verbatim", () => {
    const projected = fromConfigDocument({ storage: { file_size_limit: "1e308KiB" } });
    expect(projected.storage?.file_size_limit).toBe("1e308KiB");
  });
});

describe("review round: duration/size bounds and freeze failures (CLI-2230)", () => {
  test("an out-of-range *_max_frequency throws instead of formatting an unparsable duration", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { smtp_max_frequency: 10_000_000_000 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["auth", "smtp_max_frequency"]);
  });

  test("a negative storage file_size_limit throws instead of formatting -1B", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ storage: { file_size_limit: -1 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["storage", "file_size_limit"]);
  });

  test("canonicalization applies the push formatter's h/m sub-second truncation", () => {
    const projected = fromConfigDocument({
      auth: {
        sessions: { timebox: "1h0.5s", inactivity_timeout: "1m0.5s" },
      },
    });
    // The push pipeline truncates sub-second remainders before converting to hours, so "1h0.5s"
    // stores exactly one hour and the canonical spelling predicts that reading.
    expect(projected.auth?.sessions?.timebox).toBe("1h0m0s");
    expect(projected.auth?.sessions?.inactivity_timeout).toBe("1m0s");
    // Sub-minute magnitudes keep their fraction.
    const subMinute = fromConfigDocument({ auth: { sessions: { timebox: "59.5s" } } });
    expect(subMinute.auth?.sessions?.timebox).toBe("59.5s");
  });

  test("an unfreezable raw attribute value throws the typed caller-misuse error", () => {
    let thrown: unknown;
    try {
      attachApiResponse({}, { bytes: new Uint8Array([1]) });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
  });
});

describe("review round: absent anchors, exponent-free seconds, non-plain values (CLI-2230)", () => {
  test("a malformed additional_client_ids throws even when the anchor key is absent", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { external_google_additional_client_ids: 5 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual([
      "auth",
      "external_google_additional_client_ids",
    ]);
    // A valid sibling with an absent anchor still omits the field (nothing to fold into) and
    // stays consumed.
    const omitted = fromApiProjectConfig({
      auth: { external_google_additional_client_ids: "b,c" },
    });
    expect(Object.hasOwn(omitted, "auth")).toBe(false);
    expect(unmappedApiFields(omitted)).toEqual({});
  });

  test("sub-microsecond remainders format fixed-decimal, never exponent notation", () => {
    // Document side: the push-formatter truncation drops the remainder.
    const projected = fromConfigDocument({ auth: { sessions: { timebox: "1h1ns" } } });
    expect(projected.auth?.sessions?.timebox).toBe("1h0m0s");
    // API arm: the API formatter renders a hosted sub-second tail
    // fixed-decimal, never exponent notation (1h + 1ns in hours).
    const api = fromApiProjectConfig({ auth: { sessions_timebox: 1 + 1e-9 / 3600 } });
    expect(api.auth?.sessions?.timebox).toBe("1h0m0.000000001s");
  });

  test("non-plain structured-cloneable values are rejected before attach", () => {
    for (const nonPlain of [new Map(), new Set(), DateTime.toDateUtc(DateTime.nowUnsafe())]) {
      let thrown: unknown;
      try {
        attachApiResponse({}, { x: nonPlain as unknown as ReadonlyJsonValue } as unknown as Record<
          string,
          unknown
        >);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    }
  });
});

describe("review round: clone taxonomy, precision bound, type discriminator, secret validation (CLI-2230)", () => {
  test("a non-cloneable raw value carries the caller-misuse reason", () => {
    let thrown: unknown;
    try {
      attachApiResponse({}, { x: () => {} });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
  });

  test("a duration past the float precision bound stays verbatim (no silent rounding)", () => {
    const projected = fromConfigDocument({ auth: { sessions: { timebox: "2502h1ns" } } });
    // 2502h1ns exceeds Number.MAX_SAFE_INTEGER nanoseconds — canonicalizing
    // would silently drop the 1ns, so the value must stay as written.
    expect(projected.auth?.sessions?.timebox).toBe("2502h1ns");
  });

  test("an envelope for a different resource type throws instead of partially mapping", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({
        data: { type: "some_other_resource", attributes: { api: { max_rows: 5 } } },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    // An envelope without a type stays tolerated.
    const lenient = fromApiProjectConfig({ data: { attributes: { api: { max_rows: 5 } } } });
    expect(lenient.api?.max_rows).toBe(5);
  });

  test("a malformed secret value throws instead of being silently consumed", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { smtp_pass: 123 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["auth", "smtp_pass"]);
    // Null and digest strings still omit without throwing.
    expect(Object.hasOwn(fromApiProjectConfig({ auth: { smtp_pass: null } }), "auth")).toBe(false);
    expect(Object.hasOwn(fromApiProjectConfig({ auth: { smtp_pass: "hmac" } }), "auth")).toBe(
      false,
    );
  });
});

describe("review round: safe integers, truncation, bigint, fractional-hour bound (CLI-2230)", () => {
  test("an unsafe integer throws instead of laundering JSON parse rounding", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ api: { max_rows: Number.MAX_SAFE_INTEGER + 2 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).message).toContain("a safe integer");
  });

  test("fractional nanoseconds round like the push parser (the pipeline authority)", () => {
    // The push parser rounds fractional nanoseconds; canonicalization predicts its reading rather
    // than truncating, which would target a value push never produces.
    const projected = fromConfigDocument({ auth: { sessions: { timebox: "1.0000000005s" } } });
    expect(projected.auth?.sessions?.timebox).toBe("1.000000001s");
  });

  test("a bigint raw value throws the typed caller-misuse error", () => {
    let thrown: unknown;
    try {
      attachApiResponse({}, { new_service: 1n });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
  });

  test("fractional session hours inside the safe range map instead of tripping a whole-hour ceiling", () => {
    const result = fromApiProjectConfig({ auth: { sessions_timebox: 2501.5 } });
    expect(result.auth?.sessions?.timebox).toBe("2501h30m0s");
  });
});

describe("review round: non-JSON primitives, tiny hours, readonly report, whole-second frequencies, disabled sentinel (CLI-2230)", () => {
  // `undefined` and `NaN` have no JSON.parse-reachable spelling, so both stay caller-misuse;
  // ±Infinity is JSON-reachable (`1e400` overflows to it) and is handled by the sibling test below.
  test("undefined and NaN raw values throw the typed caller-misuse error", () => {
    for (const bad of [{ x: undefined }, { x: Number.NaN }]) {
      let thrown: unknown;
      try {
        attachApiResponse({}, bad);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    }
  });

  test("a ±Infinity raw value on an UNKNOWN field decodes successfully and surfaces as null in unmappedApiFields", () => {
    // 1e400 overflows to Infinity during JSON.parse itself — this is what a
    // real platform payload with a numeric field nothing reads can look like,
    // not a hand-constructed edge case.
    const parsed: { api: { max_rows: number }; brand_new_platform_field: number } = JSON.parse(
      '{"api":{"max_rows":5},"brand_new_platform_field":1e400}',
    );
    expect(parsed.brand_new_platform_field).toBe(Number.POSITIVE_INFINITY);
    const result = fromApiProjectConfig(parsed);
    expect(result.api?.max_rows).toBe(5);
    expect(result._apiResponse?.["brand_new_platform_field"]).toBe(Number.POSITIVE_INFINITY);
    expect(unmappedApiFields(result)).toEqual({ brand_new_platform_field: null });
  });

  test("attachApiResponse also tolerates a ±Infinity raw value — the caller-path counterpart of fromApiProjectConfig's relaxation", () => {
    const parsed: { x: number } = JSON.parse('{"x":1e400}');
    expect(parsed.x).toBe(Number.POSITIVE_INFINITY);
    const result = attachApiResponse({}, parsed);
    expect(result._apiResponse?.["x"]).toBe(Number.POSITIVE_INFINITY);
  });

  test("a bare non-finite scalar at an unmapped path (not nested inside an array) surfaces as null too", () => {
    const parsed: { brand_new_platform_field: number } = JSON.parse(
      '{"brand_new_platform_field":-1e400}',
    );
    expect(parsed.brand_new_platform_field).toBe(Number.NEGATIVE_INFINITY);
    const result = fromApiProjectConfig(parsed);
    expect(unmappedApiFields(result)).toEqual({ brand_new_platform_field: null });
  });

  test("a sub-nanosecond session-hour value truncates to 0s instead of exponent notation", () => {
    const result = fromApiProjectConfig({ auth: { sessions_timebox: 1e-20 } });
    expect(result.auth?.sessions?.timebox).toBe("0s");
  });

  test("the unmapped report is readonly at compile time and an all-finite leaf array keeps the frozen _apiResponse identity", () => {
    const result = fromApiProjectConfig({ brand_new: ["a"] });
    const report = unmappedApiFields(result);
    const leaf = report["brand_new"];
    expect(Array.isArray(leaf)).toBe(true);
    expect(Object.isFrozen(leaf)).toBe(true);
    // No non-finite value anywhere inside, so the sanitizing walk is a no-op and hands back the
    // same array `_apiResponse` already holds, not a fresh copy.
    expect(leaf).toBe(result._apiResponse?.["brand_new"]);
    expect(() => {
      // @ts-expect-error — the report's index is readonly.
      report["brand_new"] = null;
      // The rebuilt container isn't frozen, so assignment would succeed at runtime; only the
      // compile-time readonly guards it. Throws manually to keep the expectation uniform.
      throw new TypeError("compile-only guard");
    }).toThrow(TypeError);
  });

  // `walkUnmapped` returns an unmapped array leaf wholesale rather than walking it
  // element-by-element, so a non-finite number nested inside one must still be sanitized before
  // it reaches `unmappedApiFields`'s return.
  test("a non-finite number hiding inside an unmapped array leaf (including nested in an object) surfaces as null via a sanitized copy", () => {
    const parsed: { brand_new: ReadonlyArray<unknown> } = JSON.parse(
      '{"brand_new":[1e400,{"x":-1e400,"y":1}]}',
    );
    expect(parsed.brand_new[0]).toBe(Number.POSITIVE_INFINITY);
    const result = fromApiProjectConfig(parsed);
    const report = unmappedApiFields(result);
    expect(report["brand_new"]).toEqual([null, { x: null, y: 1 }]);
    // Sanitizing produces a fresh copy here, unlike the all-finite case above.
    expect(report["brand_new"]).not.toBe(result._apiResponse?.["brand_new"]);
  });

  // `unmappedApiFields` must guard its own input boundary like the other public entry points,
  // rather than leaking a raw error past this package's typed contract.
  test("a non-object operand throws the typed caller-misuse error", () => {
    let thrown: unknown;
    try {
      unmappedApiFields(null as unknown as ProjectConfig);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
  });

  test("an object with a throwing _apiResponse getter throws the typed caller-misuse error, wrapping the accessor error", () => {
    const poisoned: ProjectConfig = Object.defineProperty({}, "_apiResponse", {
      get(): never {
        throw new Error("boom");
      },
      enumerable: true,
      configurable: true,
    });
    let thrown: unknown;
    try {
      unmappedApiFields(poisoned);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    expect((thrown as ProjectConfigParseError).cause).toBeInstanceOf(Error);
    expect(((thrown as ProjectConfigParseError).cause as Error).message).toBe("boom");
  });

  test("a plain object without _apiResponse still returns an empty report", () => {
    expect(unmappedApiFields({})).toEqual({});
  });

  test("document frequency durations quantize to whole seconds like the legacy push", () => {
    const projected = fromConfigDocument({ auth: { email: { max_frequency: "1.5s" } } });
    // The hosted value can only ever be whole seconds, so the document converges on it.
    expect(projected.auth?.email?.max_frequency).toBe("1s");
    // Session durations quantize through the push formatter's h/m truncation instead.
    const sessions = fromConfigDocument({ auth: { sessions: { timebox: "1h0.5s" } } });
    expect(sessions.auth?.sessions?.timebox).toBe("1h0m0s");
  });

  test("a document with the Data API disabled projects only the enabled sentinel", () => {
    const projected = fromConfigDocument({
      api: { enabled: false, schemas: ["public"], extra_search_path: ["public"], max_rows: 500 },
    });
    expect(projected.api).toEqual({ enabled: false });
  });
});

describe("review round: fraction exactness, hour round-trip, bigint discriminator (CLI-2230)", () => {
  test("18-digit duration fractions canonicalize to the push parser's reading", () => {
    const projected = fromConfigDocument({
      auth: { sessions: { timebox: "0.999999999999999999s" } },
    });
    // The push parser's float accumulation reads this as exactly 1s, and that reading is what the
    // canonical spelling predicts, not a truncation to 999999999ns.
    expect(projected.auth?.sessions?.timebox).toBe("1s");
  });

  test("hour values quantized from integer-nanosecond durations round-trip exactly", () => {
    // Pushing "65s" stores 65e9/3.6e12 hours; the float product lands a hair
    // below 65e9 and truncation shaved a nanosecond ("1m4.999999999s").
    const hours = 65_000_000_000 / 3_600_000_000_000;
    const result = fromApiProjectConfig({ auth: { sessions_timebox: hours } });
    expect(result.auth?.sessions?.timebox).toBe("1m5s");
  });

  test("a bigint resource-type discriminator stays inside the typed error contract", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ type: 1n, attributes: {} });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).message).toContain("bigint");
  });
});

describe("review round: fraction order, mu units, realms, disabled-gate validation (CLI-2230)", () => {
  test("short decimal fractions scale exactly", () => {
    const projected = fromConfigDocument({ auth: { sessions: { timebox: "0.2593ms" } } });
    // int64(f * (unit/scale)) = 2593 * 100 = 259300ns exactly; the reverse operand
    // order truncates a nanosecond short (259.299µs).
    expect(projected.auth?.sessions?.timebox).toBe("259.3µs");
  });

  test("the Greek small mu spelling stays verbatim (the push parser rejects it)", () => {
    // The grammar accepts U+03BC, but the push parser only takes us/µs; canonicalizing "1μs" into a
    // pushable spelling would fabricate a reading the pipeline never performs.
    const projected = fromConfigDocument({ auth: { sessions: { timebox: "1μs" } } });
    expect(projected.auth?.sessions?.timebox).toBe("1μs");
  });

  test("plain JSON objects with a foreign prototype chain are accepted", () => {
    // Simulates a cross-realm JSON.parse result: same shape, different
    // Object.prototype identity.
    const foreign = Object.assign(Object.create(Object.create(null)), { max_rows: 5 });
    const result = fromApiProjectConfig({ api: foreign });
    expect(result.api?.max_rows).toBe(5);
  });

  test("disabled network restrictions project only the enabled sentinel", () => {
    const projected = fromConfigDocument({
      db: { network_restrictions: { enabled: false, allowed_cidrs: ["0.0.0.0/0"] } },
    });
    expect(projected.db?.network_restrictions).toEqual({ enabled: false });
  });

  test("a malformed value alongside the disabled Data API sentinel still throws", () => {
    let thrown: unknown;
    try {
      fromApiProjectConfig({ api: { db_schema: "", max_rows: 1.5 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["api", "max_rows"]);
  });
});

describe("review round: int64-range sessions, SMTP/provider/storage disabled sentinels (CLI-2230)", () => {
  test("year-scale whole-hour durations parse and map inside the int64 range", () => {
    // "8760h" is a valid push-side value; single whole-unit components stay exact at any
    // magnitude inside the int64 range.
    const projected = fromConfigDocument({ auth: { sessions: { timebox: "8760h" } } });
    expect(projected.auth?.sessions?.timebox).toBe("8760h0m0s");
    const mapped = fromApiProjectConfig({ auth: { sessions_timebox: 8760 } });
    expect(mapped.auth?.sessions?.timebox).toBe("8760h0m0s");
  });

  test("SMTP siblings are omitted when the host reports SMTP disabled", () => {
    const disabled = fromApiProjectConfig({
      auth: { smtp_host: "", smtp_user: "stale", smtp_admin_email: "old@x.co" },
    });
    expect(disabled.auth?.email?.smtp).toEqual({ enabled: false });
    const enabled = fromApiProjectConfig({
      auth: { smtp_host: "smtp.example.com", smtp_user: "user" },
    });
    expect(enabled.auth?.email?.smtp).toEqual({
      enabled: true,
      host: "smtp.example.com",
      user: "user",
    });
    // Validation still runs before the gate.
    expect(() => fromApiProjectConfig({ auth: { smtp_host: "", smtp_user: 5 } })).toThrow(
      ProjectConfigParseError,
    );
  });

  // An absent smtp_host says nothing about SMTP status, unlike the explicit "" sentinel above, so
  // it must not suppress the siblings.
  test("SMTP siblings map normally when smtp_host is ABSENT, not explicitly disabled", () => {
    const sparse = fromApiProjectConfig({
      auth: { smtp_user: "postmaster", smtp_admin_email: "a@b.c" },
    });
    expect(sparse.auth?.email?.smtp).toEqual({
      user: "postmaster",
      admin_email: "a@b.c",
    });
    expect(unmappedApiFields(sparse)).toEqual({});
  });

  // `enabled: false` means no catalog is provisioned, so the quota fields are inert ceilings on a
  // non-existent resource; `DISABLED_SENTINEL_PRUNES` drops them on both arms, leaving
  // `{enabled: false}` either way.
  test("a disabled storage.analytics/vector container projects only its toggle on both arms", () => {
    const projected = fromConfigDocument({
      storage: {
        analytics: { enabled: false, max_tables: 10 },
        vector: { enabled: false, max_buckets: 5 },
      },
    });
    expect(projected.storage?.analytics).toEqual({ enabled: false });
    expect(projected.storage?.vector).toEqual({ enabled: false });

    const enabledDoc = fromConfigDocument({
      storage: { analytics: { enabled: true, max_tables: 10, max_namespaces: 1, max_catalogs: 1 } },
    });
    expect(enabledDoc.storage?.analytics).toEqual({
      enabled: true,
      max_tables: 10,
      max_namespaces: 1,
      max_catalogs: 1,
    });

    const api = fromApiProjectConfig({
      storage: { features: { iceberg_catalog: { enabled: false, max_tables: 10 } } },
    });
    expect(api.storage?.analytics).toEqual({ enabled: false });
    // Cross-arm equality: both arms converge on the same reduced shape for
    // the same disabled state.
    expect(api.storage?.analytics).toEqual(projected.storage?.analytics);
  });

  test("disabled external providers project only their toggle", () => {
    const projected = fromConfigDocument({
      auth: { external: { github: { enabled: false, client_id: "retired" } } },
    });
    expect(projected.auth?.external?.github).toEqual({ enabled: false });
    const enabled = fromConfigDocument({
      auth: { external: { github: { enabled: true, client_id: "live" } } },
    });
    expect(enabled.auth?.external?.github).toEqual({ enabled: true, client_id: "live" });
  });
});

describe("review round: exactness parsing, cross-arm disabled sentinels (CLI-2230)", () => {
  test("multi-component long durations parse when every addition is float-exact", () => {
    const zeroTail = fromConfigDocument({ auth: { sessions: { timebox: "8760h0m" } } });
    expect(zeroTail.auth?.sessions?.timebox).toBe("8760h0m0s");
    const coarseTail = fromConfigDocument({ auth: { sessions: { timebox: "8760h30m" } } });
    expect(coarseTail.auth?.sessions?.timebox).toBe("8760h30m0s");
    // Precision-losing additions still stay verbatim.
    const lossy = fromConfigDocument({ auth: { sessions: { timebox: "2502h1ns" } } });
    expect(lossy.auth?.sessions?.timebox).toBe("2502h1ns");
  });

  test("the API arm prunes unmanaged fields behind disabled toggles too", () => {
    const result = fromApiProjectConfig({
      auth: {
        security_captcha_enabled: false,
        security_captcha_provider: "turnstile",
        hook_send_email_enabled: false,
        hook_send_email_uri: "https://stale.example.com",
        sms_provider: "twilio",
        sms_messagebird_originator: "stale-originator",
        external_github_enabled: false,
        external_github_client_id: "retired-id",
      },
      storage: {
        features: {
          iceberg_catalog: { enabled: false, max_namespaces: 5, max_tables: 10, max_catalogs: 2 },
        },
      },
    });
    expect(result.auth?.captcha).toEqual({ enabled: false });
    expect(result.auth?.hook?.send_email).toEqual({ enabled: false });
    expect(result.auth?.sms?.messagebird).toEqual({ enabled: false });
    expect(result.auth?.external?.github).toEqual({ enabled: false });
    expect(result.storage?.analytics).toEqual({ enabled: false });
  });

  test("null gating discriminators read as disabled and still prune their siblings", () => {
    // The gated rows map null to false, letting the sentinel sweep prune the retained siblings
    // instead of projecting them with no `enabled` key.
    const result = fromApiProjectConfig({
      auth: {
        external_github_enabled: null,
        external_github_client_id: "retained-id",
        hook_send_email_enabled: null,
        hook_send_email_uri: "https://retained.example.com",
        security_captcha_enabled: null,
        security_captcha_provider: "hcaptcha",
      },
    });
    expect(result.auth?.external?.github).toEqual({ enabled: false });
    expect(result.auth?.hook?.send_email).toEqual({ enabled: false });
    expect(result.auth?.captcha).toEqual({ enabled: false });
    // Validation still runs before the null→false gate maps.
    expect(() =>
      fromApiProjectConfig({
        auth: { external_github_enabled: null, external_github_client_id: 5 },
      }),
    ).toThrow(ProjectConfigParseError);
    // Non-gating nullable booleans keep the null-skip convention.
    const nonGating = fromApiProjectConfig({ auth: { mfa_totp_enroll_enabled: null } });
    expect(Object.hasOwn(nonGating, "auth")).toBe(false);
    // A true discriminator still projects its siblings unchanged.
    const enabled = fromApiProjectConfig({
      auth: { external_github_enabled: true, external_github_client_id: "live-id" },
    });
    expect(enabled.auth?.external?.github).toEqual({ enabled: true, client_id: "live-id" });
  });

  test("CSV-backed arrays canonicalize to their push round-trip on the document side", () => {
    // The push mapper joins these arrays with "," and the pull direction re-splits, so an
    // element holding a literal comma round-trips into a different array; the document
    // projection converges on what actually exists hosted.
    const doc = fromConfigDocument({
      api: { schemas: ["public,graphql_public"], extra_search_path: [" public", "extensions "] },
      auth: { additional_redirect_urls: ["https://example.com/callback?a=1,2"] },
    });
    expect(doc.api?.schemas).toEqual(["public", "graphql_public"]);
    expect(doc.api?.extra_search_path).toEqual(["public", "extensions"]);
    expect(doc.auth?.additional_redirect_urls).toEqual(["https://example.com/callback?a=1", "2"]);
    // The API arm produces the identical shape for the post-push value.
    const api = fromApiProjectConfig({
      auth: { uri_allow_list: "https://example.com/callback?a=1,2" },
    });
    expect(api.auth?.additional_redirect_urls).toEqual(doc.auth?.additional_redirect_urls);
    // Comma-free arrays pass through unchanged.
    const plain = fromConfigDocument({ api: { schemas: ["public", "storage"] } });
    expect(plain.api?.schemas).toEqual(["public", "storage"]);
  });

  test("an explicitly-unset SMS provider omits retained credentials entirely", () => {
    // Nothing about the providers projects when sms_provider is null/empty: no fabricated
    // enabled flags, no retained credentials surviving as unmanaged phantom entries.
    const nullProvider = fromApiProjectConfig({
      auth: { sms_provider: null, sms_messagebird_originator: "retained" },
    });
    expect(Object.hasOwn(nullProvider, "auth")).toBe(false);
    const emptyProvider = fromApiProjectConfig({
      auth: { sms_provider: "", sms_twilio_account_sid: "AC1" },
    });
    expect(Object.hasOwn(emptyProvider, "auth")).toBe(false);
    // An absent provider key says nothing — the credential still maps.
    const absentProvider = fromApiProjectConfig({
      auth: { sms_messagebird_originator: "retained" },
    });
    expect(absentProvider.auth?.sms?.messagebird).toEqual({ originator: "retained" });
    // A named provider keeps the inactive-provider sweep unchanged.
    const named = fromApiProjectConfig({
      auth: {
        sms_provider: "twilio",
        sms_twilio_account_sid: "AC1",
        sms_messagebird_originator: "x",
      },
    });
    expect(named.auth?.sms?.twilio).toEqual({ enabled: true, account_sid: "AC1" });
    expect(named.auth?.sms?.messagebird).toEqual({ enabled: false });
    // Validation still runs before the gate.
    expect(() =>
      fromApiProjectConfig({ auth: { sms_provider: null, sms_messagebird_originator: 42 } }),
    ).toThrow(ProjectConfigParseError);
  });

  test("the sessions floor includes int64's own minimum, asymmetrically", () => {
    // -2^63 ns is a valid duration (the int64 minimum); its hours spelling rounds back to
    // exactly -2^63 through magnitude-then-sign. The positive mirror of the endpoint stays
    // rejected, since +2^63 is one past max int64.
    const endpoint = fromApiProjectConfig({
      auth: { sessions_timebox: -(2 ** 63) / 3_600_000_000_000 },
    });
    expect(endpoint.auth?.sessions?.timebox).toBe("-2562047h47m16.854775808s");
    for (const hours of [-2562047.788015216, 2562047.7880152157]) {
      expect(() => fromApiProjectConfig({ auth: { sessions_timebox: hours } })).toThrow(
        ProjectConfigParseError,
      );
    }
  });

  test("test_otp records canonicalize to their push round-trip on the document side", () => {
    // The push wrapper serializes k=v pairs joined by commas and the pull direction re-parses by
    // splitting on every comma, so a value holding a literal comma converges on the post-push
    // hosted record.
    const doc = fromConfigDocument({
      auth: { sms: { test_otp: { "15551234567": "123,456" } } },
    });
    expect(doc.auth?.sms?.test_otp).toEqual({ "15551234567": "123" });
    // The API arm produces the identical record for the post-push value.
    const api = fromApiProjectConfig({ auth: { sms_test_otp: "15551234567=123,456" } });
    expect(api.auth?.sms?.test_otp).toEqual(doc.auth?.sms?.test_otp);
    // Comma-free records pass through unchanged.
    const plain = fromConfigDocument({
      auth: { sms: { test_otp: { "15551234567": "123456" } } },
    });
    expect(plain.auth?.sms?.test_otp).toEqual({ "15551234567": "123456" });
  });

  test("throwing envelope accessors surface as caller misuse, not raw errors", () => {
    const cases: Array<Record<string, unknown>> = [
      {
        get data(): unknown {
          throw new Error("boom");
        },
      },
      {
        data: {
          type: "project_config",
          get attributes(): unknown {
            throw new Error("boom");
          },
        },
      },
      {
        type: "project_config",
        get attributes(): unknown {
          throw new Error("boom");
        },
      },
      {
        data: {
          get type(): unknown {
            throw new Error("boom");
          },
          attributes: {},
        },
      },
    ];
    for (const input of cases) {
      let thrown: unknown;
      try {
        fromApiProjectConfig(input);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    }
  });

  test("an empty test_otp map normalizes to unmanaged absence", () => {
    // The push wrapper omits sms_test_otp when the serialized map is empty, so an explicit {}
    // can never clear a retained remote value; projecting it would fabricate permanent drift.
    const empty = fromConfigDocument({ auth: { sms: { test_otp: {} } } });
    expect(Object.hasOwn(empty, "auth")).toBe(false);
    // A record whose entries all dissolve in the round-trip empties too.
    const dissolved = fromConfigDocument({ auth: { sms: { test_otp: { ",": "x" } } } });
    expect(Object.hasOwn(dissolved, "auth")).toBe(false);
    // Siblings survive the pruned leaf.
    const withSibling = fromConfigDocument({
      auth: { sms: { test_otp: {}, enable_signup: true } },
    });
    expect(withSibling.auth?.sms).toEqual({ enable_signup: true });
  });

  test("descendants of mapped container paths are comparable", () => {
    // sms.test_otp maps a record, so leaf-path traversals produce entry-level
    // paths — exactly as comparable as the mapped container itself.
    expect(isComparableProjectConfigPath(["auth", "sms", "test_otp"])).toBe(true);
    expect(isComparableProjectConfigPath(["auth", "sms", "test_otp", "15551234567"])).toBe(true);
    // A bare prefix names a section, not a mapped value.
    expect(isComparableProjectConfigPath(["auth", "sms"])).toBe(false);
    expect(isComparableProjectConfigPath(["auth", "sms", "nope"])).toBe(false);
  });

  test("the document parser rejects the positive int64 endpoint the API arm rejects", () => {
    // +2^63 ns is one past the maximum, so a non-canonical spelling summing to exactly 2^63
    // stays verbatim rather than canonicalizing into a duration the API arm would reject.
    const positive = fromConfigDocument({
      auth: { sessions: { timebox: "2562047h47m16s854775808ns" } },
    });
    expect(positive.auth?.sessions?.timebox).toBe("2562047h47m16s854775808ns");
    // The negative endpoint is valid int64 and still canonicalizes.
    const negative = fromConfigDocument({
      auth: { sessions: { timebox: "-2562047h47m16s854775808ns" } },
    });
    // The push-formatter truncation drops the sub-second tail on the document side.
    expect(negative.auth?.sessions?.timebox).toBe("-2562047h47m16s");
  });

  test("multiple enabled SMS providers converge on the push switch's first-enabled precedence", () => {
    // The push switch selects the first enabled provider in its fixed order and sends only that
    // one; later enabled flags flip to false and their siblings prune.
    const doc = fromConfigDocument({
      auth: {
        sms: {
          twilio: { enabled: true, account_sid: "AC1" },
          messagebird: { enabled: true, originator: "x" },
        },
      },
    });
    expect(doc.auth?.sms?.twilio).toEqual({ enabled: true, account_sid: "AC1" });
    expect(doc.auth?.sms?.messagebird).toEqual({ enabled: false });
    // Cross-arm equality for that post-push hosted state.
    const api = fromApiProjectConfig({
      auth: {
        sms_provider: "twilio",
        sms_twilio_account_sid: "AC1",
        sms_messagebird_originator: "x",
      },
    });
    expect(api.auth?.sms?.twilio).toEqual(doc.auth?.sms?.twilio);
    expect(api.auth?.sms?.messagebird).toEqual(doc.auth?.sms?.messagebird);
    // A single enabled provider is untouched.
    const single = fromConfigDocument({
      auth: { sms: { vonage: { enabled: true, from: "+1555" } } },
    });
    expect(single.auth?.sms?.vonage).toEqual({ enabled: true, from: "+1555" });
  });

  test("negative unsigned-style document values clamp like the pull direction", () => {
    // A pushed -1 projects back as 0, so the document spelling converges. `api.max_rows` is the
    // one exception: push omits it entirely when non-positive, so the document arm omits rather
    // than clamps — see the dedicated max_rows tests below.
    const doc = fromConfigDocument({
      auth: { rate_limit: { anonymous_users: -1 } },
      api: { enabled: true, max_rows: -5 },
      storage: { analytics: { enabled: true, max_tables: -3 } },
    });
    expect(doc.auth?.rate_limit?.anonymous_users).toBe(0);
    expect(Object.hasOwn(doc.api ?? {}, "max_rows")).toBe(false);
    expect(doc.storage?.analytics?.max_tables).toBe(0);
    const api = fromApiProjectConfig({ auth: { rate_limit_anonymous_users: -1 } });
    expect(api.auth?.rate_limit?.anonymous_users).toBe(0);
    // Positive values stay verbatim.
    const positive = fromConfigDocument({ auth: { rate_limit: { anonymous_users: 30 } } });
    expect(positive.auth?.rate_limit?.anonymous_users).toBe(30);
  });

  // The push side only sends max_rows when strictly positive, so the document arm mirrors that
  // by omitting rather than clamping; the API arm is unaffected since hosted `0` is real,
  // reported state.
  test.each([
    ["0", 0],
    ["-0", -0],
    ["negative", -5],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    // Config decode rejects TOML `nan`/`inf` (`Schema.Finite`), so `NaN` only reaches this arm
    // through a caller-built `EffectiveConfig`; `NaN <= 0` is `false`, so a naive non-positive
    // check would miss it, but `!(value > 0)` catches it since `NaN > 0` is also `false`.
    ["NaN", Number.NaN],
  ])("api.max_rows: %s is omitted on the document arm", (_description, value) => {
    const doc = fromConfigDocument({ api: { enabled: true, max_rows: value } });
    expect(Object.hasOwn(doc.api ?? {}, "max_rows")).toBe(false);
  });

  test.each([
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a fraction", 0.5],
    ["a whole positive", 100],
  ])("api.max_rows: %s is kept on the document arm", (_description, value) => {
    const doc = fromConfigDocument({ api: { enabled: true, max_rows: value } });
    expect(doc.api?.max_rows).toBe(value);
  });

  test("api.max_rows: 0 is still reported on the API arm (real hosted state)", () => {
    const api = fromApiProjectConfig({ api: { db_schema: "public", max_rows: 0 } });
    expect(api.api?.max_rows).toBe(0);
  });

  test("throwing dispatcher source accessors surface as caller misuse", () => {
    const cases: ReadonlyArray<Parameters<typeof toProjectConfig>[0]> = [
      {
        get apiResponse(): unknown {
          throw new Error("boom");
        },
      },
      {
        get cliConfig(): EffectiveConfig {
          throw new Error("boom");
        },
      },
      // The dispatcher's own `cliConfig` read succeeds fine; the throw happens one level deeper,
      // inside `fromConfigDocument`'s own { config, document } unwrapping.
      {
        cliConfig: {
          get config(): EffectiveConfig {
            throw new Error("boom");
          },
        },
      },
    ];
    for (const source of cases) {
      let thrown: unknown;
      try {
        toProjectConfig(source);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    }
  });

  // Both the "config" and "document" properties of the { config, document } pair must be read
  // through the same guarded boundary as every other accessor-backed operand.
  test("a throwing config or document getter on the { config, document } pair surfaces as caller misuse", () => {
    const throwingConfig = {
      get config(): EffectiveConfig {
        throw new Error("boom");
      },
    };
    let configThrown: unknown;
    try {
      fromConfigDocument(throwingConfig);
    } catch (error) {
      configThrown = error;
    }
    expect(configThrown).toBeInstanceOf(ProjectConfigParseError);
    expect((configThrown as ProjectConfigParseError).reason).toBe("caller_misuse");

    const throwingDocument = {
      config: {},
      get document(): Record<string, unknown> {
        throw new Error("boom");
      },
    };
    let documentThrown: unknown;
    try {
      fromConfigDocument(throwingDocument);
    } catch (error) {
      documentThrown = error;
    }
    expect(documentThrown).toBeInstanceOf(ProjectConfigParseError);
    expect((documentThrown as ProjectConfigParseError).reason).toBe("caller_misuse");
  });

  test("an explicitly empty schemas array normalizes to unmanaged absence", () => {
    // Push only sends db_schema when the array is non-empty ("" is the disable sentinel), and
    // the pull side reads "" as disabled, so the API arm can never project []; keeping it would
    // fabricate permanent drift.
    const empty = fromConfigDocument({ api: { enabled: true, schemas: [] } });
    expect(empty.api?.schemas).toBeUndefined();
    expect(empty.api?.enabled).toBe(true);
    // extra_search_path differs: its push join is unconditional, so its
    // empty array round-trips ("" → []) and stays declared.
    const search = fromConfigDocument({ api: { enabled: true, extra_search_path: [] } });
    expect(search.api?.extra_search_path).toEqual([]);
  });

  test("a throwing enumerable config getter surfaces as caller misuse on attach", () => {
    const props: Record<string, unknown> = {
      get api(): unknown {
        throw new Error("boom");
      },
    };
    let thrown: unknown;
    try {
      attachApiResponse(props, { api: { max_rows: 100 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
  });

  test("sub-minute fractional seconds quantize to the push formatter's toPrecision(10)", () => {
    // The push formatter renders toPrecision(10): "59.123456789s" pushes as "59.12345679s", so
    // the canonical spelling predicts that reading.
    const doc = fromConfigDocument({ auth: { sessions: { timebox: "59.123456789s" } } });
    expect(doc.auth?.sessions?.timebox).toBe("59.12345679s");
    // Cross-arm equality for the post-push hosted value.
    const api = fromApiProjectConfig({ auth: { sessions_timebox: 59.12345679 / 3600 } });
    expect(api.auth?.sessions?.timebox).toBe(doc.auth?.sessions?.timebox);
    // Nine or fewer significant digits pass through unchanged.
    const short = fromConfigDocument({ auth: { sessions: { timebox: "59.5s" } } });
    expect(short.auth?.sessions?.timebox).toBe("59.5s");
    // Below one second the two formatters' branches are identical.
    const subSecond = fromConfigDocument({ auth: { sessions: { timebox: "999.999999ms" } } });
    expect(subSecond.auth?.sessions?.timebox).toBe("999.999999ms");
  });

  test("throwing hosted-section getters surface as caller misuse in fromConfigDocument", () => {
    const topLevel: EffectiveConfig = {
      get auth(): EffectiveConfig["auth"] {
        throw new Error("boom");
      },
    };
    const nested: EffectiveConfig = {
      auth: {
        get site_url(): string {
          throw new Error("boom");
        },
      },
    };
    for (const config of [topLevel, nested]) {
      let thrown: unknown;
      try {
        fromConfigDocument(config);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    }
  });

  test("session canonicalization rides the push payload's hours round-trip", () => {
    // Sessions travel as fractional hours and map back via rounding; "1024h4s" comes back one
    // nanosecond high, so the canonical spelling predicts that exact post-push reading.
    const doc = fromConfigDocument({ auth: { sessions: { timebox: "1024h4s" } } });
    expect(doc.auth?.sessions?.timebox).toBe("1024h0m4.000000001s");
    // Cross-arm equality with the hosted hours value the push would store.
    const api = fromApiProjectConfig({
      auth: { sessions_timebox: 3_686_404_000_000_000 / 3_600_000_000_000 },
    });
    expect(api.auth?.sessions?.timebox).toBe(doc.auth?.sessions?.timebox);
    // Values whose hours trip is exact stay untouched.
    const exact = fromConfigDocument({ auth: { sessions: { timebox: "8760h30m" } } });
    expect(exact.auth?.sessions?.timebox).toBe("8760h30m0s");
  });

  test("orphan secret paths validate like isSecret rows before being suppressed", () => {
    // These paths are in the consumed set, so without validation a contract-invalid value would
    // vanish completely, never emitted and hidden from unmappedApiFields.
    let thrown: unknown;
    try {
      fromApiProjectConfig({ auth: { external_slack_secret: 123 } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).apiPath).toEqual(["auth", "external_slack_secret"]);
    // String and null values stay silently suppressed, like isSecret rows.
    const ok = fromApiProjectConfig({
      auth: { external_slack_secret: "hmac-digest", nimbus_oauth_client_secret: null },
    });
    expect(Object.hasOwn(ok, "auth")).toBe(false);
  });

  test("documents with auth or storage disabled still project their other declared fields (CLI-2314)", () => {
    // `auth.enabled`/`storage.enabled` are local Docker toggles with no hosted counterpart, so a
    // document that declares `enabled = false` alongside a real hosted field keeps that field.
    const projected = fromConfigDocument({
      auth: { enabled: false, site_url: "http://localhost:3000" },
      storage: { enabled: false, file_size_limit: "50MiB" },
    });
    expect(projected.auth).toEqual({ enabled: false, site_url: "http://localhost:3000" });
    expect(projected.storage).toEqual({ enabled: false, file_size_limit: "50MiB" });
  });

  test("the email rate limit is pruned only on an EXPLICIT smtp.enabled === false, never on absence", () => {
    // Document arm: a real document is fully defaulted (`smtp.enabled` is
    // always present, true or false), so an explicit disable is what this
    // fixture spells out.
    const doc = fromConfigDocument({
      auth: { email: { smtp: { enabled: false } }, rate_limit: { email_sent: 30, sms_sent: 30 } },
    });
    expect(doc.auth?.rate_limit).toEqual({ sms_sent: 30 });

    // API arm, smtp_host absent: says nothing about SMTP status, so email_sent must not be pruned.
    const apiAbsent = fromApiProjectConfig({
      auth: { smtp_user: "u", smtp_admin_email: "a@b.c", rate_limit_email_sent: 5 },
    });
    expect(apiAbsent.auth?.rate_limit).toEqual({ email_sent: 5 });

    // API arm, smtp_host explicitly "" (disabled sentinel): still pruned.
    const apiDisabled = fromApiProjectConfig({
      auth: { smtp_host: "", rate_limit_email_sent: 30 },
    });
    expect(apiDisabled.auth?.rate_limit).toBeUndefined();

    // API arm, smtp_host present and non-empty: keeps mapping normally.
    const apiWithSmtp = fromApiProjectConfig({
      auth: { smtp_host: "smtp.example.com", rate_limit_email_sent: 30 },
    });
    expect(apiWithSmtp.auth?.rate_limit).toEqual({ email_sent: 30 });
  });
});

describe("review round: oauth_server disabled sentinel (CLI-2230)", () => {
  test("a disabled OAuth server projects only its toggle on the API arm (real hosted state)", () => {
    const api = fromApiProjectConfig({
      auth: { oauth_server_enabled: false, oauth_server_authorization_path: "/stale" },
    });
    expect(api.auth?.oauth_server).toEqual({ enabled: false });
  });

  // `oauth_server_enabled: false` means the platform serves no OAuth consent-UI/dynamic-
  // registration behavior, but genuinely retains its other fields as stored-but-inert state;
  // `DISABLED_SENTINEL_PRUNES` drops them on both arms, leaving `{enabled: false}` either way. An
  // enabled container survives with every field intact on the document arm.
  test("a disabled auth.oauth_server container projects only its toggle on both arms", () => {
    const disabled = fromConfigDocument({
      auth: { oauth_server: { enabled: false, authorization_url_path: "/stale" } },
    });
    expect(disabled.auth?.oauth_server).toEqual({ enabled: false });

    const enabledDoc = fromConfigDocument({
      auth: { oauth_server: { enabled: true, allow_dynamic_registration: true } },
    });
    expect(enabledDoc.auth?.oauth_server).toEqual({
      enabled: true,
      allow_dynamic_registration: true,
    });

    // Cross-arm equality: both arms converge on the same reduced shape for
    // the same disabled state.
    const api = fromApiProjectConfig({
      auth: { oauth_server_enabled: false, oauth_server_authorization_path: "/stale" },
    });
    expect(disabled.auth?.oauth_server).toEqual(api.auth?.oauth_server);
  });
});

describe("DISABLED_SENTINEL_PRUNES — cross-arm symmetry re-derived from the data model (CLI-2314)", () => {
  /**
   * One disabled-state fixture pair per {@link DISABLED_SENTINEL_PRUNES} entry, machine-checking
   * that each rule is re-derived from something the platform's data model already enforces on
   * both arms, not push-only reasoning the API arm doesn't independently share. A future entry
   * added on push-only reasoning would need its own fixture here and would fail the loop below
   * the moment the two arms disagree.
   */
  const fixturesByContainerPath: Record<
    string,
    { document: Record<string, unknown>; apiAttributes: Record<string, unknown> }
  > = {
    api: {
      document: {
        api: {
          enabled: false,
          schemas: ["public"],
          extra_search_path: ["extensions"],
          max_rows: 500,
        },
      },
      apiAttributes: { api: { db_schema: "", db_extra_search_path: "extensions", max_rows: 500 } },
    },
    "auth.email.smtp": {
      document: {
        auth: {
          email: {
            smtp: {
              enabled: false,
              host: "smtp.example.com",
              port: 587,
              user: "postmaster",
              pass: "stale-secret",
              admin_email: "admin@example.com",
              sender_name: "Support",
            },
          },
        },
      },
      apiAttributes: {
        auth: {
          smtp_host: "",
          smtp_port: "587",
          smtp_user: "postmaster",
          smtp_pass: "stale-secret",
          smtp_admin_email: "admin@example.com",
          smtp_sender_name: "Support",
        },
      },
    },
    "auth.captcha": {
      document: {
        auth: { captcha: { enabled: false, provider: "turnstile", secret: "stale-secret" } },
      },
      apiAttributes: {
        auth: {
          security_captcha_enabled: false,
          security_captcha_provider: "turnstile",
          security_captcha_secret: "stale-secret",
        },
      },
    },
    "auth.oauth_server": {
      document: {
        auth: {
          oauth_server: {
            enabled: false,
            allow_dynamic_registration: true,
            authorization_url_path: "/stale",
          },
        },
      },
      apiAttributes: {
        auth: {
          oauth_server_enabled: false,
          oauth_server_allow_dynamic_registration: true,
          oauth_server_authorization_path: "/stale",
        },
      },
    },
    "storage.analytics": {
      document: {
        storage: {
          analytics: { enabled: false, max_namespaces: 5, max_tables: 10, max_catalogs: 2 },
        },
      },
      apiAttributes: {
        storage: {
          features: {
            iceberg_catalog: { enabled: false, max_namespaces: 5, max_tables: 10, max_catalogs: 2 },
          },
        },
      },
    },
    "storage.vector": {
      document: {
        storage: { vector: { enabled: false, max_buckets: 5, max_indexes: 3 } },
      },
      apiAttributes: {
        storage: {
          features: { vector_buckets: { enabled: false, max_buckets: 5, max_indexes: 3 } },
        },
      },
    },
  };

  function readContainer(root: unknown, path: ReadonlyArray<string>): unknown {
    return path.reduce<unknown>(
      (value, key) =>
        typeof value === "object" && value !== null
          ? (value as Record<string, unknown>)[key]
          : undefined,
      root,
    );
  }

  for (const rule of DISABLED_SENTINEL_PRUNES) {
    const key = rule.containerPath.join(".");

    // Skipped, not weakened: `db.network_restrictions.enabled` has no v2 API contract field at
    // all, so `applyDisabledSentinels` can never fire on the API arm for this container. The
    // asymmetry is documented, correct behavior for this entry, not a gap this test should paper
    // over.
    if (key === "db.network_restrictions") {
      continue;
    }

    test(`"${key}" reduces to the same disabled shape via fromConfigDocument and fromApiProjectConfig`, () => {
      const fixture = fixturesByContainerPath[key];
      if (!fixture) {
        throw new Error(
          `no cross-arm fixture registered for DISABLED_SENTINEL_PRUNES entry "${key}" — add one to fixturesByContainerPath`,
        );
      }
      const documentContainer = readContainer(
        fromConfigDocument(fixture.document),
        rule.containerPath,
      );
      const apiContainer = readContainer(
        fromApiProjectConfig(fixture.apiAttributes),
        rule.containerPath,
      );
      expect(documentContainer).toEqual({ enabled: false });
      expect(apiContainer).toEqual({ enabled: false });
      expect(documentContainer).toEqual(apiContainer);
    });
  }
});

describe("review round: clone-snapshot validation, provenance, digit exactness (CLI-2230)", () => {
  test("a getter that changes answers cannot desynchronize validation from the attached snapshot", () => {
    // Clone-first ordering: structuredClone reads the getter exactly once, and the validated
    // value is the clone, so either the snapshot is plain JSON and attaches coherently (this
    // case: first read returns 1), or the snapshot itself fails validation typed — no ordering
    // lets an unvalidated value get attached.
    let reads = 0;
    const sneaky: Record<string, unknown> = {};
    Object.defineProperty(sneaky, "flip", {
      enumerable: true,
      get() {
        reads += 1;
        return reads > 1 ? 1n : 1;
      },
    });
    const attached = attachApiResponse({}, sneaky);
    expect((attached as ProjectConfig)._apiResponse?.["flip"]).toBe(1);
  });

  test("pathological structures via attachApiResponse carry caller provenance", () => {
    let node: Record<string, unknown> = { leaf: true };
    for (let level = 0; level < 200; level++) {
      node = { nested: node };
    }
    let thrown: unknown;
    try {
      attachApiResponse({}, { deep: node });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProjectConfigParseError);
    expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    expect((thrown as ProjectConfigParseError).suggestion).toBeUndefined();
    // The same structure via the API arm stays a platform-response failure.
    let apiThrown: unknown;
    try {
      fromApiProjectConfig({ deep: node });
    } catch (error) {
      apiThrown = error;
    }
    expect(apiThrown).toBeInstanceOf(ProjectConfigParseError);
    expect((apiThrown as ProjectConfigParseError).reason).toBeUndefined();
  });

  test("integer duration components past the safe range stay verbatim", () => {
    const projected = fromConfigDocument({
      auth: { sessions: { timebox: "9007199254740993ns" } },
    });
    expect(projected.auth?.sessions?.timebox).toBe("9007199254740993ns");
  });
});

describe("review round: unified snapshot, exact scaling, signed frequencies, endpoint (CLI-2230)", () => {
  test("decode, mapping, and metadata all read one snapshot", () => {
    let reads = 0;
    const flippy: Record<string, unknown> = {};
    Object.defineProperty(flippy, "max_rows", {
      enumerable: true,
      get() {
        reads += 1;
        return reads;
      },
    });
    const result = fromApiProjectConfig({ api: flippy });
    // Whatever the first (and only) read produced is both the mapped value and the metadata
    // value — no desync possible.
    expect(result.api?.max_rows).toBe(1);
    expect(result._apiResponse?.["api"]).toEqual({ max_rows: 1 });
  });

  test("a safe integer component that rounds through its unit stays verbatim", () => {
    const projected = fromConfigDocument({
      auth: { sessions: { timebox: "9007199254740ms" } },
    });
    expect(projected.auth?.sessions?.timebox).toBe("9007199254740ms");
  });

  test("negative frequencies map (the contract types them signed)", () => {
    const result = fromApiProjectConfig({ auth: { smtp_max_frequency: -5 } });
    expect(result.auth?.email?.max_frequency).toBe("-5s");
  });

  test("the session-hour ceiling itself maps below the maximum duration", () => {
    const ceilingHours = (2 ** 63 - 2 ** 10) / 3_600_000_000_000;
    const result = fromApiProjectConfig({ auth: { sessions_timebox: ceilingHours } });
    expect(typeof result.auth?.sessions?.timebox).toBe("string");
    expect(result.auth?.sessions?.timebox).not.toContain("e");
  });
});

describe("review round: fractional-addition exactness (CLI-2230)", () => {
  test("a fractional addition that rounds onto a large whole component stays verbatim", () => {
    const projected = fromConfigDocument({
      auth: { sessions: { timebox: "9000000000000.001ms" } },
    });
    expect(projected.auth?.sessions?.timebox).toBe("9000000000000.001ms");
  });
});

describe("fromConfigDocument — raw-presence masking (CliConfigWithRawPresence, thread 1, human review round on PR #6339)", () => {
  // Pins the collision `unwrapConfigDocumentSource`'s shape-sniffing relies on: no top-level
  // `CliConfig` field is named "config" or "document", so a real decoded document can never be
  // misread as the { config, document } pair shape. This fails loudly if a future top-level
  // `[config]`/`[document]` section is ever added, rather than surfacing as a confusing runtime
  // misread.
  test("no top-level CliConfig field is named config or document (the shape-sniffing collision this relies on)", () => {
    const topLevelKeys = Object.keys(CliConfigSchema.fields);
    expect(topLevelKeys).not.toContain("config");
    expect(topLevelKeys).not.toContain("document");
  });

  test("without a document, decode-materialized defaults leak through (the presence-relativity limit ADR 0021 documents)", () => {
    const config = decodeCliConfig({});
    const projected = fromConfigDocument(config);
    // All 19 providers present with their schema-defaulted shape — the limit
    // `CliConfigWithRawPresence` exists to close.
    expect(Object.keys(projected.auth?.external ?? {}).length).toBeGreaterThan(1);
  });

  test("a raw-absent provider is omitted once document is supplied; apple always survives; a raw-present provider keeps its decoded value", () => {
    const document = {
      auth: { external: { google: { enabled: true, client_id: "google-client" } } },
    };
    const config = decodeCliConfig(document);
    const projected = fromConfigDocument({ config, document });
    expect(Object.keys(projected.auth?.external ?? {}).sort()).toEqual(["apple", "google"]);
    // Declared with only client_id — the rest still comes from the decoded schema-defaulted
    // shape; masking only decides presence, not values.
    expect(projected.auth?.external?.google).toEqual(config.auth.external.google);
    // Apple is schema-defaulted `enabled: false` here (never raw-declared), so the
    // disabled-sentinel sweep still prunes its siblings down to the toggle alone — "always sent"
    // means always present, not exempt from that sweep.
    expect(projected.auth?.external?.apple).toEqual({ enabled: false });
  });

  test("raw-absent auth.captcha is omitted with a document, present (schema-defaulted) without one", () => {
    const document = {};
    const config = decodeCliConfig(document);
    expect(fromConfigDocument(config).auth?.captcha).toBeDefined();
    const projected = fromConfigDocument({ config, document });
    expect(Object.hasOwn(projected.auth ?? {}, "captcha")).toBe(false);
  });

  // An own key set to explicit `undefined` must read as absent, matching `presenceIn`'s own
  // `x?.["key"] !== undefined` predicate (a value comparison, not `Object.hasOwn`) — the
  // degenerate case a naive `Object.hasOwn` check would get wrong.
  test("an own key set to explicit undefined reads as absent, same as omitted entirely", () => {
    // `document` need not itself be schema-decodable — it's the raw presence signal, independent
    // of `config` — so this malformed-looking `{ captcha: undefined }` shape is paired with an
    // ordinary fully-defaulted decoded config instead of decoding itself.
    const document = { auth: { captcha: undefined } };
    expect(Object.hasOwn(document.auth, "captcha")).toBe(true);
    const config = decodeCliConfig({});
    const projected = fromConfigDocument({ config, document });
    expect(Object.hasOwn(projected.auth ?? {}, "captcha")).toBe(false);
  });

  test("each raw-absent auth.hook.<name> is omitted; a raw-present one survives with its decoded value", () => {
    const document = {
      auth: { hook: { send_email: { enabled: true, uri: "https://example.com/hook" } } },
    };
    const config = decodeCliConfig(document);
    const projected = fromConfigDocument({ config, document });
    expect(Object.keys(projected.auth?.hook ?? {})).toEqual(["send_email"]);
    expect(projected.auth?.hook?.send_email).toEqual({
      enabled: true,
      uri: "https://example.com/hook",
    });
  });

  test("raw-absent auth.email.smtp omits the smtp block AND auth.rate_limit.email_sent, but keeps email_sent's siblings", () => {
    const document = {};
    const config = decodeCliConfig(document);
    const projected = fromConfigDocument({ config, document });
    expect(Object.hasOwn(projected.auth?.email ?? {}, "smtp")).toBe(false);
    expect(Object.hasOwn(projected.auth?.rate_limit ?? {}, "email_sent")).toBe(false);
    expect(projected.auth?.rate_limit?.sms_sent).toBe(config.auth.rate_limit.sms_sent);
  });

  test("raw-absent db.ssl_enforcement / storage.image_transformation / storage.s3_protocol are omitted", () => {
    const document = {};
    const config = decodeCliConfig(document);
    const projected = fromConfigDocument({ config, document });
    expect(Object.hasOwn(projected.db ?? {}, "ssl_enforcement")).toBe(false);
    expect(Object.hasOwn(projected.storage ?? {}, "image_transformation")).toBe(false);
    expect(Object.hasOwn(projected.storage ?? {}, "s3_protocol")).toBe(false);
  });

  test("a raw-present db.ssl_enforcement / storage.image_transformation / storage.s3_protocol survives with its decoded value", () => {
    const document = {
      db: { ssl_enforcement: { enabled: true } },
      storage: { image_transformation: { enabled: true }, s3_protocol: { enabled: false } },
    };
    const config = decodeCliConfig(document);
    const projected = fromConfigDocument({ config, document });
    expect(projected.db?.ssl_enforcement).toEqual({ enabled: true });
    expect(projected.storage?.image_transformation).toEqual({ enabled: true });
    expect(projected.storage?.s3_protocol).toEqual({ enabled: false });
  });

  test("a LoadedCliConfig value is accepted directly, without a cast", () => {
    const document = { api: { max_rows: 5 } };
    const config = decodeCliConfig(document);
    const loaded: LoadedCliConfig = {
      path: "supabase/config.toml",
      format: "toml",
      config,
      document,
      ignoredPaths: [],
      deprecatedPaths: [],
    };
    // No `as` cast anywhere above or below — this is the compile-time half
    // of "LoadedCliConfig is structurally assignable without a cast".
    const projected = fromConfigDocument(loaded);
    expect(projected.api?.max_rows).toBe(5);
  });

  test("toProjectConfig({ cliConfig: loaded }) applies the same masking through the dispatcher", () => {
    const document = {};
    const config = decodeCliConfig(document);
    const projected = toProjectConfig({ cliConfig: { config, document } });
    expect(Object.hasOwn(projected.auth ?? {}, "captcha")).toBe(false);
  });

  // Absent/explicit-undefined `document` is legal (no masking, asserted elsewhere in this file);
  // a present but non-object `document` is a caller-error case — silently disabling masking with
  // no signal would be asymmetric with the throwing guard `config` already gets.
  test.each([
    ["null", null],
    ["a string", "oops"],
    ["an array", []],
  ])(
    "a present but non-object document (%s) throws the typed caller-misuse error",
    (_description, document) => {
      const config = decodeCliConfig({});
      let thrown: unknown;
      try {
        // A JavaScript caller can hand a non-object `document` despite the compile-time type.
        fromConfigDocument({ config, document } as unknown as EffectiveConfig);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ProjectConfigParseError);
      expect((thrown as ProjectConfigParseError).reason).toBe("caller_misuse");
    },
  );

  test("saveCliConfig's LoadedCliConfig shape (no document field at all) falls back to the un-remedied, unmasked behavior", () => {
    // Mirrors `saveCliConfig`'s return shape: no `document` key at all, not even `undefined` —
    // there is no raw file to re-read on a save.
    const config = decodeCliConfig({});
    const saved = {
      path: "supabase/config.toml",
      format: "toml",
      config,
      ignoredPaths: [],
      deprecatedPaths: [],
    };
    const projected = fromConfigDocument(saved);
    // Unmasked: the schema-defaulted captcha section survives, same as the
    // "without a document" behavior pinned earlier in this file.
    expect(projected.auth?.captcha).toBeDefined();
  });
});
