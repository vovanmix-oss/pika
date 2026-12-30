# Architecture

Pika is a local GitHub App webhook server and multi-step code/review orchestrator built with Bun and TypeScript. It binds to `127.0.0.1` by default, accepts signed GitHub webhooks, manages isolated git workspaces, delegates coding runs to Claude Code CLI (`claude -p`), and runs multi-role LLM review passes.

## Module Map

| Path | Responsibility |
| --- | --- |
| `src/agent.ts` | Main Bun HTTP server (`Bun.serve`) listening on `HOST` (`127.0.0.1`) and `PORT`. Rejects unsigned/malformed requests pre-body, enforces `PIKA_ALLOWLIST` and optional `PIKA_REPO_ALLOWLIST`, and routes jobs into the concurrency queue. |
| `src/webhook.ts` | Validates `X-Hub-Signature-256` HMAC signatures using `GITHUB_WEBHOOK_SECRET` and extracts normalized event contexts. |
| `src/concurrency.ts` | Bounded task queue enforcing `PIKA_MAX_CONCURRENCY` and per-branch serialization with superseded-task cancellation. |
| `src/workflows.ts` | Dispatches `#pika code` (sandboxed `claude -p`) and `#pika review` (immutable `prompts/review/<role>.md` system prompts + untrusted user context). |
| `src/review-architect.ts` | Runs tool-calling review passes (`search_codebase`, `get_repo_map`, `read_file`, `submit_review`) confined strictly to regular non-sensitive workspace files. |
| `src/workspace.ts` | Creates, updates, strictly allowlist-validates `.git/config`, scans staged diffs for secrets/unsafe entries (including gitlinks), and scrubs tokens in isolated clones under `AGENT_WORKSPACES_ROOT` (`~/.agent_workspaces`). |
| `src/github.ts` | GitHub App JWT authentication (`GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`), repo- and permission-scoped installation tokens, command parsing, comments, and PR operations. |
| `src/llm.ts` | OpenAI-compatible client wrapper for reviewer endpoints (`REVIEWER_*`, falling back to `LLM_*`). |
| `src/repomap.ts` | `web-tree-sitter` PageRank repository symbol map generator (grammars fetched by `scripts/fetch-grammars.ts`). |
| `src/context.ts`, `src/path-utils.ts` | AST signature/import helpers and strict path-containment/ref-validation utilities preventing traversal or symlink escapes. |
| `src/spawn.ts` | Bounded-output subprocess execution helper with process-group timeouts and `buildSafeSubprocessEnv()` credential stripping. |
| `src/pika-service.ts` | macOS `launchd` manager (`install`, `uninstall`, `restart`, `update`, `reset`). Manages optional `cloudflared` binary in `~/.pika/bin` only when `PIKA_ENABLE_CLOUDFLARED=1`. |
| `src/repl.ts` | Parses and Zod-validates `.pika.yml` from `origin` default/base branch and executes setup commands under stall and wall-clock timeouts (`REPL_TIMEOUT_MS`). |
| `src/config.ts`, `src/types.ts` | Environment parsing, permission checks, allowlist handling (`PIKA_ALLOWLIST`, `PIKA_REPO_ALLOWLIST`), error scrubbing, and shared types. |

## Request & Execution Flow

1. A reverse proxy or tunnel forwards GitHub webhook `POST` requests to `http://127.0.0.1:$PORT`.
2. `src/agent.ts` and `src/webhook.ts` reject malformed signature headers pre-body, verify HMAC-SHA256, and filter repositories (`PIKA_REPO_ALLOWLIST`) and users/authors (`PIKA_ALLOWLIST`).
3. `src/concurrency.ts` queues the job respecting `PIKA_MAX_CONCURRENCY`.
4. `src/workspace.ts` prepares an isolated clone under `~/.agent_workspaces` with hooks, `fsmonitor`, `ext::`, and credential helpers disabled, and validates `.git/config` against a strict INI allowlist before every host-side git call.
5. `src/workflows.ts` executes either a sandboxed Claude Code pass (isolated ephemeral `CLAUDE_CONFIG_DIR` or `PIKA_CLAUDE_CONFIG_DIR`, personal `~/.claude`/`~/.claude.json` denied, workspace `.git` read-only) or read-only multi-role review passes and posts sanitized results via `src/github.ts`.

## Invariants & Security Boundaries

- **Network decoupling**: `src/agent.ts` is a plain HTTP server bound to loopback (`127.0.0.1`). Any reverse proxy or tunnel works; `cloudflared` is strictly opt-in (`PIKA_ENABLE_CLOUDFLARED=1`).
- **Always install the agent plist**: `pika-service install` writes and loads `com.pika.agent.plist` unconditionally; `com.pika.tunnel.plist` is managed only when `PIKA_ENABLE_CLOUDFLARED=1`.
- **Verified binary downloads**: Automated `cloudflared` download installs strictly under `~/.pika/bin` and requires a 64-character hex `PIKA_CLOUDFLARED_SHA256`.
- **Credential & workspace confinement**: Subprocess environments are stripped via `buildSafeSubprocessEnv()`, installation tokens are scoped per repository (`ro` for reviews, `rw` for code pushes), macOS `sandbox-exec` confines `claude -p` (read-only `<ws>/.git`, isolated `CLAUDE_CONFIG_DIR`, narrow toolchain/cache reads, exact-port localhost pinning for `ANTHROPIC_BASE_URL`, denied `~/.claude`/`~/.claude.json`/`~/.gemini`/`~/.codex`/`~/.cursor`/`~/.antigravity`/`~/.local/share/{opencode,cursor-agent}`/`~/.local/state` and Keychain by default), and host-side git operations allowlist-validate `.git/config` with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1` while blocking staged AI/IDE execution configs (`.mcp.json`, `.claude/`, `.gemini/`, `.codex/`, `.cursor/`, `.vscode/{tasks,settings}.json`).
- **Key env vars**: `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `PIKA_ALLOWLIST`, `PIKA_REPO_ALLOWLIST`, `CLAUDE_CODE_TIMEOUT_MS`, `CLAUDE_CODE_OAUTH_TOKEN`, `PIKA_CLAUDE_CONFIG_DIR`, `PIKA_ALLOW_KEYCHAIN`, `LLM_API_BASE`, `LLM_API_KEY`, `LLM_MODEL_NAME`, `REVIEWER_API_BASE`, `REVIEWER_API_KEY`, `REVIEWER_MODEL_NAME`, `HOST`, `PORT`, `AGENT_WORKSPACES_ROOT`, `PIKA_MAX_CONCURRENCY`, `PIKA_ENABLE_CLOUDFLARED`, `PIKA_TUNNEL_NAME`, `PIKA_CLOUDFLARED_SHA256`.
