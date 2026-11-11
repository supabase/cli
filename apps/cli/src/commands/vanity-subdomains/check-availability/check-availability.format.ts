import { outcomeLine, statusLine } from "../../../shared/output/gutter.ts";
import { byLook } from "../../../shared/output/look.ts";

/** Whether `subdomain` is free, as `check-availability` prints it in text output. */
export const availabilityLine = (subdomain: string, available: boolean): string =>
  byLook(
    {
      current: `Subdomain ${subdomain} available: ${available}\n`,
      next: available
        ? outcomeLine(`${subdomain} is available`)
        : `\n${statusLine("warning", `${subdomain} is already taken`)}`,
    },
    process.stdout,
  );
