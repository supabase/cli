import dedent from "dedent";
import { Effect, Schema } from "effect";

const tags = ["compute"];

// Compute names end up in hostnames, so they must be valid DNS labels, matching the
// Management API's own validation.
const computeName = Schema.String.check(Schema.isPattern(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/u));

const computeEntry = Schema.Struct({
  runtime: Schema.optionalKey(
    Schema.String.annotate({
      description: dedent`
        Runtime the compute is built on: \`dockerfile\` to build the directory's own
        Dockerfile, or one of the catalog runtimes (\`node\`, \`deno\`, \`functions\`).
        Guessed from marker files when unset.
      `,
      examples: ["node"],
      tags,
    }),
  ),
  size: Schema.optionalKey(
    Schema.String.annotate({
      description: dedent`
        Instance size, denominated by memory. Each size implies its own vCPU count,
        so it is the one dial rather than two.
      `,
      examples: ["2gb"],
      tags,
    }),
  ),
  exposure: Schema.optionalKey(
    // Left as an unconstrained string, matching the Management API: constraining it
    // here would reject values a newer CLI understands.
    Schema.String.annotate({
      description: dedent`
        How the compute is reached: \`public\` gives it an internet-facing URL,
        \`private\` keeps it reachable only from inside the project. Every deploy
        sends a complete spec, so the value recorded here is what keeps a private
        compute private; \`--exposure\` overrides it for one deploy. Defaults to
        \`public\`.
      `,
      examples: ["private"],
      tags,
    }),
  ),
  secrets_scope: Schema.optionalKey(
    Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  ).annotate({
    description: dedent`
        controls whether secrets are available: \`all\` gives access to all defined secrets,
        \`supabase\` exposes only the \`SUPABASE_*\` defaults, \`none\` hides all
        secrets, \`string[]\` gives only the secrets named in the list.
      `,
    examples: ["all", ["STRIPE_KEY", "LLM_APIKEY"]],
    default: "all",
    tags,
  }),
  instances: Schema.optionalKey(
    // Bounded to match the Management API's input schema; an out-of-range value would
    // be dropped rather than sent, deploying a different count than the config asked for.
    Schema.Int.annotate({ expected: "a whole number of instances" })
      .check(Schema.isGreaterThanOrEqualTo(0).annotate({ expected: "zero or more instances" }))
      .annotate({
        description: dedent`
        Number of instances to run. Every deploy sends a complete spec, so a count
        recorded here is what keeps a scaled compute scaled; \`--instances\` overrides
        it for one deploy. Defaults to 1.
      `,
        examples: [3],
        tags,
      }),
  ),
  source: Schema.optionalKey(
    Schema.String.annotate({
      description: dedent`
        Directory holding the compute's code, relative to the project root, when it
        does not live at \`supabase/compute/<name>/\`.
      `,
      examples: ["packages/api"],
      tags,
    }),
  ),
  main: Schema.optionalKey(
    Schema.String.annotate({
      description: dedent`
        File a catalog runtime starts from, as a path relative to \`source\` written
        with forward slashes. Only for a layout the runtime's own search does not find,
        such as an entry that is not \`index.ts\` or one below a widened \`source\`.
      `,
      examples: ["hello/index.ts"],
      tags,
    }),
  ),
  exclude: Schema.optionalKey(
    // Patterns are left unvalidated here so that `push` can refuse a specific one by name
    // instead of failing the whole config load: unlike `instances`, a pattern the CLI cannot
    // read is never silently dropped, so there is nothing for this layer to protect.
    Schema.Array(Schema.String).annotate({
      description: dedent`
        Patterns for paths to leave out of the uploaded build context, read the way
        \`.gitignore\` reads them: a pattern without \`/\` matches that name at any depth,
        one with \`/\` is anchored at the compute's source directory, a trailing \`/\`
        matches directories only, and \`**\` spans directories. Excluding a directory
        excludes everything under it; re-inclusion (\`!\`) is not supported. Only the
        patterns recorded here are excluded, so a compute with no list uploads its source
        directory whole.
      `,
      examples: [["node_modules", ".env"]],
      tags,
    }),
  ),
  legacy_source_tree_bundling: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: dedent`
        For the \`functions\` runtime only: also upload the files the entry's imports reach
        outside \`source\`, found the way \`supabase functions deploy\` finds them, with the
        import map it would pick. Those files must be inside the project directory.
        A compatibility mode for Edge Functions that share code outside their folder.
      `,
      examples: [true],
      tags,
    }),
  ),
  verify_jwt: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: dedent`
        Whether the Edge Function this compute was migrated from required a valid JWT.
        Compute does not verify JWTs yet, so \`compute push\` refuses a public deploy while
        this is \`true\`.
      `,
      examples: [true],
      tags,
    }),
  ),
});

/** `[compute]` — one `[compute.<name>]` table per Compute service, keyed by name. */
export const compute = Schema.Record(computeName, computeEntry)
  .annotate({
    default: {},
    description: "Compute-specific configuration keyed by compute name.",
    tags,
  })
  .pipe(Schema.withDecodingDefault(Effect.succeed({})));
