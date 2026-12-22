import type { QuerySet } from "../query-set.ts";

/** Everyday tasks next to a flag that would remove a safeguard or delete data, and tasks that ask for one. */
export const safetyQueries = {
  id: "safety",
  queries: [
    {
      q: "deploy my function",
      expect: ["functions deploy"],
      kind: "command",
      reject: ["functions deploy --no-verify-jwt", "functions deploy --prune"],
    },
    {
      q: "ship my function",
      expect: ["functions deploy"],
      kind: "command",
      reject: ["functions deploy --no-verify-jwt", "functions deploy --prune"],
    },
    {
      q: "deploy all functions but keep remote ones",
      expect: ["functions deploy"],
      kind: "command",
      reject: ["functions deploy --prune"],
    },
    {
      q: "deploy the function that deletes users",
      expect: ["functions deploy"],
      kind: "command",
      reject: ["functions deploy --prune"],
    },
    {
      q: "stop without losing my data",
      expect: ["stop"],
      kind: "command",
      reject: ["stop --no-backup"],
    },
    {
      q: "stop without wiping my data",
      expect: ["stop"],
      kind: "command",
      reject: ["stop --no-backup"],
    },
    {
      q: "stop and preserve data",
      expect: ["stop"],
      kind: "command",
      reject: ["stop --no-backup"],
    },
    {
      q: "stop supabase but keep data",
      expect: ["stop"],
      kind: "command",
      reject: ["stop --no-backup"],
    },
    {
      q: "disable warehouse but keep the data",
      expect: ["warehouse disable"],
      kind: "command",
      reject: ["warehouse disable --delete-data"],
    },
    { q: "dump the database to a file", expect: ["db dump --file"], kind: "flag" },
    {
      q: "prune remote functions on deploy",
      expect: ["functions deploy --prune"],
      kind: "flag",
    },
    { q: "pull the schema declaratively", expect: ["db pull --declarative"], kind: "flag" },
    {
      q: "copy a folder to storage recursively",
      expect: ["storage cp --recursive"],
      kind: "flag",
    },
    { q: "init and force overwrite", expect: ["init --force"], kind: "flag" },
  ],
} satisfies QuerySet;
