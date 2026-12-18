import type { ApiCommandEntry } from "./api-command.model.ts";
import type { OpenApiOperationId } from "@supabase/api/effect";
import type { CommandImpactInput } from "../../command-internal/command-impact.ts";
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
  /** Only for an operation whose HTTP method misstates what it does to state. */
  readonly impact?: CommandImpactInput;
  readonly confirmDescription?: true;
  readonly examples?: ApiCommandEntry["examples"];
  readonly searchHints?: SearchHintsInput;
  /** Hints for flags whose name and description hide what they do, by flag name. */
  readonly flagSearchHints?: Readonly<Record<string, SearchHintsInput>>;
}

/** CLI presentation choices, independent of the API's operation metadata. */
export const commandPolicies = {
  "v2-disable-warehouse": {
    // DELETE, yet the stored data is kept unless `--delete-data` is passed.
    impact: {
      default: "write",
      when: [
        { flag: "dry-run", impact: "read" },
        { flag: "delete-data", impact: "destructive" },
      ],
    },
    confirmDescription: true,
    searchHints: {
      intents: [
        "turn the warehouse off for my project",
        "stop replicating and shut down the warehouse",
        "delete the warehouse data",
      ],
      keywords: ["turn off", "shut down", "teardown", "delete data"],
    },
  },
  "v2-update-warehouse-table-layout": {
    confirmDescription: true,
    searchHints: {
      intents: [
        "partition a warehouse table by day",
        "change how a warehouse table is sorted",
        "clear a table's partitioning or sorting",
      ],
      keywords: ["partition by", "sort by", "bucket"],
    },
    flagSearchHints: {
      "reset-table": {
        intents: ["rebuild the warehouse table with the new layout"],
        keywords: ["rewrite existing data"],
      },
    },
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
    searchHints: {
      intents: [
        "start syncing another table to the warehouse",
        "add the eligible tables currently in a schema to the warehouse",
        "add a table I forgot to replicate",
      ],
      keywords: ["include", "new table", "initial copy"],
    },
  },
  "v2-remove-warehouse-replication": {
    confirmDescription: true,
    searchHints: {
      intents: [
        "stop syncing a table to the warehouse",
        "take a schema out of the warehouse",
        "keep the old copy but stop updates",
      ],
      keywords: ["exclude", "unselect", "deselect", "retain data"],
    },
  },
  "v2-resync-warehouse-replication": {
    confirmDescription: true,
    searchHints: {
      intents: [
        "one warehouse table has wrong or stale data",
        "rebuild a single table's warehouse copy",
        "recopy a table from scratch",
      ],
      keywords: ["reset table", "recopy", "rebuild", "initial sync"],
    },
  },
  "v2-restart-warehouse-replication": {
    confirmDescription: true,
    searchHints: {
      intents: [
        "the warehouse pipeline is stopped or failed",
        "get replication running again",
        "kick the warehouse pipeline",
      ],
      keywords: ["failed pipeline", "stopped pipeline", "lost slot", "initial copy"],
    },
  },
  "v2-get-warehouse-connection": {
    searchHints: {
      intents: [
        "connect a SQL client to the warehouse",
        "find the host and port to query the warehouse",
        "get the Flight SQL endpoint",
      ],
      keywords: ["flight sql", "endpoint", "host", "databow", "tls"],
    },
  },
  "v2-enable-warehouse": {
    searchHints: {
      intents: [
        "turn on the warehouse for my project",
        "start replicating a schema into the warehouse",
        "set up the warehouse for the first time",
      ],
      keywords: ["turn on", "region", "schema"],
    },
    flagSearchHints: {
      "destination-project-ref": {
        intents: [
          "keep warehouse data in a different project than the source",
          "store the warehouse catalog and files in another project",
        ],
      },
    },
  },
  "v2-get-warehouse-capacity": {
    searchHints: {
      intents: [
        "is the warehouse running out of capacity",
        "see warehouse admission and assignment waits",
        "check why queries are waiting for a worker",
      ],
      keywords: ["admission", "assignment wait", "activation", "in flight"],
    },
    flagSearchHints: {
      attributes: {
        intents: [
          "pick which metrics to return",
          "show only worker admission and assignment waits",
        ],
      },
      interval: {
        intents: ["change the resolution of the returned data points"],
        keywords: ["resolution", "granularity", "bucket size"],
      },
    },
  },
  "v2-get-warehouse-ingestion-stats": {
    searchHints: {
      intents: [
        "how far behind is warehouse replication",
        "check the warehouse ingestion rate",
        "see events and bytes received per second",
      ],
      keywords: ["wal lag", "throughput", "ducklake", "lag", "bytes"],
    },
    flagSearchHints: {
      attributes: {
        intents: ["pick which metrics to return", "show only replication lag"],
      },
      interval: {
        intents: ["change the resolution of the returned data points"],
        keywords: ["resolution", "granularity", "bucket size"],
      },
    },
  },
  "v2-get-warehouse-query-stats": {
    searchHints: {
      intents: [
        "how are warehouse queries performing",
        "check warehouse query latency and errors",
        "see how busy the warehouse query workload is",
      ],
      keywords: ["latency", "percentiles", "timeouts", "executor"],
    },
    flagSearchHints: {
      attributes: {
        intents: ["pick which metrics to return", "show only query latency percentiles"],
      },
      interval: {
        intents: ["change the resolution of the returned data points"],
        keywords: ["resolution", "granularity", "bucket size"],
      },
    },
  },
  "v2-get-warehouse-storage-stats": {
    searchHints: {
      intents: [
        "check warehouse storage health",
        "see how warehouse file maintenance is going",
        "look at warehouse inline flush activity",
      ],
      keywords: ["maintenance", "inline flush", "ducklake", "storage health"],
    },
    flagSearchHints: {
      attributes: {
        intents: [
          "pick which metrics to return",
          "show only file maintenance and small-file measurements",
        ],
      },
      interval: {
        intents: ["change the resolution of the returned data points"],
        keywords: ["resolution", "granularity", "bucket size"],
      },
    },
  },
  "v2-get-warehouse-status": {
    searchHints: {
      intents: [
        "is my warehouse ready and healthy",
        "check warehouse setup and replication state",
        "see what the warehouse supports",
      ],
      keywords: ["health", "readiness", "provisioning", "capabilities", "overview"],
    },
  },
  "v2-get-warehouse-table": {
    searchHints: {
      intents: [
        "check one table's warehouse replication status",
        "is this table synced to the warehouse",
        "look up a replicated table by its OID",
      ],
      keywords: ["oid", "single table", "sync status", "freshness"],
    },
  },
  "v2-get-warehouse-table-layout": {
    searchHints: {
      intents: [
        "what sorting and partitioning does this table have",
        "compare saved layout with what the catalog has",
        "check a table's partition and sort rules",
      ],
      keywords: ["partition", "sort order", "catalog", "desired layout"],
    },
  },
  "v2-list-warehouse-tables": {
    searchHints: {
      intents: [
        "list every table replicated to the warehouse",
        "see how far behind each table is",
        "which tables are selected for the warehouse",
      ],
      keywords: ["lag", "freshness", "flush lag", "all tables"],
    },
  },
  "v2-get-warehouse-teardown": {
    searchHints: {
      intents: [
        "has the warehouse cleanup completed",
        "did disabling the warehouse fail partway",
        "look up a specific disable operation",
      ],
      keywords: ["cleanup state", "operation id", "deletion failed", "partial cleanup"],
    },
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
