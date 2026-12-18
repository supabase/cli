import { Option } from "effect";
import { topicBodies } from "./topic-bodies.generated.ts";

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
    body: topicBodies["overview"],
  },
  {
    slug: "db-query",
    title: "Running SQL with db query",
    summary: "Run SQL safely against local and hosted databases.",
    body: topicBodies["db-query"],
    related: ["migrations", "local-dev"],
  },
  {
    slug: "functions",
    title: "Edge Functions: new, serve, deploy, download",
    summary: "Create, serve, deploy, and download Edge Functions.",
    body: topicBodies["functions"],
  },
  {
    slug: "local-dev",
    title: "Local stack: start, status, stop",
    summary: "Start, check, and stop the local stack.",
    body: topicBodies["local-dev"],
  },
  {
    slug: "migrations",
    title: "Schema changes and migrations",
    summary: "Create, diff, apply, push, and repair migrations.",
    body: topicBodies["migrations"],
    related: ["db-query"],
  },
  {
    slug: "storage",
    title: "Managing Storage objects",
    summary: "List, copy, move, and delete Storage objects.",
    body: topicBodies["storage"],
  },
  {
    slug: "test-db",
    title: "Database tests with test db",
    summary: "Run pgTAP tests and recover from failures.",
    body: topicBodies["test-db"],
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
