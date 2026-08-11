# HLabs — Local AI Chat Application

Current release: **V2.0.0**. A ChatGPT-style local web app that talks to any OpenAI-compatible provider you configure in the browser, with optional web search (Tavily), image analysis, browser-local memory, and a permission-gated **Work Agent** that operates on a local project directory.

## Version 2.0.0

![HLabs 2.0 Chat 首页](https://raw.githubusercontent.com/heiyouhu/hlabs-ai-chat/main/public/assets/hlabs-v2-chat-home.webp)

> **界面预览。** 本版本将 Chat、Work 与 Code 置于统一导航下；截图展示了 Chat 首页、模型选择与推理深度入口。

V2.0.0 是一次面向公开发布的版本整理：统一了发布版本号，补充了当前产品界面预览，并将依赖审查、测试验证与安全边界说明纳入发布文档。应用仍坚持 **local-first** 原则：默认仅监听本机回环地址，用户配置的模型凭证保存在浏览器本地，并在数据导出时脱敏。

| 调整项 | V2.0.0 状态 | 对使用者的影响 |
|---|---|---|
| 发布版本 | 统一为 `2.0.0` | `/api/health` 与启动日志会显示 2.0.0 |
| 依赖安全 | 更新锁定依赖，生产依赖审查无已知漏洞 | 建议使用 `npm ci` 安装已锁定版本 |
| 发布验证 | 类型检查、Lint、测试与构建均已执行 | 提供可复现的发布前检查路径 |
| 产品说明 | 增加 Chat 首页截图并整理安全说明 | 更便于理解界面入口与部署边界 |

## Features

- 💬 **Chat** — Streaming conversation against user-configured custom providers
- 🧠 **Deep Thinking** — Adjustable reasoning depth (off / high / max)
- 🖼️ **Image Analysis** — Uploaded images are described by a vision model, then injected as context
- 🔍 **Web Search** — The model decides when to search; multi-round Tavily agent with query refinement
- 🛠️ **Work Agent** — Tool-using agent (files / git / scripts / web search) with human-in-the-loop
  approval (`Ask` / `Auto` / `Full`) scoped to a chosen project directory
- 💻 **Code** — Top-level mode powered by the Pi coding-agent SDK (`read`/`write`/`edit`/`bash`/…,
  skills, AGENTS.md, compaction) with the same HLabs approval UI
- 📜 **Local-first History** — Conversations, images, and memories live in IndexedDB; search with ⌘/Ctrl+K
- 📦 **Data Management** — JSON import/export with secrets stripped; storage usage and reset controls
- 🎨 **Pure Frontend** — Static HTML/CSS/JS, no build step

## Quick Start

```bash
npm ci
cp .env.example .env   # optional — the app runs without any env config
npm run dev
```

Open **http://localhost:3001**, then add a provider under
**设置 → 模型设置 → 添加供应商** (Base URL + API key + model ids). All model
traffic uses the provider you configure in the browser; keys are stored in
IndexedDB, sent only to your own local server per request, and never exported
in backups.

## Requirements

- **Node.js 22.19+** (Code mode uses `@earendil-works/pi-coding-agent`)
- No server-side API keys required. Optional: `TAVILY_API_KEY` (web search),
  `DEEPSEEK_*` (server-side fallback provider), `VISION_*` (dedicated vision model).

## Configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `HOST` | Bind address | `127.0.0.1` |
| `PORT` | Server port | `3001` |
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error` | `info` |
| `TAVILY_API_KEY` | Tavily search key (enables web search) | — |
| `DEEPSEEK_BASE_URL` / `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` | Optional server-side fallback provider | — |
| `VISION_BASE_URL` / `VISION_API_KEY` / `VISION_MODEL` | Vision model for image description | falls back to default provider |
| `HLABS_WORK_AGENT_ENABLED` | Enable the Work Agent routes | `true` |
| `HLABS_CODE_MODE_ENABLED` | Enable top-level Code mode (Pi SDK) | `true` |
| `HLABS_WORKSPACE_ROOT` | Default agent workspace directory | server cwd |
| `HLABS_ALLOW_REMOTE` | Allow binding a non-loopback address (e.g. `1`); required before binding non-loopback, otherwise startup is refused | disabled |
| `HLABS_ALLOWED_ROOTS` | `:`-separated extra selectable agent workspace roots (allowlist) | — |
| `HLABS_AGENT_TOKEN` | Bearer token for remote access to the agent and chat/title/memory/providers endpoints; if unset a random one is generated at startup and printed once | random |

## Scripts

```bash
npm run dev        # Start with tsx (watch mode)
npm run build      # Compile to dist/
npm run start      # Run the compiled server (node dist/server.js)
npm run typecheck  # tsc --noEmit
npm run lint       # ESLint over src/ and tests/
npm run format     # Prettier
npm test           # Node test runner (unit + HTTP behavior tests)
```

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
│   │   ├── agent.ts          #   POST /api/agent/chat|:id/decision|:id/stop
│   │   ├── title.ts          #   POST /api/title
│   │   ├── memory.ts         #   POST /api/memory/decide
│   │   ├── providers.ts      #   POST /api/providers/test
│   │   └── health.ts         #   GET  /api/health
│   ├── services/             # Business logic
│   │   ├── chat-pipeline.ts  #   prompt → vision → search → stream
│   │   ├── search-agent.ts   #   multi-round Tavily agent
│   │   ├── prompts.ts        #   system prompt + tones
│   │   ├── vision.ts / title.ts / memory.ts
│   ├── agent/                # Work Agent + Code (Pi)
│   │   ├── engine.ts         #   LLM↔tools loop, in-place approval suspend/resume
│   │   ├── code/             #   Pi SDK runner, event bridge, permission extension
│   │   ├── permission.ts     #   risk levels, sensitive paths, workspace boundary
│   │   ├── types.ts
│   │   └── tools/            #   fs / git / script / web_search (+async exec)
│   ├── providers/            # Upstream API access
│   │   ├── openai-compatible.ts  # single chat client (stream + non-stream)
│   │   ├── sse-stream.ts         # pure SSE parser + tool-call assembler
│   │   ├── credentials.ts        # per-request creds → env fallback
│   │   └── tavily.ts
│   └── utils/                # sse / abort / validation / logger / text
├── public/                   # Static frontend (no build step)
│   ├── index.html
│   ├── app.js                # Chat UI
│   ├── app-agent.js          # Work Agent UI
│   ├── storage.js            # IndexedDB repository
│   ├── styles.css / theme.css / ui-agent.css
│   └── vendor/purify.min.js  # DOMPurify (local, no CDN)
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
- **Agent engine**: a single SSE stream carries the whole turn. Approval
  suspends the loop *in place* — already-executed tools never re-run on
  resume, and decisions arrive via `POST /api/agent/:taskId/decision`.
  Sessions live only as long as their HTTP request (no checkpoint store).
- **Abort**: client disconnect or Stop aborts upstream model/search fetches
  and tool subprocesses via one `AbortSignal` chain.
- **Security**: Host-header allowlist (DNS-rebinding guard), http(s)-only
  provider URLs, sensitive-path refusal for agent writes, secrets stripped
  from data exports, DOMPurify-only HTML sanitization.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design rationale.
