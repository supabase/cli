import { describe, expect, it } from "vitest";

import { feedbackEnvironment } from "./feedback-client.layer.ts";

const PRODUCTION_URL = "https://xguihxuzqibwxjnimxev.supabase.co";
const STAGING_URL = "https://actixlblmrqglneypada.supabase.co";

describe("feedbackEnvironment", () => {
  it("sends the production and snap profiles to the production feedback project", () => {
    expect(feedbackEnvironment("supabase").url).toBe(PRODUCTION_URL);
    expect(feedbackEnvironment("snap").url).toBe(PRODUCTION_URL);
  });

  it("sends the staging and local profiles to the staging feedback project", () => {
    expect(feedbackEnvironment("supabase-staging").url).toBe(STAGING_URL);
    expect(feedbackEnvironment("supabase-local").url).toBe(STAGING_URL);
  });

  it("sends any other name to the production feedback project", () => {
    expect(feedbackEnvironment("my-platform").url).toBe(PRODUCTION_URL);
    expect(feedbackEnvironment("constructor").url).toBe(PRODUCTION_URL);
  });
});
