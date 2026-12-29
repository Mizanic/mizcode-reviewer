import { describe, expect, it, vi } from "vitest";
import { handleMcpRequest } from "../src/mcp.js";
import { checkSourceAccess, postSourceReview } from "../src/source.js";
import type { Review } from "../src/github.js";

const repo = "acme/widgets";
const sha = "a".repeat(64);
const user = "tsp_reader";
const bot = "mizcode-reviewer[app]";
const install = {
  installId: "12345678-1234-1234-1234-123456789012", app: { slug: "mizcode-reviewer" },
  actions: ["issues:read", "issues:comment", "pulls:read"],
};
const allowed = [{ items: [] }, [install], { token: "tsi_install" }, { username: bot }];
const head = { headSha: sha, state: "open" };
const empty = { timeline: [], next: null };
const review: Review = {
  body: "Review",
  comments: [
    { path: "a.ts", line: 3, start_line: 1, side: "RIGHT", body: "New" },
    { path: "b.ts", line: 4, side: "LEFT", body: "Old" },
  ],
};

function fixture(...responses: unknown[]) {
  const calls: { url: string; auth: string | null; method: string; body?: unknown }[] = [];
  const request: typeof fetch = async (url, init) => {
    expect(init?.redirect).toBe("error");
    calls.push({
      url: String(url), auth: new Headers(init?.headers).get("authorization"), method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const data = responses.shift();
    if (data === undefined) throw new Error("unexpected request");
    return data instanceof Response ? data : Response.json(data);
  };
  const config = { secret: "tsk_private", fetch: request };
  const submit = (input = review) => postSourceReview(repo, 5, sha, input, user, config);
  return { calls, config, submit };
}

describe("TanStack Source app", () => {
  it("checks the requester's write access before minting the app token, then submits a single pinned comment review", async () => {
    const { submit, calls } = fixture(...allowed, head, empty, [], head, { id: 81, state: "COMMENTED" });
    expect(await submit()).toEqual({ review_id: 81, html_url: "https://source.tanstack.com/@acme/widgets/pull/5#comment-81" });
    expect(calls.slice(0, 3).map((c) => [c.auth, c.url.split("/v1/")[1]])).toEqual([
      ["Bearer tsp_reader", "repos/acme/widgets/ci/environments"],
      ["Bearer tsp_reader", "repos/acme/widgets/apps"],
      ["Bearer tsk_private", `app/installs/${install.installId}/token`],
    ]);
    expect(calls.slice(3).every((c) => c.auth === "Bearer tsi_install")).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    expect(calls.at(-1)).toMatchObject({
      url: "https://source.tanstack.com/api/v1/repos/acme/widgets/pulls/5/reviews",
      body: {
        verdict: "commented", body: expect.stringContaining(sha),
        comments: [
          { path: "a.ts", line: 3, startLine: 1, side: "new", commitId: sha, body: "New" },
          { path: "b.ts", line: 4, side: "old", commitId: sha, body: "Old" },
        ],
      },
    });
  });

  it.each([401, 403, 404, 503])("fails closed on requester HTTP %i without exposing the response", async (status) => {
    const { calls, submit } = fixture(new Response("tsp_reader", { status }));
    const error = await submit().catch((e: Error) => e);
    expect(error).toMatchObject({ code: status === 401 ? "unauthorized" : status === 503 ? "source_error" : "no_access" });
    expect(String(error)).not.toContain(user);
    expect(calls).toHaveLength(1);
  });

  it("refuses an unrelated installation or identity and never posts as the caller", async () => {
    const missing = fixture({ items: [] }, []);
    await expect(missing.submit()).rejects.toMatchObject({ code: "not_installed" });
    expect(missing.calls).toHaveLength(2);
    const wrong = fixture(...allowed.slice(0, 3), { username: "caller" });
    await expect(wrong.submit()).rejects.toThrow(/identity/);
    expect(wrong.calls.at(-1)?.url).toMatch(/\/user$/);
    await expect(checkSourceAccess(repo, "tsi_install", wrong.config)).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("refuses to publish drafts from another session", async () => {
    const { submit, calls } = fixture(...allowed, head, empty, [{ id: 1 }]);
    await expect(submit()).rejects.toThrow(/drafts/);
    expect(calls.at(-1)?.url).toMatch(/drafts$/);
  });

  it("rechecks the head immediately before a summary-only review", async () => {
    const moved = "b".repeat(64);
    const { submit, calls } = fixture(...allowed, head, empty, [], { ...head, headSha: moved });
    await expect(submit({ body: "All clear", comments: [] })).rejects.toMatchObject({ code: "head_moved", currentHead: moved });
    expect(calls.some((c) => c.url.endsWith("/reviews"))).toBe(false);
  });

  it("recognizes an inline anchor refused because of a concurrent push without reposting", async () => {
    const { submit, calls } = fixture(...allowed, head, empty, [], head, new Response(null, { status: 422 }), { ...head, headSha: "c".repeat(64) });
    await expect(submit()).rejects.toMatchObject({ code: "head_moved" });
    expect(calls.filter((c) => c.url.endsWith("/reviews"))).toHaveLength(1);
  });

  it("finds the same app review across timeline pages, ignoring comment order but distinguishing changed findings", async () => {
    const first = fixture(...allowed, head, empty, [], head, { id: 81, state: "COMMENTED" });
    await first.submit();
    const comment = (first.calls.at(-1)?.body as { body: string }).body;
    const entry = { id: 81, author: bot, review: "commented", comment };
    const page = { timeline: [{ ...entry, author: "someone-else" }], next: "x&y" };
    const second = fixture(...allowed, head, page, { timeline: [entry], next: null });
    expect((await second.submit({ ...review, comments: review.comments.toReversed() })).review_id).toBe(81);
    expect(second.calls.at(-1)?.url).toMatch(/issues\/5\?cursor=x%26y$/);
    const third = fixture(...allowed, head, { timeline: [entry] }, [], head, { id: 82, state: "COMMENTED" });
    expect((await third.submit({ ...review, comments: [] })).review_id).toBe(82);
  });

  it("rejects unrepresentable reviews before contacting Source", async () => {
    const { submit, calls } = fixture();
    await expect(submit({ ...review, comments: Array(101).fill(review.comments[0]) })).rejects.toThrow(/100/);
    await expect(submit({ ...review, comments: [{ ...review.comments[0]!, start_side: "LEFT" }] })).rejects.toThrow(/same-side/);
    expect(calls).toHaveLength(0);
  });

  it("binds the credential to the forge on the existing MCP tools and keeps it out of logs", async () => {
    const { config, calls } = fixture(...allowed, new Response(null, { status: 403 }));
    const authenticate = vi.fn(async () => "github-user");
    const log = vi.fn();
    async function rpc(name: string, args: object, auth = "Source tsp_reader") {
      const req = new Request("https://example.org/mcp", {
        method: "POST", headers: { Authorization: auth, Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const response = await handleMcpRequest(req, { appId: "1", privateKey: "", authenticate, source: config, log });
      return response.text();
    }
    expect(await rpc("check_repo", { repo, forge: "source" })).toContain("ok");
    expect(await rpc("submit_review", { repo, forge: "source", pull_number: 5, commit_sha: sha, ...review })).toContain("no_access");
    expect(await rpc("check_repo", { repo })).toContain("unauthorized");
    expect(authenticate).not.toHaveBeenCalled();
    expect(await rpc("check_repo", { repo, forge: "source" }, "Bearer github-user")).toContain("unauthorized");
    expect(calls).toHaveLength(5);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/tsp_|tsk_|tsi_/);
  });
});
