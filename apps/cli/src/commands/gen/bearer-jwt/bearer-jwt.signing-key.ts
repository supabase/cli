import { Effect, Option, Predicate } from "effect";
import {
  assertNoMalformedDuplicateJwkField,
  readSigningKeysFile,
  resolveSigningKeysConfigPaths,
  readOptionalBoolean,
  readOptionalString,
  readOptionalStringArray,
  resolveJwkFieldValue,
} from "../gen.signing-keys-config.ts";
import {
  assertDecodableJwkAlgorithm,
  DEFAULT_SIGNING_KEY,
  type Jwk,
} from "../../../command-internal/local-jwt.ts";
import { jsonKindName } from "../../../command-internal/html-safe-json.ts";
import { textOutputLayer } from "../../../shared/output/output.layer.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { Stdin } from "../../../shared/runtime/stdin.service.ts";
import { Tty } from "../../../shared/runtime/tty.service.ts";
import {
  bearerJwtErrorMessage,
  GenBearerJwtConfigParseError,
  GenBearerJwtDecodeError,
  GenBearerJwtKeyNotFoundError,
  GenBearerJwtKeyParseError,
  GenBearerJwtKeyPickerAbortedError,
  GenBearerJwtReadError,
} from "./bearer-jwt.errors.ts";

/** Console read-line timeouts. */
const CONSOLE_TTY_TIMEOUT_MILLIS = 10 * 60 * 1000;
const CONSOLE_NON_TTY_TIMEOUT_MILLIS = 100;

/**
 * Writes `label` to stderr with no trailing newline, reads one line bounded
 * by a TTY-aware timeout, and echoes the input back to stderr only on a
 * non-TTY (a real TTY's own line-editing already echoes it).
 */
const consolePromptText = Effect.fnUntraced(function* (label: string) {
  const output = yield* Output;
  const tty = yield* Tty;
  const stdin = yield* Stdin;
  yield* output.raw(label, "stderr");
  const line = yield* stdin.readLine(
    tty.stdinIsTty ? CONSOLE_TTY_TIMEOUT_MILLIS : CONSOLE_NON_TTY_TIMEOUT_MILLIS,
  );
  const input = Option.getOrElse(line, () => "").trim();
  if (!tty.stdinIsTty) {
    yield* output.raw(`${input}\n`, "stderr");
  }
  return input;
});

/**
 * Narrows an untrusted JSON record (a `signing_keys_path` entry or a pasted stdin JWK) into
 * `Jwk`, defaulting missing fields to their zero values. Throws a bare `Error` with the
 * established type-mismatch text on the first wrongly-typed field; call sites add their own
 * prefix. Fields are checked in a fixed order, so with several malformed fields the reported one
 * is deterministic rather than document-ordered.
 */
function normalizeStoredJwk(record: Record<string, unknown>): Jwk {
  const keyOps = readOptionalStringArray(record, "key_ops");
  return {
    kty: readOptionalString(record, "kty") ?? "",
    kid: readOptionalString(record, "kid"),
    use: readOptionalString(record, "use"),
    key_ops: keyOps !== undefined ? [...keyOps] : undefined,
    alg: readOptionalString(record, "alg"),
    ext: readOptionalBoolean(record, "ext"),
    n: readOptionalString(record, "n"),
    e: readOptionalString(record, "e"),
    d: readOptionalString(record, "d"),
    p: readOptionalString(record, "p"),
    q: readOptionalString(record, "q"),
    dp: readOptionalString(record, "dp"),
    dq: readOptionalString(record, "dq"),
    qi: readOptionalString(record, "qi"),
    crv: readOptionalString(record, "crv"),
    x: readOptionalString(record, "x"),
    y: readOptionalString(record, "y"),
  };
}

// Native parser errors are CLI output; schema decoding discards their messages.
function parseJwkInput(input: string): unknown {
  return JSON.parse(input);
}

/**
 * Branch A (reached when `[auth].signing_keys_path` is NOT configured):
 * prompt for a raw JWK, falling back to the built-in default ES256 dev key
 * on a blank answer.
 */
const resolveSigningKeyFromStdinJwk = Effect.fnUntraced(function* () {
  const input = yield* consolePromptText(
    "Enter your signing key in JWK format (or leave blank to use local default): ",
  );
  if (input.length === 0) {
    return DEFAULT_SIGNING_KEY;
  }
  const parsed = yield* Effect.try({
    try: () => parseJwkInput(input),
    catch: (cause) =>
      new GenBearerJwtKeyParseError({
        message: `failed to parse JWK: ${bearerJwtErrorMessage(cause)}`,
      }),
  });
  // A JSON `null` answer decodes to a zero-value JWK (same as `{}`), which
  // fails downstream at sign time with "unsupported key type: " — distinct
  // from a truly blank answer (handled above), which falls back to the
  // default key instead.
  if (parsed === null) {
    return normalizeStoredJwk({});
  }
  if (!Predicate.isObject(parsed)) {
    return yield* new GenBearerJwtKeyParseError({
      message: `failed to parse JWK: expected a JSON object, got ${jsonKindName(parsed)}`,
    });
  }
  // Case-insensitive lookup: the `alg` allowlist check runs regardless of
  // the key's casing; see `resolveJwkFieldValue` in `gen.signing-keys-config.ts`.
  const alg = resolveJwkFieldValue(parsed, "alg");
  yield* Effect.try({
    try: () => assertDecodableJwkAlgorithm(typeof alg === "string" ? alg : undefined),
    catch: (cause) =>
      new GenBearerJwtKeyParseError({
        message: `failed to parse JWK: ${bearerJwtErrorMessage(cause)}`,
      }),
  });
  // `assertNoMalformedDuplicateJwkField` checks the raw `input` text, not
  // `parsed`: `JSON.parse` already collapsed any duplicate top-level key to
  // its last occurrence, silently discarding evidence (e.g. `{"kid":1,"kid":"k"}`
  // parses to `parsed.kid === "k"` with no trace `1` was ever there) that
  // must still be rejected.
  return yield* Effect.try({
    try: () => {
      assertNoMalformedDuplicateJwkField(input);
      return normalizeStoredJwk(parsed);
    },
    catch: (cause) =>
      new GenBearerJwtKeyParseError({
        message: `failed to parse JWK: ${bearerJwtErrorMessage(cause)}`,
      }),
  });
});

/**
 * Picks a signing key when `[auth].signing_keys_path` is configured: a non-TTY prompts for a kid
 * by exact match (blank answer selects the first key); a TTY shows an interactive picker.
 *
 * The picker and its "Selected key ID" line go to stderr because stdout is the signed-token
 * payload even in text mode. The picker tries the ambient `Output` first and falls back to a
 * fresh {@link textOutputLayer} only on `NonInteractiveError`, so it still renders on a real TTY
 * under a json/stream-json layer.
 */
const resolveSigningKeyFromConfigured = Effect.fnUntraced(function* (
  availableKeys: ReadonlyArray<Jwk>,
) {
  const tty = yield* Tty;

  if (!tty.stdinIsTty) {
    const kid = yield* consolePromptText(
      "Enter the kid of your signing key (or leave blank to use the first one): ",
    );
    // The exact kid match runs before the blank-input fallback, so a key
    // whose own `kid` is `""` still matches ahead of "return the first key".
    const found = availableKeys.find((key) => (key.kid ?? "") === kid);
    if (found !== undefined) {
      return found;
    }
    const firstKey = availableKeys[0];
    if (kid.length === 0 && firstKey !== undefined) {
      return firstKey;
    }
    return yield* new GenBearerJwtKeyNotFoundError({ message: `signing key not found: ${kid}` });
  }

  if (availableKeys.length === 0) {
    // A zero-item list must quit immediately: `@clack/prompts`' own
    // `select()` has no "quit on empty options" behavior, and calling it
    // with zero options would crash with a raw `TypeError` instead.
    return yield* new GenBearerJwtKeyPickerAbortedError({ message: "user aborted" });
  }

  const output = yield* Output;
  const options = availableKeys.map((key, index) => ({
    value: String(index),
    label: key.kid ?? "",
    hint: `${key.alg ?? ""} (${(key.key_ops ?? []).join(",")})`,
  }));
  // See the doc comment above for why this falls back to `textOutputLayer`.
  const pickSigningKey = (pickerOutput: typeof Output.Service) =>
    Effect.gen(function* () {
      const chosen = yield* pickerOutput.promptSelect("Select a signing key:", options, {
        stream: "stderr",
      });
      const chosenKey = availableKeys[Number(chosen)];
      if (chosenKey === undefined) {
        return yield* Effect.die(`selected signing key index out of range: ${chosen}`);
      }
      // `output.raw`, not `output.info` (clack's `log.info` defaults to stdout).
      yield* pickerOutput.raw(`Selected key ID: ${chosenKey.kid ?? ""}\n`, "stderr");
      return chosenKey;
    });
  return yield* pickSigningKey(output).pipe(
    Effect.catchTag("NonInteractiveError", () =>
      Effect.provide(
        Effect.gen(function* () {
          const realOutput = yield* Output;
          return yield* pickSigningKey(realOutput);
        }),
        textOutputLayer,
      ),
    ),
  );
});

/**
 * Resolves `[auth].signing_keys_path`'s config, then dispatches to Branch A
 * (unconfigured) or Branches B/C (configured, non-TTY/TTY).
 *
 * When auth is disabled but a path is configured, the kid-prompt branch
 * still runs, but the available keys stay the built-in default since the
 * file is never read — config validation only reads the file when auth is
 * enabled, independent of whether the path string is set. `gen signing-key`
 * shares this same quirk; see `authEnabled` in `gen.signing-keys-config.ts`.
 */
export const resolveBearerJwtSigningKey = Effect.fnUntraced(function* (workdir: string) {
  const paths = yield* resolveSigningKeysConfigPaths(
    workdir,
    (message) => new GenBearerJwtConfigParseError({ message }),
  );

  if (Option.isNone(paths.signingKeysPath)) {
    return yield* resolveSigningKeyFromStdinJwk();
  }

  let availableKeys: ReadonlyArray<Jwk>;
  if (paths.authEnabled) {
    const storedKeys = yield* readSigningKeysFile(
      paths.signingKeysPath.value.actualPath,
      (message) => new GenBearerJwtDecodeError({ message }),
    ).pipe(
      Effect.catchTag("PlatformError", (cause) =>
        Effect.fail(
          new GenBearerJwtReadError({ message: `failed to read signing keys: ${String(cause)}` }),
        ),
      ),
    );
    // A malformed field throws via `normalizeStoredJwk` (see its own doc
    // comment), wrapped with the same message `readSigningKeysFile`'s
    // `alg`-allowlist check already uses. A duplicate malformed field is
    // already rejected earlier, inside `readSigningKeysFile` itself.
    availableKeys = yield* Effect.try({
      try: () => storedKeys.map(normalizeStoredJwk),
      catch: (cause) =>
        new GenBearerJwtDecodeError({
          message: `failed to decode signing keys: failed to parse response body: ${bearerJwtErrorMessage(cause)}`,
        }),
    });
  } else {
    availableKeys = [DEFAULT_SIGNING_KEY];
  }

  return yield* resolveSigningKeyFromConfigured(availableKeys);
});
