/** Matches a token that starts like a long flag but has whitespace where the flag's name would be. */
const SQL_STARTING_WITH_COMMENT = /^--[^=]*\s/;

export const isSqlStartingWithComment = (token: string): boolean =>
  SQL_STARTING_WITH_COMMENT.test(token);

export function moveSqlBehindDoubleDash(
  args: ReadonlyArray<string>,
  consumesNextToken: (token: string) => boolean,
): ReadonlyArray<string> {
  // Find an argument that matches the pattern and isn't the value of a preceding flag.
  const sqlIndex = args.findIndex(
    (arg, index) =>
      isSqlStartingWithComment(arg) && (index === 0 || !consumesNextToken(args[index - 1]!)),
  );
  const doubleDashIndex = args.findIndex((arg) => arg === "--");
  if (sqlIndex === -1 || (doubleDashIndex !== -1 && doubleDashIndex < sqlIndex)) {
    // there's no SQL value, or it's already after --; nothing to do
    return args;
  }

  if (doubleDashIndex === -1) {
    // there's no --, add one and move the SQL value after it
    return [...args.toSpliced(sqlIndex, 1), "--", args[sqlIndex]!];
  }

  // there's a --, but the SQL value is before it; move it to immediately after the --
  return args.toSpliced(doubleDashIndex + 1, 0, args[sqlIndex]!).toSpliced(sqlIndex, 1);
}
