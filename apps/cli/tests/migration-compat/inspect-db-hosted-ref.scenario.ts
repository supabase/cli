import type { Scenario } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const project = `/v1/projects/${ref}`;
const poolerUrl = `postgres://postgres.${ref}:[YOUR-PASSWORD]@pooler.example.invalid:6543/postgres`;

export const inspectDbHostedRef: Scenario = {
  name: "inspect-db-hosted-ref",
  argv: ["inspect", "db", "locks", `--remote=${ref}`, "--agent=no", "--output-format", "<format>"],
  cases: (["json", "stream-json"] as const).map((format) => ({
    name: `${format}/login-role-rejected`,
    format,
    exitCode: 1,
    routes: {
      [`GET ${project}/config/database/pooler`]: {
        required: true,
        body: [
          {
            identifier: "primary",
            database_type: "PRIMARY",
            is_using_scram_auth: true,
            db_user: "postgres",
            db_host: "db.example.invalid",
            db_port: 5432,
            db_name: "postgres",
            connection_string: poolerUrl,
            connectionString: poolerUrl,
            default_pool_size: null,
            max_client_conn: null,
            pool_mode: "transaction",
          },
        ],
      },
      [`POST ${project}/network-bans/retrieve`]: {
        required: true,
        body: { banned_ipv4_addresses: [] },
      },
      // Stop before the resolver can dial Postgres on the hosted connection.
      [`POST ${project}/cli/login-role`]: {
        required: true,
        status: 403,
        body: { message: "fixture login role denied" },
      },
    },
  })),
};
