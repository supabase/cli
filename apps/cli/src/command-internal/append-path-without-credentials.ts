/**
 * Appends a path to a base URL for printing, such as a route on a profile's `dashboard_url`.
 *
 * - The path goes on the base URL's path, so a base path, query, or fragment is kept, and a
 *   trailing or leading slash does not double up.
 * - Any username and password in the base URL are dropped, so they never reach command output.
 * - `searchParams` are added to the query, replacing any entry of the same name in the base URL.
 *   Other entries in the base query keep their original text.
 *
 * A base that does not parse as a URL is joined as plain text.
 */
export function appendPathWithoutCredentials(
  baseUrl: string,
  path: string,
  searchParams?: Readonly<Record<string, string>>,
): string {
  const trimmedPath = path.replace(/^\/+/, "");
  if (!URL.canParse(baseUrl)) {
    const joined = `${baseUrl.replace(/\/+$/, "")}/${trimmedPath}`;
    return searchParams === undefined ? joined : `${joined}?${new URLSearchParams(searchParams)}`;
  }
  const url = new URL(baseUrl);
  url.username = "";
  url.password = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${trimmedPath}`;
  if (searchParams !== undefined && Object.keys(searchParams).length > 0) {
    const replaced = new Set(Object.keys(searchParams));
    // Kept as raw text, since re-serializing through URLSearchParams would re-encode them.
    const kept = url.search
      .slice(1)
      .split("&")
      .filter((entry) => entry !== "" && !replaced.has(queryEntryName(entry)));
    url.search = [...kept, new URLSearchParams(searchParams).toString()].join("&");
  }
  return url.toString();
}

/** The decoded name of a raw `name=value` query entry. */
function queryEntryName(entry: string): string {
  const raw = entry.split("=", 1)[0] ?? "";
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}
