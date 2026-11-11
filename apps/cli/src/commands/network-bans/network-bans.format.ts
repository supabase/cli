import { detailRows, emptyNote } from "../../shared/output/gutter.ts";
import { byLook } from "../../shared/output/look.ts";
import { encodeSortedJson } from "../../command-internal/output.encoders.ts";

/** The heading `network-bans get` writes to stderr before the list. */
export const bannedIpsHeading = (): string =>
  byLook({ current: "DB banned IPs:\n", next: "" }, process.stdout);

/** The banned IPs as text output shows them: JSON today, a detail row in the next look. */
export const bannedIpsList = (banned: ReadonlyArray<string>): string =>
  byLook(
    {
      current: encodeSortedJson(banned),
      next:
        banned.length === 0
          ? emptyNote("No banned IPs")
          : detailRows([["Banned IPs", banned.join(", ")]]),
    },
    process.stdout,
  );
