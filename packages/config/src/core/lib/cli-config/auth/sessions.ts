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
        'Maximum length of a user session, as a number with a unit (h, m or s; there is no day unit), for example "168h" or "1h30m". Use "0s" for no limit; negative values are rejected on push. Sent to the Management API as `sessions_timebox`, in hours.',
      tags,
      links,
    }),
  ),
  inactivity_timeout: Schema.optionalKey(
    Schema.String.annotate({
      description:
        'How long a session can stay inactive before it expires, as a number with a unit (h, m or s; there is no day unit), for example "8h" or "1h30m". Use "0s" for no limit; negative values are rejected on push. Sent to the Management API as `sessions_inactivity_timeout`, in hours.',
      tags,
      links,
    }),
  ),
})
  .annotate({ default: defaultSessions })
  .pipe(Schema.withDecodingDefaultKey(Effect.succeed({ ...defaultSessions })));
