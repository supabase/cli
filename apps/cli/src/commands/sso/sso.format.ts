import { Predicate, Result, Schema } from "effect";

import { renderGlamourTable } from "../../output/glamour-table.ts";
import { detailRows, outcomeLine } from "../../shared/output/gutter.ts";
import { byLook } from "../../shared/output/look.ts";
import { SsoInvalidUuidError } from "./sso.errors.ts";

export const quoteSsoString = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Provider shape rendered by list/show/add/update/remove, structurally
 * compatible with the typed-client provider outputs.
 */
export interface SsoProviderView {
  readonly id: string;
  readonly saml?: {
    readonly dedicated_scope?: boolean | null;
    readonly entity_id?: string;
    readonly metadata_url?: string;
    readonly metadata_xml?: string;
    readonly name_id_format?: string;
    readonly attribute_mapping?: unknown;
  };
  readonly domains?: ReadonlyArray<{
    readonly domain?: string;
    readonly created_at?: string;
    readonly updated_at?: string;
  }>;
  readonly created_at?: string;
  readonly updated_at?: string;
}

/**
 * Validates a positional provider-id argument as a canonical UUID.
 * Failure message double-quotes the raw input via JSON.stringify.
 */
export function validateUuid(input: string): Result.Result<string, SsoInvalidUuidError> {
  if (UUID_PATTERN.test(input)) {
    return Result.succeed(input);
  }
  return Result.fail(
    new SsoInvalidUuidError({
      providerId: input,
      message: `identity provider ID ${JSON.stringify(input)} is not a UUID`,
    }),
  );
}

const pad2 = (n: number): string => String(n).padStart(2, "0");
const decodeTimestamp = Schema.decodeUnknownResult(Schema.DateFromString);

/**
 * RFC3339 → `YYYY-MM-DD HH:MM:SS` (UTC, no timezone label).
 */
export function formatSsoTimestamp(input?: string): string {
  if (input === undefined || input === null) return "";
  const decoded = decodeTimestamp(input);
  if (Result.isFailure(decoded)) return input;
  const date = decoded.success;
  return (
    `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ` +
    `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`
  );
}

export function formatProtocol(saml: SsoProviderView["saml"]): string {
  return saml === undefined ? "unknown" : "SAML 2.0";
}

export function formatDomains(domains: SsoProviderView["domains"]): string {
  if (domains === undefined) return "-";
  const list = domains
    .map((d) => d.domain)
    .filter((d): d is string => typeof d === "string" && d.length > 0);
  return list.length === 0 ? "-" : list.join(", ");
}

export function formatEntityId(saml: SsoProviderView["saml"]): string {
  if (saml === undefined) return "-";
  return saml.entity_id !== undefined && saml.entity_id !== "" ? saml.entity_id : "-";
}

export function formatNameIdFormat(saml: SsoProviderView["saml"]): string {
  if (saml === undefined) return "-";
  return saml.name_id_format !== undefined && saml.name_id_format !== ""
    ? saml.name_id_format
    : "-";
}

export function formatMetadataSource(saml: SsoProviderView["saml"]): string {
  if (saml === undefined) return "FILE";
  return saml.metadata_url !== undefined && saml.metadata_url !== "" ? saml.metadata_url : "FILE";
}

// Matches opening, closing, comment, declaration, and self-closing tags;
// non-greedy so it doesn't span across consecutive `<…>` clusters.
const XMLFMT_TAG_RE = /<([/!]?)([^>]+?)(\/?)>/g;
const XMLFMT_INTERTAG_SPACES_RE = />\s+</g;

/**
 * Pretty-prints an XML document by inserting newlines and indentation between
 * tags, matching `xmlfmt@v1.1.3`'s output byte-for-byte (excluding
 * its unused nested-tags-in-comments branch). Text between adjacent
 * open/close tags (e.g. `<b>text</b>`) stays inline; other tags start a new,
 * indented line.
 */
export function formatSsoMetadataXml(xml: string, prefix = "  ", indent = "  "): string {
  // Collapse whitespace between adjacent tags so we control the layout.
  const src = xml.replace(XMLFMT_INTERTAG_SPACES_RE, "><");

  let depth = 0;
  // Tracks whether the previous tag was closing/self-closing; when false, a
  // closing tag stays inline (e.g. `<b>text</b>`).
  let lastEndElem = true;

  const replaced = src.replace(XMLFMT_TAG_RE, (match) => {
    if (match.startsWith("<?xml")) {
      return "\n" + prefix + indent.repeat(depth) + match;
    }
    if (match.endsWith("/>")) {
      lastEndElem = true;
      return "\n" + prefix + indent.repeat(depth) + match;
    }
    if (match.startsWith("<!")) {
      return "\n" + prefix + indent.repeat(depth) + match;
    }
    if (match.startsWith("</")) {
      depth--;
      if (lastEndElem) {
        return "\n" + prefix + indent.repeat(depth) + match;
      }
      lastEndElem = true;
      return match;
    }
    lastEndElem = false;
    const result = "\n" + prefix + indent.repeat(depth) + match;
    depth++;
    return result;
  });

  return prefix + replaced;
}

// Backticks stripped: Glamour renders `SAML 2.0 \`EntityID\`` as an
// inline-code span (plain text under AsciiStyle), but `renderGlamourTable`
// has no markdown awareness, so we drop them here for byte parity.
const LIST_HEADERS = [
  "TYPE",
  "IDENTITY PROVIDER ID",
  "DOMAINS",
  "SAML 2.0 EntityID",
  "CREATED AT (UTC)",
  "UPDATED AT (UTC)",
] as const;

/**
 * Renders the list table.
 */
export function renderListProviders(items: ReadonlyArray<SsoProviderView>): string {
  const rows = items.map(
    (item) =>
      [
        formatProtocol(item.saml),
        item.id,
        formatDomains(item.domains),
        formatEntityId(item.saml),
        formatSsoTimestamp(item.created_at),
        formatSsoTimestamp(item.updated_at),
      ] as const,
  );
  return renderGlamourTable(LIST_HEADERS, rows, process.stdout, "No SSO providers configured");
}

/**
 * Renders the single-provider view: property/value table plus optional
 * `## Attribute Mapping` and `## SAML 2.0 Metadata XML` sections.
 *
 * The optional sections are plain markdown, not run through Glamour, so their
 * styling differs from the table above.
 */
export function renderSingleProvider(provider: SsoProviderView, ref: string): string {
  const rows: Array<readonly [string, string]> = [
    ["IDENTITY PROVIDER ID", provider.id],
    ["TYPE", formatProtocol(provider.saml)],
    ["DOMAINS", formatDomains(provider.domains)],
  ];
  if (provider.saml !== undefined) {
    rows.push(["SAML 2.0 METADATA", formatMetadataSource(provider.saml)]);
    // Backticks stripped — see LIST_HEADERS comment above.
    rows.push(["SAML 2.0 EntityID", formatEntityId(provider.saml)]);
    rows.push(["NAMEID FORMAT", formatNameIdFormat(provider.saml)]);
    if (provider.saml.dedicated_scope === true) {
      const urls = buildInfoPayload(ref, provider.id);
      rows.push(["DEDICATED SCOPE", "true"]);
      rows.push(["SP ACS URL", urls.acs_url]);
      rows.push(["SP ENTITY ID", urls.entity_id]);
    }
  }
  rows.push(["CREATED AT (UTC)", formatSsoTimestamp(provider.created_at)]);
  // Both rows read provider.created_at, matching the shipped output.
  rows.push(["UPDATED AT (UTC)", formatSsoTimestamp(provider.created_at)]);

  const table = renderGlamourTable(["PROPERTY", "VALUE"], rows);

  const sections: string[] = [table];

  if (
    provider.saml?.attribute_mapping !== undefined &&
    hasAtLeastOneKey(provider.saml.attribute_mapping)
  ) {
    sections.push("## Attribute Mapping\n");
    sections.push("```json\n");
    sections.push(JSON.stringify(provider.saml.attribute_mapping, null, 2) + "\n");
    sections.push("```\n");
  }

  if (provider.saml?.metadata_xml !== undefined && provider.saml.metadata_xml.length > 0) {
    sections.push("## SAML 2.0 Metadata XML\n");
    sections.push("```xml\n");
    sections.push(formatSsoMetadataXml(provider.saml.metadata_xml, "  ", "  ") + "\n");
    sections.push("```\n");
  }

  return sections.join("");
}

function hasAtLeastOneKey(value: unknown): boolean {
  if (!Predicate.hasProperty(value, "keys")) return false;
  const keys = value.keys;
  if (typeof keys !== "object" || keys === null) return false;
  return Object.keys(keys).length > 0;
}

export interface SsoInfoPayload {
  readonly acs_url: string;
  readonly entity_id: string;
  readonly relay_state: string;
}

/** With `providerId`, returns the URLs for a SAML provider created with a dedicated scope. */
export function buildInfoPayload(ref: string, providerId?: string): SsoInfoPayload {
  const base = `https://${ref}.supabase.co/auth/v1/sso/${providerId === undefined ? "" : `${providerId}/`}saml`;
  return {
    acs_url: `${base}/acs`,
    entity_id: `${base}/metadata`,
    relay_state: `https://${ref}.supabase.co`,
  };
}

export function renderInfoMarkdown(ref: string): string {
  const payload = buildInfoPayload(ref);
  return renderGlamourTable(
    ["PROPERTY", "VALUE"],
    [
      // Glamour collapses the label's trailing space when computing column
      // widths; our flat renderer would double it against cell padding, so
      // it's dropped here to match the established output.
      ["Single sign-on URL (ACS URL)", payload.acs_url],
      ["Audience URI (SP Entity ID)", payload.entity_id],
      ["Default Relay State", payload.relay_state],
    ],
  );
}

/** The result of `sso remove`: the removed provider's table, or an outcome in the next look. */
export function removedProviderView(
  provider: SsoProviderView,
  providerId: string,
  ref: string,
): string {
  const domains = (provider.domains ?? []).flatMap((entry) =>
    entry.domain === undefined || entry.domain === "" ? [] : [entry.domain],
  );
  return byLook(
    {
      current: renderSingleProvider(provider, ref),
      next:
        outcomeLine(`Removed SSO provider ${domains[0] ?? providerId}`) +
        (domains.length > 0 ? detailRows([["Domains", domains.join(", ")]]) : ""),
    },
    process.stdout,
  );
}
