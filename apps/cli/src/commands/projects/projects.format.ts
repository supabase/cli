import type { ApiKeyResponse_Output } from "@supabase/api/effect";

import { renderGlamourTable } from "../../output/glamour-table.ts";
import * as Tone from "../../ui/text.ts";
import { apiKeyValue } from "../../command-internal/api-keys.format.ts";
import { formatRegion } from "../../command-internal/region.format.ts";
import { formatTimestamp } from "../../command-internal/timestamp.format.ts";
import { formatAge } from "../../command-internal/age.format.ts";
import { detailRows, nextStep, outcomeLine, truncateEnd } from "../../shared/output/gutter.ts";
import { byLook } from "../../shared/output/look.ts";

type ApiKey = typeof ApiKeyResponse_Output.Type;

/**
 * Lenient project record. `projects list`/`create` read the `/v1/projects` response without
 * schema decoding, so projects flow through as plain JSON objects exactly as the API returned them.
 */
export type LinkedProject = Readonly<Record<string, unknown>> & { readonly linked: boolean };

/** Read a string field from a parsed JSON value (empty string when absent/non-string). */
export function readProjectField(project: unknown, key: string): string {
  if (typeof project !== "object" || project === null) return "";
  const value = Reflect.get(project, key);
  return typeof value === "string" ? value : "";
}

// Dashboard URL per profile. Defaults to the production dashboard for
// unknown / file-based profiles.

const PRODUCTION_DASHBOARD_URL = "https://supabase.com/dashboard";

const DASHBOARD_URLS: Readonly<Record<string, string>> = {
  supabase: PRODUCTION_DASHBOARD_URL,
  "supabase-staging": "https://supabase.green/dashboard",
  "supabase-local": "http://localhost:8082",
};

export function dashboardUrlForProfile(profile: string): string {
  return DASHBOARD_URLS[profile] ?? PRODUCTION_DASHBOARD_URL;
}

// `renderGlamourTable` lays out cells directly, so a literal `|` in a project name passes
// through unescaped.
const ORGANIZATION = { piped: "ORG ID", terminal: "Organization" } as const;
const ID = { piped: "REFERENCE ID", terminal: "ID" } as const;

const LIST_HEADERS = ["LINKED", ORGANIZATION, ID, "NAME", "REGION", "CREATED AT (UTC)"] as const;

const CREATE_HEADERS = [ORGANIZATION, ID, "NAME", "REGION", "CREATED AT (UTC)"] as const;

const API_KEYS_HEADERS = ["NAME", "KEY VALUE"] as const;

/** Bullet marker for the linked project. */
function formatBullet(linked: boolean): string {
  return linked ? "  ●" : " ";
}

/**
 * `projects list` pretty table. The REFERENCE ID and LINKED-marker
 * comparison both use the project `id` field.
 */
export function renderProjectsListTable(projects: ReadonlyArray<LinkedProject>): string {
  const rows = projects.map((project) => [
    formatBullet(project.linked),
    readProjectField(project, "organization_slug"),
    readProjectField(project, "id"),
    readProjectField(project, "name"),
    formatRegion(readProjectField(project, "region")),
    formatTimestamp(readProjectField(project, "created_at")),
  ]);
  return renderGlamourTable(LIST_HEADERS, rows);
}

const TERMINAL_LIST_HEADERS = [
  { terminal: "Name", kind: "primary" },
  { terminal: "ID", kind: "id" },
  { terminal: "Status", kind: "status" },
  { terminal: "Organization", kind: "meta" },
  { terminal: "Region", kind: "meta" },
  { terminal: "Created", kind: "meta" },
] as const;
const NAME_WIDTH = 32;

/** What the next look's `projects list` table adds beyond the project records. */
interface ProjectsTerminalContext {
  readonly nowMs: number;
}

/**
 * `projects list` in the next look: newest first, the linked project marked on its name, and
 * creation as a relative age.
 */
function renderProjectsTerminalTable(
  projects: ReadonlyArray<LinkedProject>,
  { nowMs }: ProjectsTerminalContext,
): string {
  const created = (project: LinkedProject) =>
    Date.parse(readProjectField(project, "created_at")) || 0;
  const rows = [...projects]
    .sort((left, right) => created(right) - created(left))
    .map((project) => {
      const name = truncateEnd(readProjectField(project, "name"), NAME_WIDTH);
      return [
        project.linked ? Tone.rich(`${name} `, Tone.success("● linked")) : name,
        readProjectField(project, "id"),
        readProjectField(project, "status"),
        readProjectField(project, "organization_slug"),
        formatRegion(readProjectField(project, "region")),
        formatAge(readProjectField(project, "created_at"), nowMs),
      ];
    });
  return renderGlamourTable(TERMINAL_LIST_HEADERS, rows, process.stdout, "No projects");
}

/** Written to stderr by `projects list` when this folder is not linked. */
export const notLinkedNotice = (): string =>
  byLook(
    { current: "Cannot find project ref. Have you run supabase link?\n", next: "" },
    process.stdout,
  );

/** `projects list` text output; the next look adds a link step when this folder is not linked. */
export function renderProjectsList(
  projects: ReadonlyArray<LinkedProject>,
  context: ProjectsTerminalContext & { readonly linked: boolean },
): string {
  return byLook(
    {
      current: renderProjectsListTable(projects),
      next:
        renderProjectsTerminalTable(projects, context) +
        (context.linked ? "" : nextStep("Link this folder to a project", "supabase link")),
    },
    process.stdout,
  );
}

/** Written to stderr once a project is created; the next look shows the URL in its details. */
export const createdProjectNotice = (dashboardUrl: string): string =>
  byLook({ current: `Created a new project at ${dashboardUrl}\n`, next: "" }, process.stdout);

/** A created project in text output: the table today, an outcome and detail rows next. */
export function renderCreatedProject(
  project: unknown,
  facts: { readonly name: string; readonly organization: string; readonly dashboardUrl: string },
): string {
  return byLook(
    {
      current: renderProjectCreateTable(project),
      next:
        outcomeLine(`Created project ${facts.name}`) +
        detailRows([
          ["ID", readProjectField(project, "id")],
          ["Organization", facts.organization],
          ["Region", formatRegion(readProjectField(project, "region"))],
          ["Dashboard", facts.dashboardUrl],
        ]),
    },
    process.stdout,
  );
}

/** `projects create` pretty table. */
export function renderProjectCreateTable(project: unknown): string {
  const rows = [
    [
      readProjectField(project, "organization_slug"),
      readProjectField(project, "id"),
      readProjectField(project, "name"),
      formatRegion(readProjectField(project, "region")),
      formatTimestamp(readProjectField(project, "created_at")),
    ],
  ];
  return renderGlamourTable(CREATE_HEADERS, rows);
}

/** `projects create` follow-up commands, shown to coding agents only. */
export function renderProjectCreateNextSteps(ref: string, projectHost: string): string {
  return [
    "Next steps:",
    `  - Project API URL: https://${ref}.${projectHost}`,
    `  - Get the project's API keys: supabase projects api-keys --remote=${ref}`,
    `  - If the app needs server-side logic, deploy it: supabase functions deploy <function-name> --remote=${ref}`,
  ].join("\n");
}

/**
 * `projects api-keys` pretty table: the KEY VALUE column shows `******`
 * when the api key is nullable-null.
 */
export function renderProjectApiKeysTable(keys: ReadonlyArray<ApiKey>): string {
  const rows = keys.map((entry) => [entry.name, apiKeyValue(entry.api_key)]);
  return renderGlamourTable(API_KEYS_HEADERS, rows);
}
