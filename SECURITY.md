# Security notes (release snapshot)

## What this package does **not** include

- No `.env` (real keys). Only `.env.example` with empty placeholders.
- No `node_modules` / `dist` / local IDE or agent worktrees.
- No personal absolute paths under `docs/`.
- No git history from the private working copy (fresh `main` commit).

## How secrets are supposed to live

| Secret | Where | Exported in backup? |
|--------|--------|---------------------|
| Provider API keys | Browser IndexedDB (per-request to local server) | Stripped |
| `TAVILY_*` / `DEEPSEEK_*` / `VISION_*` | Server `.env` (optional) | N/A (not in repo) |
| Remote agent bearer | Generated at startup or `HLABS_AGENT_TOKEN` | Not in backups |

## Built-in controls (summary)

- Default bind: loopback; non-loopback requires `HLABS_ALLOW_REMOTE=1`.
- `hostGuard` / `originGuard` against DNS rebinding / CSRF-ish browser calls.
- Remote agent/chat routes: Bearer + timing-safe compare; loopback frictionless.
- Workspace roots: allowlist + realpath + picker endorsement.
- Git panel commit/checkout: loopback + explicit `confirm: true`.
- Sensitive path blocks on write/delete; secret paths unstaged on UI commit.
- `filterSensitiveDiff` fail-closed on unparseable / C-quoted headers.
- Outbound provider URLs: private IP / IPv6-mapped / unspecified `::` / `0.0.0.0` blocked.
- Code mode: ref-counted no-redirect `fetch` guard (no nested restore races).
- Subprocess: process-group kill on timeout/abort.

## Operator checklist before public / LAN use

1. `cp .env.example .env` — leave keys empty unless needed; never commit `.env`.
2. Keep `HOST=127.0.0.1` unless you intentionally set `HLABS_ALLOW_REMOTE=1`.
3. If remote: set a strong `HLABS_AGENT_TOKEN` and store it only in the UI “远程令牌” field.
4. Do not point `HLABS_WORKSPACE_ROOT` at home directories that contain unrelated secrets.
5. Run `npm ci && npm test` on a clean machine before tagging a release.

## Known residual risks (honest)

- Agent tools can still run shell/scripts inside an approved workspace under `full` permission — treat workspace choice as trust boundary.
- Pi SDK network path relies on the process-level fetch guard while Code sessions run; prefer loopback-only for untrusted models.
- `npm audit` may report dev-tool transitive issues (e.g. eslint → brace-expansion); re-check before each release.

Report vulnerabilities privately to the maintainer; do not open public issues with live keys or private repo dumps.
