/**
 * Hides a secret so it is safe to display.
 *
 * Currently the result is a fixed placeholder that does not depend on the secret's content or
 * length, so it leaks nothing, not even how long the secret is. Masking an already-masked value
 * is harmless.
 *
 * The secret is a parameter even though it is currently unused, so callers already pass it and
 * the mask can later depend on it (for example, to keep the first characters) without changing
 * any call site.
 */
export function maskSecret(_secret: string): string {
  return "******";
}
