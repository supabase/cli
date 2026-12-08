Use `supabase test db` to run pgTAP database tests. Read the overview first (`supabase skill display`) for targeting, credentials, and the approval flow that this topic builds on.

## What it does

- `supabase test db` runs `pg_prove` over every `.sql` and `.pg` file under the test paths, recursively, against the local database. The stack must be running, as in the overview.
- It creates the `pgtap` extension for the run and drops it afterwards, unless it was already installed. It does not apply migrations, reset the database, or start the stack.
- Tests run against the local database as it is now. Pending migrations are not applied, and rows that an earlier run committed are still there.
- Without `--remote`, it never asks for approval.

## Test files

- The default path is `supabase/tests` in the project (the folder that contains `supabase/`, or `--workdir`). No config setting changes it.
- Pass files or directories as arguments to run only those: `supabase test db "$TEST_PATH"`. Pass several to run several.
- Relative paths resolve against the current directory, not the project root. Pass absolute paths.
- Check that a path exists before running. On the default Docker backend, a mistyped directory is created empty at the resolved path and reports "no pgTAP tests found". With `SUPABASE_EXPERIMENTAL_STACK=1` it may instead fail with `pg_prove run failed: ...`.
- `supabase test new "$TEST_NAME"` writes `supabase/tests/<name>_test.sql` from a template. The template plans one test and runs none, so it fails with "Bad plan" until you add assertions and set `plan(<n>)` to the real count.
- Wrap each test in `BEGIN; ... ROLLBACK;`, as the template does, so its changes are not kept. Never add `COMMIT` to a test.
- `--jobs <n>` runs up to `n` files at once against the same database, on up to `n` connections plus one for the CLI. Files overlap and can finish in any order, so use it only for independent files: no shared DDL, shared fixture rows, or setup file such as `000-setup-tests-hooks.sql` that other files rely on.

## Reading the output

- stdout is the raw `pg_prove` output in every output mode, with no JSON envelope. Read it, not only the exit code.
- A file prints `<path> .. ok` when it passes. A failed assertion prints `# Failed test <n>: "<description>"`, usually with `have:` and `want:` lines, then `Failed <x>/<y> subtests`.
- `Bad plan. You planned <x> tests but ran <y>` means the count in `plan(<n>)` differs from the assertions that ran; `Dubious, test returned <n>` is the resulting nonzero exit. If stderr also shows `psql:<file>:<line>: ERROR: ...`, the file stopped at that statement. Without such an error, fix `plan(<n>)` or the assertions.
- The end of the output has `Files=`, `Tests=`, and `Result: PASS`, `FAIL`, or `NOTESTS`.
- A run failure exits 1 with a one-line plain-text message on stderr, such as `error running container: exit 1` or `error running pg_prove: exit 1`, even in JSON mode. It does not say whether tests failed or the setup did, so use the TAP on stdout to tell them apart.
- Errors raised before `pg_prove` runs (stack not running, pgTAP could not be enabled, approval needed) are normal JSON error envelopes with `message` and `suggestion`, and print no TAP.
- No TAP therefore means either a JSON error envelope (a pre-run error) or a plain stderr line from a runner that failed before any test, such as `Cannot detect source of`. `pg_prove run failed: ...` can also come after some TAP has printed. Match that text against the setup list below.
- If stderr shows `failed to disable pgTAP: ...`, `pgtap` is still installed on that database even when the result is `PASS`. Tell the user.

## Test failure or setup failure

A failure is a real test failure when `pg_prove` ran your files and reported `Failed test`, or a SQL error from the test's own statements. Fix the test or the schema, then run again. Never reset the database or re-run unchanged. For a schema fix, add a new migration; never edit a migration that is already applied.

A failure is a setup failure when the tests never ran or ran against the wrong state. Run every local command in this topic (`status`, `start`, `db query`, `migration list`, `migration up`, `db reset`) with the same `--stack` and `--workdir` as the failing test run, so they act on the database the tests ran against. Take the next step for what you see:

- **`DbConnectError`, `ECONNREFUSED`, or "The local stack database is unavailable or not running".** The database could not be reached. Run `supabase status`. If the stack is stopped, start it as in the overview, then run the tests once. If it is running but the database is unhealthy, or Docker is not running, report it to the user instead of restarting.
- **"failed to enable pgTAP: ...".** The `pgtap` extension could not be created. Run this on the database where the tests ran: `supabase db query --read-only "select name, installed_version from pg_available_extensions where name = 'pgtap'"`, with `--remote=<approved target>` added for a hosted run. No row means the database does not offer pgTAP. A permission error means the user must install it with a privileged role. Report either to the user.
- **"no pgTAP tests found in <path>" with `Result: NOTESTS`.** The path has no `.sql` or `.pg` files. Check the path, or create a test with `supabase test new "$TEST_NAME"`.
- **"Cannot detect source of '<path>'" with a Perl stack trace and `exit 2`.** A file path does not exist. Fix the path.
- **`pg_prove run failed: ...` (experimental stack backend).** Read the cause after `pg_prove run failed:`. A missing path is one cause: fix the path and run once. For any other cause, report it to the user.
- **`relation ... does not exist`, `function ... does not exist`, or a schema assertion such as `has_table` or `has_column` failing for an object your migrations define.** Pending migrations may not be applied locally. Run `supabase migration list --output-format json`: a row with an empty `remote` is not applied to the local database (the JSON key is `remote`; the text column is "Local DB"). Apply it with `supabase migration up`, then run the tests. If the object is not in any migration, the schema or the test is wrong: fix it.
- **`migration up` fails with "Found local migration files to be inserted before the last migration".** Ask the user whether the older files were ever applied. Never guess `--include-all`.

## When to reset

`supabase test db` does not reset anything. Reset is not the first step after a failure: decide by the cause.

- Use `migration up` when the cause is pending migrations. It applies every pending migration in place without wiping the database; read the pending SQL first, since it can change data.
- A reset helps only when the local database is not what the migrations describe: an earlier run left committed rows behind (for example `duplicate key value violates unique constraint` or `already exists` from a test that passed on a clean database), the schema was changed outside migrations, or a migration file was edited after it was applied. In the last two cases an assertion on an object your migrations define can fail even though `migration list` shows every migration applied.
- A reset does not help when the cause is the test or the schema code: a wrong expectation, a SQL or syntax error in a test, a plan mismatch, missing files, a stopped stack, or a missing extension.
- A reset deletes all local data. Run `supabase db reset` only after the user confirms the data can be discarded, naming the stack or checkout it will wipe. After it, run the tests once. If they still fail, the cause is not local state; fix the test or the schema.

## Hosted databases

- `--remote` is supported: `--remote` for the linked project, or `--remote=<ref|branch|url>`. Prefer running tests locally. Run against a hosted database only when the user asks for it.
- The command is not read-only. It creates `pgtap` on the hosted database, runs your test files there as SQL, and drops `pgtap` afterwards unless it was already installed. Test SQL can write hosted data: read it for writes and transaction boundaries. A `ROLLBACK` undoes only the current transaction, not anything committed earlier in the file.
- Unless approval is already present, the first run fails with "Confirmation required: Run pgTAP tests". The error does not list the files. Resolve bare `--remote` to a specific ref first. Show the user the target (name a URL by its host, port, and database), the test paths, and the SQL in them, including files that a test pulls in with `\i` or `\ir`, and ask. A run with `--yes` can also remove the project's network bans while connecting; tell the user. Files are read again on every run: if a test or an included file changes after approval, ask again. After the user approves, re-run the same command with `--yes` added and `--remote=<target>` set to the exact approved ref, branch, or URL. If it succeeds, do not run it again.
- Credentials and linking work as in the overview, except that `test db` has no `--password` flag. It takes a database password only from `SUPABASE_DB_PASSWORD` (for the linked project) or from an approved `--remote=<postgres url>`.

## Examples

```bash
supabase status
supabase start
supabase test new "$TEST_NAME"
supabase test db
supabase test db "$TEST_PATH"
supabase migration list --output-format json
supabase migration up
supabase test db --remote="$PROJECT_REF"
```

Set `TEST_NAME`, `TEST_PATH`, and `PROJECT_REF` to real values. Run the last example only as described in "Hosted databases".
