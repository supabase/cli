import type { ApiCommandEntry } from "./api-command.model.ts";
import type { OpenApiOperationId } from "@supabase/api/effect";
import type { SearchHintsInput } from "../../command-internal/search-hints.ts";
import type { ExperimentalFeature } from "../../shared/config/experimental-feature.ts";

export interface ApiNoun {
  /** Help text of the noun's group. */
  readonly description: string;
  /** Experimental flag (`experimental.<name>`) that gates every command under the noun. */
  readonly experimental: ExperimentalFeature;
  /** Help text of each sub-group, keyed by its dotted path below the noun, e.g. `"tables.layout"`. */
  readonly groups?: Readonly<Record<string, string>>;
  /** Search hints of the noun's group. */
  readonly searchHints?: SearchHintsInput;
  /** Search hints of each sub-group, keyed like `groups`. */
  readonly groupSearchHints?: Readonly<Record<string, SearchHintsInput>>;
}

/** Only these operations generate commands, and their response `links` lead to the reads a `--wait` polls. */
export const generatedOperations: ReadonlyArray<OpenApiOperationId> = [
  "v2-get-warehouse-status",
  "v2-get-warehouse-connection",
  "v2-enable-warehouse",
  "v2-disable-warehouse",
  "v2-get-warehouse-teardown",
  "v2-list-warehouse-tables",
  "v2-get-warehouse-table",
  "v2-get-warehouse-table-layout",
  "v2-update-warehouse-table-layout",
  "v2-get-warehouse-query-stats",
  "v2-get-warehouse-capacity",
  "v2-get-warehouse-ingestion-stats",
  "v2-get-warehouse-storage-stats",
  "v2-add-warehouse-replication",
  "v2-remove-warehouse-replication",
  "v2-resync-warehouse-replication",
  "v2-restart-warehouse-replication",
];

export interface ApiCommandPolicy {
  readonly confirmDescription?: true;
  readonly examples?: ApiCommandEntry["examples"];
}

/** CLI presentation choices, independent of the API's operation metadata. */
export const commandPolicies = {
  "v2-disable-warehouse": {
    confirmDescription: true,
  },
  "v2-update-warehouse-table-layout": {
    confirmDescription: true,
    examples: [
      {
        command: `supabase warehouse tables layout update <table-id> --partition-by '[{"column":"event_at","transform":{"kind":"day"}}]' --sort-by '{"kind":"columns","columns":[{"name":"tenant_id","direction":"asc"},{"name":"event_at","direction":"desc","nulls":"last"}]}'`,
        description:
          "Partition new files by event day and sort within files; preserve historical files.",
      },
      {
        command: `supabase warehouse tables layout update <table-id> --partition-by '[{"column":"tenant_id","transform":{"kind":"bucket","count":8}}]' --dry-run`,
        description: "Preview the request to partition by eight hash buckets without sending it.",
      },
      {
        command: `supabase warehouse tables layout update <table-id> --partition-by '[]' --sort-by '{"kind":"none"}'`,
        description: "Clear partitioning and sorting for future writes.",
      },
      {
        command: `supabase warehouse tables layout update <table-id> --partition-by 'null' --sort-by 'null'`,
        description: "Stop managing both settings; omitted flags preserve their saved values.",
      },
    ],
  },
  "v2-add-warehouse-replication": {
    confirmDescription: true,
  },
  "v2-remove-warehouse-replication": {
    confirmDescription: true,
  },
  "v2-resync-warehouse-replication": {
    confirmDescription: true,
  },
  "v2-restart-warehouse-replication": {
    confirmDescription: true,
  },
} satisfies Partial<Record<OpenApiOperationId, ApiCommandPolicy>>;

export const nouns = {
  warehouse: {
    description: "Enable, inspect, and disable the data warehouse for a project",
    experimental: "warehouse",
    searchHints: {
      intents: [
        "set up a data warehouse for my project",
        "replicate my Postgres tables into a warehouse",
      ],
      keywords: ["data warehouse", "query routing", "ducklake", "flight sql", "replication"],
    },
    groups: {
      replication: "Add, remove, resync, and restart table replication to Warehouse",
      inspect: "Inspect Warehouse workload, capacity, ingestion, and storage metrics",
      tables: "Inspect tables replicated to Warehouse",
      "tables.layout": "Inspect and update the layout of tables replicated to Warehouse",
      teardowns: "Inspect Warehouse cleanup operations",
    },
    groupSearchHints: {
      inspect: {
        intents: [
          "look at warehouse performance metrics",
          "see how the warehouse is behaving over time",
          "check warehouse measurements for a time range",
        ],
        keywords: ["metrics", "workload", "diagnostics", "time range"],
      },
      replication: {
        intents: [
          "change which tables sync to the warehouse",
          "fix warehouse replication that is stuck or failing",
          "control the warehouse replication pipeline",
        ],
        keywords: ["pipeline", "publication", "sync", "source tables"],
      },
      tables: {
        intents: [
          "see which tables are in the warehouse",
          "check a replicated table's sync state",
          "work with tables replicated to the warehouse",
        ],
        keywords: ["replicated tables", "freshness", "oid"],
      },
      "tables.layout": {
        intents: [
          "control how warehouse table files are organized",
          "see or change a table's sorting and partitioning",
          "tune warehouse table layout",
        ],
        keywords: ["partition", "sort", "ducklake", "oid"],
      },
      teardowns: {
        intents: [
          "check on a warehouse shutdown",
          "see whether warehouse cleanup has finished",
          "follow up after disabling the warehouse",
        ],
        keywords: ["cleanup", "teardown", "disabling"],
      },
    },
  },
} as const satisfies Readonly<Record<string, ApiNoun>>;
