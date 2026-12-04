# `supabase traces`

Target: hosted, no consent — see [Command target](../../../../docs/command-target.md)

Experimental: gated by the project-level `[experimental.traces] enabled = true` setting or
`SUPABASE_EXPERIMENTAL_TRACES_ENABLED=1`, the same mechanism as `compute`/`stack`. The command is
absent from the command tree, `--help`, and shell completion until the project opts in; this is
closed alpha, and the rendered output may change.

## Files Read

| Path                                           | Format                    | When                                                                                          |
| ---------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------- |
| keyring `"Supabase CLI"` / `<profile>`         | OS keychain               | when `SUPABASE_ACCESS_TOKEN` unset and keyring available; account = `CommandSettings.profile` |
| `~/.supabase/access-token`                     | plain text (token string) | last-resort fallback after env + keyring miss                                                 |
| `<workdir>/supabase/.temp/linked-project.json` | JSON                      | to resolve the linked project when `--remote`/`--project-ref` is absent                       |

## Files Written

Both of these are best-effort finalizers (`Effect.ensuring`), installed only once the handler
reaches the point described below — the `--output`/missing-or-invalid-`--trace-id` failures (see
Exit Codes) return before either finalizer is installed, so neither file is touched for those. Once
installed, a finalizer still runs on any later failure (e.g. a network or not-found error); the
conditions below are what can additionally suppress the write even when the finalizer does run.

| Path                                           | Format | When                                                                                                                                                                         |
| ---------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<workdir>/supabase/.temp/linked-project.json` | JSON   | installed only after `resolveProjectTarget` resolves a project ref; skipped if the cache file already exists, or (non-stack mode) if it already names a different linked ref |
| `~/.supabase/telemetry.json`                   | JSON   | installed around the whole command, once flag validation passes; skipped when telemetry consent isn't granted and no `telemetry.json` content already exists                 |

## API Routes

| Method | Path                                            | Auth         | Request body | Response (used fields)                                                                                                                                  |
| ------ | ----------------------------------------------- | ------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/v2/projects/{ref}/analytics/traces/{traceId}` | Bearer token | none         | `{data: [{type: "span", id, attributes: {parent_span_id, service_name, span_name, span_kind, status_code, start_time, duration_ns}}], meta: {partial}}` |

A 200 with an empty `data` array means no spans matched the trace id (not a 404). A 404 from this
route means the project ref itself wasn't found.

## Environment Variables

| Variable                               | Purpose                                                                                                       | Required?                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `SUPABASE_ACCESS_TOKEN`                | auth token (bypasses credential file/keyring lookup)                                                          | no (falls back to keyring → `~/.supabase/access-token`) |
| `SUPABASE_EXPERIMENTAL_TRACES_ENABLED` | enables the command; an explicit value always wins over `[experimental.traces] enabled` in the project config | no                                                      |
| `SUPABASE_API_MAX_RETRIES`             | Management API client retries after the first attempt                                                         | no                                                      |

## Exit Codes

| Code | Condition                                                                          |
| ---- | ---------------------------------------------------------------------------------- |
| `0`  | trace found and printed, including when it contains error spans                    |
| `1`  | `TracesMissingTraceIdError` — `--trace-id` not supplied                            |
| `1`  | `TracesInvalidTraceIdError` — `--trace-id` isn't 32 lowercase hex characters       |
| `1`  | `TracesNotFoundError` — the response had no spans for that trace id                |
| `1`  | `TracesUnexpectedStatusError` — non-2xx response (e.g. 404 project not found, 5xx) |
| `1`  | `TracesNetworkError` — transport-level failure or response-decode failure          |
| `1`  | `TracesOutputFlagUnsupportedError` — `-o`/`--output` is not supported              |
| `1`  | `AccessTokenRequiredError` — no token in env/keyring/file                          |

## Telemetry Events Fired

| Event                  | When                                       | Notable properties / groups         |
| ---------------------- | ------------------------------------------ | ----------------------------------- |
| `cli_command_executed` | post-run, success or failure (via wrapper) | `exit_code`, `duration_ms`, `flags` |

## Output

### `--output-format text` (default)

A summary line (shortened trace id, total duration, span count, error span count, UTC start time,
and — when the endpoint's `meta.partial` is true, which it currently always is — a trailing
`(partial — untagged/sampled spans omitted)` note, since the totals describe only the returned
spans), a blank line, an indented span tree with `SPAN`, `START`, `DURATION`, `ID` columns (offsets
from the earliest span; span ids shortened to 8 characters), and — only when the trace has error
spans — a closing line naming the error span with the earliest start time (not necessarily the
first one printed in the tree above it). Each span's label is
`<span_name> (<service_name>)`.
Layout (Unicode glyphs vs. plain indentation, and width-bounded truncation) and color are
independent, driven by separate signals: layout follows stdout's TTY status, color follows
[the established NO_COLOR/CLICOLOR convention](../../../command-internal/colors.ts). A span tree
on an interactive stdout uses Unicode box-drawing glyphs (`├─`, `└─`) and bounds the `SPAN` column
to the terminal width, truncating a long label with an ellipsis; non-interactive output (piped or
redirected) uses plain two-space indentation and never truncates, regardless of color — forcing
color (`CLICOLOR_FORCE`) on piped output doesn't make it interactive, and suppressing color
(`NO_COLOR`, `CI`) on a real terminal doesn't turn off width bounding. The slowest non-root span is
marked `[slowest]` (`⏱` when interactive) and every error span is marked `[error]` (`✗` when
interactive); the marker is reserved space ahead of truncation, so it's never cut off regardless of
label length or indentation depth. Color (red for error rows, yellow for the slowest row) applies
only when both color is supported and the given stream itself reports color capability. A terminal
too narrow to give the `SPAN` column a usable minimum (12 columns, after the other columns) falls
back to unbounded, untruncated sizing while keeping Unicode glyphs if otherwise interactive. Span
and service names are stripped of control characters and ANSI escape sequences before printing
(customer-controlled data).

A span whose `start_time` doesn't parse is still shown (never dropped), with `unknown` in its
`START` column instead of an offset, and its timestamp is excluded from the trace-wide origin/
duration so it can't drag the summary line or every other span's offset off to an unrelated
instant. If no span in the trace has a parseable `start_time`, the summary line reads
`started unknown` instead of a fabricated date.

### `--output-format json` / `--output-format stream-json`

A single structured payload via `Output.success`:

```json
{
  "trace_id": "…",
  "spans": [
    {
      "type": "span",
      "id": "…",
      "attributes": {
        "parent_span_id": null,
        "service_name": "…",
        "span_name": "…",
        "span_kind": "server",
        "status_code": "ok",
        "start_time": "…",
        "duration_ns": 350000000
      }
    }
  ],
  "partial": true,
  "duration_ms": 350,
  "span_count": 3,
  "error_span_ids": ["…"],
  "slowest_span_id": "…"
}
```

`partial` mirrors the endpoint's own `meta.partial` flag, which the backend currently always sets
to `true` (untagged or sampled-out spans are never included).

### `-o`/`--output`

Not supported; fails with `TracesOutputFlagUnsupportedError` pointing at `--output-format
json|stream-json`.

## Notes

- `--trace-id` is required; trace search does not exist yet. Omitting it fails with a message
  saying so rather than a generic missing-flag parse error. A supplied value that isn't 32
  lowercase hex characters is rejected before resolving the project or requesting the trace.
- A span whose parent is missing, self-referential, or part of a cycle in the response is rendered
  as an additional root instead of being dropped. For a cycle, exactly one of its members becomes
  that extra root (an arbitrary choice); a valid, non-cyclic descendant of any cycle member keeps
  its real parent rather than being promoted to its own root.
- `end_time` isn't returned by the endpoint; it's derived as `start_time + duration_ns`.
- Calls the generated `packages/api` operation `v2-get-trace` (`api.v2.getTrace`) via
  `CommandPlatformApi`, the same way other Management-API-backed commands do.
