# `supabase ui`

## Files Read

| Path                  | Format | When                                    |
| --------------------- | ------ | --------------------------------------- |
| `~/.supabase/ui.json` | JSON   | on every run, to pick the terminal look |

When `SUPABASE_HOME` is set, the command uses `$SUPABASE_HOME/ui.json` instead.

## Files Written

| Path                  | Format | When                                    |
| --------------------- | ------ | --------------------------------------- |
| `~/.supabase/ui.json` | JSON   | when a look is given: `{"look":"next"}` |

## API Routes

`ui` is fully local. No network calls are made.

## Environment Variables

| Variable        | Purpose                                  | Required?                      |
| --------------- | ---------------------------------------- | ------------------------------ |
| `SUPABASE_UI`   | the look for one run, over the saved one | no                             |
| `SUPABASE_HOME` | override the settings-file location      | no (defaults to `~/.supabase`) |

## Exit Codes

| Code | Condition                           |
| ---- | ----------------------------------- |
| `0`  | success                             |
| `1`  | the settings file cannot be written |

## Telemetry Events Fired

| Event                  | When                                       | Notable properties / groups         |
| ---------------------- | ------------------------------------------ | ----------------------------------- |
| `cli_command_executed` | post-run, success or failure (via wrapper) | `exit_code`, `duration_ms`, `flags` |

## Output

`supabase ui next` writes `Saved the next terminal look.` to stdout. With no argument it writes the
look for this run and the saved one, such as `Terminal look: current (saved: current).`

## Notes

- Every command picks its look in this order: `--ui`, `SUPABASE_UI`, `ui.json`, then `current`.
  An unknown `SUPABASE_UI` value is ignored.
- The look only changes text output on a terminal. Piped output and `--output-format json` are the
  same in both looks.
- The command and `--ui` are hidden from help until v4, when `next` becomes the default.
