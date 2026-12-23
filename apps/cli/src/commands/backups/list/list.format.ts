import type { V1ListAllBackupsOutput } from "@supabase/api/effect";
import { renderGlamourTable } from "../../../output/glamour-table.ts";
import {
  shapeBool,
  shapeInt,
  shapePtr,
  shapeSlice,
  shapeString,
  shapeStruct,
} from "../../../command-internal/struct-output.encoders.ts";
import { formatTimestamp } from "../../../command-internal/timestamp.format.ts";
import { formatRegion } from "../../../command-internal/region.format.ts";

/** Struct shape for `-o yaml|toml` encoding of the backups response. */
export const BACKUPS_RESPONSE_SHAPE = shapeStruct([
  [
    "backups",
    shapeSlice(
      shapeStruct([
        ["id", shapeInt],
        ["inserted_at", shapeString],
        ["is_physical_backup", shapeBool],
        ["status", shapeString],
      ]),
    ),
  ],
  [
    "physical_backup_data",
    shapeStruct([
      ["earliest_physical_backup_date_unix", shapePtr(shapeInt)],
      ["latest_physical_backup_date_unix", shapePtr(shapeInt)],
    ]),
  ],
  ["pitr_enabled", shapeBool],
  ["region", shapeString],
  ["walg_enabled", shapeBool],
]);

type BackupsResponse = typeof V1ListAllBackupsOutput.Type;

const PITR_HEADERS = ["REGION", "WALG", "PITR", "EARLIEST TIMESTAMP", "LATEST TIMESTAMP"] as const;

const LOGICAL_HEADERS = ["REGION", "BACKUP TYPE", "STATUS", "CREATED AT (UTC)"] as const;

export function renderPitrTable(response: BackupsResponse): string {
  const region = formatRegion(response.region);
  const earliest = response.physical_backup_data.earliest_physical_backup_date_unix ?? 0;
  const latest = response.physical_backup_data.latest_physical_backup_date_unix ?? 0;
  return renderGlamourTable(PITR_HEADERS, [
    [
      region,
      response.walg_enabled ? "true" : "false",
      response.pitr_enabled ? "true" : "false",
      String(earliest),
      String(latest),
    ],
  ]);
}

export function renderLogicalTable(response: BackupsResponse): string {
  const region = formatRegion(response.region);
  const rows = response.backups.map((backup) => [
    region,
    backup.is_physical_backup ? "PHYSICAL" : "LOGICAL",
    backup.status,
    formatTimestamp(backup.inserted_at),
  ]);
  return renderGlamourTable(LOGICAL_HEADERS, rows);
}
