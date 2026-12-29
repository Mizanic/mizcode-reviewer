import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SERVER_URL } from "../src/relay.js";
import { sourceRepo, urlMatches } from "../src/git.js";
import { home, mockGitHub, newDir, run, sh } from "./helpers.js";

const repo = "acme/widgets";
const sha = "a".repeat(64);
const snapshot = {
  headSha: sha, baseSha: "b".repeat(64), mergeBaseSha: "c".repeat(64), available: true, truncated: false, tooLarge: null,
};
const patch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n";
const rpc = (response: object) => ({ result: { content: [{ type: "text", text: JSON.stringify(response) }] } });
const args = ["gather", "5", "--repo", repo, "--forge", "source"];
const env = { MIZCODE_SOURCE_TOKEN: "tsp_personal" };

function staged(diff = {}) {
  const { calls, options } = mockGitHub([
    rpc({ ok: true }),
    { ...snapshot, state: "open", title: "PR", base: "main", body: "Scope", htmlUrl: "https://source.tanstack.com/@acme/widgets/pull/5", changedFiles: 1 },
    { ...snapshot, patch, ...diff },
    { ...snapshot, files: [{ path: "a", additions: 1, deletions: 1, truncated: false }] },
    [{ path: "a", line: 1, resolved: false, outdated: true, comments: [{ author: "sam", comment: "First" }, { comment: "Second" }] }],
    rpc({ review_id: 81, html_url: "https://source.tanstack.com/@acme/widgets/pull/5#comment-81" }),
  ].map((body) => ({ status: 200, body })));
  const cwd = newDir("source");
  return { calls, options: { ...options, env, cwd, tmpdir: cwd, home: home() } };
}

describe("review.js on Source", () => {
  it("checks access, stages a consistent snapshot and posts via the Source app using the saved forge", async () => {
    const { calls, options } = staged();
    const result = await run(args, options);
    expect(result.code).toBe(0);
    const info = JSON.parse(result.stdout);
    expect(info).toMatchObject({ repo, forge: "source", head_sha: sha, changed_files: 1, additions: 1, deletions: 1, threads_open: 1 });
    expect(readFileSync(info.diff, "utf8")).toBe(patch);
    expect(readFileSync(info.pr_body, "utf8")).toBe("Scope");
    expect(JSON.parse(readFileSync(info.threads, "utf8"))).toEqual([
      { path: "a", line: 1, is_resolved: false, is_outdated: true, author: "sam", excerpt: "First", comment_count: 2 },
    ]);
    const state = readFileSync(join(info.workdir, "state.json"), "utf8");
    expect(state).not.toContain(env.MIZCODE_SOURCE_TOKEN);
    expect(JSON.parse(state)).toMatchObject({ forge: "source", head_sha: sha });
    expect(calls[0]).toMatchObject({
      url: SERVER_URL, headers: { Authorization: "Source tsp_personal" },
      body: { params: { name: "check_repo", arguments: { forge: "source", repo } } },
    });
    expect(calls.slice(1).every((c) => c.url.startsWith("https://source.tanstack.com/api/v1/") && c.method === "GET")).toBe(true);
    const file = join(info.workdir, "findings.json");
    writeFileSync(file, "[]");
    const post = ["post", "--workdir", info.workdir, "--findings-file", file, "--signed-by", "Test/Reader"];
    const dry = await run([...post, "--dry-run"], { ...options, env: {} });
    expect(JSON.parse(dry.stdout)).toMatchObject({ forge: "source", repo, pull_number: 5, commit_sha: sha, comments: [] });
    expect(calls).toHaveLength(5);
    expect((await run(post, { ...options, env: {} })).error?.error).toBe("not_signed_in");
    expect((await run(post, options)).stdout).toBe("https://source.tanstack.com/@acme/widgets/pull/5#comment-81\n");
    expect(calls).toHaveLength(6);
    expect(calls.at(-1)).toMatchObject({
      url: SERVER_URL, headers: { Authorization: "Source tsp_personal" },
      body: { params: { name: "submit_review", arguments: JSON.parse(dry.stdout) } },
    });
  });

  it.each([{ truncated: true }, { available: false }, { tooLarge: "files" }, { baseSha: "e".repeat(64) }, { headSha: "f".repeat(64) }])(
    "refuses a partial or inconsistent Source diff %j", async (diff) => {
      const { options } = staged(diff);
      expect((await run(args, options)).error?.error).toBe("source_error");
    },
  );

  it("never falls through to a GitHub account or a general Source login", async () => {
    const { calls, options } = staged();
    const result = await run(args, { ...options, env: { SRC_TOKEN: "tsp_other" } });
    expect(result.error?.error).toBe("not_signed_in");
    expect(calls).toHaveLength(0);
  });

  it("stops before reading a PR when MCP denies the caller", async () => {
    const { calls, options } = mockGitHub([{ status: 200, body: rpc({ error: "no_access", message: "No write access" }) }]);
    expect((await run(args, { ...options, env })).error?.error).toBe("no_access");
    expect(calls).toHaveLength(1);
  });

  it.each([["5"], ["5", "--repo", repo]])("recognizes a matching Source origin with %j", async (...argv) => {
    const { options, calls } = staged();
    sh(["init", "--quiet"], options.cwd);
    sh(["remote", "add", "origin", "https://source.tanstack.com/acme/widgets.git"], options.cwd);
    expect((await run(["gather", ...argv], { ...options, env: {} })).error?.message).toContain("MIZCODE_SOURCE_TOKEN");
    expect(calls).toHaveLength(0);
  });

  it("distinguishes Source from an identically named GitHub remote", () => {
    expect(sourceRepo("https://source.tanstack.com/acme/widgets.git")).toBe(repo);
    expect(sourceRepo("git@source.tanstack.com:acme/widgets.git")).toBe(repo);
    expect(urlMatches("https://source.tanstack.com/acme/widgets.git", repo)).toBe(false);
    expect(sourceRepo("https://github.com/acme/widgets.git")).toBeUndefined();
    expect(sourceRepo("https://source.tanstack.com.evil.test/acme/widgets.git")).toBeUndefined();
  });
});
