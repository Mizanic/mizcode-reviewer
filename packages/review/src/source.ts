// Explicitly opt in to sharing a dedicated Source token with the MCP server.
// Never read the user's general src login or the GitHub sign-in for this.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { FULL_COMMIT_SHA, type PullRequestFile, type ReviewThread } from "../../server/src/github.js";
import { SourceError, SOURCE_USER_TOKEN, sourceRequest } from "../../server/src/source.js";
import { git, sourceRepo, type Worktree } from "./git.js";
import { SERVER_URL } from "./relay.js";
import { NotSignedIn } from "./signin.js";
import type { RunOptions } from "./review.js";

function user(options: RunOptions): string {
  const token = (options.env ?? process.env).MIZCODE_SOURCE_TOKEN;
  if (!token || !SOURCE_USER_TOKEN.test(token)) {
    throw new NotSignedIn("Set MIZCODE_SOURCE_TOKEN to a dedicated Source personal token scoped to this repository.");
  }
  return token;
}

interface ToolResult {
  ok?: boolean;
  html_url?: string;
  error?: string;
  message?: string;
  status?: number;
  current_head?: string;
}

// Call the existing tools directly to keep the credential out of tool
// arguments and independent of the GitHub headers helper.
export async function sourceTool(name: "check_repo" | "submit_review", args: object, options: RunOptions): Promise<string> {
  const token = user(options);
  let data: ToolResult;
  try {
    const response = await (options.fetch ?? fetch)(SERVER_URL, {
      method: "POST", redirect: "error",
      headers: {
        Accept: "application/json, text/event-stream", "Content-Type": "application/json",
        Authorization: `Source ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { ...args, forge: "source" } },
      }),
    });
    if (!response.ok) throw new SourceError(`Source review server returned HTTP ${response.status}.`);
    const rpc = await response.json() as { result: { content: [{ text: string }] } };
    data = JSON.parse(rpc.result.content[0].text) as ToolResult;
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError("Could not confirm the Source review server response. Check the PR before resubmitting.");
  }
  if (data.error) throw new SourceError(data.message ?? "Source request failed.", data.error, data.status, data.current_head);
  if (name === "check_repo" && data.ok === true) return "";
  if (name === "submit_review" && data.html_url?.startsWith("https://source.tanstack.com/")) return data.html_url;
  throw new SourceError("The review server did not confirm the Source operation.");
}

interface Snapshot {
  headSha: string;
  baseSha: string;
  mergeBaseSha: string;
  available: boolean;
  tooLarge: unknown;
  truncated: boolean;
}

interface Thread {
  path: string;
  line: number | null;
  resolved: boolean;
  outdated: boolean;
  comments: { author: string; comment: string | null }[];
}

export async function readSource(repo: string, number: number, options: RunOptions) {
  await sourceTool("check_repo", { repo }, options);
  const path = `/repos/${repo}/pulls/${number}`;
  const get = <T>(suffix: string) => sourceRequest<T>(path + suffix, user(options), options.fetch);
  const [pr, diff, list, threads] = await Promise.all([
    get<{ state: string; title: string; body: string | null; headSha: string; baseSha: string; base: string; htmlUrl: string; changedFiles: number }>(""),
    get<Snapshot & { patch: string }>("/diff"),
    get<Snapshot & { files: (PullRequestFile & { truncated: boolean })[] }>("/files"),
    get<Thread[]>("/comments"),
  ]);
  if (pr.state !== "open") throw new SourceError("The Source pull request is no longer open.");
  if (!FULL_COMMIT_SHA.test(pr.headSha) || !FULL_COMMIT_SHA.test(pr.baseSha) ||
      [diff, list].some((d) => d.headSha !== pr.headSha || d.baseSha !== pr.baseSha) ||
      diff.mergeBaseSha !== list.mergeBaseSha) {
    throw new SourceError("Source returned different revisions. Gather the pull request again.");
  }
  if ([diff, list].some((d) => !d.available || d.truncated || d.tooLarge) ||
      typeof diff.patch !== "string" || list.files.some((f) => f.truncated) || list.files.length !== pr.changedFiles) {
    throw new SourceError("Source did not return the complete diff and file list.");
  }
  const files = list.files.map(({ path, additions, deletions }) => ({ path, additions, deletions }));
  return {
    pull: {
      ...pr, body: pr.body ?? "", url: pr.htmlUrl,
      additions: files.reduce((sum, f) => sum + f.additions, 0),
      deletions: files.reduce((sum, f) => sum + f.deletions, 0),
    },
    files, diff: diff.patch,
    threads: threads.map((t): ReviewThread => ({
      path: t.path, line: t.line, isResolved: t.resolved, isOutdated: t.outdated,
      author: t.comments[0]?.author ?? null, body: t.comments[0]?.comment ?? "", commentCount: t.comments.length,
    })),
  };
}

const execute = promisify(execFile);
export async function sourceWorkspace(repo: string, pr: number, sha: string, cwd: string): Promise<Worktree & { workspace?: string }> {
  const none = { worktree: null, repoRoot: null, note: "No matching Source checkout. Read files at the reviewed SHA with src repo read-file." };
  // Match configured URLs before git applies an insteadOf rewrite.
  const remotes = await git(["config", "--get-regexp", "^remote\\..*\\.url$"], cwd);
  const remote = remotes.stdout.split("\n")
    .map((line) => /^remote\.(.+)\.url (.*)$/.exec(line))
    .find((match) => match && sourceRepo(match[2] ?? "")?.toLowerCase() === repo.toLowerCase())?.[1];
  if (!remote) return none;
  const root = (await git(["rev-parse", "--show-toplevel"], cwd)).stdout.trim();
  const fetched = await git(["fetch", "--quiet", "--", remote, `refs/pull/${pr}/head`], cwd);
  if (fetched.code !== 0 || (await git(["rev-parse", "FETCH_HEAD"], cwd)).stdout.trim() !== sha) {
    return { ...none, note: "Could not fetch the exact Source pull request head." };
  }
  const workspace = "mizcode-" + randomUUID();
  try {
    await execute("src", ["ws", "create", workspace, "--from", sha, "--no-hooks"], { cwd: root });
  } catch {
    return { ...none, note: "Unable to create a Source workspace. Check src ws in the clone." };
  }
  try {
    // create prints a human-readable sentence. list supplies the actual path.
    const { stdout } = await execute("src", ["ws", "list", "--json", "name,path"], { cwd: root });
    const entries = JSON.parse(stdout) as { name: string; path: string }[];
    const worktree = entries.find((entry) => entry.name === workspace)?.path;
    if (worktree && (await git(["rev-parse", "HEAD"], worktree)).stdout.trim() === sha) {
      return { worktree, repoRoot: root, workspace, note: null };
    }
  } catch {
    // Release the workspace below if we cannot verify it.
  }
  await closeWorkspace(workspace, root);
  throw new SourceError("Source workspace did not match the reviewed commit.");
}

export async function closeWorkspace(name: string, cwd: string) {
  if (!/^mizcode-[a-f0-9-]{36}$/.test(name)) throw new SourceError("Invalid Source workspace name.");
  try {
    await execute("src", ["ws", "close", name, "--no-hooks"], { cwd });
  } catch {
    throw new SourceError(`Could not close Source workspace ${name}.`);
  }
}
