import { Option } from "effect";
import dbQueryBody from "./db-query.md" with { type: "text" };
import overviewBody from "./overview.md" with { type: "text" };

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
  },
] as const;

export type SkillTopic = (typeof topics)[number];
export type SkillTopicSlug = SkillTopic["slug"];

export const topicSlugs: ReadonlyArray<SkillTopicSlug> = topics.map((topic) => topic.slug);

/** Finds a topic by slug, ignoring surrounding whitespace and case. */
export const resolveTopic = (input: string): Option.Option<SkillTopic> => {
  const slug = input.trim().toLowerCase();
  return Option.fromNullishOr(topics.find((topic) => topic.slug === slug));
};
