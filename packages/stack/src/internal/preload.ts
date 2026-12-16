/** ALTER SYSTEM keeps an entry as written, such as `"$libdir/pg_net.so"`. */
export const preloadLibraryName = (entry: string): string =>
  entry
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2")
    .trim()
    .replace(/^\$libdir\//, "")
    .replace(/\.(so|dylib)$/, "");

export const preloadEntries = (value: string): ReadonlyArray<string> =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

/**
 * Drops excluded libraries from both lists and, in session mode, moves plpgsql_check to session
 * preload only when the build ships it; a missing session library breaks every connection.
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
