import { Option } from "effect";
import dbQueryBody from "./db-query.md" with { type: "text" };
import functionsBody from "./functions.md" with { type: "text" };
import localDevBody from "./local-dev.md" with { type: "text" };
import migrationsBody from "./migrations.md" with { type: "text" };
import overviewBody from "./overview.md" with { type: "text" };
import storageBody from "./storage.md" with { type: "text" };
import testDbBody from "./test-db.md" with { type: "text" };

interface TopicDefinition {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  /** Slugs of topics an agent is likely to need next, in display order. */
  readonly related?: ReadonlyArray<string>;
}

export const topics = [
  {
    slug: "overview",
    title: "Supabase CLI: agent overview",
    summary: "Core rules, targeting, consent, and the topic index.",
    body: overviewBody,
  },
  {
    slug: "db-query",
    title: "Running SQL with db query",
    summary: "Run SQL safely against local and hosted databases.",
    body: dbQueryBody,
    related: ["migrations", "local-dev"],
  },
  {
    slug: "functions",
    title: "Edge Functions: new, serve, deploy, download",
    summary: "Create, serve, deploy, and download Edge Functions.",
    body: functionsBody,
  },
  {
    slug: "local-dev",
    title: "Local stack: start, status, stop",
    summary: "Start, check, and stop the local stack.",
    body: localDevBody,
  },
  {
    slug: "migrations",
    title: "Schema changes and migrations",
    summary: "Create, diff, apply, push, and repair migrations.",
    body: migrationsBody,
    related: ["db-query"],
  },
  {
    slug: "storage",
    title: "Managing Storage objects",
    summary: "List, copy, move, and delete Storage objects.",
    body: storageBody,
  },
  {
    slug: "test-db",
    title: "Database tests with test db",
    summary: "Run pgTAP tests and recover from failures.",
    body: testDbBody,
  },
] as const satisfies ReadonlyArray<TopicDefinition>;

export type SkillTopic = (typeof topics)[number];
export type SkillTopicSlug = SkillTopic["slug"];

export const topicSlugs: ReadonlyArray<SkillTopicSlug> = topics.map((topic) => topic.slug);

const topicAliases: ReadonlyMap<string, SkillTopicSlug> = new Map([["migration", "migrations"]]);

/** Finds a topic by slug or alias, ignoring surrounding whitespace and case. */
export const resolveTopic = (input: string): Option.Option<SkillTopic> => {
  const key = input.trim().toLowerCase();
  const slug = topicAliases.get(key) ?? key;
  return Option.fromNullishOr(topics.find((topic) => topic.slug === slug));
};
