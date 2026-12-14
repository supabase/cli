// Creates the draft GitHub Release for a tag unless one already exists. The release workflow runs it.
//
//   bun .github/scripts/create-draft-release.ts --tag vX.Y.Z [--prerelease] [--delay SECONDS]
//
// GitHub can answer 5xx after it created the release, and it allows several drafts per tag, so a
// create only happens after `gh release view` answers "release not found". Only GitHub 5xx answers
// are retried: after failed try n it waits n × delay seconds, then looks the release up again.

const ATTEMPTS = 4;
const SERVER_ERROR = /\bHTTP 5\d\d\b/u;
const USAGE = "usage: create-draft-release.ts --tag TAG [--prerelease] [--delay SECONDS]";

interface Options {
  readonly tag: string;
  readonly prerelease: boolean;
  readonly delaySeconds: number;
}

class FatalGhError extends Error {}

function parseArgs(argv: readonly string[]): Options {
  let tag: string | undefined;
  let prerelease = false;
  let delaySeconds = 15;
  for (let index = 0; index < argv.length; index += 1) {
    switch (argv[index]) {
      case "--tag":
        tag = argv[++index];
        break;
      case "--prerelease":
        prerelease = true;
        break;
      case "--delay":
        delaySeconds = Number(argv[++index] || Number.NaN);
        break;
      default:
        throw new Error(USAGE);
    }
  }
  if (!tag || tag.startsWith("-") || !Number.isFinite(delaySeconds) || delaySeconds < 0) {
    throw new Error(USAGE);
  }
  return { tag, prerelease, delaySeconds };
}

async function gh(
  args: readonly string[],
  stdout: "inherit" | "ignore",
): Promise<{ code: number; stderr: string }> {
  const child = Bun.spawn(["gh", ...args], { stdout, stderr: "pipe" });
  const stderr = await new Response(child.stderr).text();
  process.stderr.write(stderr);
  return { code: await child.exited, stderr };
}

async function releaseState(tag: string): Promise<"exists" | "missing" | "unknown"> {
  const { code, stderr } = await gh(["release", "view", tag], "ignore");
  if (code === 0) return "exists";
  if (SERVER_ERROR.test(stderr)) return "unknown";
  if (stderr.includes("release not found")) return "missing";
  throw new FatalGhError(`gh release view ${tag} failed (exit ${code}).`);
}

async function createDraftRelease(options: Options): Promise<void> {
  const { tag } = options;
  const createArgs = ["release", "create", tag, "--draft", "--verify-tag", "--title", tag];
  if (options.prerelease) createArgs.push("--prerelease");

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const state = await releaseState(tag);
    if (state === "exists") {
      console.log(`Release ${tag} exists; skipping create.`);
      return;
    }
    if (state === "missing") {
      const { code, stderr } = await gh(createArgs, "inherit");
      if (code === 0) return;
      if (!SERVER_ERROR.test(stderr)) {
        throw new FatalGhError(`gh release create ${tag} failed (exit ${code}).`);
      }
    }
    const waitSeconds = attempt * options.delaySeconds;
    console.error(
      `::warning::creating release ${tag} hit a GitHub server error (attempt ${attempt} of ${ATTEMPTS}); checking again in ${waitSeconds}s.`,
    );
    await Bun.sleep(waitSeconds * 1000);
  }
  if ((await releaseState(tag)) === "exists") {
    console.log(`Release ${tag} exists after the last attempt; continuing.`);
    return;
  }
  throw new FatalGhError(`could not create release ${tag} after ${ATTEMPTS} attempts.`);
}

if (import.meta.main) {
  let options: Options;
  try {
    options = parseArgs(Bun.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  try {
    await createDraftRelease(options);
  } catch (error) {
    if (!(error instanceof FatalGhError)) throw error;
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
