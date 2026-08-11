# HLabs 架构说明（V2.0.0）

本文记录 V1.6.0 全面重构后的架构、模块职责、数据流与关键设计决策。

## 1. 总览

```
┌─────────────────────────── Browser (public/) ───────────────────────────┐
│  app.js (Chat UI)   app-agent.js (Work Agent UI)   storage.js (IndexedDB)│
│  · 模型/供应商配置存 IndexedDB，密钥仅随请求发给本机服务                  │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ HTTP + SSE（同源，服务端校验 Host 头）
┌──────────────▼───────────────────────── src/ ────────────────────────────┐
│ routes/   薄路由：校验入参 → 委派服务；SSE 在校验通过后才建立            │
│ services/ chat-pipeline · search-agent · vision · title · memory         │
│ agent/    engine（LLM↔工具循环 + 审批挂起）· permission · tools/*        │
│ providers/ openai-compatible（唯一上游客户端）· sse-stream · credentials │
│ utils/    sse · abort · validation · logger · text                       │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ fetch (AbortSignal 全链路贯通)
        OpenAI-compatible APIs · Tavily
```

分层依赖方向固定为 `routes → services → providers → utils`，无环。

## 2. 关键设计决策

### 2.1 凭证解析（providers/credentials.ts）

模型目录完全由前端"自定义供应商"驱动；服务端不再内置模型列表。
所有模型调用（聊天、标题、记忆判断、搜索规划、图片描述、Agent）遵循同一优先级：

1. 请求携带的 `baseUrl`/`apiKey`/`model`（前端自定义供应商）；
2. `.env` 中的默认供应商（可选，供后台辅助调用兜底）。

重构前 title/memory/search 决策只会使用 env 凭证，在"纯前端供应商"模式下静默失效；
现在这些辅助端点接受并透传请求凭证。`apiKey` 允许为空以支持本地无鉴权服务（Ollama 等），
此时省略 `Authorization` 头。

### 2.2 统一上游客户端（providers/openai-compatible.ts）

重构前 `chatJson` / `streamChat` / `streamChatWithTools` / vision / test-connection
五处各自实现 fetch、超时、错误读取与 SSE 解析（约 70% 重复）。现在收敛为：

- `chatComplete()` —— 非流式；`chatStream()` —— 流式（可带 tools）；
- 共享 `postChatWithReasoningFallback`（部分供应商对 `reasoning_effort` 返回 400，自动去参重试一次）；
- SSE 解析与 tool_call 组装抽为 **纯函数** `sse-stream.ts`（SSEDataParser / ChatStreamAssembler），可离线单测。

`streamChat` 原有的 9 个位置参数（含 `_unused` 占位）全部改为 options 对象。

### 2.3 Agent 引擎（agent/engine.ts）—— 移除 LangGraph

原实现基于 `@langchain/langgraph` + MemorySaver checkpoint，存在四个实质缺陷：

| 缺陷 | 原因 | 后果 |
|---|---|---|
| 审批后 UI 失联 | resume 事件写入 decision 请求的 SSE 流，而前端从不读取该流 | 用户点"批准"后界面没有任何后续 |
| 工具重复执行 | `interrupt()` 恢复时重放整个 toolsNode | 同一步内已执行的写操作会执行第二次 |
| 内存泄漏 | MemorySaver checkpoint 与 threadConfigs 永不清理 | 每次运行常驻增长 |
| 无法取消 | AbortSignal 未接入 graph 与工具 | 断开连接后上游调用继续跑 |

新引擎约 250 行，模型为 **"单流承载整轮 + 原地挂起审批"**：

- 一次 `/api/agent/chat` 的 SSE 流承载整轮事件（含审批后的工具执行与后续回复）；
- 需要审批时引擎在原地 `await` 一个 Promise；`POST /api/agent/:taskId/decision`
  仅解析该 Promise 并返回 JSON ack —— **没有重放，已执行的工具不可能重跑**；
- 审批默认 10 分钟超时自动拒绝；客户端断连触发 AbortSignal 级联取消（上游 fetch + 子进程）；
- 会话表以请求生命周期为界（`finally` 删除），按构造即无泄漏；
- `POST /api/agent/:taskId/stop` 真正实现（此前是空壳）。

事件契约核心保持（`agent_start/agent_delta/agent_thinking/tool_call/tool_result/approval_required/agent_done/...`）。

#### Work 子模式与 Agent 集群（2026-07-29）

- **workMode**：`agent` | `goal` | `plan`（请求字段，默认 agent）
  - `goal`：goal 系统提示 + ask 时抬升为 auto，并在每步 emit `goal_status`
  - `plan`：只读工具调研 → `plan_proposed` 审批 → 逐步执行（**每步仍走权限门**）
- **spawn_agent（主从子代理）**
  - 主 Agent 可并行 spawn 子会话；子会话复用同一引擎，`depth=1` 且工具集去掉 `spawn_agent`
  - 权限继承主会话；审批 `taskId` 指向实际 session，附 `agentId` / `agentLabel`
  - 子事件多路复用到父 SSE：`subagent_start|delta|thinking|tool_call|tool_result|complete|done`
  - 软上限：`MAX_CONCURRENT_SUBAGENTS=16`，`MAX_SUBAGENTS_PER_TURN=32`
  - `stopSession(parent)` 级联 abort 子会话；审批改为按 `toolCallId` 多槽 Map
- `tool_result` 增加结构化 `status: ok|error|rejected`

详见 `docs/superpowers/specs/2026-07-29-work-agent-cluster-design.md`。

  ### 2.4 工具执行（agent/tools/）

- `spawnSync` → 异步 `execFile`（tools/exec.ts）。原实现会阻塞事件循环最长 120 秒，
  期间所有并发 SSE 流全部冻结——这是单进程服务不可接受的停顿。
- `git status` 改用 `--porcelain` 并正确解析 XY 双列状态（原实现把 ` M`/`??` 混入错误分类）。
- 敏感路径检查作用于 **解析后的工作区相对路径**（原实现只看原始入参，`foo/../.env` 型写法可绕过），
  模式覆盖 dotfile、`node_modules`、`dist`、`id_rsa*`、证书/密钥/数据库扩展名。
- 目录遍历/文本搜索使用 `withFileTypes` 并新增深度、扫描文件数上限。

### 2.5 Chat 管线（services/chat-pipeline.ts）

- 修复：附件上下文消息在计算"最后一条用户消息"之前入列，导致 **图片描述被拼接到附件消息**
  而不是用户问题上（图片+附件同传时模型看到的问题脱离图片上下文）。现在先定位问题消息再追加附件。
- Tavily 未配置时 **完全跳过** "是否需要搜索"的模型判定（原来每条消息都多一次注定失败/浪费的调用）。
- 移除 `search: 'on'|'off'` 请求字段：自 v1.5 起服务端已忽略它，属于死 API。
- 外部内容（附件、搜索结果）统一经 `wrapUntrusted()` 加注入边界。

### 2.6 安全

- **Host 头白名单**（app.ts）：默认仅接受 `localhost/127.0.0.1/[::1]`；只有显式
  `HLABS_ALLOW_REMOTE=1` 且请求 Host 等于配置的 `HOST` 时才放行自定义 host，
  防御 DNS rebinding（远程页面把自己域名解析到 127.0.0.1 绕过同源限制）。
- **远程端点鉴权**：`HLABS_ALLOW_REMOTE=1` 的远程部署下，agent 与
  chat/title/memory/providers-test 端点共用 `HLABS_AGENT_TOKEN` bearer 令牌
  （回环请求免鉴权，local-first 零摩擦）。
- **供应商 URL 校验**：请求携带的 `baseUrl` 必须是 http(s)，杜绝 `javascript:`/`file:` 等协议。
- **备份导出脱敏**（storage.js）：递归剥离所有 secret 形态字段。原实现只按顶层
  setting key 名过滤，`modelSettings.customProviders[].apiKey` 会随备份明文导出。
- **HTML 消毒**：仅信任本地打包的 DOMPurify；移除自研白名单消毒器
  （其允许 `<button>`/`<input>` 且随 marked 升级易漏）。加载失败时降级为纯文本转义。
- SPA fallback 仅响应 `/` 与 `/c/:id`，不再对任意路径回源 index.html。

### 2.7 配置与可观测性

- `config.ts` 只保留真实使用的变量；`HLABS_WORK_AGENT_ENABLED`/`HLABS_WORKSPACE_ROOT`
  正式接入（原来写在 .env 里但代码从不读取，Agent 永远运行在服务进程 cwd）。
  前端"项目目录"选择现在随请求发送 `workspaceRoot`，服务端校验为存在的绝对目录。
- 版本号单一来源：`package.json` → `config.version` → `/api/health`。
- 日志：等级 + ISO 时间戳 + Error 栈序列化，`LOG_LEVEL` 过滤；服务器优雅停机
  （SIGINT/SIGTERM + 5s 兜底）。
- 移除死配置：`OPENROUTER_*`（OpenRouter 就是一个普通自定义供应商）、
  `DEEPSEEK_DISPLAY_NAME` 等展示字段、恒空的 `/api/models` 目录端点。

## 3. 测试策略

原套件混有大量"对源码文本做正则断言"的测试（断言 CSS 选择器、app.js 源码片段），
锁死实现细节且不验证行为，已全部删除。现套件按层组织：

- `sse-stream` / `credentials` / `validation` / `memory` / `personalization`：纯函数单测；
- `chat-pipeline`：mock fetch 的行为测试（含"图片描述归属"回归用例）;
- `agent-engine`：mock LLM 流驱动完整循环——审批批准/拒绝/改参、**不重放已执行工具**、中止清理、`spawn_agent` 嵌套、级联 stop、plan 解析；
- `agent-tools`：注册表、权限矩阵、敏感路径、porcelain 解析；
- `app`：真实 HTTP 层——校验错误、404、Host 防护、SPA fallback、健康检查;
- `storage`：IndexedDB 仓库（fake-indexeddb），含备份脱敏回归用例。

## 4. 历史迁移说明（v1.5.3 → v1.6.0）

| 旧 | 新 | 备注 |
|---|---|---|
| `GET /api/models` | 移除 | 目录纯前端；前端已不再请求 |
| `POST /api/test-connection` | `POST /api/providers/test` | 增加 URL 协议校验 |
| agent decision 返回 SSE | 返回 JSON ack | 后续事件在原聊天流上继续 |
| `ChatRequest.search` / `image` | 移除 | 自 v1.5 起已被服务端忽略 |
| `OPENROUTER_*` env | 移除 | 用前端自定义供应商配置 OpenRouter |
| `@langchain/langgraph` 依赖 | 移除 | 自研引擎替代 |

浏览器端数据（IndexedDB schema v6）无变化，无需迁移。

## 5. V2.0.0 发布调整

V2.0.0 没有变更运行时架构、浏览器端 IndexedDB schema 或 Agent 权限协议。本次发布统一了版本源为 `package.json` 的 `2.0.0`，更新了传递依赖锁定版本，并将当前 Chat 首页截图和安全审查记录纳入仓库。部署文档从 `npm install` 调整为 `npm ci`，以保证安装结果与已审查的锁定文件一致。完整发布说明见 [RELEASE_NOTES_V2.md](RELEASE_NOTES_V2.md)，安全审查详情见 [SECURITY_AUDIT_V2.md](SECURITY_AUDIT_V2.md)。
