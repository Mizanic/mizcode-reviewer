// review.js gather: read the PR as the signed-in user and stage what the review
// needs in a new temp workdir. The files and the JSON printed match the
// Python pr-review gather.

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  GitHubClientError,
  INSTALL_URL,
  ReviewThreadsError,
  getPullRequest,
  getPullRequestDiff,
  getReviewThreads,
  listPullRequestFiles,
  type Repo,
  type ReviewThread,
} from "../../server/src/index.js";
import { BadInput } from "./config.js";
import { NotSignedIn, userToken } from "./signin.js";
import { readSource, sourceWorkspace } from "./source.js";
import { git, githubRepoFromUrl, localDiff, makeWorktree, sourceRepo } from "./git.js";
import type { RunOptions } from "./review.js";

const OPTIONS = {
  forge: { type: "string" },
  repo: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export const GATHER_USAGE = `Usage: review.js gather <pr> [--repo <owner/name>] [--forge github|source]

Stages the pull request, diff, body and threads in a new temp workdir.
Source uses MIZCODE_SOURCE_TOKEN for reads and the shared MCP access check.
A matching clone allows a detached GitHub worktree or a Source workspace.

Options:
  --forge <forge>      Use source for TanStack Source, github for GitHub
  --repo <owner/name>  The repository. Default: origin of the clone in the
                       current directory
  -h, --help           Show this help
`;

function withoutPeriod(text: string): string {
  return text.replace(/\.+$/, "");
}

// The first 300 characters, counted as code points like Python's slice.
function excerpt(text: string): string {
  return Array.from(text).slice(0, 300).join("");
}

function threadRow(thread: ReviewThread) {
  return {
    path: thread.path,
    line: thread.line,
    is_resolved: thread.isResolved,
    is_outdated: thread.isOutdated,
    author: thread.author,
    excerpt: excerpt(thread.body),
    comment_count: thread.commentCount,
  };
}

// fetch throws without an HTTP status when GitHub cannot be reached; the
// cause says why.
function errorText(error: unknown): string {
  const cause = (error as Error & { cause?: Error }).cause;
  const text = error instanceof GitHubClientError ? error.message : (cause?.message ?? (error as Error).message);
  return withoutPeriod(text).slice(0, 200);
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

async function readArgs(argv: string[], cwd: string): Promise<{ help: true } | { repo: Repo; pullNumber: number; source: boolean }> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: true });
  } catch (error) {
    throw new BadInput(`${withoutPeriod((error as Error).message)}. Run review.js gather --help for usage.`);
  }
  if (parsed.values.help) return { help: true };

  if (parsed.positionals.length !== 1) {
    throw new BadInput("Give exactly one pull request number. Run review.js gather --help for usage.");
  }
  const pr = parsed.positionals[0] as string;
  const pullNumber = Number(pr.replace(/^#/, ""));
  if (!/^#?[1-9]\d*$/.test(pr) || !Number.isSafeInteger(pullNumber)) {
    throw new BadInput(`<pr> must be a pull request number, not "${pr}".`);
  }

  const forge = parsed.values.forge;
  if (forge !== undefined && forge !== "source" && forge !== "github") throw new BadInput("--forge must be github or source.");
  const origin = (await git(["config", "--get", "remote.origin.url"], cwd)).stdout;
  const fromSource = sourceRepo(origin);
  const explicit = parsed.values.repo;
  const source = forge === "source" || (forge === undefined && fromSource !== undefined &&
    (explicit === undefined || explicit.toLowerCase() === fromSource.toLowerCase()));
  const name = explicit ?? (source ? fromSource : githubRepoFromUrl(origin));
  if (source && !name) throw new BadInput("Pass --repo owner/name for the Source repository.");
  if (name === undefined) {
    throw new BadInput("Pass --repo owner/name, or run inside a clone whose origin remote is on github.com.");
  }
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(name);
  if (!match) throw new BadInput(`--repo must be owner/name, not "${name}".`);
  return { repo: { owner: match[1] as string, name: match[2] as string }, pullNumber, source };
}

// Returns the text to print: the usage, or the gather result as JSON.
export async function gather(argv: string[], options: RunOptions): Promise<string> {
  const cwd = options.cwd ?? process.cwd();
  const args = await readArgs(argv, cwd);
  if ("help" in args) return GATHER_USAGE;
  const { repo, pullNumber } = args;
  const repoName = `${repo.owner}/${repo.name}`;

  const notes: string[] = [];
  const staged = args.source
    ? await readSource(repoName, pullNumber, options)
    : await readGithub(repo, pullNumber, options, notes);
  const { pull, files, threads } = staged;
  const diffError = "diffError" in staged ? staged.diffError : null;
  const workdir = await mkdtemp(join(options.tmpdir ?? tmpdir(), `mizcode-review-${pullNumber}-`));
  let diffFile: string | null = null;
  if (staged.diff !== undefined) {
    diffFile = join(workdir, "diff.patch");
    await writeFile(diffFile, staged.diff, "utf8");
  }
  await writeFile(join(workdir, "pr_body.md"), pull.body, "utf8");
  const threadRows = threads.map(threadRow);
  const threadsFile = join(workdir, "threads.json");
  await writeFile(threadsFile, json(threadRows), "utf8");

  const made = args.source
    ? await sourceWorkspace(repoName, pullNumber, pull.headSha, cwd)
    : await makeWorktree(repoName, pullNumber, pull.headSha, workdir, cwd);
  if (made.note) notes.push(made.note);

  // Without diff.patch a reviewer cannot tell which lines it may comment on,
  // and post refuses the whole review for one anchor outside the diff. Build
  // it from the clone when GitHub would not serve it.
  if (diffError !== null) {
    const local = made.worktree ? await localDiff(repoName, pull.base, made.worktree, cwd) : { note: "no head/ worktree" };
    if (local.diff !== undefined) {
      diffFile = join(workdir, "diff.patch");
      await writeFile(diffFile, local.diff, "utf8");
      notes.push(`could not fetch the diff (${diffError}); built diff.patch from the local clone`);
    } else {
      notes.push(`could not fetch the diff (${diffError}) or build it locally (${local.note}); read files individually`);
    }
  }

  const state = {
    ...(args.source && { forge: "source" }),
    ...("workspace" in made && { workspace: made.workspace }),
    repo: repoName,
    pr: pullNumber,
    head_sha: pull.headSha,
    base: pull.base,
    url: pull.url,
    workdir,
    worktree: made.worktree,
    repo_root: made.repoRoot,
  };
  await writeFile(join(workdir, "state.json"), json(state), "utf8");

  return `${json({
    ...(args.source && { forge: "source" }),
    repo: repoName,
    pr: pullNumber,
    title: pull.title,
    url: pull.url,
    base: pull.base,
    head_sha: pull.headSha,
    changed_files: pull.changedFiles,
    additions: pull.additions,
    deletions: pull.deletions,
    files,
    threads_open: threadRows.filter((t) => !t.is_resolved).length,
    threads_resolved: threadRows.filter((t) => t.is_resolved).length,
    workdir,
    diff: diffFile,
    threads: threadsFile,
    pr_body: join(workdir, "pr_body.md"),
    worktree: made.worktree,
    notes,
  })}\n`;
}

async function readGithub(repo: Repo, pullNumber: number, options: RunOptions, notes: string[]) {
  const repoName = `${repo.owner}/${repo.name}`;
  // The signed-in user's token reads the pull request. It can read only
  // where mizcode-reviewer[bot] is installed and the user has access.
  const token = await userToken(options);
  let pull;
  try {
    pull = await getPullRequest(repo, pullNumber, token, options);
  } catch (error) {
    // A revoked token still looks valid in token.json until GitHub refuses it.
    if (error instanceof GitHubClientError && error.status === 401) {
      throw new NotSignedIn("GitHub rejected the saved sign-in. Run review.js login.");
    }
    if (error instanceof GitHubClientError && error.status === 404) {
      throw new GitHubClientError(
        "not_installed",
        `Could not read ${repoName}#${pullNumber}. Check the pull request number, and that mizcode-reviewer[bot] is installed on ${repoName}: ${INSTALL_URL}`,
      );
    }
    throw error;
  }
  const files = await listPullRequestFiles(repo, pullNumber, token, options);

  let diff: string | undefined;
  let diffError: string | null = null;
  try {
    diff = await getPullRequestDiff(repo, pullNumber, token, options);
  } catch (error) {
    diffError = errorText(error);
  }

  let threads: ReviewThread[];
  try {
    threads = await getReviewThreads(repo, pullNumber, token, options);
  } catch (error) {
    threads = error instanceof ReviewThreadsError ? error.threads : [];
    notes.push(`could not fetch review threads (${errorText(error)}); existing-thread dedup may be incomplete`);
  }
  return { pull, files, threads, diff, diffError };
}
