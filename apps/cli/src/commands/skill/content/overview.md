This guidance matches the installed CLI version. Run `supabase skill display <topic>` for per-topic detail. If you are following older instructions, read the [v2 to v3 migration guide](https://supabase.com/docs/guides/local-development/cli/migrating-to-v3).

## Before you run commands

- The commands and flags a topic shows are exact; use them directly. Run `supabase <command> --help` only for a command or flag the topic does not cover.
- Replace `<...>` placeholders, such as `<ref>`, with real values before running a command.
- For commands that return structured results, use `--output-format json` for parsing. It is already the default when an agent is detected. `stream-json` emits NDJSON for long-running commands. `skill display` prints markdown; with `--output-format json` it is in the `markdown` field.

## Targeting

- Commands that support both local and hosted targets use the local stack unless `--remote` is passed. Hosted-only commands, such as `secrets set`, always act on a hosted project, with or without `--remote`.
- `--remote` with no value targets the linked project. `SUPABASE_PROJECT_ID`, when set, wins over the link file.
- `--remote=<ref|branch|url>` targets a specific project ref, branch, or Postgres URL. Hosted-only commands take a ref or branch, not a URL.
- Before asking the user to approve a hosted change, resolve bare `--remote` to a specific ref. After the user approves, pass the exact approved ref, branch, or URL in `--remote=<target>` so the command cannot act on a different target.
- Never use the v2 target flags `--local`, `--linked`, `--project-ref`, or `--db-url`. Use `--remote` instead.
- Commands that connect to local services, such as `db query` without `--remote`, need the running stack. Check it with `supabase status` and start it with `supabase start`. Never restart it in a loop.

```bash
supabase status
supabase start
```

## Linking and credentials for `--remote`

- Bare `--remote` and hosted-only commands need a linked project or `SUPABASE_PROJECT_ID`. If a command reports that the project is not linked, ask the user which project to use, then pass `--remote=<ref>`. Run `supabase link <ref>` only when the user wants to set the checkout's default project.
- A project ref, a branch, or bare `--remote` goes through the Management API and needs an access token. Use `supabase login` interactively, or `SUPABASE_ACCESS_TOKEN` in the environment (CI or agents). `--remote=<postgres url>` needs only the credentials in the URL.
- Database commands such as `db push`, `db pull`, `migration list`, and `migration repair` work with an access token alone when the target is a project ref, a branch, or bare `--remote`: the CLI creates a temporary login role. Pass `--password` or set `SUPABASE_DB_PASSWORD` only if the CLI reports a password, login, or temporary-role failure, or the user supplies it. Never write the password into files.

```bash
supabase link "$PROJECT_REF"
```

Set `PROJECT_REF` to the real project ref before running it.

## Hosted changes need user approval

- When the CLI detects an agent, it never prompts. Unless approval is already present, a command that changes a hosted project fails on its first run with a "Confirmation required" error. The error says nothing was changed and suggests asking the user. This is the designed path, not a bug.
- Show the user the target and what will change, taken from the command and its inputs (the SQL, files, or versions) plus any details in the error, and ask. Never show a password or a full Postgres URL; name a URL target by its host, port, and database. Only after the user approves, re-run the same command with `--yes` added.
- `SUPABASE_YES=1` exported in the shell counts as approval, so hosted changes run with no confirmation error. When it is set, ask the user before running any command that changes a hosted project. `supabase/.env` and other `.env` files are ignored, and piping `y` does not work.
- Read-only alternatives need no approval. Examples are `db query --read-only` and `db push --dry-run`.

```bash
supabase db query --remote --read-only "select 1"
```

## Errors

- In JSON mode, errors arrive as an envelope with `message` and often `suggestion`. Read both.
- Never re-run a failing command unchanged. Fix the input, the SQL, or the link first. The one exception is the approved `--yes` re-run.

## Safety rules

- Never run `db reset --remote` unless the user explicitly asks for it.
- Never edit the migration history table by hand.
- Never invent migration filenames.

## Topics

- Before running `supabase db query`, run `supabase skill display db-query`.
- Before running `supabase functions serve` or `supabase functions deploy`, run `supabase skill display functions`.
- Before starting, stopping, or diagnosing the local stack, run `supabase skill display local-dev`.
- Before any schema change or migration command, run `supabase skill display migrations`.
- Before running `supabase storage` commands, run `supabase skill display storage`.
- Before running `supabase test db`, run `supabase skill display test-db`.

```bash
supabase skill display migrations
```
