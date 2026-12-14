/**
 * The library a preload entry loads. The server keeps an ALTER SYSTEM entry as written, so it can
 * read `"$libdir/pg_net.so"` or `'pg_net'`.
 */
export const preloadLibraryName = (entry: string): string =>
  entry
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2")
    .trim()
    .replace(/^\$libdir\//, "")
    .replace(/\.so$/, "");

/** The entries of a preload setting, each spelled as the server reports it. */
export const preloadEntries = (value: string): ReadonlyArray<string> =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

/**
 * Rewrites probed preload settings: drops excluded libraries from both lists and, in session mode,
 * moves a shipped plpgsql_check to session preload. A session library the build lacks would break
 * every connection, so only a library already in the shared list moves. Kept entries keep their
 * spelling, and an untouched shared list passes through verbatim. Also returns what the exclusion
 * removed, for the installed-extension guard.
 */
export const planPreload = (
  probed: { readonly shared: string; readonly session: string },
  options: { readonly excluded: ReadonlyArray<string>; readonly plpgsqlCheckSession: boolean },
  extraShared: ReadonlyArray<string>,
) => {
  const isExcluded = (entry: string) => options.excluded.includes(preloadLibraryName(entry));
  const shared = preloadEntries(probed.shared);
  const kept = shared.filter((entry) => !isExcluded(entry));
  const moved = options.plpgsqlCheckSession
    ? kept.filter((entry) => preloadLibraryName(entry) === "plpgsql_check")
    : [];
  const session = preloadEntries(probed.session);
  const sessionKept = session.filter((entry) => !isExcluded(entry));
  const sessionNames = sessionKept.map(preloadLibraryName);
  const sessionAdded = moved.filter((entry) => !sessionNames.includes(preloadLibraryName(entry)));
  const sharedValue =
    kept.length === shared.length && moved.length === 0
      ? [probed.shared.trim(), ...extraShared].filter((entry) => entry !== "").join(",")
      : [...kept.filter((entry) => !moved.includes(entry)), ...extraShared].join(",");
  return {
    args: [
      "-c",
      `shared_preload_libraries=${sharedValue}`,
      ...(sessionKept.length === session.length && sessionAdded.length === 0
        ? []
        : ["-c", `session_preload_libraries=${[...sessionKept, ...sessionAdded].join(",")}`]),
    ],
    removed: [...new Set([...shared, ...session].filter(isExcluded).map(preloadLibraryName))],
  };
};
