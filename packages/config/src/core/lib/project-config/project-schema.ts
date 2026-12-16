/**
 * Runtime schema for {@link ProjectConfig}, derived from {@link CliConfigSchema} so the two shapes
 * cannot drift independently: picks the seven hosted-section fields, strips down to the decoded
 * shape, then makes every property deep-optional while dropping secret-only (`x-secret`) leaves,
 * every `DOCUMENT_ONLY_LOCAL_PATHS` entry, and containers and struct-level `.check()`
 * refinements a sparse overlay can't satisfy. Always permissive (`additionalProperties: true`);
 * `_apiResponse` is non-enumerable, so it's excluded.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Schema, SchemaAST } from "effect";
import { CliConfigSchema } from "../cli-config/base.ts";
import { toPublishedJsonSchemaDocument } from "../cli-config/json-schema-document.ts";
import { PROVIDER_SIGNUP_ALIASES } from "../cli-config/provider-signup.ts";
import { isDocumentOnlyLocalPath } from "./hosted-sections.ts";
import type { ProjectConfig } from "./project-config.ts";

function isSecretAst(ast: SchemaAST.AST): boolean {
  return ast.annotations?.["x-secret"] === true;
}

function hasObjectMembers(ast: SchemaAST.AST): boolean {
  return (
    SchemaAST.isObjects(ast) &&
    (ast.propertySignatures.length > 0 || ast.indexSignatures.length > 0)
  );
}

/**
 * True when every member of `original` was secret or local-only and got stripped from
 * `transformed`, leaving it empty — as opposed to an `Objects` node that was already empty in the
 * source schema, which must pass through as a permissive leaf.
 */
function isEmptiedContainer(original: SchemaAST.AST, transformed: SchemaAST.AST): boolean {
  return hasObjectMembers(original) && !hasObjectMembers(transformed);
}

/**
 * Marks `ast` optional through the public `Schema.optionalKey` combinator; the installed `effect`
 * release doesn't export `SchemaAST.optionalKey` directly.
 */
function toOptionalAst(ast: SchemaAST.AST): SchemaAST.AST {
  return Schema.optionalKey(Schema.make<Schema.Codec<unknown>>(ast)).ast;
}

/**
 * ProjectConfig has no `enabled` alias: `enable_signup` is the canonical field, so it takes the
 * description of its CliConfig `enabled` sibling instead of the deprecation notice.
 */
function canonicalDescription(
  ast: SchemaAST.Objects,
  path: ReadonlyArray<string>,
  name: string,
): string | undefined {
  const alias = PROVIDER_SIGNUP_ALIASES.find(
    (entry) => entry.legacy === name && entry.path.join(".") === path.join("."),
  );
  if (alias === undefined) {
    return undefined;
  }
  const description = ast.propertySignatures.find((property) => property.name === alias.preferred)
    ?.type.annotations?.description;
  return typeof description === "string" ? description : undefined;
}

/**
 * `Suspend` nodes fall through untouched; no recursive schema reaches this walk today. A test
 * fails loudly if one is introduced, rather than this silently mishandling the recursion.
 *
 * `path` is the property path from the struct root, used to check each property against
 * {@link isDocumentOnlyLocalPath}; an index signature descends with a `"*"` segment, which never
 * matches an exact-match local path.
 */
function toDeepOptionalHostedAst(ast: SchemaAST.AST, path: ReadonlyArray<string>): SchemaAST.AST {
  if (SchemaAST.isObjects(ast)) {
    const propertySignatures = ast.propertySignatures.flatMap((property) => {
      const childPath = [...path, String(property.name)];
      if (isSecretAst(property.type) || isDocumentOnlyLocalPath(childPath)) {
        return [];
      }
      const transformedType = toDeepOptionalHostedAst(property.type, childPath);
      if (isEmptiedContainer(property.type, transformedType)) {
        return [];
      }
      const description = canonicalDescription(ast, path, String(property.name));
      const described =
        description === undefined
          ? transformedType
          : Schema.make<Schema.Codec<unknown>>(transformedType).annotate({ description }).ast;
      return [new SchemaAST.PropertySignature(property.name, toOptionalAst(described))];
    });
    const indexSignatures = ast.indexSignatures.flatMap((indexSignature) => {
      if (isSecretAst(indexSignature.type)) {
        return [];
      }
      const transformedType = toDeepOptionalHostedAst(indexSignature.type, [...path, "*"]);
      if (isEmptiedContainer(indexSignature.type, transformedType)) {
        return [];
      }
      return [new SchemaAST.IndexSignature(indexSignature.parameter, transformedType)];
    });
    return new SchemaAST.Objects(
      propertySignatures,
      indexSignatures,
      ast.annotations,
      undefined,
      undefined,
      ast.context,
      undefined,
    );
  }
  if (SchemaAST.isArrays(ast)) {
    return ast;
  }
  if (SchemaAST.isUnion(ast)) {
    return new SchemaAST.Union(
      ast.types.map((type) => toDeepOptionalHostedAst(type, path)),
      ast.options,
      ast.annotations,
      ast.checks,
      ast.encoding,
      ast.context,
      ast.encodingChecks,
    );
  }
  return ast;
}

// Field-picked literally rather than derived from `HOSTED_SECTION_KEYS`: `Schema.Struct`'s field
// type is inferred per-property from a literal object, which a programmatic pick would lose.
const hostedSectionsStruct = Schema.Struct({
  api: CliConfigSchema.fields.api,
  auth: CliConfigSchema.fields.auth,
  db: CliConfigSchema.fields.db,
  realtime: CliConfigSchema.fields.realtime,
  storage: CliConfigSchema.fields.storage,
  compute: CliConfigSchema.fields.compute,
  experimental: CliConfigSchema.fields.experimental,
});

// Must name the same seven keys as `HOSTED_SECTION_KEYS`; a test asserts the derived schema's keys
// match (minus any fully local-only section) rather than an import-time check, so a config-module
// import can't crash a consumer's process.
const projectConfigAst = toDeepOptionalHostedAst(SchemaAST.toType(hostedSectionsStruct.ast), []);

/**
 * The runtime shape {@link projectConfigAst} validates: {@link ProjectConfig} minus
 * `_apiResponse`, which is non-enumerable and has no runtime representation to check.
 */
type ProjectConfigSchemaType = Omit<ProjectConfig, "_apiResponse">;

/**
 * Runtime validator for {@link ProjectConfig}, exposed as both an Effect `Schema.Codec` and a
 * spec-compliant Standard Schema (`~standard`) on the same object.
 *
 * Annotated explicitly because the inferred type names `@standard-schema/spec` transitively,
 * which tsc can't portably emit into a declaration file unless it's a direct dependency.
 */
export const ProjectConfigSchema: StandardSchemaV1<
  ProjectConfigSchemaType,
  ProjectConfigSchemaType
> &
  Schema.Codec<ProjectConfigSchemaType> = Schema.toStandardSchemaV1(
  Schema.make<Schema.Codec<ProjectConfigSchemaType>>(projectConfigAst),
);

/** JSON Schema (draft-07) rendering of {@link ProjectConfigSchema}. */
export function toProjectConfigJsonSchema() {
  return toPublishedJsonSchemaDocument(ProjectConfigSchema, { onExcessProperty: "ignore" });
}
