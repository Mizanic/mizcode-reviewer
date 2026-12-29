// The plan B MCP server. submit_review posts a review as the App for a user
// who can write to the repo. check_repo runs the same install and permission
// checks and posts nothing, so the skill can stop before it reviews a pull
// request the bot can't post on. handleMcpRequest takes a web standard Request and returns a Response, so
// the local server and the Lambda adapter share it. It runs stateless: each
// request gets its own MCP server and transport, and nothing is kept between
// requests.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { checkSourceAccess, postSourceReview, SourceError, SOURCE_USER_TOKEN, type SourceConfig } from "./source.js";
import { z } from "zod";
import {
  FULL_COMMIT_SHA,
  GitHubClientError,
  checkRepoAccess,
  checkUserToken,
  postReviewAsApp,
  type ClientOptions,
  type ReviewComment,
} from "./github.js";

export interface McpConfig {
  appId: string;
  privateKey: string;
  // The GitHub login of the user who sent the request, or null. A request
  // that calls a tool gets 403 before any MCP handling when this is null.
  authenticate(request: Request): Promise<string | null>;
  github?: ClientOptions;
  source?: SourceConfig;
  // One line per tool call: who called it, for which repository or pull
  // request, and the outcome. Never the token.
  log?: (line: string) => void;
}

const side = z.enum(["LEFT", "RIGHT"]);

const comment = z
  .strictObject({
    path: z.string().regex(/\S/, "path must not be blank").describe("File path in the pull request"),
    line: z.int().positive().describe("Line the comment is on, or the last line of a range"),
    side: side.describe("RIGHT for the new version of the file, LEFT for the old"),
    start_line: z.int().positive().optional().describe("First line of a multi-line range"),
    start_side: side.optional().describe("Side of start_line. Needs start_line"),
    body: z.string().regex(/\S/, "comment body must not be blank").describe("Markdown comment"),
  })
  .refine((value) => value.start_side === undefined || value.start_line !== undefined, {
    message: "start_side needs start_line",
  });

const repoField = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "repo must be owner/name")
  .describe("The repository, as owner/name");

const forge = z.enum(["github", "source"]).optional().describe("GitHub by default, source for TanStack Source");
const checkRepoInput = z.strictObject({ repo: repoField, forge });

const submitReviewInput = z.strictObject({
  forge,
  repo: repoField,
  pull_number: z.int().positive().describe("The pull request number"),
  commit_sha: z
    .string()
    .regex(FULL_COMMIT_SHA, "commit_sha must be a full 40- or 64-character commit SHA")
    .describe("The full commit SHA the review was written against"),
  body: z.string().regex(/\S/, "body must not be blank").describe("Markdown summary of the review"),
  comments: z.array(comment).describe("Inline comments. Use [] for none"),
});

type SubmitReviewInput = z.infer<typeof submitReviewInput>;

const DESCRIPTION = `Post as mizcode-reviewer[bot] on GitHub or mizcode-reviewer[app] on TanStack Source. The review is always a COMMENT: it never approves or requests changes.

Posts nothing if the pull request head is no longer commit_sha. If the bot already posted the same review at commit_sha, posts nothing and returns that review.

Success returns {"review_id", "html_url"}. An error returns {"error", "message"} with error one of not_installed, no_access, head_moved (with current_head), github_error or source_error.`;

const CHECK_DESCRIPTION = `Check that the GitHub or TanStack Source app can post a review on the repository for the signed-in user: the bot is installed there and the user can write to it. Call it before reviewing. Posts nothing.

Success returns {"ok": true}. An error returns {"error", "message"} with error one of not_installed (the message has the install link), no_access, github_error or source_error.`;

function result(value: Record<string, unknown>, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError };
}

function errorResult(error: unknown): CallToolResult {
  if (error instanceof GitHubClientError) {
    if (error.code === "head_moved") {
      return result({ error: "head_moved", message: error.message, current_head: error.currentHead }, true);
    }
    if (error.code === "not_installed" || error.code === "no_access") {
      return result({ error: error.code, message: error.message }, true);
    }
    return result({ error: "github_error", message: error.message, status: error.status }, true);
  }
  // fetch throws without an HTTP status when GitHub cannot be reached.
  const cause = (error as Error & { cause?: Error }).cause;
  return result({
    error: "github_error",
    message: `Could not complete the request to GitHub: ${cause?.message ?? (error as Error).message}`,
  }, true);
}

function errorCode(failed: CallToolResult): string {
  return (JSON.parse((failed.content[0] as { text: string }).text) as { error: string }).error;
}

const unauthorized = () => result({ error: "unauthorized", message: "Missing or invalid access token." }, true);

// Copies the known fields only, so nothing else in the input reaches GitHub.
function toComment(input: SubmitReviewInput["comments"][number]): ReviewComment {
  const out: ReviewComment = { path: input.path, line: input.line, side: input.side, body: input.body };
  if (input.start_line !== undefined) out.start_line = input.start_line;
  if (input.start_side !== undefined) out.start_side = input.start_side;
  return out;
}

// login is the user the request came from, or null when the request calls no
// tool. The review posts only if that user can write to the repo.
export function createMcpServer(config: McpConfig, login: string | null, sourceToken?: string): McpServer {
  async function sourceTool(input: z.infer<typeof checkRepoInput> | SubmitReviewInput) {
    if (!sourceToken || !config.source) return unauthorized();
    const submit = "pull_number" in input;
    const where = submit ? `submit_review source ${input.repo}#${input.pull_number}` : `check_repo source ${input.repo}`;
    try {
      if (submit) {
        const posted = await postSourceReview(
          input.repo, input.pull_number, input.commit_sha.toLowerCase(),
          { body: input.body, comments: input.comments.map(toComment) }, sourceToken, config.source,
        );
        config.log?.(`${where} posted ${posted.html_url}`);
        return result({ ...posted });
      }
      await checkSourceAccess(input.repo, sourceToken, config.source);
      config.log?.(`${where} ok`);
      return result({ ok: true });
    } catch (error) {
      const e = error instanceof SourceError ? error : new SourceError("Unexpected Source response.");
      config.log?.(`${where} ${e.code}`);
      return result({ error: e.code, message: e.message, status: e.status, current_head: e.currentHead }, true);
    }
  }

  const server = new McpServer({ name: "mizcode-reviewer", version: "0.0.0" });
  server.registerTool(
    "check_repo",
    { title: "Check repository", description: CHECK_DESCRIPTION, inputSchema: checkRepoInput },
    async (input) => {
      if (input.forge === "source") return sourceTool(input);
      if (login === null) return unauthorized();
      const [owner, name] = input.repo.split("/") as [string, string];
      try {
        await checkRepoAccess(config.appId, config.privateKey, { owner, name }, login, config.github);
        config.log?.(`check_repo ${login} ${input.repo} ok`);
        return result({ ok: true });
      } catch (error) {
        const failed = errorResult(error);
        config.log?.(`check_repo ${login} ${input.repo} ${errorCode(failed)}`);
        return failed;
      }
    },
  );
  server.registerTool(
    "submit_review",
    { title: "Submit review", description: DESCRIPTION, inputSchema: submitReviewInput },
    async (input) => {
      if (input.forge === "source") return sourceTool(input);
      if (login === null) return unauthorized();
      const [owner, name] = input.repo.split("/") as [string, string];
      const where = `${input.repo}#${input.pull_number}`;
      try {
        const posted = await postReviewAsApp(
          {
            appId: config.appId,
            privateKey: config.privateKey,
            repo: { owner, name },
            pullNumber: input.pull_number,
            sha: input.commit_sha.toLowerCase(),
            review: { body: input.body, comments: input.comments.map(toComment) },
            forUser: login,
          },
          config.github,
        );
        config.log?.(`submit_review ${login} ${where} posted ${posted.html_url}`);
        return result({ ...posted });
      } catch (error) {
        const failed = errorResult(error);
        config.log?.(`submit_review ${login} ${where} ${errorCode(failed)}`);
        return failed;
      }
    },
  );
  return server;
}

// authenticate for McpConfig: the request's bearer token must be a user access
// token that our App issued. GitHub confirms that and names the user.
export function githubUserAuth(
  clientId: string,
  clientSecret: string,
  options: ClientOptions = {},
): (request: Request) => Promise<string | null> {
  return async (request) => {
    const match = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "");
    if (!match) return null;
    return checkUserToken(clientId, clientSecret, match[1] as string, options);
  };
}

// True if the JSON-RPC message, or any message in a batch, calls a tool.
function callsTool(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(
    (message) => typeof message === "object" && message !== null && (message as { method?: unknown }).method === "tools/call",
  );
}

// Connecting and listing the tools need no token, so an AI tool that starts
// before the user signs in still shows them. Calling either needs one.
// A missing or bad token gets 403, not 401: on a 401 an MCP client starts
// its own OAuth sign-in against this server, which has none. On a 403
// Claude Code and Codex run their headers helper again and retry the call
// once, with the token the user signed in for after the client connected.
//
// Only POST is served. A GET asks for a stream of server messages, which a
// stateless server never sends, and a Lambda can't hold one open, so it gets
// 405: MCP clients then stop asking.
export async function handleMcpRequest(request: Request, config: McpConfig): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null },
      { status: 400 },
    );
  }
  let login: string | null = null;
  let sourceToken: string | undefined;
  if (callsTool(body)) {
    // A separate scheme prevents Source credentials from reaching GitHub,
    // even on a mismatched tool argument or an older server.
    const authorization = request.headers.get("authorization") ?? "";
    if (authorization.startsWith("Source ")) {
      const token = authorization.slice(7);
      if (config.source && SOURCE_USER_TOKEN.test(token)) sourceToken = token;
    } else {
      login = await config.authenticate(request);
    }
    if (login === null && !sourceToken) {
      return Response.json(
        { error: "unauthorized", message: "Missing or invalid access token. Run review.js login, then call again." },
        { status: 403 },
      );
    }
  }
  const server = createMcpServer(config, login, sourceToken);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody: body });
  } finally {
    await server.close();
  }
}
