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

let collisions = 0;
console.log("## Hint words colliding with another command's path segment");
for (const n of nodes) {
  for (const w of [...n.words].sort()) {
    const hits = commandNodes.filter(
      (d) => !related(n.path, d.path) && matches(w, d.path[d.path.length - 1]!),
    );
    if (hits.length === 0) continue;
    collisions++;
    console.log(`  ${n.label}: "${w}" -> ${hits.map((d) => d.label).join(", ")}`);
  }
}
console.log(`collisions: ${collisions}`);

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
  if (labels.length < GENERIC_MIN_COMMANDS) continue;
  if (new Set(labels.map((c) => c.split(" ")[0])).size < 2) continue; // vocabulary of a single command family
  generic++;
  console.log(`  "${w}" x${labels.length}: ${labels.join(", ")}`);
}
console.log(`generic words: ${generic}`);
