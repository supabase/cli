import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { ssoAddCommand } from "./add/add.command.ts";
import { ssoInfoCommand } from "./info/info.command.ts";
import { ssoListCommand } from "./list/list.command.ts";
import { ssoRemoveCommand } from "./remove/remove.command.ts";
import { ssoShowCommand } from "./show/show.command.ts";
import { ssoUpdateCommand } from "./update/update.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const ssoCommand = Command.make("sso").pipe(
  withSearchHints({
    intents: [
      "set up SAML single sign-on for enterprise customers",
      "connect a SAML identity provider to login",
      "let company employees sign in with their identity provider",
    ],
    keywords: ["saml", "idp"],
  }),
  withSidebar({ category: "authentication", title: "Manage SSO on your project" }),
  Command.withDescription("Manage Single Sign-On (SSO) authentication for projects."),
  Command.withShortDescription("Manage Single Sign-On (SSO) authentication"),
  Command.withSubcommands([
    ssoListCommand,
    ssoAddCommand,
    ssoRemoveCommand,
    ssoUpdateCommand,
    ssoShowCommand,
    ssoInfoCommand,
  ]),
);
