<p align="center">
  <img src="assets/pika-m.png" width="250" alt="Pika Logo">
</p>

# Pika — Local GitHub AI Agent

An event-driven, headless TypeScript daemon that receives GitHub Webhooks for `#pika code` and `#pika review` tags on Issues and Pull Requests, then orchestrates Claude Code CLI (`#pika code`) and multi-role LLM reviewers (`#pika review`) in isolated workspaces.

**Philosophy:** Zero exposed network ports (bound to `127.0.0.1` behind a reverse proxy or optional Cloudflare Tunnel), instantaneous event-driven response times, and fail-closed authorization. Only allowlisted users (and optionally allowlisted repositories) can trigger Pika. See [AGENTS.md](./AGENTS.md) for our type-safety philosophy.

---

## Authorization

To authorize Pika, create a **GitHub App**:
1. Go to **Settings > Developer settings > GitHub Apps > New GitHub App**.
2. Disable **Webhook > Active** temporarily until you get your Cloudflare Tunnel URL.
3. Grant **Read & Write** permissions for: `Issues`, `Pull requests`, and `Contents`.
4. Subscribe to the `Issue comment`, `Issues`, `Pull requests`, and `Pull request review comments` webhook events.
5. Generate a Private Key, note your App ID, and set a Webhook Secret.
6. Install the App on your desired repositories.
7. Copy these details into your `.env` file.

---

## Requirements

- **Bun** (runtime)
- **Claude Code CLI (`claude`)** on `PATH` (for `#pika code`)
- **Local LLM (or OpenAI-compatible) server** reachable at `REVIEWER_API_BASE` / `LLM_API_BASE` (for `#pika review`)
- **Git** and **ripgrep (`rg`)**
- **Reverse proxy or tunnel** (optional `cloudflared` support via `PIKA_ENABLE_CLOUDFLARED=1`)
- **macOS** (for `launchd` and `sandbox-exec` confinement; can run manually on Linux)

---

## Quick Start

1. **Clone and configure**

   ```bash
   cd pika
   cp .env.example .env
   chmod 600 .env
   # Edit .env: set GITHUB_APP_ID, GITHUB_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET, and PIKA_ALLOWLIST
   ```

2. **Run manually**

   ```bash
   bun install
   bun start
   ```

3. **Install & Start 24/7 Services**

   ```bash
   bun run service install
   ```

   *Installs and starts `com.pika.agent` on `127.0.0.1:$PORT` under `launchd`. Set `PIKA_ENABLE_CLOUDFLARED=1` (and `PIKA_CLOUDFLARED_SHA256` if downloading `cloudflared` into `~/.pika/bin`) to also configure `com.pika.tunnel`.*

   Other commands: `uninstall`, `restart`, `update` (git pull + restart)

---

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `GITHUB_APP_ID` | Yes | Your GitHub App ID |
| `GITHUB_PRIVATE_KEY` | Yes | Your App's RSA Private Key (use \n for line breaks if inline) |
| `GITHUB_WEBHOOK_SECRET` | Yes | Secret string for verifying webhook HMAC signatures (required; server fails closed if unset) |
| `HOST` | No | Bind host for the local webhook server (default: `127.0.0.1`) |
| `PORT` | No | Port for the local webhook server (default: 3000) |
| `PIKA_ALLOWLIST` | Yes | Comma-separated GitHub usernames allowed to trigger `#pika`. **Required.** If empty, the agent denies all requests (fail closed). |
| `PIKA_REPO_ALLOWLIST` | No | Optional comma-separated `owner/repo` slugs allowed to trigger `#pika`. If non-empty, webhooks for unlisted repos are ignored. |
| `AGENT_WORKSPACES_ROOT` | No | Override workspace root (default: `~/.agent_workspaces`) |
| `PIKA_MAX_CONCURRENCY` | No | Global concurrency limit for parallel agent runs (default: 2). |
| `CLAUDE_CODE_OAUTH_TOKEN` | Recommended (macOS) | Claude Code auth token (from `claude setup-token`). On macOS the Seatbelt sandbox blocks Keychain access and personal `~/.claude`/`~/.claude.json` by default, so `claude -p` needs this or `ANTHROPIC_API_KEY`. |
| `PIKA_CLAUDE_CONFIG_DIR` | No | Optional dedicated `CLAUDE_CONFIG_DIR` for `#pika code` (must be separate from `~/.claude`, `$HOME`, and the workspace). Defaults to a fresh ephemeral `0700` temp directory deleted after each run. Needed if opting into `PIKA_ALLOW_KEYCHAIN=1` with `CLAUDE_CONFIG_DIR=~/.pika-claude claude login`. |
| `PIKA_ALLOW_KEYCHAIN` | No | Set to `1` to let sandboxed `claude -p` reach the macOS Keychain (Keychain-based login). Not recommended: prompt-injected agents could read other Keychain items trusted by `/usr/bin/security`. |
| `CLAUDE_CODE_TIMEOUT_MS` | No | Timeout in ms for `claude -p` subprocess on `#pika code` (default: `1800000` / 30 min). |
| `LLM_API_BASE` | No | Base URL for your OpenAI-compatible server (default: `http://localhost:8000/v1`) |
| `LLM_API_KEY` | No | API key for your OpenAI-compatible server (default: `EMPTY`) |
| `LLM_MODEL_NAME` | No | Default model name (default: `Qwen/Qwen2.5-Coder-32B-Instruct`) |
| `REVIEWER_*` | No | Optional reviewer overrides: `REVIEWER_API_BASE`, `REVIEWER_API_KEY`, `REVIEWER_MODEL_NAME` (fall back to `LLM_*`). |
| `PIKA_ENABLE_CLOUDFLARED` | No | Set to `1` in `pika-service install` to configure an optional `cloudflared` LaunchAgent. |
| `PIKA_TUNNEL_NAME` | No | Cloudflare tunnel name when `PIKA_ENABLE_CLOUDFLARED=1` (default: `pika-tunnel`). |
| `PIKA_CLOUDFLARED_SHA256` | No | Required 64-char SHA-256 digest when auto-downloading `cloudflared` into `~/.pika/bin`. |

---

## Commands

### `#pika code [optional prompt]`

- **On an Issue:** Provisions workspace at `~/.agent_workspaces/<repo>/<branch>`. Uses a branch linked via "Closes #N" / "Fixes #N" if found, otherwise `pika/issue-<N>`. Runs setup commands from `.pika.yml` (loaded from `origin` default branch), invokes Claude Code CLI (`claude -p`), scans staged diffs for secrets, commits, pushes, creates a PR if none exists, and posts a comment.
- **On a PR:** Uses the PR's head branch, provisions workspace, loads `.pika.yml` from `origin/<base>`, invokes Claude Code CLI, commits and pushes to the PR branch, then posts a confirmation comment.

### `#pika review [optional roles] [optional prompt]`

- Provisions the branch workspace using a read-only (`contents: 'read'`) repo-scoped token. For issues, requires a linked PR (via "Closes #N"). Runs parallel role reviewers (`security`, `performance`, `architect`, `quality`, `test`) with immutable system prompts from `prompts/review/<role>.md` and read-only codebase tools, then posts the synthesized Markdown review.

---

## Architecture

- **Event-Driven Server:** Uses `Bun.serve` on `127.0.0.1` to receive and validate signed webhook payloads.
- **Dynamic Scoped Auth:** Generates short-lived, repository-scoped Installation Access Tokens (`contents: 'read'` for reviews, `contents: 'write'` for code pushes) via JWTs and scrubs `.git/config` URLs at rest.
- **Zero Exposure:** Bound to loopback (`127.0.0.1`) behind your reverse proxy or optional `cloudflared` tunnel.
- **Workspaces:** Branch-based at `~/.agent_workspaces/<repo_slug>/<branch_slug>` (`0700` permissions) with git hooks, `fsmonitor`, `ext::` protocol, and credential helpers disabled. Workspace `.git` is mounted read-only inside the macOS Seatbelt sandbox, and host-side git operations strictly allowlist-validate `.git/config` before running. Uses `git add -A` followed by staged diff secret scanning (blocking symlinks, gitlinks/submodules, `.github/workflows/`, `.gitmodules`, `.pika.yml`, `.mcp.json`, `.claude/`, `.gemini/`, `.codex/`, `.cursor/`, and `.vscode/{tasks,settings}.json`) before committing.
- **Concurrency:** Global limit controlled by `PIKA_MAX_CONCURRENCY` (default: 2). Keyed by `repo/branch`—parallel across different branches within limit, sequential (aborting superseded runs) on the same branch.
- **Timeouts:** `.pika.yml` setup commands enforce both stall and `REPL_TIMEOUT_MS` wall-clock limits; `claude -p` enforces `CLAUDE_CODE_TIMEOUT_MS`.
- **Prompts:** Immutable role system prompts for `#pika review` live under `prompts/review/` (`architect.md`, `performance.md`, `quality.md`, `security.md`, `test.md`), keeping untrusted PR/diff/`AGENTS.md` content strictly in `user` messages.
- **PR linking:** Case-insensitive match for `Closes #N`, `Fixes #N`, `Resolves #N` in PR body.
- **Limitation:** Cross-repository fork PRs are blocked for security.

---

## LLM & Agent Execution

- **Code execution (`#pika code`):** Runs `claude -p --strict-mcp-config --setting-sources user` inside a stripped environment with an isolated ephemeral `CLAUDE_CONFIG_DIR` (or `PIKA_CLAUDE_CONFIG_DIR`), never reading or writing your personal `~/.claude`, `~/.claude.json`, `~/.gemini`, `~/.codex`, `~/.cursor`, `~/.antigravity`, broad `~/.local`/`~/Library/Caches`, or unrelated localhost ports (when `ANTHROPIC_BASE_URL` targets localhost, only that exact port is opened), and confined by a macOS `sandbox-exec` Seatbelt profile with read-only workspace `.git` when available.
- **Code review (`#pika review`):** Calls OpenAI-compatible tool-calling models configured via `REVIEWER_API_BASE` / `REVIEWER_MODEL_NAME` (falling back to `LLM_*`).

**Private repos:** The agent automatically generates scoped installation tokens to clone and push via transient HTTPS git headers. No extra credential setup needed.

---

## pika-service (macOS)

Manage the agent with the `pika-service` CLI:

| Command | Description |
|---------|-------------|
| `pika-service install` | Install as a launchd service (start on boot, auto-restart), start now |
| `pika-service uninstall` | Stop and remove the service |
| `pika-service restart` | Restart the service |
| `pika-service update` | `git fetch` + `reset --hard origin/main` and restart |
| `pika-service reset <owner>/<repo>/<branch>` | Wipe a workspace (e.g. `octocat/hello-world/feature-branch`) |

Run `bun link` to make `pika-service` available on your PATH.

---

## Files

```
pika/
├── src/
│   ├── agent.ts            # Entry point, HTTP webhook server
│   ├── concurrency.ts      # Bounded per-branch task queue
│   ├── config.ts           # Env loader, subprocess env scrubber, error sanitizer
│   ├── context.ts          # web-tree-sitter AST signature & import extraction
│   ├── github.ts           # GitHub REST/GraphQL client + scoped JWT token auth
│   ├── llm.ts              # OpenAI-compatible reviewer tool-calling client
│   ├── path-utils.ts       # Workspace path containment & git ref validation
│   ├── pika-service.ts     # macOS launchd service manager CLI
│   ├── repl.ts             # .pika.yml validation & stall/wall-clock monitor
│   ├── repomap.ts          # AST-backed PageRank repository map
│   ├── review-architect.ts # Read-only tool-calling review loop
│   ├── spawn.ts            # Bounded-output async subprocess runner
│   ├── types.ts            # Shared types, interfaces, enums
│   ├── webhook.ts          # HMAC-SHA256 verification & payload extraction
│   ├── workflows.ts        # #pika code and #pika review orchestration
│   └── workspace.ts        # Git workspace provisioning & staged secret guard
├── prompts/
│   └── review/             # Immutable system prompts for multi-role reviewers
├── AGENTS.md               # Philosophy: absolute safety in strong types
├── .env.example
└── README.md
```

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — module map, webhook execution flow, service lifecycle, and security invariants.
- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, typecheck/test commands, conventions, and PR checklist.
