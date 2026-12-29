// TanStack Source keeps personal tokens and app installation tokens separate.
// Only the latter may reach the review endpoint. Never follow a redirect with
// either credential, or include a response body in an error.
import { createHash } from "node:crypto";
import type { PostedReview, Review } from "./github.js";

const API = "https://source.tanstack.com/api/v1";
const BOT = "mizcode-reviewer[app]";
const SLUG = "mizcode-reviewer";
const SOURCE_REPO = /^[a-zA-Z0-9-]+\/(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/;
export const SOURCE_USER_TOKEN = /^tsp_[a-zA-Z0-9_-]+$/;

export class SourceError extends Error {
  constructor(
    message: string,
    readonly code = "source_error",
    readonly status?: number,
    readonly currentHead?: string,
  ) {
    super(message);
  }
}

export async function sourceRequest<T>(
  path: string, token: string, request: typeof fetch = fetch, body?: unknown,
): Promise<T> {
  let response;
  try {
    response = await request(API + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new SourceError("Could not reach TanStack Source.");
  }
  if (!response.ok) {
    throw new SourceError(`TanStack Source returned HTTP ${response.status}.`, "source_error", response.status);
  }
  try {
    return await response.json() as T;
  } catch {
    throw new SourceError("Invalid response from TanStack Source.");
  }
}

export interface SourceConfig {
  secret: string;
  fetch?: typeof fetch;
}

interface Installation {
  installId: string;
  app: { slug: string };
  actions: string[];
}

// Source's personal tokens can be limited to one repo. They can't call
// /user. Listing CI environments requires repository write access and
// returns metadata only. Never accept login or permissions from the client.
export async function checkSourceAccess(repo: string, user: string, config: SourceConfig): Promise<string> {
  if (!SOURCE_REPO.test(repo) || !SOURCE_USER_TOKEN.test(user)) {
    throw new SourceError("A Source personal token and repository are required.", "unauthorized");
  }
  const base = `/repos/${repo}`;
  let installs;
  try {
    const proof = await sourceRequest<{ items: unknown[] }>(base + "/ci/environments", user, config.fetch);
    if (!Array.isArray(proof.items)) throw new SourceError("Source did not confirm write access.");
    installs = await sourceRequest<Installation[]>(base + "/apps", user, config.fetch);
  } catch (error) {
    if (error instanceof SourceError) {
      if (error.status === 401) throw new SourceError("Source rejected the personal token.", "unauthorized");
      if (error.status === 403 || error.status === 404) {
        throw new SourceError("Source requires repository write access and a token covering this repository and its CI metadata.", "no_access");
      }
    }
    throw error;
  }
  const install = installs.find((row) => row.app.slug === SLUG);
  if (!install || !/^[0-9a-f-]{36}$/.test(install.installId) ||
      !["pulls:read", "issues:read", "issues:comment"].every((a) => install.actions.includes(a))) {
    throw new SourceError(`Install MizCode Reviewer with pull read and issue read/comment permissions on ${repo} at https://source.tanstack.com/apps/mizcode-reviewer`, "not_installed");
  }
  const auth = await sourceRequest<{ token: string }>(
    `/app/installs/${install.installId}/token`, config.secret, config.fetch, {},
  );
  if (!auth.token?.startsWith("tsi_")) throw new SourceError("Invalid Source installation token.");
  const identity = await sourceRequest<{ username: string }>("/user", auth.token, config.fetch);
  if (identity.username !== BOT) throw new SourceError("Source did not confirm the MizCode Reviewer app identity.");
  return auth.token;
}

interface Timeline {
  timeline: { id: number; author: string; review?: string; comment: string | null }[];
  next: string | null;
}

export async function postSourceReview(
  repo: string, pr: number, sha: string, review: Review, user: string, config: SourceConfig,
): Promise<PostedReview> {
  if (review.comments.length > 100 || review.comments.some((c) => c.start_side && c.start_side !== c.side)) {
    throw new SourceError("Source accepts at most 100 inline comments and only same-side ranges.", "bad_input");
  }
  const token = await checkSourceAccess(repo, user, config);
  const path = `/repos/${repo}/pulls/${pr}`;
  const get = <T>(route: string) => sourceRequest<T>(route, token, config.fetch);
  const checkHead = async () => {
    const pull = await get<{ headSha: string; state: string }>(path);
    if (pull.headSha !== sha) throw new SourceError("The Source pull request head changed.", "head_moved", undefined, pull.headSha);
    if (pull.state !== "open") throw new SourceError("The Source pull request is no longer open.");
  };
  await checkHead();
  const comments = review.comments.map((c) => ({
    path: c.path, line: c.line, side: c.side === "RIGHT" ? "new" : "old",
    startLine: c.start_line, commitId: sha, body: c.body,
  }));
  // Source's review timeline has no commit ID, even on summary-only
  // reviews. Bind the marker to the full head and the inline findings.
  const digest = createHash("sha256").update(JSON.stringify(comments.map((c) => JSON.stringify(c)).sort())).digest("hex");
  const body = `${review.body}\n\n<!-- mizcode-source ${sha} ${digest} -->`;
  const result = (id: number) => ({
    review_id: id, html_url: `https://source.tanstack.com/@${repo}/pull/${pr}#comment-${id}`,
  });
  let cursor: string | null = null;
  do {
    const page: Timeline = await get<Timeline>(`/repos/${repo}/issues/${pr}${cursor ? "?cursor=" + encodeURIComponent(cursor) : ""}`);
    const found = page.timeline.find((row) => row.author === BOT && row.review === "commented" && row.comment === body);
    if (found) return result(found.id);
    cursor = page.next;
  } while (cursor);
  // Submitting also publishes pending drafts left by any other app session.
  const drafts = await get<unknown[]>(path + "/review/drafts");
  if (!Array.isArray(drafts) || drafts.length !== 0) throw new SourceError("The Source app has pending review drafts.");
  await checkHead();
  let posted;
  try {
    posted = await sourceRequest<{ id: number; state: string }>(
      path + "/reviews", token, config.fetch, { verdict: "commented", body, comments },
    );
  } catch (error) {
    if (error instanceof SourceError && error.status === 422) await checkHead();
    throw error;
  }
  if (!Number.isSafeInteger(posted.id) || posted.state !== "COMMENTED") {
    throw new SourceError("Source did not confirm the review. Check the pull request before resubmitting.");
  }
  return result(posted.id);
}
