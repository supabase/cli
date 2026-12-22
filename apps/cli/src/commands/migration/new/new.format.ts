import { bold } from "../../../command-internal/colors.ts";

export const createdMessage = (relativePath: string) =>
  `Created new migration at ${bold(relativePath, process.stdout)}`;
