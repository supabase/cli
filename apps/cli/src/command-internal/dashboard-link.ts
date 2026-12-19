/**
 * Joins a dashboard route onto a profile's `dashboard_url`. The route goes on the path, so a
 * base path, query, or fragment in the profile URL is kept, and a trailing slash does not
 * double up. Any username and password in the profile URL are dropped so they never reach
 * command output.
 */
export function dashboardLink(dashboardUrl: string, route: string): string {
  const routePath = route.replace(/^\/+/, "");
  let url: URL;
  try {
    url = new URL(dashboardUrl);
  } catch {
    return `${dashboardUrl.replace(/\/+$/, "")}/${routePath}`;
  }
  url.username = "";
  url.password = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${routePath}`;
  return url.toString();
}
