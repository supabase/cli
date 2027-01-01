import { projectsDelete, backupsRestore } from "./destructive-projects.scenario.ts";
import { dbSchema } from "./db-schema.scenario.ts";
import {
  dbPullPreflight,
  dbTransfer,
  dbTransferPull,
  dbTransferValidation,
} from "./db-transfer.scenario.ts";
import { dbAdvisors, dbLint } from "./db-diagnostics.scenario.ts";
import {
  branchesSelector,
  branchesSelectorFailures,
  branchesUpdateStandalone,
} from "./branches-selector.scenario.ts";
import { branchProvisioning } from "./branch-provisioning.scenario.ts";
import { branchesDelete } from "./branches-delete.scenario.ts";
import {
  functionsDeploy,
  functionsDownload,
  functionsDelete,
  functionsDownloadRemoved,
  functionsNew,
} from "./functions.scenario.ts";
import {
  migrationHistory,
  migrationHistoryDatabase,
  migrationHistoryRefusal,
  migrationHistorySquash,
} from "./migration-history.scenario.ts";
import { inspectDbHostedRef } from "./inspect-db-hosted-ref.scenario.ts";
import { inspectDb } from "./inspect-db.scenario.ts";
import { networkRestrictions } from "./network-restrictions.scenario.ts";
import {
  postgresConfig,
  postgresConfigMissingToken,
  postgresConfigMixedFailures,
  postgresConfigStandalone,
} from "./postgres-config.scenario.ts";
import { configOperations } from "./config.scenario.ts";
import { domains } from "./domains.scenario.ts";
import { encryption } from "./encryption.scenario.ts";
import { fileTransfer } from "./file-transfer.scenario.ts";
import { snippets } from "./snippets.scenario.ts";
import { sso, ssoFailures } from "./sso.scenario.ts";
import { sslEnforcement } from "./ssl-enforcement.scenario.ts";
import { networkBansGet, networkBansRemove } from "./network-bans.scenario.ts";
import { inspectReport, testNew } from "./local-artifacts.scenario.ts";
import { migrationNew } from "./migration-new.scenario.ts";
import { logsSources } from "./logs-sources.scenario.ts";
import { hostedInventory } from "./hosted-inventory.scenario.ts";
import { inventoryVariants } from "./inventory-variants.scenario.ts";
import { orgsList, orgsListRaw } from "./orgs-list.scenario.ts";
import { orgsCreate, projectsCreate } from "./provisioning.scenario.ts";
import { projectsApiKeys } from "./projects-api-keys.scenario.ts";
import { projectsList, projectsListRaw } from "./projects-list.scenario.ts";
import { secretsSet, secretsUnset } from "./secrets.scenario.ts";
import { localLifecycle } from "./local-lifecycle.scenario.ts";
import { stackStatus } from "./stack-status.scenario.ts";
import { servicesInventory } from "./services-inventory.scenario.ts";
import { storage } from "./storage.scenario.ts";
import type { Scenario } from "./scenario.ts";

import { link } from "./link.scenario.ts";
import { login, logout, unlink } from "./association.scenario.ts";
import { vanitySubdomains } from "./vanity-subdomains.scenario.ts";
import { whoami } from "./whoami.scenario.ts";

export const scenarios: readonly Scenario[] = [
  configOperations,
  branchesDelete,
  branchesSelector,
  branchesSelectorFailures,
  branchesUpdateStandalone,
  branchProvisioning,
  projectsDelete,
  backupsRestore,
  dbAdvisors,
  dbLint,
  dbSchema,
  dbPullPreflight,
  dbTransfer,
  dbTransferPull,
  dbTransferValidation,
  functionsDelete,
  functionsDeploy,
  functionsDownload,
  functionsDownloadRemoved,
  functionsNew,
  migrationHistory,
  migrationHistoryDatabase,
  migrationHistoryRefusal,
  migrationHistorySquash,
  inspectDb,
  inspectDbHostedRef,
  inspectReport,
  testNew,
  migrationNew,
  networkRestrictions,
  fileTransfer,
  snippets,
  sslEnforcement,
  sso,
  ssoFailures,
  postgresConfig,
  postgresConfigMissingToken,
  postgresConfigMixedFailures,
  postgresConfigStandalone,
  domains,
  encryption,
  networkBansGet,
  networkBansRemove,
  orgsList,
  orgsListRaw,
  orgsCreate,
  projectsCreate,
  hostedInventory,
  inventoryVariants,
  logsSources,
  projectsApiKeys,
  projectsList,
  projectsListRaw,
  secretsSet,
  secretsUnset,
  link,
  login,
  logout,
  unlink,
  vanitySubdomains,
  whoami,
  storage,
  servicesInventory,
  localLifecycle,
  stackStatus,
  {
    name: "storage-gate",
    argv: ["--output-format", "<format>", "storage"],
    cases: (["json", "stream-json"] as const).flatMap((format) =>
      [
        ["mv", "ss:///bucket/a", "ss:///bucket/b"],
        ["ls", "ss:///bucket"],
      ].map((args) => ({
        name: `${args[0]}/${format}`,
        format,
        args,
        exitCode: 1,
        localStorage: true,
        routes: {},
      })),
    ),
  },
];
