/**
 * Appends a path to a base URL for printing, such as a route on a profile's `dashboard_url`.
 *
 * - The path goes on the base URL's path, so a base path, query, or fragment is kept, and a
 *   trailing or leading slash does not double up.
 * - Any username and password in the base URL are dropped, so they never reach command output.
 * - `searchParams` are set on the query, replacing any value of the same name in the base URL.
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
  for (const [key, value] of Object.entries(searchParams ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}
