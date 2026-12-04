import { describe, expect, it } from "@effect/vitest";

import { topics } from "../content/topics.ts";
import { releaseNotesUrl, renderTopic } from "./display.render.ts";

const topicBySlug = (slug: string) => {
  const topic = topics.find((candidate) => candidate.slug === slug);
  if (topic === undefined) throw new Error(`No topic registered with slug "${slug}"`);
  return topic;
};

const overview = topicBySlug("overview");
const dbQuery = topicBySlug("db-query");
const migrations = topicBySlug("migrations");

describe("releaseNotesUrl", () => {
  it.each([
    ["3.4.5", "https://github.com/supabase/cli/releases/tag/v3.4.5"],
    ["3.5.0-beta.2", "https://github.com/supabase/cli/releases/tag/v3.5.0-beta.2"],
    ["4.0.0-next.1", "https://github.com/supabase/cli/releases/tag/v4.0.0-next.1"],
    ["0.0.0-dev", "https://github.com/supabase/cli/releases"],
    ["0.0.0-test", "https://github.com/supabase/cli/releases"],
    ["not a version", "https://github.com/supabase/cli/releases"],
  ])("maps %s to its release page", (version, url) => {
    expect(releaseNotesUrl(version)).toBe(url);
  });
});

describe("renderTopic", () => {
  it("puts the title, the given version, and the body in the header", () => {
    const text = renderTopic(overview, "3.4.5");
    expect(text.startsWith(`# ${overview.title}\n\n> Guidance for Supabase CLI 3.4.5.`)).toBe(true);
    expect(text).toContain(overview.body.trim());
  });

  it("ends with the exact link set and a single trailing newline", () => {
    const text = renderTopic(overview, "3.4.5");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text.slice(text.lastIndexOf("## Links"))).toBe(
      "## Links\n\n" +
        "- Release notes for this version: https://github.com/supabase/cli/releases/tag/v3.4.5\n" +
        "- CLI reference: https://supabase.com/docs/reference/cli/introduction\n",
    );
  });

  it("labels the fallback link as the releases index for dev versions", () => {
    const text = renderTopic(overview, "0.0.0-dev");
    expect(text).toContain("- CLI releases: https://github.com/supabase/cli/releases\n");
    expect(text).not.toContain("Release notes for this version");
  });

  it("lists related topics with their summaries, in the order given", () => {
    const text = renderTopic({ ...dbQuery, related: ["migrations", "overview"] }, "3.4.5");
    expect(text).toContain(
      "## Related topics\n\n" +
        `- \`supabase skill display migrations\`: ${migrations.summary}\n` +
        `- \`supabase skill display overview\`: ${overview.summary}\n\n` +
        "Run `supabase skill display` for the overview and the full topic list.\n",
    );
    expect(text).not.toContain("## More topics");
  });

  it("leaves out the related list when the topic has none, keeping the overview pointer", () => {
    const text = renderTopic({ ...dbQuery, related: [] }, "3.4.5");
    expect(text).not.toContain("## Related topics");
    expect(text).toContain(
      "Run `supabase skill display` for the overview and the full topic list.",
    );
  });

  it("renders nothing between the body and the links for the overview", () => {
    const text = renderTopic(overview, "3.4.5");
    expect(text).not.toContain("## Related topics");
    expect(text).not.toContain("for the overview and the full topic list");
  });
});
