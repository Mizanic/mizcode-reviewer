# mizcode-reviewer

mizcode-reviewer lets your AI coding tool, Claude Code, Codex or OpenCode, publish reviews as `mizcode-reviewer[bot]` on GitHub or `mizcode-reviewer[app]` on [TanStack Source](#tanstack-source). Your AI tool runs the review on your own subscription.

## How it works on GitHub

1. Your AI tool runs the `mizcode-reviewer` skill. The skill's script, `review.js gather`, reads the pull request with your own GitHub sign-in and stages it in a temporary directory.
2. The skill asks the mizcode-reviewer server, through its MCP tool `check_repo`, whether `mizcode-reviewer[bot]` is installed on the repository and you can write to it. If not, the skill stops before reviewing and shows the install link or the reason.
3. Your AI tool writes the review on your machine, with your own AI subscription.
4. The skill sends the review to the server through its MCP tool, `submit_review`, with your GitHub sign-in token.
5. The server asks GitHub whose token it is, and checks again that the bot is installed and you can write to the repository.
6. If the pull request has new commits since the review was written, it posts nothing. Otherwise it posts the review as a comment review from `mizcode-reviewer[bot]`.

The server receives the credential to verify access on each tool call. It does not store it or log it. Your GitHub refresh token stays on your machine.

## Install

You need Node.js 22 or later and git. If you install Node.js after the plugin, restart your AI tool so the plugin can use it. In OpenCode, run `opencode service restart`.

Claude Code, 2.1.292 or later:

```sh
claude plugin install mizcode-reviewer --marketplace Mizanic/mizcode-reviewer
```

Codex:

```sh
codex plugin marketplace add Mizanic/mizcode-reviewer
codex plugin add mizcode-reviewer@mizcode-reviewer
```

OpenCode:

```sh
opencode plugin add 'github:Mizanic/mizcode-reviewer#main::path:skills/mizcode-reviewer'
```

Keep `#main` in the address: without it, npm reads `::path:` as part of the repository name and the install fails.

OpenCode can't run a command to add your sign-in to its requests, so its plugin starts `review.js mcp`, a local MCP server that passes each request on to the mizcode-reviewer server with your sign-in.

The plugin adds the review skill and the connection to the server. Start a new session after you install it.

For GitHub, install the bot on the repositories you want reviewed: https://github.com/apps/mizcode-reviewer/installations/new

In an organization, a repository admin can install the bot on the repositories they administer, unless the organization allows only owners to install apps. Other members see Request instead of Install: GitHub emails the organization's owners, and reviews post once an owner installs it. Until then the skill stops before reviewing and shows the install link.

## TanStack Source

Install [MizCode Reviewer](https://source.tanstack.com/apps/mizcode-reviewer) on the account or organization that owns the repository. Select all repositories or individual ones. Grant the app `contents:read`, `pulls:read`, `issues:read` and `issues:comment`.

Each reviewer needs write access to the repository. Create a separate, expiring [Source personal token](https://source.tanstack.com/docs/tokens) with **Read** access scoped to the repositories you want reviewed. Set `MIZCODE_SOURCE_TOKEN` in the environment of the tool running the skill. For example, in bash before starting the tool, use the Source CLI to request a token for one repository.

```sh
MIZCODE_SOURCE_TOKEN="$(src token create --repo source.tanstack.com/acme/widgets --read --expires 7d --name mizcode-reviewer)"
export MIZCODE_SOURCE_TOKEN
```

The plugin sends this credential to Source to read the PR and to the shared MCP server to authorize each operation. Use a dedicated scoped token. Never supply the app secret or a general CLI login. Revoke the token in Source settings when you stop using the plugin.

Ask for `/mizcode-reviewer 5 --forge source --repo acme/widgets`. Use the **Source PR number**, including on GitHub-synced repositories. The plugin checks the installation and the caller's write access before reviewing and again before posting. It uses Source's writer-only list of CI environments to check permissions without changing anything. It reads no secret values. Only the app token can publish the review.

With a matching Source clone and `src` installed, gather creates an isolated Source workspace at the exact head. Otherwise check the coverage notes. Source must return a complete diff and file list. A review can contain up to 100 inline comments. Source checks the full commit ID on each inline comment. For a summary alone the server checks the head immediately before submission, but Source offers no atomic head condition for that request.

The existing Lambda reads the Source app secret from the SecureString `/mizcode-reviewer/source/app-secret`. Deploy the updated stack before using the Source client. No webhook setup is required.

## Use on GitHub

Ask your AI tool to review a pull request, for example `/mizcode-reviewer 42`.

The first time, the skill shows a code. Open https://github.com/login/device on any device and enter it. The sign-in is saved in `~/.config/mizcode-reviewer/token.json` on your machine, and later reviews skip this step.

Unattended runs, such as `claude -p`, `codex exec` or `opencode run`, work on a machine where you have signed in. Sign in once from an interactive session first: an unattended run can't finish the sign-in, so it shows a code nobody enters and stops without reviewing. CI isn't supported, because no one is signed in there. Don't copy `token.json` to another machine: GitHub accepts each refresh token once, so whichever machine refreshes second is signed out.

To update in Claude Code, refresh the marketplace first. `claude plugin update` alone reports the installed version as the latest:

```sh
claude plugin marketplace update mizcode-reviewer
claude plugin update mizcode-reviewer@mizcode-reviewer
```

To update in Codex:

```sh
codex plugin marketplace upgrade mizcode-reviewer
```

To update in OpenCode, remove the plugin, delete OpenCode's downloaded copy, and add it again. `opencode plugin update` doesn't update plugins installed from GitHub, and adding the plugin again reuses the downloaded copy. `opencode debug paths` shows the cache folder if yours isn't `~/.cache/opencode`.

```sh
opencode plugin remove 'github:Mizanic/mizcode-reviewer#main::path:skills/mizcode-reviewer'
rm -rf ~/.cache/opencode/npm/git-mizcode-reviewer-*
opencode plugin add 'github:Mizanic/mizcode-reviewer#main::path:skills/mizcode-reviewer'
```

Then start a new session.

## Uninstall

Claude Code:

```sh
claude plugin uninstall mizcode-reviewer@mizcode-reviewer
claude plugin marketplace remove mizcode-reviewer
```

Codex:

```sh
codex plugin remove mizcode-reviewer@mizcode-reviewer
codex plugin marketplace remove mizcode-reviewer
```

OpenCode:

```sh
opencode plugin remove 'github:Mizanic/mizcode-reviewer#main::path:skills/mizcode-reviewer'
rm -rf ~/.cache/opencode/npm/git-mizcode-reviewer-*
```

The plugin's sign-in stays on your machine and on GitHub until you remove it:

1. Delete `~/.config/mizcode-reviewer/token.json`.
2. On GitHub, open Settings, then Applications, then the Authorized GitHub Apps tab, and revoke mizcode-reviewer. This ends every token issued to it for you.

The bot stays installed on your repositories. To remove it, uninstall it under Settings, then Applications, then Installed GitHub Apps, or in the organization's Settings under GitHub Apps. Other people on the repository who use mizcode-reviewer lose the bot too.

## The review skill

`skills/mizcode-reviewer/` holds the review method, [SKILL.md](skills/mizcode-reviewer/SKILL.md), and the script it runs:

```sh
node <skill>/scripts/review.js login [--wait]
node <skill>/scripts/review.js gather <pr> [--repo <owner/name>]
node <skill>/scripts/review.js post --workdir <dir> --findings-file <file> [--suspicions-file <file>] --signed-by <label> --dry-run
node <skill>/scripts/review.js cleanup --workdir <dir>
node <skill>/scripts/review.js mcp
```

[packages/review/README.md](packages/review/README.md) is the command contract: every flag, the workdir files, the JSON output and the exit codes.

`skills/mizcode-reviewer/scripts/lib/` is built from `packages/` and committed, so the plugin runs without `npm install`. After changing `packages/review` or `packages/server`, run `npm run build` and commit the result.

## post-review

`packages/server/` also holds `post-review`, a standalone command that posts one review file as the App. The skill does not use it. The build writes it to `packages/server/dist/cli.js`, and it runs from the clone:

```sh
node packages/server/dist/cli.js --app-id <id> --key-file <path> --repo <owner/name> --pr <number> --sha <commit> --review <review.json>
```

`--sha` is the full commit ID the review was written against, with 40 hex digits for SHA-1 or 64 for SHA-256. review.json holds the review:

```json
{
  "body": "Markdown summary",
  "comments": [
    { "path": "src/app.ts", "line": 120, "side": "RIGHT", "start_line": 115, "start_side": "RIGHT", "body": "Markdown comment" }
  ]
}
```

`comments` can be empty. `start_line` and `start_side` are optional and only used for comments on more than one line. The review is always a comment review; it never approves or requests changes.

On success, `post-review` prints `{ "review_id": 123, "html_url": "https://github.com/...#pullrequestreview-123" }` and exits 0. If the App already posted a review at `--sha` with the same body and the same inline comments, `post-review` posts nothing and prints that review's ID and URL. On failure, it prints `{ "error": "...", "message": "..." }` to stderr. The message says what to do next.

| error | When | Exit code | Extra fields |
|---|---|---|---|
| `bad_input` | Bad flags, a missing or invalid key file, or an invalid review.json | 2 | |
| `not_installed` | The App is not installed on the repository | 1 | |
| `github_error` | GitHub refused the request or could not be reached | 1 | `status`, when GitHub answered |
| `head_moved` | The pull request head is not `--sha` | 3 | `current_head` |

## Status

Early development.

## License

[FSL-1.1-ALv2](LICENSE.md)
