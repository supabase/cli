import { describe, expect, it } from "vitest";

import { feedbackEnvironment } from "./feedback-client.layer.ts";

describe("feedbackEnvironment", () => {
  const production = feedbackEnvironment("supabase");

  it("sends staging and local profiles to the staging feedback project", () => {
    expect(feedbackEnvironment("supabase-staging")).not.toEqual(production);
    expect(feedbackEnvironment("supabase-local")).toEqual(feedbackEnvironment("supabase-staging"));
  });

  it("sends snap and profile files to the production feedback project", () => {
    expect(feedbackEnvironment("snap")).toEqual(production);
    expect(feedbackEnvironment("my-platform")).toEqual(production);
    expect(feedbackEnvironment("constructor")).toEqual(production);
  });
});
