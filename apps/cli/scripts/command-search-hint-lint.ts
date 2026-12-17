import { Schema } from "effect";
import { searchSurfaceShards } from "../contract/surface/manifest.ts";
import {
  SearchSurfaceShard,
  type SearchHintSet,
} from "../src/command-search/surface/surface.schema.ts";

/**
 * Review aid for search hints, not a gate: it lists hint words that match another command's
 * name, and generic words used across many commands, for command and flag hints alike. Read the
 * output when editing hints. It reads the committed surface, so run `surface:generate` after
 * editing hints.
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

// "<command>|<word>" or "<command>|<word>|<colliding command>" -> justification. A trailing "*" on a
// command matches every command with that prefix. With a third part, only collisions with matching
// commands are allowed; without one, every collision on that word is.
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
  "inspect*|*|inspect*":
    "inspect db reports share table, index, role and size vocabulary by design",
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
  "pull|functions": "pull fetches remote functions",
  "pull|schema": "pull fetches the remote schema",
  "status|connection": "status prints connection strings",
  "stop|down": "stops the stack",
  "unlink|stop": "stop tracking a linked project",
  "vanity-subdomains check-availability|test": "tests availability",
};
// Words that may repeat across many commands' hints without being flagged as generic.
const GENERIC_ALLOWLIST = new Set([
  // Product nouns that name the thing most commands operate on.
  "database",
  "hosted",
  "local",
  "supabase",
  "remote",
  "backend",
  "cli",
  "sql",
  "settings",
  "edge",
  "url",
  "custom",
  "dashboard",
  "data",
  "code",
  "environment",
  "auth",
  "schema",
  "tables",
  "relations",
  "stack",
  "runtime",
  "access",
  "analytics",
  "identity",
  "hostname",
  "token",
  "credentials",
  "toml",
  "terminal",
  "folder",
  "file",
  "files",
  // Verbs that describe the same action across sibling commands, kept for natural-language phrasing.
  "changes",
  "change",
  "copy",
  "drop",
  "erase",
  "keep",
  "put",
  "write",
  "apply",
  "publish",
  "retrieve",
  "produce",
  "scaffold",
  "install",
  "export",
  "begin",
  "bring",
  "reach",
  "setup",
  "missing",
  "saved",
  "full",
  // Qualifiers shared by closely related commands (branches, domains, history, versions).
  "preview",
  "id",
  "disk",
  "structure",
  "version",
  "development",
  "entries",
  "name",
  "rows",
  "state",
  "ip",
  "history",
  "am",
  "statements",
]);

// A command, or one flag of a command. `path` is the owning command's path.
type Node = {
  path: string[];
  label: string;
  ownNames: string[];
  isFlag: boolean;
  words: Set<string>;
};
const tokenize = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0 && !STOPWORDS.has(w));

// The stack backend swaps in its own start, status and stop, so entries of both selections merge by path.
const byLabel = new Map<string, Node>();
const addNode = (path: string[], flag: string | undefined, hints: SearchHintSet | undefined) => {
  const label = flag === undefined ? path.join(" ") : `${path.join(" ")} --${flag}`;
  const node = byLabel.get(label) ?? {
    path,
    label,
    ownNames: flag === undefined ? path : [...path, flag],
    isFlag: flag !== undefined,
    words: new Set<string>(),
  };
  if (hints !== undefined)
    for (const t of [...hints.intents, ...hints.keywords])
      for (const w of tokenize(t)) node.words.add(w);
  byLabel.set(label, node);
};
for (const shard of searchSurfaceShards.map((raw) =>
  Schema.decodeUnknownSync(SearchSurfaceShard)(raw),
)) {
  for (const { path, hints, flags = [] } of shard.entries) {
    const segments = [...path];
    addNode(segments, undefined, hints);
    for (const flag of flags)
      if (flag.hints !== undefined) addNode(segments, flag.name, flag.hints);
  }
}
const nodes = [...byLabel.values()];
const commandNodes = nodes.filter((n) => !n.isFlag);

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
const globMatches = (pattern: string, value: string) =>
  pattern.endsWith("*") ? value.startsWith(pattern.slice(0, -1)) : pattern === value;

let collisions = 0;
let allowed = 0;
const used = new Set<string>();
console.log("## Hint words colliding with another command's path segment");
for (const n of nodes) {
  const owner = n.path.join(" ");
  for (const w of [...n.words].sort()) {
    const hits = commandNodes.filter(
      (d) => !related(n.path, d.path) && matches(w, d.path[d.path.length - 1]!),
    );
    const open = hits.filter((d) => {
      const key = Object.keys(COLLISION_ALLOWLIST).find((k) => {
        const [c, kw, to] = k.split("|") as [string, string, string | undefined];
        return (
          globMatches(c, owner) &&
          (kw === "*" || kw === w) &&
          (to === undefined || globMatches(to, d.label))
        );
      });
      if (key === undefined) return true;
      used.add(key);
      return false;
    });
    allowed += hits.length - open.length > 0 && open.length === 0 ? 1 : 0;
    if (open.length === 0) continue;
    collisions++;
    console.log(`  ${n.label}: "${w}" -> ${open.map((d) => d.label).join(", ")}`);
  }
}
console.log(`collisions: ${collisions} (allowlisted: ${allowed})`);
for (const k of Object.keys(COLLISION_ALLOWLIST))
  if (!used.has(k)) console.log(`  unused allowlist entry: ${k}`);

console.log(`\n## Generic words in hints of ${GENERIC_MIN_COMMANDS}+ commands or flags`);
const byWord = new Map<string, string[]>();
for (const n of nodes) {
  for (const w of n.words) {
    if (n.ownNames.some((seg) => matches(w, seg))) continue; // a command's own name words are not generic
    byWord.set(w, [...(byWord.get(w) ?? []), n.label]);
  }
}
let generic = 0;
for (const [w, labels] of [...byWord].sort(
  (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
)) {
  if (labels.length < GENERIC_MIN_COMMANDS || GENERIC_ALLOWLIST.has(w)) continue;
  if (new Set(labels.map((c) => c.split(" ")[0])).size < 2) continue; // vocabulary of a single command family
  generic++;
  console.log(`  "${w}" x${labels.length}: ${labels.join(", ")}`);
}
console.log(`generic words: ${generic}`);
