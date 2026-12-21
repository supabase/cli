import { Effect, Schema } from "effect";

const tags = ["auth"];

const links = [
  {
    name: "User sessions",
    link: "https://supabase.com/docs/guides/auth/sessions",
  },
];

const defaultSessions = {};

export const sessions = Schema.Struct({
  timebox: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'Maximum length of a user session, as a duration string, for example "24h" or "30m". Sent to the Management API as `sessions_timebox`, in hours. The Management API accepts at most "8760h" (1 year).',
      tags,
      links,
    }),
  ),
  inactivity_timeout: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'How long a session can stay inactive before it expires, as a duration string, for example "8h" or "30m". Sent to the Management API as `sessions_inactivity_timeout`, in hours. The Management API accepts at most "8760h" (1 year).',
      tags,
      links,
    }),
  ),
})
  .annotate({ default: defaultSessions })
  .pipe(Schema.withDecodingDefaultKey(Effect.succeed({ ...defaultSessions })));
