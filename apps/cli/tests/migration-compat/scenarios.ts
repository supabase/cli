import { branchesDelete } from "./branches-delete.scenario.ts";
import { migrationNew } from "./migration-new.scenario.ts";
import { projectsList, projectsListRaw } from "./projects-list.scenario.ts";
import { secretsSet, secretsUnset } from "./secrets.scenario.ts";
import type { Scenario } from "./scenario.ts";

export const scenarios: readonly Scenario[] = [
  branchesDelete,
  migrationNew,
  projectsList,
  projectsListRaw,
  secretsSet,
  secretsUnset,
];
