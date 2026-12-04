/**
 * Local Docker resource id derivation shared by `gen types` and the declarative seam, so both
 * agree on `supabase_db_<projectId>` / `supabase_network_<projectId>` names when checking whether
 * the local stack is running.
 */

import { sanitizeProjectId } from "../shared/config/project-id.ts";

/** `supabase_<suffix>_<sanitizedProjectId>` — the naming scheme for local Docker resources. */
export function serviceContainerName(suffix: string, projectId: string): string {
  return `supabase_${suffix}_${sanitizeProjectId(projectId)}`;
}

/** The local Postgres container name. */
export function localDbContainerId(projectId: string) {
  return serviceContainerName("db", projectId);
}

/* The db container's own network alias: Edge Runtime's `node:dns` rejects `_`, and `.` splits labels.
 * Mapping both to `-` can give two databases the same DNS name on a shared `--network-id`. */
export function localDbNetworkAlias(projectId: string): string {
  return `db-${sanitizeProjectId(projectId).replaceAll(/[_.]/g, "-")}`;
}

/** The default generated Docker network name. */
export function localNetworkId(projectId: string) {
  return serviceContainerName("network", projectId);
}

/** The Docker label every container/volume/network created by `supabase start` carries. */
export const CLI_PROJECT_LABEL = "com.supabase.cli.project";

/**
 * Docker label recording the absolute workdir a container was created under, set when `start`
 * creates it. `stop`/rollback read this label — rather than the caller's own cwd — to reclaim
 * that project's staged secrets, since the two can differ when tearing down another project's
 * stack.
 */
export const CLI_WORKDIR_LABEL = "com.supabase.cli.workdir";

/**
 * The 13 service container ids checked as "running", excluding `db`, `network`, and the
 * `differ` shadow container.
 */
export function serviceContainerIds(projectId: string): ReadonlyArray<string> {
  return [
    serviceContainerName("kong", projectId),
    serviceContainerName("auth", projectId),
    serviceContainerName("inbucket", projectId),
    serviceContainerName("realtime", projectId),
    serviceContainerName("rest", projectId),
    serviceContainerName("storage", projectId),
    serviceContainerName("imgproxy", projectId),
    serviceContainerName("pg_meta", projectId),
    serviceContainerName("studio", projectId),
    serviceContainerName("edge_runtime", projectId),
    serviceContainerName("analytics", projectId),
    serviceContainerName("vector", projectId),
    serviceContainerName("pooler", projectId),
  ];
}

/**
 * The value for `--filter label=` on a `docker`/`podman` invocation. An empty `projectId`
 * filters on the bare label across every project.
 *
 * Does not sanitize `projectId` — the config/env-derived path must call
 * {@link sanitizeProjectId} first to match the label `start` wrote, while an explicit
 * `--project-id` value stays raw on purpose.
 */
export function cliProjectFilterValue(projectId: string): string {
  if (projectId.length === 0) return CLI_PROJECT_LABEL;
  return `${CLI_PROJECT_LABEL}=${projectId}`;
}
