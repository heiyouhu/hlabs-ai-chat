# HLabs — Local AI Chat Application

Current release: **V2.7.0**. A ChatGPT-style local web app that talks to any
OpenAI-compatible provider you configure in the browser, with optional web
search (Tavily), image analysis, browser-local memory, and a permission-gated
**Code** mode (embedded DeepSeek Harness overlay).

> Note: the legacy **Work Agent** (`src/agent/*`, `routes/agent.ts`, `public/app-agent.js`)
> was removed; remaining references in historical `docs/reports/` are kept for audit only.

## Features

- 💬 **Chat** — Streaming conversation against user-configured custom providers
- 📚 **Knowledge Base (RAG)** — Upload PDF / DOCX / TXT / MD documents; they are
  parsed and chunked in the browser, embedded via an OpenAI-compatible
  `/embeddings` endpoint (BM25 keyword retrieval as the no-config fallback),
  and mounted conversations retrieve the top-k relevant chunks into every turn
  with a collapsible「检索依据」list under the reply. Type `@` in the composer to
  mount a document, and switch the per-conversation pill between **检索**
  (relevance-ranked chunks) and **全文** (whole documents, no ranking filter —
  truncated from the end and labelled 已截断 when they do not fit)
- 🧠 **Deep Thinking** — Reasoning depth follows the model's catalog levels when known (otherwise off / high / max)
- 🖼️ **Image Analysis** — Uploaded images are described by a vision model, then injected as context
- 📄 **PDF / DOCX attachments** — Drop a PDF (or DOCX) into the composer and its text is
  extracted in the browser (the KB's vendored pdf.js, CJK-aware) and attached to the message
  for the model to read, alongside plain text/code files (per-attachment 60k chars / 120k
  total, longer is truncated and labelled). A PDF with no text layer (a scan) is refused
  with a hint — no OCR
- 🔍 **Web Search** — In auto mode the model itself decides whether a question needs live
  data (it is asked with the current date and told to search when unsure); multi-round Tavily
  agent with query refinement. The switch is the **智能搜索** toggle next to the composer —
  there is no settings page for it — and an empty Tavily key falls back to the server's
  `TAVILY_API_KEY`
- 🎓 **Deep Research** — armed from the `+` menu (one-shot, like ChatGPT), the turn first
  asks up to three clarifying questions (answer inline or skip), then runs a multi-round
  research loop — plan sub-questions, search, read, decide where the gaps are — drafts a
  report outline (shown live in the process timeline) and streams a structured, citation-cited
  long report. Two presets: **快速** (~2 rounds, ~2 min) and **深入** (default 5 rounds,
  ~6 min budget); rounds / budget / report length are tunable via `HLABS_RESEARCH_DEEP_ROUNDS`,
  `HLABS_RESEARCH_TIME_BUDGET_MS`, `HLABS_RESEARCH_REPORT_MAX_TOKENS`. Requires web search
  to be configured; runs are best-effort — an exhausted budget or a search outage degrades
  to a report on what was gathered rather than failing the turn
- ⌨️ **Prompt library** — Save prompts in Settings → Prompt library and recall them with a
  `/command` in the composer; `{{variables}}` in the body open a fill-in form before the text
  lands in the input (never auto-sent). Stored as a settings row, so prompts sync across
  devices and travel with export/import
- 🧭 **Per-model context budget** — The prompt is trimmed against the selected model's own
  context window (client-configured length → models.dev catalog → fixed fallback) instead of
  one fixed budget for every model, and each reply shows how full the context was
- 🔌 **Local model discovery** — Settings → Model settings → 发现本地模型 probes a running
  Ollama or LM Studio on this machine and imports the models it serves (re-running merges;
  hand-added models and edited fields are kept)
- 📡 **Provider model fetch** — Settings → Model settings → 拉取模型 (the ↻ button in the
  panel header) asks the configured provider itself (`GET {Base URL}/models`, same
  credentials and SSRF gate as chat) and imports the models it serves, together with
  whatever metadata the gateway publishes (context window / output cap / input
  modalities); the gaps are filled from the public models.dev catalog. Saving a
  brand-new provider with no models yet fetches once automatically; re-running merges
  and never overwrites a hand-edited field
- ✍️ **Manual model entry with 智能配置** — when a provider's model list cannot be
  fetched (or a model is missing from it), 添加模型 opens a form where 智能配置 fills
  the context window / output cap / input types from the public catalog as soon as you
  type a model ID; turn it off to fill everything by hand
- 💻 **Code** — Top-level mode that loads the embedded DeepSeek Harness Web GUI into a
  full-screen sandboxed overlay, with a loading/error card and a retry control; the harness
  child process and its lifecycle are managed by HLabs (see [Code Mode](#code-mode-deepseek-harness))
- 🗂️ **Projects (folders)** — A project carries a standing system prompt and a set of
  bound knowledge-base documents, applied to every conversation inside it; the sidebar
  switcher scopes history to the folder, and new chats inherit it
- 🔎 **Full-text search** — ⌘/Ctrl+K searches every conversation's message bodies (not just
  the loaded page), newest first, with `folder:名称` to scope it to one project
- 📊 **Usage & cost** — Per-reply token counts from the provider's own `usage` report, per-model
  totals in Settings → Usage, and a cost estimate from public models.dev prices (or your own
  per-model unit price when the catalog is unreachable)
- 📜 **Local-first History** — Conversations, images, and memories live in IndexedDB; search with ⌘/Ctrl+K
- 📦 **Data Management** — JSON import/export with secrets stripped; storage usage and reset controls
- 🎨 **Light Theme** — Pure-white, matching the logo (dark theme is not offered in V2)
- 🖼️ **Image Compression** — Uploaded images are downscaled (≤1568px, JPEG ~0.85) before they enter IndexedDB
- 🎨 **Pure Frontend** — Static HTML/CSS/JS, no build step

## Quick Start

```bash
npm install
cp .env.example .env   # optional — the app runs without any env config
npm run dev
```

Open **http://localhost:3001**, then add a provider under
**设置 → 模型设置 → 添加供应商** (Base URL + API key + model ids). All model
traffic uses the provider you configure in the browser; keys are stored in
IndexedDB, sent only to your own local server per request, and never exported
in backups.

## Requirements

- **Node.js 22.19+** (Code mode embeds the DeepSeek Harness, which requires the same)
- No server-side API keys required. Optional: `TAVILY_API_KEY` for web search,
  `DEEPSEEK_*` (server-side fallback provider), `VISION_*` (dedicated vision model).

## Configuration

| Variable                                                    | Description                                                                                                                                                                                                                                                                                                                                                                | Default                        |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `HOST`                                                      | Bind address                                                                                                                                                                                                                                                                                                                                                               | `127.0.0.1`                    |
| `PORT`                                                      | Server port                                                                                                                                                                                                                                                                                                                                                                | `3001`                         |
| `LOG_LEVEL`                                                 | `debug` / `info` / `warn` / `error`                                                                                                                                                                                                                                                                                                                                        | `info`                         |
| `RATE_LIMIT_MAX`                                            | Non-loopback API requests allowed per IP per 60s window                                                                                                                                                                                                                                                                                                                    | `300`                          |
| `TAVILY_API_KEY`                                            | Server-side Tavily search key (web search)                                                                                                                                                                                                                                                                                                                                 | —                              |
| `DEEPSEEK_BASE_URL` / `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` | Optional server-side fallback provider                                                                                                                                                                                                                                                                                                                                     | —                              |
| `VISION_BASE_URL` / `VISION_API_KEY` / `VISION_MODEL`       | Vision model for image description                                                                                                                                                                                                                                                                                                                                         | falls back to default provider |
| `HLABS_CODE_MODE_ENABLED`                                   | Enable Code mode (embedded DeepSeek Harness overlay)                                                                                                                                                                                                                                                                                                                       | `true`                         |
| `HLABS_DSH_HOME`                                            | Isolated data home of the embedded harness (never shares `~/.dsh`)                                                                                                                                                                                                                                                                                                         | `<HLabs>/.dsh-home`            |
| `HLABS_DSH_NO_INHERIT`                                      | `1` skips the one-time config/credential inheritance from `~/.dsh`                                                                                                                                                                                                                                                                                                         | inherit once                   |
| `HLABS_DSH_DISABLED`                                        | `1` skips booting the embedded harness; the Code overlay shows "未启用" (greying out the Code entry itself is `HLABS_CODE_MODE_ENABLED=0`'s job, not this flag's)                                                                                                                                                                                                          | disabled                       |
| `HLABS_DSH_BIN`                                             | Absolute path of a `dsh` CLI entry (`bin.js`); overrides the vendored default                                                                                                                                                                                                                                                                                              | `dsh/apps/cli/lib/bin.js`      |
| `HLABS_DSH_AGENT_TEAM`                                      | `0` disables the experimental Agent Teams (团队) layer in Code mode                                                                                                                                                                                                                                                                                                        | enabled                        |
| `HLABS_DSH_LLM_BASE_URL`                                    | OpenAI-compatible gateway whose `/models` list is synced into the Code-mode model picker on boot                                                                                                                                                                                                                                                                           | —                              |
| `HLABS_DSH_LLM_API_KEY`                                     | API key for that gateway (stored in the isolated harness credentials file)                                                                                                                                                                                                                                                                                                 | —                              |
| `HLABS_DSH_LLM_ID`                                          | Provider id inside the harness settings                                                                                                                                                                                                                                                                                                                                    | `hlabs-gateway`                |
| `HLABS_DSH_NO_CATALOG`                                      | `1` disables the models.dev metadata supplement (bare /models still written)                                                                                                                                                                                                                                                                                               | —                              |
| `HLABS_ALLOW_REMOTE`                                        | Allow binding a non-loopback address (e.g. `1`); required before binding non-loopback, otherwise startup is refused                                                                                                                                                                                                                                                        | disabled                       |
| `HLABS_PUBLIC_HOSTS`                                        | Comma-separated public Host names accepted by the Host guard (wildcard bind + `HLABS_ALLOW_REMOTE=1`); unlisted public Hosts stay 403 (DNS-rebinding guard)                                                                                                                                                                                                                | —                              |
| `HLABS_TRUST_LOOPBACK`                                      | With `HLABS_ALLOW_REMOTE=1`, loopback requests require the bearer too (defends local reverse proxies); `1` restores frictionless local access                                                                                                                                                                                                                              | disabled                       |
| `HLABS_TRUSTED_PROVIDER_HOSTS`                              | Comma-separated provider hostnames that skip the outbound SSRF vetting. Needed when a local proxy in fake-IP mode (Clash / Surge / mihomo) answers every DNS query with a `198.18.x.x` address: without the entry, chat and 测试连接 to that provider fail with `baseUrl 指向不允许的地址`. Naming a host is the operator stating they configured that provider themselves | —                              |
| `HLABS_AGENT_TOKEN`                                         | Bearer token for remote access to the agent and chat/title/memory/providers endpoints; if unset a random one is generated at startup and printed once                                                                                                                                                                                                                      | random                         |

## Scripts

```bash
npm run dev        # Start with tsx (watch mode)
npm run build      # Clean dist/ and compile with tsc
npm run start      # Run the compiled server (node dist/server.js)
npm run typecheck  # tsc --noEmit && tsc -p tsconfig.test.json
npm run lint       # ESLint (--max-warnings 0) over src/, tests/ and public/
npm run format     # Prettier write over src/, tests/ and public/
npm run format:check # Prettier check (used by CI)
npm run clean      # Remove dist/ so stale build output can never ship
npm run check      # typecheck + lint + format:check + check:docs
npm run check:docs # Documentation drift gate (version / schema / i18n / test anchors)
npm run verify     # check + full test suite
npm test           # Node test runner (unit + HTTP behavior tests)
npm run test:coverage # same suite with a built-in coverage report (no extra deps)
scripts/vendor-dsh.sh   # Vendor the DeepSeek Harness source tree into dsh/ (see below)
```

## Knowledge Base (RAG)

Upload documents in **设置 → 知识库** (PDF / DOCX / TXT / MD, ≤30MB each), then
mount them on any conversation via the 📚 button in the composer. Every
question automatically retrieves the top-k most relevant chunks from the
mounted documents and injects them (untrusted-wrapped) into the model context;
the reply carries a collapsible「检索依据」list of the sources used.

- **Parsing & chunking are fully client-side** — pdf.js and mammoth are
  vendored into `public/vendor/` (lazy-loaded on first use); only text chunks
  ever leave the machine, and they go to your own configured provider.
- **Embeddings (optional)**: pick a provider + model id under 知识库 settings;
  the server proxies `/embeddings` calls through `POST /api/embeddings` (same
  credentials flow and SSRF guards as every other model endpoint). Semantic
  retrieval uses cosine similarity (threshold 0.2, top-k 6).
- **No embedding configured?** Retrieval automatically falls back to BM25
  keyword scoring (CJK bigram tokenizer) — the feature works out of the box.
- **Storage**: documents, chunks, and vectors live in IndexedDB (`kbDocs` /
  `kbChunks` / `kbVectors`, schema v11). Backups export metadata + chunk text
  but **never vectors** — after an import, use 重建索引 to re-embed.
- Each document records its embedding model; a mismatch with the current
  config falls back to keyword retrieval until you rebuild the index.

## Code Mode (DeepSeek Harness)

Clicking the **Code** capsule opens the real DeepSeek Harness Web GUI in a
full-viewport overlay (exit via the top-right button). The harness runs as a
managed child process of HLabs with its own isolated data home, so it never
reads or writes a standalone harness install's `~/.dsh` — sessions, settings,
and credentials are configured inside the harness UI and live under
`HLABS_DSH_HOME` (default `<HLabs>/.dsh-home`).

- **Source**: the harness source tree is vendored into `dsh/` by
  `scripts/vendor-dsh.sh` (default source `$HOME/deepseek-harness`, or pass a
  path / set `DSH_SRC`). The upstream git revision is recorded in
  `dsh/PROVENANCE`. The upstream checkout must be built
  (`pnpm install && pnpm run build`) first. Re-run the script after an
  upstream rebuild. The vendored tree is ~1.5 GB (mostly its pnpm store) and
  is gitignored.
- **Model source sync** (optional): set `HLABS_DSH_LLM_BASE_URL` to any
  OpenAI-compatible gateway (e.g. `https://opencode.ai/zen/go/v1`) and HLabs
  fetches `{baseURL}/models` on boot and on manual Code-mode restart, writing
  the model list plus metadata (context window / max output tokens) into the
  harness settings — the harness itself never refreshes a provider's catalog,
  so this keeps the Code-mode model picker current without opening the
  harness UI. The key (`HLABS_DSH_LLM_API_KEY`) is stored in the isolated
  harness credentials file, never in the child process environment. Only the
  provider entry named by `HLABS_DSH_LLM_ID` (default `hlabs-gateway`, marked
  `# managed-by-hlabs`) is rewritten on each sync — sibling providers,
  hand-configured or inherited from a standalone harness install, are left
  verbatim. Set `HLABS_DSH_LLM_ID` to an existing provider id to have the
  sync take over that entry (e.g. `opencode-go` to replace a hand-entered
  list from the same gateway). Sync status shows up in `GET /api/dsh/status`
  as `llmModels` / `llmError`.
- **Alternative install**: set `HLABS_DSH_BIN` to the `bin.js` of a published
  `@deepseek-ai/dsh` npm install (~340 MB, self-contained) to skip vendoring.
- **Teams (团队)**: Code mode boots the harness with an extra
  `--patch <HLABS_DSH_HOME>/hlabs-dsh-team.patch.yml` overlay that enables the
  harness's experimental Agent Teams layer — the Lead gets `spawn_teammate`,
  `send_message`, `list_agents`, `wait_agent`, `interrupt_agent` and the
  `team_task_*` board tools, and the conversation header shows the roster /
  task-board panel. The overlay mirrors upstream's
  `dsh-experimental-agent-team-profile` + `-web-profile` bundles: it also
  disables the global continuable-subagent controls whose tool names collide
  with the Team-scoped ones and turns plain `subagent` / `subagent_fork` into
  one-shot delegation (upstream's own composition, not an HLabs choice). The
  same run links the packages into `<HLABS_DSH_HOME>/profiles/web/node_modules`,
  because the loader imports each row from the profile directory while the
  vendored install links only some of them. Both steps are idempotent. **Toggle
  it from the composer's `+` menu** (Code-mode team row): the switch persists
  `HLABS_DSH_AGENT_TEAM` into `.env` and restarts the harness in place, so no
  HLabs restart is needed; the older `HLABS_DSH_AGENT_TEAM=0` in `.env` still
  disables it at boot. When the layer is off the `--patch` flag is omitted
  entirely. If the vendored tree lacks the packages, Code mode still boots —
  `GET /api/dsh/status` reports `agentTeam: false` / `agentTeamError` and the
  menu row says so instead of offering a switch that cannot work. Known upstream
  limits: teammates share one working directory (no worktree isolation or file
  locks) and the panel is a snapshot, not a live event stream.
- **Usage statistics (用量)**: the harness's own composer stats strip — tokens
  and cache-hit ratio per session, turn/step counts, first-token latency and
  decode throughput — is what Code mode reports as usage. The stock `web`
  profile already mounts the strip and its two projection units
  (`dsh-token-meter`, `dsh-session-stats`), but the vendored install does not
  link those packages into the profile directory, so the strip used to render
  empty. HLabs links them (same mechanism as the Team packages) and reports the
  result as `codeUsage` in `GET /api/dsh/status`. It contributes **no patch
  rows**: inserting the already-mounted units fails the boot with
  `duplicate loader entry id: token-meter`.
- **Usage & cost (用量与成本)**: on top of the composer strip, HLabs aggregates
  every session's persisted projections (`tokenUsage` + `modelSelection`) into
  per-model token totals and an estimated cost (models.dev unit prices; cache
  read/write tokens bill at the input rate), served by `GET /api/dsh/usage`.
  The readout lives **inside the harness's own settings dialog** — the proxy
  injects `harness-usage-panel.js` / `.css`, which append a 「用量与成本」 row to
  the dialog's nav rail (the harness's slot ledger is internal to its bundle, so
  the section is DOM-injected; the injected nodes survive its React re-renders).
  The section is a dashboard: range tabs (`?days=7|30|90` — bounded series +
  totals, TTL cache keyed per range), four stat cards (cost / tokens /
  sessions / cache-hit rate), a hand-rolled SVG daily-cost area chart (no chart
  library: CSP is `script-src 'self'` and `public/` has no build step) and a
  per-model bar breakdown above the detail table. The trend buckets each
  session by its **last-activity day** — the projections carry only
  session-level timestamps, so a session spanning days lands wholly on its last
  day. Per-model attribution uses the session's last-used model, and a model
  missing from the catalog shows tokens with `—` instead of a fabricated cost.
- **First-boot config inheritance**: on first use the embedded harness copies
  the standalone harness's `settings.yaml` and `.credentials.yaml` once, so
  the model selector is already populated (the source code alone cannot
  provide model config — it lives in the user's harness home). It is a
  one-time copy, not a sync: afterwards the two homes evolve independently,
  session/conversation data is never copied, and keys the embedded home
  already set are never overwritten. Opt out with `HLABS_DSH_NO_INHERIT=1`.
- **Runtime cost**: one extra Node process, roughly 150–200 MB RSS; it boots
  once at HLabs startup and is killed on shutdown. If it crashes it restarts
  automatically (bounded retries) and the overlay offers a manual retry.
- **Status**: `GET /api/dsh/status` (same bearer policy as the agent routes —
  loopback frictionless, remote requires `HLABS_AGENT_TOKEN`); manual recovery
  `POST /api/dsh/restart` (loopback + `confirm: true`).
- **Known limits**: Code mode is a top-level navigation to `/harness/`, and a
  navigation cannot carry an `Authorization` header — so it depends on the
  loopback-exempt auth path. With `HLABS_ALLOW_REMOTE=1` (and no
  `HLABS_TRUST_LOOPBACK=1`) even a browser on the server machine gets a
  full-page `{"error":"Unauthorized"}` instead of the overlay; behind a reverse
  proxy the same happens even with `HLABS_TRUST_LOOPBACK=1`, because
  proxy-forwarded requests always require the bearer. Run Code mode over
  loopback without `HLABS_ALLOW_REMOTE`, or with `HLABS_TRUST_LOOPBACK=1` and
  no proxy in front. The vendored checkout may also lag the npm release
  (refresh it via the vendor script or `HLABS_DSH_BIN`).

## Project Structure

```
HLabs/
├── src/
│   ├── server.ts             # Entry: listen + graceful shutdown
│   ├── app.ts                # Express assembly, host guard, error handler
│   ├── config.ts             # Typed env config (version from package.json)
│   ├── types.ts              # Shared chat/message types
│   ├── routes/               # Thin HTTP routes (validate → delegate)
│   │   ├── chat.ts           #   POST /api/chat (SSE)
│   │   ├── embeddings.ts     #   POST /api/embeddings (KB vectorization proxy)
│   │   ├── dsh.ts            #   GET /api/dsh/status|usage, POST /api/dsh/start|restart|team
│   │   ├── title.ts          #   POST /api/title
│   │   ├── memory.ts         #   POST /api/memory/decide
│   │   ├── providers.ts      #   POST /api/providers/test|models, GET /api/providers/local|model-meta
│   │   ├── pricing.ts        #   GET  /api/pricing (models.dev catalog + cache)
│   │   ├── sync.ts           #   GET/POST /api/sync/changes (web <-> desktop store)
│   │   └── health.ts         #   GET  /api/health (same auth as other APIs)
│   ├── services/             # Business logic
│   │   ├── chat-pipeline.ts  #   prompt → vision → search → stream
│   │   ├── search-agent.ts   #   multi-round Tavily agent
│   │   ├── provider-models.ts #  fetch a provider's /models + published metadata
│   │   ├── dsh.ts            #   embedded DeepSeek Harness child-process manager
│   │   ├── dsh-overlay.ts    #   Code-mode overlay: team rows + module links
│   │   ├── code-usage.ts     #   Code-mode usage: projection cache → per-model cost
│   │   ├── prompts.ts        #   system prompt + tones
│   │   ├── vision.ts / title.ts / memory.ts
│   ├── providers/            # Upstream API access
│   │   ├── openai-compatible.ts  # single chat client (stream + non-stream)
│   │   ├── sse-stream.ts         # pure SSE parser + tool-call assembler
│   │   ├── credentials.ts        # per-request creds → env fallback
│   │   └── tavily.ts
│   └── utils/                # sse / abort / validation / logger / text
├── public/                   # Static frontend (no build step)
│   ├── index.html
│   ├── app.js                # Chat UI
│   ├── dsh-frame.js / dsh-frame.css  # Code mode: DeepSeek Harness overlay
│   ├── harness-team-control.js  # Code mode: team switch (injected into harness)
│   ├── harness-usage-panel.js / .css  # Code mode: usage & cost settings section
│   ├── storage.js            # IndexedDB repository
│   ├── js/                   # Shared modules (i18n / utils / kb retrieval primitives)
│   ├── styles.css / theme.css / mode-transition.css
│   └── vendor/               # DOMPurify / marked / highlight.js / pdf.js / mammoth (local, no CDN)
├── dsh/                      # Vendored DeepSeek Harness source+build (gitignored)
├── scripts/vendor-dsh.sh     # Vendor/refresh dsh/ from an upstream checkout
├── tests/                    # node:test suites (behavioral, no source-regex)
└── docs/ARCHITECTURE.md      # Design decisions and data flow
```

## Architecture Notes

- **Credentials flow**: every model call uses the request's own provider
  (frontend custom providers) with `.env` as an optional fallback — chat,
  title, memory, search planning, and vision all follow the same rule.
- **Chat pipeline**: system prompt → image description → model-decided
  multi-round search (skipped entirely when Tavily is unconfigured) → streamed
  completion. External material is wrapped in untrusted-content boundaries.
- **Subprocess isolation**: agent scripts / git / the embedded harness never
  inherit `HLABS_*`, `*API_KEY`/`*TOKEN`/`*SECRET`-named environment
  variables, so a model-driven `npm run` cannot read them out of its own env.
- **Code-mode isolation**: the embedded harness gets its own `DSH_HOME`, a
  neutral cwd, and a default workspace inside that home (or the desktop shell's
  `HLABS_DEFAULT_WORKSPACE`) — never the HLabs checkout, so the model cannot
  `cat .env` its way to the server's keys out of its own working directory.
- **Security**: Host-header allowlist (DNS-rebinding guard, shared by HTTP
  and the WS upgrade path), http(s)-only provider URLs with DNS pinning
  (undici dispatcher bound to the vetted addresses), Origin==Host on
  /harness + rate limiting inside its auth chain, secrets stripped from data
  exports, DOMPurify-only HTML sanitization with a data:-URI whitelist.
- **Abort**: client disconnect, Stop, SSE backpressure drop, and the absolute
  stream time budget (`HLABS_STREAM_MAX_MS`, default 30min) all tear down the
  upstream fetch via one `AbortSignal` chain.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design rationale.

## Data & Backup

All conversations, memories and knowledge-base documents live in your
browser's IndexedDB — nothing is synced or uploaded. Export regularly via
**设置 → 数据管理 → 导出数据** (JSON backup; API keys are stripped). HLabs
reminds you once when the last export is more than 7 days old. Backups exclude
embedding vectors — use 重建索引 (re-index) after importing on a new machine.

## License

Released under the [MIT License](LICENSE). The vendored DeepSeek Harness
(`dsh/`) and frontend vendor libraries keep their own licenses.
