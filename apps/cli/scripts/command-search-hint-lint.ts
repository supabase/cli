import { Option } from "effect";
import { allFeaturesRoot, hintedCommands } from "../src/command-search/surface/hint-tree.ts";

/**
 * Review aid for search hints, not a gate: it lists hint words that match another command's
 * name, and generic words used across many commands. Read the output when editing hints.
 * Usage: pnpm --filter supabase search:hints:lint
 */
const STOPWORDS = new Set([
  "s",
  "a",
  "an",
  "the",
  "to",
  "my",
  "of",
  "for",
  "in",
  "on",
  "and",
  "or",
  "with",
  "from",
  "by",
  "is",
  "it",
  "at",
  "as",
  "be",
  "your",
  "me",
  "i",
  "this",
  "that",
  "into",
  "no",
  "not",
  "are",
  "was",
  "been",
  "have",
  "has",
  "do",
  "does",
  "can",
  "what",
  "which",
  "how",
  "why",
  "when",
  "where",
  "who",
  "see",
  "find",
  "its",
  "than",
  "then",
  "some",
  "any",
  "each",
  "just",
  "only",
  "whether",
  "exist",
  "exists",
  "per",
  "after",
  "before",
  "using",
  "use",
  "all",
  "one",
  "many",
  "most",
  "more",
  "like",
  "again",
  "instead",
  "between",
  "without",
  "there",
  "here",
  "other",
  "another",
  "single",
  "own",
  "yet",
  "still",
  "so",
  "via",
  "up",
  "turn",
  "used",
  "make",
  "work",
  "manage",
  "current",
  "against",
  "time",
  "run",
  "running",
  "also",
  "but",
  "if",
  "so",
  "we",
  "our",
  "you",
  "they",
  "them",
  "their",
  "out",
  "off",
  "over",
  "about",
  "would",
  "should",
]);
const GENERIC_MIN_COMMANDS = 5;
const PREFIX_MIN = 4;

// "<command>|<word>" -> justification. A trailing "*" on the command matches every command with that prefix.
const COLLISION_ALLOWLIST: Record<string, string> = {
  "db reset|migrations": "db reset replays every migration",
  "db push|migrations": "db push applies local migrations",
  "db pull|migration": "db pull writes a migration file",
  "db diff|migration": "db diff output becomes a migration",
  "db lint|check": "db lint checks the schema; check-availability is a different noun",
  "db lint|type": "lint results are about column and function types",
  "db schema|migrations": "declarative schemas replace hand-written migrations",
  "db schema declarative sync|migration": "sync generates a migration from the declared schema",
  "db*|schema": "the database schema is what these commands operate on",
  "gen types|schema": "types are generated from the database schema",
  "db diff|diff":
    "db diff is the diff command for the database; config diff is the config counterpart",
  "migration repair|sync": "repair re-syncs migration history, not the declarative sync command",
  "config*|config": "config commands manage the config document",
  "postgres-config*|configuration": "postgres-config is a configuration command",
  "seed buckets|config": "bucket definitions live in config",
  "seed buckets|storage": "seed buckets seeds storage buckets",
  "storage*|bucket": "storage objects live in buckets",
  "storage*|buckets": "storage objects live in buckets",
  "inspect*|*": "inspect db reports share table, index, role and size vocabulary by design",
  "branches create|feature": "branches are per feature",
  "orgs create|new": "creating a new organization",
  "domains|api": "custom domain for the API",
  "domains|project": "domains belong to a project",
  "encryption*|key": "root key is the subject of encryption commands",
  "encryption*|root": "root key is the subject of encryption commands",
  "gen|keys": "gen signing-key creates keys",
  "gen signing-key|key": "signing key",
  "gen signing-key|jwt": "signing keys sign JWTs",
  "gen bearer-jwt|role": "JWT carries a role claim",
  "functions new|serverless": "edge functions are serverless",
  "issue|issue": "issue is the command's own noun",
  "issue|report": "issue files a report",
  "issues|advisors": "issues lists advisor findings",
  "login|sign": "sign in",
  "logout|sign": "sign out",
  "sso*|sign": "single sign-on",
  "sso*|login": "single sign-on login",
  "notebooks pull|download": "pull downloads notebooks",
  "projects api-keys|key": "api keys",
  "projects api-keys|role": "anon and service_role keys",
  "projects api-keys|secret": "secret api key",
  "projects api-keys|service": "service_role key",
  "secrets*|functions": "secrets are consumed by edge functions",
  "secrets set|api": "secret values are often third-party api credentials",
  "secrets set|key": "secret values are often keys",
  "pull|functions": "pull fetches remote functions",
  "pull|schema": "pull fetches the remote schema",
  "status|connection": "status prints connection strings",
  "stop|down": "stops the stack",
  "unlink|stop": "stop tracking a linked project",
  "vanity-subdomains check-availability|test": "tests availability",
};
const GENERIC_ALLOWLIST: Record<string, string> = {
  database: "product nouns that name the thing every command in the set operates on",
  hosted: "product nouns that name the thing every command in the set operates on",
  local: "product nouns that name the thing every command in the set operates on",
  supabase: "product nouns that name the thing every command in the set operates on",
  remote: "product nouns that name the thing every command in the set operates on",
  backend: "product nouns that name the thing every command in the set operates on",
  cli: "product nouns that name the thing every command in the set operates on",
  sql: "product nouns that name the thing every command in the set operates on",
  settings: "product nouns that name the thing every command in the set operates on",
  edge: "product nouns that name the thing every command in the set operates on",
  url: "product nouns that name the thing every command in the set operates on",
  custom: "product nouns that name the thing every command in the set operates on",
  dashboard: "product nouns that name the thing every command in the set operates on",
  data: "product nouns that name the thing every command in the set operates on",
  code: "product nouns that name the thing every command in the set operates on",
  environment: "product nouns that name the thing every command in the set operates on",
  auth: "product nouns that name the thing every command in the set operates on",
  schema: "product nouns that name the thing every command in the set operates on",
  tables: "product nouns that name the thing every command in the set operates on",
  relations: "product nouns that name the thing every command in the set operates on",
  stack: "product nouns that name the thing every command in the set operates on",
  runtime: "product nouns that name the thing every command in the set operates on",
  access: "product nouns that name the thing every command in the set operates on",
  analytics: "product nouns that name the thing every command in the set operates on",
  identity: "product nouns that name the thing every command in the set operates on",
  hostname: "product nouns that name the thing every command in the set operates on",
  token: "product nouns that name the thing every command in the set operates on",
  credentials: "product nouns that name the thing every command in the set operates on",
  toml: "product nouns that name the thing every command in the set operates on",
  terminal: "product nouns that name the thing every command in the set operates on",
  folder: "product nouns that name the thing every command in the set operates on",
  file: "product nouns that name the thing every command in the set operates on",
  files: "product nouns that name the thing every command in the set operates on",
  changes:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  change:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  copy: "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  drop: "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  erase:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  keep: "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  put: "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  write:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  apply:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  publish:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  retrieve:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  produce:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  scaffold:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  install:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  export:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  begin:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  bring:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  reach:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  setup:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  missing:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  saved:
    "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  full: "verbs that describe the same action across sibling commands, kept for natural-language phrasing",
  preview: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  id: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  disk: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  structure: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  version: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  development:
    "qualifiers shared by closely related commands (branches, domains, history, versions)",
  entries: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  name: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  rows: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  state: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  ip: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  history: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  am: "qualifiers shared by closely related commands (branches, domains, history, versions)",
  statements:
    "qualifiers shared by closely related commands (branches, domains, history, versions)",
};

type Node = { path: string[]; words: Set<string> };
const tokenize = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0 && !STOPWORDS.has(w));

// The stack backend only adds commands, and its aliases share the legacy hints, so one tree covers both.
const nodes: Node[] = hintedCommands(allFeaturesRoot("stack")).map(({ path, hints }) => {
  const words = new Set<string>();
  if (Option.isSome(hints))
    for (const t of [...hints.value.intents, ...hints.value.keywords])
      for (const w of tokenize(t)) words.add(w);
  return { path: path.split(" "), words };
});

const related = (a: string[], b: string[]) => {
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  return s.every((seg, i) => l[i] === seg);
};
const matches = (word: string, seg: string) => {
  const forms = [seg.toLowerCase(), ...seg.toLowerCase().split(/[^a-z0-9]+/)];
  return forms.some((f) => {
    if (f === word) return true;
    const min = Math.min(f.length, word.length);
    return min >= PREFIX_MIN && (f.startsWith(word) || word.startsWith(f));
  });
};

let collisions = 0;
let allowed = 0;
const used = new Set<string>();
console.log("## Hint words colliding with another command's path segment");
for (const n of nodes) {
  const name = n.path.join(" ");
  for (const w of [...n.words].sort()) {
    const hits = nodes.filter(
      (d) => !related(n.path, d.path) && matches(w, d.path[d.path.length - 1]!),
    );
    if (hits.length === 0) continue;
    const key = Object.keys(COLLISION_ALLOWLIST).find((k) => {
      const [c, kw] = k.split("|") as [string, string];
      const cmdOk = c.endsWith("*") ? name.startsWith(c.slice(0, -1)) : c === name;
      return cmdOk && (kw === "*" || kw === w);
    });
    if (key !== undefined) {
      allowed++;
      used.add(key);
      continue;
    }
    collisions++;
    console.log(`  ${name}: "${w}" -> ${hits.map((d) => d.path.join(" ")).join(", ")}`);
  }
}
console.log(`collisions: ${collisions} (allowlisted: ${allowed})`);
for (const k of Object.keys(COLLISION_ALLOWLIST))
  if (!used.has(k)) console.log(`  unused allowlist entry: ${k}`);

console.log(`\n## Generic words in hints of ${GENERIC_MIN_COMMANDS}+ commands`);
const byWord = new Map<string, string[]>();
for (const n of nodes) {
  for (const w of n.words) {
    if (n.path.some((seg) => matches(w, seg))) continue; // a command's own name words are not generic
    byWord.set(w, [...(byWord.get(w) ?? []), n.path.join(" ")]);
  }
}
let generic = 0;
for (const [w, cmds] of [...byWord].sort(
  (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
)) {
  if (cmds.length < GENERIC_MIN_COMMANDS || w in GENERIC_ALLOWLIST) continue;
  if (new Set(cmds.map((c) => c.split(" ")[0])).size < 2) continue; // vocabulary of a single command family
  generic++;
  console.log(`  "${w}" x${cmds.length}: ${cmds.join(", ")}`);
}
console.log(`generic words: ${generic}`);
