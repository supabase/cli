/**
 * Oxlint plugin that keeps Management API calls on the typed `@supabase/api` client.
 *
 * `no-raw-management-api-url` flags string and template literals that start a `/v1/`, `/v2/` or
 * `/platform/` path because such requests skip the `api.operation` span that per-command route
 * detection reads.
 */

const MESSAGE =
  "Build Management API requests with the typed `@supabase/api` client (`api.v1.*`, `execute`/`executeRaw`) so the call emits the `api.operation` span; do not assemble `/v1/`, `/v2/` or `/platform/` URLs by hand.";

// OTLP exporters use `/v1/traces`, `/v1/metrics` and `/v1/logs`, which are not Management API
// routes.
const OTLP_SIGNAL = "(?!v1/(?:traces|metrics|logs)(?:/|$))";

// A path that begins at its first segment with a Management API prefix, optionally behind an
// absolute origin. Service-scoped prefixes such as `/auth/v1/` and `/storage/v1/` start with a
// different segment and never match.
const LEADING_PATH = new RegExp(`^(?:https?://[^/]*)?/${OTLP_SIGNAL}(?:v[12]|platform)(?:/|$)`);

// The same path continuing a string whose base was interpolated or concatenated before it.
const CONTINUED_PATH = new RegExp(`^/${OTLP_SIGNAL}(?:v[12]|platform)(?:/|$)`);

function quasiText(quasi) {
  return quasi.value.cooked ?? quasi.value.raw;
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow hand-built Management API URLs outside the typed `@supabase/api` client.",
    },
  },
  create(context) {
    const report = (node) => context.report({ node, message: MESSAGE });

    return {
      Literal(node) {
        if (typeof node.value === "string" && LEADING_PATH.test(node.value)) {
          report(node);
        }
      },
      TemplateLiteral(node) {
        const matches = node.quasis.some((quasi, index) => {
          const text = quasiText(quasi);
          return index === 0 ? LEADING_PATH.test(text) : CONTINUED_PATH.test(text);
        });
        if (matches) {
          report(node);
        }
      },
    };
  },
};

const BUN_IMPORT_MESSAGE =
  "Runtime code uses Node APIs so it runs on Node and Bun; Bun APIs are allowed only in tests and build scripts.";

const isBunModule = (source) =>
  typeof source === "string" &&
  (source === "bun" || source.startsWith("bun:") || source.startsWith("@effect/platform-bun"));

// A string literal or a template literal without substitutions.
const staticSpecifier = (source) =>
  source?.type === "TemplateLiteral" && source.expressions.length === 0
    ? quasiText(source.quasis[0])
    : source?.value;

// `import.meta` properties Node provides; Bun adds others, such as `require`, `dir` and `path`.
const NODE_IMPORT_META = new Set(["url", "resolve", "dirname", "filename", "main"]);

const isImportMeta = (node) =>
  node.type === "MetaProperty" && node.meta.name === "import" && node.property.name === "meta";

const noBunImport = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow Bun modules and Bun-only `import.meta` properties in runtime source.",
    },
  },
  create(context) {
    const check = (node) => {
      if (isBunModule(staticSpecifier(node.source))) {
        context.report({ node, message: BUN_IMPORT_MESSAGE });
      }
    };
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
      MemberExpression(node) {
        const name = node.computed ? node.property.value : node.property.name;
        if (isImportMeta(node.object) && !NODE_IMPORT_META.has(name)) {
          context.report({ node, message: BUN_IMPORT_MESSAGE });
        }
      },
    };
  },
};

const PLATFORM_IMPORT_MESSAGE =
  "Import platform layers from apps/cli/src/shared/runtime/platform.ts so the runtime choice stays in one file.";

const isPlatformNodeModule = (source) =>
  typeof source === "string" &&
  (source === "@effect/platform-node" || source.startsWith("@effect/platform-node/"));

const platformImportBoundary = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow `@effect/platform-node` imports outside the CLI's platform module.",
    },
  },
  create(context) {
    const check = (node) => {
      if (isPlatformNodeModule(staticSpecifier(node.source))) {
        context.report({ node, message: PLATFORM_IMPORT_MESSAGE });
      }
    };
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
    };
  },
};

const IMPORT_ATTRIBUTE_MESSAGE =
  'Runtime code loads from source under Node, which only supports `with { type: "json" }`; generate a TypeScript module for other embedded content.';

const attributeKey = (attribute) => attribute.key?.name ?? attribute.key?.value;

const isNonJsonAttribute = (attribute) =>
  attributeKey(attribute) !== "type" || attribute.value?.value !== "json";

// Reads the `with` object of a dynamic `import(specifier, { with: { ... } })` call. Options the
// rule cannot read statically (a variable, a spread, a computed `with`) count as non-JSON.
const UNVERIFIABLE = [{}];
const dynamicImportAttributes = (node) => {
  const options = node.options;
  if (options === null || options === undefined) return [];
  if (options.type !== "ObjectExpression") return UNVERIFIABLE;
  if (options.properties.some((property) => property.type !== "Property" || property.computed))
    return UNVERIFIABLE;
  const withProperty = options.properties.find(
    (property) => property.key?.name === "with" || property.key?.value === "with",
  );
  if (withProperty === undefined) return [];
  return withProperty.value?.type === "ObjectExpression" &&
    withProperty.value.properties.every(
      (property) => property.type === "Property" && !property.computed,
    )
    ? withProperty.value.properties
    : UNVERIFIABLE;
};

const noImportAttributeExceptJson = {
  meta: {
    type: "problem",
    docs: {
      description: 'Disallow import attributes other than `type: "json"` in runtime source.',
    },
  },
  create(context) {
    const checkDeclaration = (node) => {
      if ((node.attributes ?? []).some(isNonJsonAttribute)) {
        context.report({ node, message: IMPORT_ATTRIBUTE_MESSAGE });
      }
    };
    return {
      ImportDeclaration: checkDeclaration,
      ExportNamedDeclaration: checkDeclaration,
      ExportAllDeclaration: checkDeclaration,
      ImportExpression(node) {
        if (dynamicImportAttributes(node).some(isNonJsonAttribute)) {
          context.report({ node, message: IMPORT_ATTRIBUTE_MESSAGE });
        }
      },
    };
  },
};

export default {
  meta: { name: "supabase" },
  rules: {
    "no-raw-management-api-url": rule,
    "no-bun-import": noBunImport,
    "platform-import-boundary": platformImportBoundary,
    "no-import-attribute-except-json": noImportAttributeExceptJson,
  },
};
