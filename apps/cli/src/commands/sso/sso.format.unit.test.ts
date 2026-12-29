import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";

import { withEnvVar } from "../../../tests/helpers/command-mocks.ts";

import {
  buildInfoPayload,
  formatDomains,
  formatEntityId,
  formatMetadataSource,
  formatNameIdFormat,
  formatProtocol,
  formatSsoMetadataXml,
  formatSsoTimestamp,
  renderInfoMarkdown,
  renderListProviders,
  renderSingleProvider,
  validateUuid,
} from "./sso.format.ts";

describe("formatSsoTimestamp", () => {
  it("formats RFC3339 input as `YYYY-MM-DD HH:MM:SS` (UTC, no suffix)", () => {
    expect(formatSsoTimestamp("2023-03-28T13:50:14.464Z")).toBe("2023-03-28 13:50:14");
  });

  it.effect("interprets timezone-free timestamps in local time before rendering UTC", () =>
    withEnvVar(
      "TZ",
      "Asia/Kolkata",
      Effect.sync(() => {
        expect(formatSsoTimestamp("2023-03-28T13:50:14")).toBe("2023-03-28 08:20:14");
        expect(formatSsoTimestamp("2023-03-28 13:50:14")).toBe("2023-03-28 08:20:14");
      }),
    ),
  );

  it("retains native parsing of lowercase zones and explicit offsets", () => {
    expect(formatSsoTimestamp("2023-03-28T13:50:14z")).toBe("2023-03-28 13:50:14");
    expect(formatSsoTimestamp("2023-03-28T13:50:14+05:30")).toBe("2023-03-28 08:20:14");
    expect(formatSsoTimestamp("+010000-01-01T00:00:00Z")).toBe("10000-01-01 00:00:00");
  });

  it("returns an empty string for undefined input", () => {
    expect(formatSsoTimestamp(undefined)).toBe("");
  });

  it("returns the original string when the input is unparseable", () => {
    expect(formatSsoTimestamp("not-a-date")).toBe("not-a-date");
  });
});

describe("formatProtocol", () => {
  it("returns `SAML 2.0` when saml metadata is present", () => {
    expect(formatProtocol({ entity_id: "x" })).toBe("SAML 2.0");
  });

  it("returns `unknown` when saml metadata is absent", () => {
    expect(formatProtocol(undefined)).toBe("unknown");
  });
});

describe("formatDomains", () => {
  it("joins multiple domains with `, `", () => {
    expect(formatDomains([{ domain: "example.com" }, { domain: "other.com" }])).toBe(
      "example.com, other.com",
    );
  });

  it("returns `-` for an empty list", () => {
    expect(formatDomains([])).toBe("-");
  });

  it("returns `-` for undefined domains", () => {
    expect(formatDomains(undefined)).toBe("-");
  });

  it("filters out missing domain fields", () => {
    expect(formatDomains([{ domain: "example.com" }, { domain: undefined }])).toBe("example.com");
  });
});

describe("formatEntityId / formatNameIdFormat / formatMetadataSource fallbacks", () => {
  it("formatEntityId returns `-` when saml or entity_id is missing", () => {
    expect(formatEntityId(undefined)).toBe("-");
    expect(formatEntityId({ entity_id: "" })).toBe("-");
  });

  it("formatNameIdFormat returns `-` when saml or name_id_format is missing", () => {
    expect(formatNameIdFormat(undefined)).toBe("-");
    expect(formatNameIdFormat({ entity_id: "x", name_id_format: "" })).toBe("-");
  });

  it("formatMetadataSource returns `FILE` when metadata_url is absent", () => {
    expect(formatMetadataSource(undefined)).toBe("FILE");
    expect(formatMetadataSource({ entity_id: "x" })).toBe("FILE");
    expect(formatMetadataSource({ entity_id: "x", metadata_url: "https://example.com" })).toBe(
      "https://example.com",
    );
  });
});

describe("validateUuid", () => {
  it("accepts canonical lowercase UUIDs", () => {
    const result = validateUuid("b5ae62f9-ef1d-4f11-a02b-731c8bbb11e8");
    expect(Result.isSuccess(result)).toBe(true);
  });

  it("accepts uppercase UUIDs (case-insensitive)", () => {
    const result = validateUuid("B5AE62F9-EF1D-4F11-A02B-731C8BBB11E8");
    expect(Result.isSuccess(result)).toBe(true);
  });

  it("accepts mixed-case UUIDs", () => {
    const result = validateUuid("B5ae62F9-eF1d-4F11-a02B-731C8bbb11E8");
    expect(Result.isSuccess(result)).toBe(true);
  });

  it("rejects non-UUIDs with the UUID message", () => {
    const result = validateUuid("not-a-uuid");
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.message).toBe(`identity provider ID "not-a-uuid" is not a UUID`);
    }
  });
});

describe("renderListProviders / renderSingleProvider markdown surface", () => {
  it("renders a list with header + data rows", () => {
    const out = renderListProviders([
      {
        id: "0b0d48f6-878b-4190-88d7-2ca33ed800bc",
        saml: { entity_id: "https://example.com" },
        domains: [{ domain: "example.com" }],
        created_at: "2023-03-28T13:50:14.464Z",
        updated_at: "2023-03-28T13:50:14.464Z",
      },
    ]);
    expect(out).toContain("TYPE");
    expect(out).toContain("IDENTITY PROVIDER ID");
    expect(out).toContain("0b0d48f6-878b-4190-88d7-2ca33ed800bc");
    expect(out).toContain("example.com");
    expect(out).toContain("2023-03-28 13:50:14");
  });

  it("renders a single provider with table + optional attribute mapping section", () => {
    const out = renderSingleProvider(
      {
        id: "0b0d48f6-878b-4190-88d7-2ca33ed800bc",
        saml: {
          entity_id: "https://example.com",
          attribute_mapping: { keys: { a: { name: "xyz" } } },
          metadata_xml: '<?xml version="2.0"?>',
        },
        domains: [{ domain: "example.com" }],
        created_at: "2023-03-28T13:50:14.464Z",
      },
      "abcdefghijklmnopqrst",
      "supabase.co",
    );
    expect(out).toContain("IDENTITY PROVIDER ID");
    expect(out).toContain("0b0d48f6-878b-4190-88d7-2ca33ed800bc");
    expect(out).toContain("## Attribute Mapping");
    expect(out).toContain("```json");
    expect(out).toContain("## SAML 2.0 Metadata XML");
    expect(out).toContain("```xml");
  });

  it("renders the provider's own ACS URL and entity ID when its scope is dedicated", () => {
    const id = "0b0d48f6-878b-4190-88d7-2ca33ed800bc";
    const out = renderSingleProvider(
      { id, saml: { entity_id: "https://idp.example.com", dedicated_scope: true } },
      "abcdefghijklmnopqrst",
      "supabase.co",
    );
    expect(out).toContain(`https://abcdefghijklmnopqrst.supabase.co/auth/v1/sso/${id}/saml/acs`);
    expect(out).toContain(
      `https://abcdefghijklmnopqrst.supabase.co/auth/v1/sso/${id}/saml/metadata`,
    );
  });

  it("omits the dedicated URLs when the provider uses the shared scope", () => {
    const out = renderSingleProvider(
      { id: "abc", saml: { entity_id: "https://idp.example.com", dedicated_scope: null } },
      "abcdefghijklmnopqrst",
      "supabase.co",
    );
    expect(out).not.toContain("DEDICATED SCOPE");
    expect(out).not.toContain("SP ACS URL");
  });

  it("renders a single provider WITHOUT optional sections when none present", () => {
    const out = renderSingleProvider(
      {
        id: "abc",
        created_at: "2023-03-28T13:50:14.464Z",
      },
      "abcdefghijklmnopqrst",
      "supabase.co",
    );
    expect(out).not.toContain("## Attribute Mapping");
    expect(out).not.toContain("## SAML 2.0 Metadata XML");
  });

  // Not a bug: `renderSingleProvider` renders UPDATED AT from `created_at`,
  // an established output contract. Changing this needs the renderer and
  // this test updated together.
  it("intentionally renders UPDATED AT using created_at", () => {
    const out = renderSingleProvider(
      {
        id: "abc",
        created_at: "2023-01-01T00:00:00Z",
        updated_at: "2099-12-31T23:59:59Z",
      },
      "abcdefghijklmnopqrst",
      "supabase.co",
    );
    expect(out).toContain("CREATED AT (UTC)");
    expect(out).toContain("2023-01-01 00:00:00");
    expect(out).not.toContain("2099-12-31 23:59:59");
  });
});

describe("buildInfoPayload + renderInfoMarkdown", () => {
  it("derives three URLs from the project ref", () => {
    const payload = buildInfoPayload("abcdefghijklmnopqrst", "supabase.co");
    expect(payload).toEqual({
      acs_url: "https://abcdefghijklmnopqrst.supabase.co/auth/v1/sso/saml/acs",
      entity_id: "https://abcdefghijklmnopqrst.supabase.co/auth/v1/sso/saml/metadata",
      relay_state: "https://abcdefghijklmnopqrst.supabase.co",
    });
  });

  it("uses the profile's project host", () => {
    expect(buildInfoPayload("abcdefghijklmnopqrst", "supabase.red")).toEqual({
      acs_url: "https://abcdefghijklmnopqrst.supabase.red/auth/v1/sso/saml/acs",
      entity_id: "https://abcdefghijklmnopqrst.supabase.red/auth/v1/sso/saml/metadata",
      relay_state: "https://abcdefghijklmnopqrst.supabase.red",
    });
  });

  it("scopes the ACS URL and entity ID to the provider id when one is given", () => {
    const id = "0b0d48f6-878b-4190-88d7-2ca33ed800bc";
    expect(buildInfoPayload("abcdefghijklmnopqrst", "supabase.co", id)).toEqual({
      acs_url: `https://abcdefghijklmnopqrst.supabase.co/auth/v1/sso/${id}/saml/acs`,
      entity_id: `https://abcdefghijklmnopqrst.supabase.co/auth/v1/sso/${id}/saml/metadata`,
      relay_state: "https://abcdefghijklmnopqrst.supabase.co",
    });
  });

  it("renderInfoMarkdown interpolates ref into the three labels", () => {
    const out = renderInfoMarkdown("abcdefghijklmnopqrst", "supabase.co");
    expect(out).toContain("Single sign-on URL (ACS URL)");
    expect(out).toContain("https://abcdefghijklmnopqrst.supabase.co/auth/v1/sso/saml/acs");
    expect(out).toContain("https://abcdefghijklmnopqrst.supabase.co/auth/v1/sso/saml/metadata");
    expect(out).toContain("https://abcdefghijklmnopqrst.supabase.co");
  });
});

describe("formatSsoMetadataXml (xmlfmt parity port)", () => {
  it("indents nested tags by depth × indent", () => {
    const out = formatSsoMetadataXml("<a><b><c/></b></a>", "  ", "  ");
    expect(out).toBe("  \n  <a>\n    <b>\n      <c/>\n    </b>\n  </a>");
  });

  it("keeps close-tags inline with content (e.g. <b>text</b>)", () => {
    const out = formatSsoMetadataXml("<a><b>text</b></a>", "  ", "  ");
    expect(out).toBe("  \n  <a>\n    <b>text</b>\n  </a>");
  });

  it("handles the <?xml ?> declaration without descending", () => {
    const out = formatSsoMetadataXml(`<?xml version="1.0"?><a/>`, "  ", "  ");
    expect(out).toBe(`  \n  <?xml version="1.0"?>\n  <a/>`);
  });

  it("collapses whitespace between adjacent tags", () => {
    const out = formatSsoMetadataXml("<a>\n  <b/>\n</a>", "  ", "  ");
    expect(out).toBe("  \n  <a>\n    <b/>\n  </a>");
  });

  it("matches xmlfmt v1.1.3 byte-for-byte on a realistic SAML fragment", () => {
    const saml =
      '<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://example.com">' +
      '<IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">' +
      '<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://example.com/sso"/>' +
      "</IDPSSODescriptor>" +
      "</EntityDescriptor>";
    const expected =
      "  \n" +
      '  <EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://example.com">\n' +
      '    <IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">\n' +
      '      <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://example.com/sso"/>\n' +
      "    </IDPSSODescriptor>\n" +
      "  </EntityDescriptor>";
    expect(formatSsoMetadataXml(saml, "  ", "  ")).toBe(expected);
  });
});
