import { Effect, Schema } from "effect";
import { type CliConfigTableRuleIssue, tableRuleFilter } from "../table-rule.ts";

const tags = ["auth"];

const defaultThirdParty = {};
const defaultEnabled = false;

const enabledField = Schema.Boolean.annotate({
  default: defaultEnabled,
  description: "Enable this third-party auth provider.",
  tags,
}).pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultEnabled)));

const customIssuerName = /^[a-z][a-z0-9_]*$/u;

/** The `[auth.third_party.custom]` entry-name issues; a name must map to one env-name segment. */
export function cliConfigThirdPartyCustomIssues(
  custom: Readonly<Record<string, unknown>>,
): ReadonlyArray<CliConfigTableRuleIssue> {
  return Object.keys(custom).flatMap((name) =>
    customIssuerName.test(name)
      ? []
      : [
          {
            path: [name],
            message: `Invalid config: auth.third_party.custom.${name} must be named with lowercase letters, digits and underscores, starting with a letter.`,
          },
        ],
  );
}

export const third_party = Schema.Struct({
  firebase: Schema.Struct({
    enabled: enabledField,
    project_id: Schema.optionalKey(
      Schema.String.annotate({
        description: "Firebase project ID.",
        tags,
      }),
    ),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  auth0: Schema.Struct({
    enabled: enabledField,
    tenant: Schema.optionalKey(
      Schema.String.annotate({
        description: "Auth0 tenant.",
        tags,
      }),
    ),
    tenant_region: Schema.optionalKey(
      Schema.String.annotate({
        description: "Auth0 tenant region.",
        tags,
      }),
    ),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  aws_cognito: Schema.Struct({
    enabled: enabledField,
    user_pool_id: Schema.optionalKey(
      Schema.String.annotate({
        description: "AWS Cognito user pool ID.",
        tags,
      }),
    ),
    user_pool_region: Schema.optionalKey(
      Schema.String.annotate({
        description: "AWS Cognito user pool region.",
        tags,
      }),
    ),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  clerk: Schema.Struct({
    enabled: enabledField,
    domain: Schema.optionalKey(
      Schema.String.annotate({
        description: "Clerk domain.",
        tags,
      }),
    ),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  workos: Schema.Struct({
    enabled: enabledField,
    issuer_url: Schema.optionalKey(
      Schema.String.annotate({
        description: "WorkOS issuer URL.",
        tags,
      }),
    ),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  custom: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        enabled: enabledField,
        issuer_url: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "OIDC issuer URL, without the `/.well-known/openid-configuration` suffix: an absolute http or https URL with no credentials, query or fragment.",
            tags,
          }),
        ),
      }),
    )
      .annotate({
        description:
          "Custom OIDC issuers keyed by a name of lowercase letters, digits and underscores, starting with a letter. Used by the local stack only and not pushed to hosted projects.",
        tags,
      })
      .check(tableRuleFilter(cliConfigThirdPartyCustomIssues)),
  ),
}).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ ...defaultThirdParty })));
