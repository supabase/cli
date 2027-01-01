import * as Platform from "../../../shared/runtime/platform.ts";
import { Effect, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { it } from "@effect/vitest";
import { describe, expect, test } from "vitest";

import {
  buildKongBearerToken,
  buildKongContainerSpec,
  buildKongEmailTemplateBind,
  buildKongEntrypointScript,
  buildKongQueryToken,
  resolveKongNginxWorkerProcesses,
  type KongApiKeys,
  type KongContainerSpecInput,
} from "./kong.service.ts";

const apiKeys: KongApiKeys = {
  secretKey: "sb_secret_abc",
  serviceRoleKey: "service-role-jwt",
  publishableKey: "sb_publishable_abc",
  anonKey: "anon-jwt",
};

describe("buildKongBearerToken", () => {
  test("builds the exact lua request-transformer expression", () => {
    expect(buildKongBearerToken(apiKeys)).toBe(
      "$((headers.authorization ~= nil and headers.authorization:sub(1, 10) ~= 'Bearer sb_' and headers.authorization) " +
        "or (headers.apikey == 'sb_secret_abc' and 'Bearer service-role-jwt') " +
        "or (headers.apikey == 'sb_publishable_abc' and 'Bearer anon-jwt') " +
        "or headers.apikey)",
    );
  });
});

describe("buildKongQueryToken", () => {
  test("builds the exact lua query-param expression", () => {
    expect(buildKongQueryToken(apiKeys)).toBe(
      "$((query_params.apikey == 'sb_secret_abc' and 'service-role-jwt') " +
        "or (query_params.apikey == 'sb_publishable_abc' and 'anon-jwt') " +
        "or query_params.apikey)",
    );
  });
});

describe("resolveKongNginxWorkerProcesses", () => {
  test('defaults to "1" when unset', () => {
    expect(resolveKongNginxWorkerProcesses(undefined)).toBe("1");
  });

  test("uses a project dotenv-only value", () => {
    expect(resolveKongNginxWorkerProcesses({ KONG_NGINX_WORKER_PROCESSES: "auto" })).toBe("auto");
  });
});

describe("buildKongEmailTemplateBind", () => {
  // Resolution and containment checks live in `start.handler.ts`'s
  // `resolveKongEmailTemplateMounts`; this function only formats an
  // already-resolved `mount.resolvedPath`.

  it.effect("builds the bind string from an already-resolved resolvedPath", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      expect(
        buildKongEmailTemplateBind(
          { id: "invite", resolvedPath: "/work/invite.html" },
          { path, posixPath },
        ),
      ).toBe("/work/invite.html:/home/kong/templates/email/invite.html:rw,z");
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect("drops the extension when resolvedPath has none", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      expect(
        buildKongEmailTemplateBind(
          { id: "invite_notification", resolvedPath: "/work/invite" },
          { path, posixPath },
        ),
      ).toBe("/work/invite:/home/kong/templates/email/invite_notification:rw,z");
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect("keeps the container path POSIX-form when the host path service is win32", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      expect(
        buildKongEmailTemplateBind(
          { id: "invite", resolvedPath: "C:\\work\\invite.html" },
          { path, posixPath },
        ),
      ).toBe("C:\\work\\invite.html:/home/kong/templates/email/invite.html:rw,z");
    }).pipe(Effect.provide(Platform.win32PathLayer));
  });
});

describe("buildKongEntrypointScript", () => {
  test("writes the custom_nginx.template heredoc, then execs docker-entrypoint.sh", () => {
    const script = buildKongEntrypointScript("NGINX_TEMPLATE");
    expect(script.slice(script.indexOf("cat <<'EOF'"))).toBe(
      "cat <<'EOF' > /home/kong/custom_nginx.template && \\\n" +
        "exec ./docker-entrypoint.sh kong docker-start --nginx-conf /home/kong/custom_nginx.template\n" +
        "NGINX_TEMPLATE\nEOF\n",
    );
  });

  describe.skipIf(process.platform === "win32")("nginx sizing", () => {
    for (const [hardLimit, expected] of [
      ["unlimited", "16384"],
      ["16385", "16384"],
      ["16383", "16383"],
    ] as const) {
      it.live(`exports ${expected} for a ${hardLimit} hard nofile limit`, () =>
        Effect.gen(function* () {
          const script = buildKongEntrypointScript("NGINX_TEMPLATE");
          const sizing = script.slice(0, script.indexOf("cat <<'EOF'"));
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const child = yield* spawner.spawn(
            ChildProcess.make("sh", [
              "-c",
              "unset KONG_NGINX_MAIN_WORKER_RLIMIT_NOFILE KONG_NGINX_EVENTS_WORKER_CONNECTIONS\n" +
                `ulimit() { [ "$*" = -Hn ] && echo ${hardLimit}; }\n${sizing}` +
                `sh -c 'echo "$KONG_NGINX_MAIN_WORKER_RLIMIT_NOFILE $KONG_NGINX_EVENTS_WORKER_CONNECTIONS"'`,
            ]),
          );
          const [exitCode, output] = yield* Effect.all(
            [child.exitCode, Stream.mkString(Stream.decodeText(child.stdout))],
            { concurrency: "unbounded" },
          );
          expect(exitCode).toBe(0);
          expect(output).toBe(`${expected} ${expected}\n`);
        }).pipe(Effect.scoped, Effect.provide(Platform.layer)),
      );
    }
  });

  test("no longer references kong.yml or the TLS cert/key paths at all", () => {
    const script = buildKongEntrypointScript("NGINX_TEMPLATE");
    expect(script).not.toContain("kong.yml");
    expect(script).not.toContain("localhost.crt");
    expect(script).not.toContain("localhost.key");
  });
});

const base: KongContainerSpecInput = {
  image: "supabase/kong:3.0.0",
  containerName: "supabase_kong_proj",
  networkId: "supabase_network_proj",
  apiHost: "localhost",
  apiPort: 54321,
  apiTlsEnabled: false,
  tlsCertContent: "",
  tlsKeyContent: "",
  apiKeys,
  gotrueId: "supabase_auth_proj",
  restId: "supabase_rest_proj",
  realtimeTenantId: "realtime-dev",
  storageId: "supabase_storage_proj",
  studioId: "supabase_studio_proj",
  pgmetaId: "supabase_pg_meta_proj",
  edgeRuntimeId: "supabase_edge_runtime_proj",
  logflareId: "supabase_analytics_proj",
  poolerId: "supabase_pooler_proj",
  nginxWorkerProcesses: "1",
};

describe("buildKongContainerSpec", () => {
  it.effect("builds identity, entrypoint, restart policy, and network aliases", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      const spec = buildKongContainerSpec(base, { path, posixPath });
      expect(spec.image).toBe("supabase/kong:3.0.0");
      expect(spec.containerName).toBe("supabase_kong_proj");
      expect(spec.entrypoint).toBe("sh");
      expect(spec.cmd?.[0]).toBe("-c");
      expect(spec.restartPolicy).toBe("unless-stopped");
      expect(spec.networkId).toBe("supabase_network_proj");
      expect(spec.networkAliases).toEqual(["kong", "api.supabase.internal"]);
      expect(spec.labels).toEqual({});
      expect(spec.healthcheck).toEqual({
        test: ["CMD-SHELL", "kong health"],
        intervalSeconds: 10,
        timeoutSeconds: 10,
        retries: 10,
      });
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect("emits the fixed KONG_* env vars, including the resolved worker-process count", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      const spec = buildKongContainerSpec(base, { path, posixPath });
      expect(spec.env).toEqual({
        KONG_DATABASE: "off",
        KONG_DECLARATIVE_CONFIG: "/home/kong/kong.yml",
        KONG_DNS_ORDER: "LAST,A,CNAME",
        KONG_DNS_NOT_FOUND_TTL: "1",
        KONG_DNS_VALID_TTL: "5",
        KONG_PLUGINS: "request-transformer,cors",
        KONG_PORT_MAPS: "54321:8000",
        KONG_NGINX_PROXY_PROXY_BUFFER_SIZE: "160k",
        KONG_NGINX_PROXY_PROXY_BUFFERS: "64 160k",
        KONG_NGINX_USER: "nobody",
        KONG_NGINX_WORKER_PROCESSES: "1",
        KONG_SSL_CERT: "/home/kong/localhost.crt",
        KONG_SSL_CERT_KEY: "/home/kong/localhost.key",
      });
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect("lets Kong inject its nginx main and events directives", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      const script = String(buildKongContainerSpec(base, { path, posixPath }).cmd?.[1]);
      expect(script).toContain(
        "> for _, el in ipairs(nginx_main_directives) do\n$(el.name) $(el.value);\n> end",
      );
      expect(script).toContain(
        "events {\n    # injected nginx_events_* directives\n> for _, el in ipairs(nginx_events_directives) do\n    $(el.name) $(el.value);\n> end\n}",
      );
      expect(script).not.toMatch(
        /^\s*(?:daemon|worker_processes|worker_rlimit_nofile|worker_connections|multi_accept)\b/m,
      );
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect("publishes 8000 to the host and exposes 8000/8443/8088 when TLS is disabled", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      const spec = buildKongContainerSpec({ ...base, apiTlsEnabled: false }, { path, posixPath });
      expect(spec.ports).toEqual([{ hostPort: "54321", containerPort: "8000" }]);
      expect(spec.exposedPorts).toEqual([
        { containerPort: "8000" },
        { containerPort: "8443" },
        { containerPort: "8088" },
      ]);
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect("publishes 8443 to the host when TLS is enabled, exposed ports unchanged", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      const spec = buildKongContainerSpec({ ...base, apiTlsEnabled: true }, { path, posixPath });
      expect(spec.ports).toEqual([{ hostPort: "54321", containerPort: "8443" }]);
      expect(spec.env.KONG_PORT_MAPS).toBe("54321:8443");
      expect(spec.exposedPorts).toEqual([
        { containerPort: "8000" },
        { containerPort: "8443" },
        { containerPort: "8088" },
      ]);
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect(
    "renders kong.yml using Config.Realtime.TenantId, not Realtime's container name",
    () => {
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
        const spec = buildKongContainerSpec(base, { path, posixPath });
        const kongYml = spec.secretFiles?.find(
          (f) => f.containerPath === "/home/kong/kong.yml",
        )?.content;
        expect(kongYml).toContain("http://realtime-dev:4000/socket");
        expect(kongYml).not.toContain("supabase_realtime_proj");
      }).pipe(Effect.provide(Platform.pathLayer));
    },
  );

  it.effect("embeds the bearer/query token lua expressions into the rendered kong.yml", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      const spec = buildKongContainerSpec(base, { path, posixPath });
      const kongYml = spec.secretFiles?.find(
        (f) => f.containerPath === "/home/kong/kong.yml",
      )?.content;
      expect(kongYml).toContain(buildKongBearerToken(apiKeys));
      expect(kongYml).toContain(buildKongQueryToken(apiKeys));
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect("has no email template binds by default", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      const spec = buildKongContainerSpec(base, { path, posixPath });
      expect(spec.binds).toEqual([]);
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect("mounts every resolved email template bind", () => {
    return Effect.gen(function* () {
      const path = yield* Path.Path;
      const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
      const spec = buildKongContainerSpec(
        {
          ...base,
          emailTemplateMounts: [
            { id: "invite", resolvedPath: "/work/invite.html" },
            { id: "recovery_notification", resolvedPath: "/abs/recovery.html" },
          ],
        },
        { path, posixPath },
      );
      expect(spec.binds).toEqual([
        "/work/invite.html:/home/kong/templates/email/invite.html:rw,z",
        "/abs/recovery.html:/home/kong/templates/email/recovery_notification.html:rw,z",
      ]);
    }).pipe(Effect.provide(Platform.pathLayer));
  });

  it.effect(
    "carries kong.yml and the TLS cert/key as secretFiles at the exact paths KONG_DECLARATIVE_CONFIG/KONG_SSL_CERT/KONG_SSL_CERT_KEY reference, never in cmd (CWE-214/522)",
    () => {
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
        const spec = buildKongContainerSpec(
          {
            ...base,
            tlsCertContent: "-----BEGIN CERTIFICATE-----",
            tlsKeyContent: "-----BEGIN PRIVATE KEY-----",
          },
          { path, posixPath },
        );
        expect(spec.secretFiles).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ containerPath: "/home/kong/localhost.crt" }),
            expect.objectContaining({ containerPath: "/home/kong/localhost.key" }),
          ]),
        );
        const cert = spec.secretFiles?.find(
          (f) => f.containerPath === "/home/kong/localhost.crt",
        )?.content;
        const key = spec.secretFiles?.find(
          (f) => f.containerPath === "/home/kong/localhost.key",
        )?.content;
        expect(cert).toBe("-----BEGIN CERTIFICATE-----");
        expect(key).toBe("-----BEGIN PRIVATE KEY-----");

        const script = String(spec.cmd?.[1]);
        expect(script).not.toContain("-----BEGIN CERTIFICATE-----");
        expect(script).not.toContain("-----BEGIN PRIVATE KEY-----");
        expect(script).not.toContain("kong.yml");
      }).pipe(Effect.provide(Platform.pathLayer));
    },
  );

  it.effect(
    "still carries (empty-content) TLS cert/key secretFiles entries when TLS is unconfigured — an unconditional bind",
    () => {
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        const posixPath = yield* Effect.provide(Path.Path, Platform.posixPathLayer);
        const spec = buildKongContainerSpec(base, { path, posixPath });
        const cert = spec.secretFiles?.find((f) => f.containerPath === "/home/kong/localhost.crt");
        const key = spec.secretFiles?.find((f) => f.containerPath === "/home/kong/localhost.key");
        expect(cert?.content).toBe("");
        expect(key?.content).toBe("");
      }).pipe(Effect.provide(Platform.pathLayer));
    },
  );
});
