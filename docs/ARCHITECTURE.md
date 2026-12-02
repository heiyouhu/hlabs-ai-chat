# HLabs 架构说明（V2.7.0）

本文记录自 V1.6.0 全面重构以来的架构、模块职责、数据流与关键设计决策；
V2.0.1 的历史增量（Agent Studio / Git 面板，**已随 Work Agent 一并移除**，见 §2.8）
与 V2.1.0 的知识库增量（§2.9）保留供审计，当前版本号以 `package.json` 为准。

## 1. 总览

```
┌─────────────────────────── Browser (public/) ───────────────────────────┐
│  app.js (Chat UI)   storage.js (IndexedDB)   dsh-frame.js (Code overlay) │
│  · 模型/供应商配置存 IndexedDB，密钥仅随请求发给本机服务                  │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ HTTP + SSE（同源，服务端校验 Host 头）
┌──────────────▼───────────────────────── src/ ────────────────────────────┐
│ routes/   薄路由：校验入参 → 委派服务；SSE 在校验通过后才建立            │
│ services/ chat-pipeline · search-agent · vision · title · memory · dsh   │
│            · code-usage（Code 模式用量投影读取 + 计价）                   │
│ providers/ openai-compatible（唯一上游客户端）· sse-stream · credentials │
│ utils/    sse · abort · validation · logger · text                       │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ fetch (AbortSignal 全链路贯通)
        OpenAI-compatible APIs · Tavily
```

> 历史注：V1.x 的 Work Agent（`src/agent/*`、`routes/agent.ts`、`public/app-agent.js`）已移除，
> §2.3/§2.4 旧引擎描述仅保留于 `docs/reports/` 审计快照，不再是现行架构。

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

### 2.3 Agent 引擎（agent/engine.ts）—— 已移除（历史存档）

> ⚠️ 本节为历史记录：该引擎及其全部 `/api/agent/*` 端点已随 Work 模式在 V2.0
> 整体移除，当前代码库中不存在。保留本节仅作设计取舍的存档。

—— 移除 LangGraph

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
  - 软上限：`MAX_CONCURRENT_SUBAGENTS=32`，`MAX_SUBAGENTS_PER_TURN=40`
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
- **空回答恢复**（`chatStream({ retryOnEmpty })`）：推理模型会把 `max_tokens` 大量花在
  `reasoning_content` 上（实测 `deepseek-v4.1-flash` + `reasoning_effort:'max'`：8192 上限里
  7185 花在思考），联网作答这类更难的请求会用尽预算、以 `finish_reason:'stop'` + **空
  content** 结束。此前该结果被当作"成功"落库，UI 只留一条已完成的思考时间线、没有任何回答。
  现在：流为空时先缓冲、在**没有任何 token 外发**的前提下重试一次（避免重复/交错输出）；
  仍为空则把该次思考文本作为回答回退（会先过 `LEAKED_SEARCH_META_THOUGHT` 泄漏闸门，
  命中系统提示词/搜索元讨论时不回退）；完全没有可回退文本时抛错，由前端显示明确失败，
  不再出现"空白但已完成"。思考深度的输出上限同时上调（high 16k / max 32k）。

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
- **hostGuard**：回环 **或** RFC1918/link-local Host 放行；`HLABS_ALLOW_REMOTE` 时仅匹配配置 bind host（拒绝裸 `0.0.0.0`/`::`/`*`）；公网域名 Host 仍 403。
- **出站 SSRF**：更广 private IP 矩阵；DNS 负缓存 only（降低 rebinding TOCTOU）；Code 模式全局 `fetch` 禁自动 redirect。
- **高危写操作一律要求 `confirm: true`**：唯一现存的此类端点是 `POST /api/dsh/restart`
  （仅 loopback）。历史上 Work Agent 的 Git 面板（`checkout`/`commit`/`push`）用的是同一约定，
  但它随 `src/agent/*` + `routes/agent.ts` 一并移除，**代码中已不存在**——不要据此认为
  当前有 Git 写能力。

### 2.7 配置与可观测性

- `config.ts` 只保留真实使用的变量（Work 模式移除后，`HLABS_WORK_AGENT_ENABLED`/
  `HLABS_WORKSPACE_ROOT` 及 workspaceRoot 请求字段已一并删除）。
- 版本号单一来源：`package.json` → `config.version` → `/api/health`。
- 日志：等级 + ISO 时间戳 + Error 栈序列化，`LOG_LEVEL` 过滤；服务器优雅停机
  （SIGINT/SIGTERM + 5s 兜底）。
- 移除死配置：`OPENROUTER_*`（OpenRouter 就是一个普通自定义供应商）、
  `DEEPSEEK_DISPLAY_NAME` 等展示字段、恒空的 `/api/models` 目录端点。

### 2.8 Agent Studio 与 Git 面板（V2.0.1）

> 现行 V2.0.1 仅保留 Code 模式（嵌入式 DeepSeek Harness，见 README Code Mode 章节）。
> 以下 Work Agent 描述为 V1.x 历史快照，代码已移除（`src/agent/*`、`routes/agent.ts` 不存在），
> 仅保留于 `docs/reports/` 供审计；新开发请勿引用。

- **前端**（历史：`public/app-agent.js` + `ui-agent.css`）：Work/Code 文档流消息、任务顶栏、Git 工具。
- **后端**（历史：`src/agent/git-service.ts` + `routes/agent.ts`）：Git 面板读写端点（已移除）。

### 2.9 知识库与 RAG（V2.1.0）

文档附件 + 检索增强，全部数据面在浏览器，服务端只新增一个代理端点：

```
上传(pdf/docx/txt/md) ──前端解析(vendor pdf.js 3.11.174 UMD / mammoth)──▶ 抽取文本
   ── chunkText(/js/kb.js：段落优先 + 1000 字符目标 + 150 重叠) ──▶ kbChunks
   ── POST /api/embeddings（批量 ≤64 条） ──▶ kbVectors(Float32Array 原生存储)
会话挂载 = conversation.mountedDocIds（引用，不是拷贝）
提问 ── 前端检索 top-6（向量余弦 ≥0.2，或 BM25 兜底） ──▶ /api/chat 的 retrieved 字段
   ── 服务端 wrapUntrusted('untrusted_retrieved') 注入独立 user 消息
      （chat-pipeline.ts 附件块之后、图片描述之前；最终 fitMessagesWithinBudget 兜底）
```

**设计决策：**

- **检索编排必须在浏览器**：chunks/向量都在 IndexedDB（local-first），服务端
  拿不到数据。曾考虑服务端 SQLite 存储——会破坏 local-first 且引入数据库依赖，排除。
- **Embedding 可选**：设置里配 `kb.embedding = {providerId, model}`（复用
  customProviders 的 baseUrl/apiKey，密钥不落第二份）。未配置 / 文档向量模型
  与当前配置不一致 / 向量调用失败 → 自动退化为 BM25 关键词检索（CJK bigram
  分词，`/js/kb.js` 纯函数，可离线单测）。检索问题永远不阻塞发送。
- **解析在前端**：vendor pdf.js（必须锁 3.x UMD 构建——4.x 仅 ESM，与 CSP
  `script-src 'self'` + 无构建链路不兼容）与 mammoth，首次使用懒加载。扫描版
  PDF 无文本层 → 明确报错，OCR 不做（YAGNI）。
- **存储版本**：IndexedDB `DB_VERSION = 11`（`public/storage.js`）。KB 相关的
  `kbDocs`（元数据，含 hash 去重/embeddingModel/dims）+ `kbChunks`
  （文本块，docId 索引）+ `kbVectors`（keyPath=id 与 chunk 同键，级联删除即
  逐键删）。**备份导出只含 kbDocs/kbChunks，排除 kbVectors**（体积大）；
  formatVersion 保持 2，导入后文档呈「待重建索引」，一键重嵌现有文本块即可。
- **挂载是引用**：删除文档级联删块与向量；会话里的挂载 id 在检索时按 kbDocs
  惰性过滤，不做全库扫描。
- **界面位置**：文档管理是**主区域的整页视图**（`/library`，侧边栏「知识库」入口切过去，
  聊天视图让位；结构对齐 ChatGPT 资料库：标题栏 + 筛选 chips + `名称 / 状态 / 最近活动`
  表格 + 行内悬停操作）。渲染在 `public/js/kb-ui.js` 的 `renderKbDocList`，路由分支在
  `app.js` 的 `handleRoute`（服务端 `src/app.ts` 需把 `/library` 当 shell 路由，否则
  刷新 404）。**不在设置弹窗里**：设置→知识库只剩 embedding provider/model，
  设置→项目只剩名称与系统提示词，各留一个「打开知识库」跳转。
  表格按项目过滤（`本项目` / `全部`）+ 名称搜索 + 密度切换（列表 / 网格），每行一个
  「本项目」开关写回 `project.kbDocIds`（规则在 `public/js/project.js` 的 `toggleDocId`，
  可单测）。侧栏角标只统计**仍然存在**的项目绑定（删除文档不会回写每个项目记录，
  绑定在发送时惰性清理），否则一次删除后角标会一直挂着已删除的文档。
- **`POST /api/embeddings`** 照 `providers/test` 骨架：`agentAuth` 手动挂载
  （每 Router 自挂，不自动生效）、`assertUrlAllowed` SSRF 校验、3xx 拒绝、
  错误体 `sanitizeErrorMessage` 后回显、批量入参上限 64 条 × 6000 字符。
  app.ts 需同时登记 `KNOWN_API_ROUTES`（否则 405 表不识别）与 `isHlabsApi`
  白名单（否则 harness Referer 发起的请求会被误代理到 DSH 子进程）。
- 前端请求体新增 `retrieved` 字段，`normalizeRetrievedBlocks` 上限
  12 块 × 60 000 字符 / 总量 120 000（validation.ts，与 text-attachments 同模式）。

### 2.10 项目、全文搜索与用量（V2.3.0 增量）

**项目（文件夹）**：`projects` 表本来就带 `instructions` 字段，但全仓零调用——
`listProjects()` 只有导出/同步在用，`init()` 每次启动还把 `activeProjectId` 硬写回默认值。
现在补齐了链路：侧栏原生 `<select>` 切换（键盘/读屏免费可用）、设置里的项目面板编辑
名称/系统提示词/绑定文档、`listConversationHeaders(projectId)` 真正按文件夹过滤历史。
项目指令随请求的 `personalization.projectInstructions` 上行，由 `prompts.ts` 插在
语调与自定义指令之间，与后者共用 10k 上限（两者都是自由文本，不能让其中一个绕过另一个的上限）。
净化规则在 `public/js/project.js`（纯函数、可单测），`storage.js` 的 `normalizeProjectRecord`
对同步/导入来的行施加同一套钳制。

**全文搜索**：IndexedDB 没有子串索引，而 `conversations` 记录带 base64 图片——直接扫会按
每次按键拉取数 MB。因此消息正文镜像进派生表 `messageSearch`（v11），由
`saveConversation` / `deleteConversation` / `importAll` / `applySyncChanges` 内联维护，
v11 之前的库由 `repairMessageSearch()` 一次性回填。查询走 `updatedAt` 降序游标，凑够
`limit` 个会话即停，成本不随语料增长；`[projectId, updatedAt]` 复合索引用于按文件夹过滤。
该表**不导出、不同步**（派生数据），但 `clearAll` 会一并清空。

**用量与成本**：流式请求带 `stream_options.include_usage`；网关不认这个字段会回 400，
`postChatWithFieldFallbacks` 去掉它重试一次（与 `reasoning_effort` 的降级同一机制，顺序固定）。
usage 只出现在最后一个空 `choices` 分片上，因此捕获必须发生在
`ChatStreamAssembler.consume()` 的 `if (!delta) return` **之前**——`truncated` 当年就是在
转发层被丢成死字段的，`streamForwarding` 同样必须显式透传。
数值一律经 `sanitizeUsage` 收敛（`Number(null)==0` 会把"没上报"变成"0 tokens"）。
单价来自 `GET /api/pricing` → models.dev 目录（与 Code 模式共用一份缓存）。
⚠️ **运维须知**：若本机 DNS 处于代理的 fake-IP 模式（`models.dev` 解析到 `198.18.0.0/15`），
SSRF 门会（正确地）拒绝该地址，目录永远拿不到——此时 Code 模式的模型元数据同样静默降级。
因此用量面板提供**手动单价**兜底（`customPrices`，device-local），成本列不会因网络环境而撒谎。

**Code 模式用量与成本**：Chat 面板旁边，Code 模式（嵌入式 Harness）另有一份用量。
Harness 自己直连 provider（settings.yaml 里就是 OpenAI 兼容客户端），LLM 流量不
经过 HLabs，没有可旁听的流。但它把每个会话的投影持久化在
`<DSH_HOME>/storages/session_projcache/`：`tokenUsage`（provider 上报的
`uncachedInputTokens / outputTokens / cacheReadTokens / cacheWriteTokens`，
计费级）与 `modelSelection.lastUsed`（会话末次调用的 provider/model）。
`services/code-usage.ts` 读取这份缓存（现行 `sessions/<id>.json` 与遗留单体
`session_projcache.json` 两种格式都认，同 id 以目录格式为准），按 provider/model
聚合成行，经同一份 models.dev 目录（`extractModelPrices`）计价 —— 三个输入侧桶
（未命中/缓存读/缓存写）一律按 input 单价计：models.dev 不发布缓存折扣价，按
原价只会高报不会低报，与 `estimateCost` 宁可显示"未知"也不显示 $0 同一方向。
`modelSelection.lastUsed` 是会话**末次**模型，中途换模型的会话整份归属最后一个
（逐次归属需要解多帧 zstd 会话日志，Node 解不了，明确不做）。入口是
`GET /api/dsh/usage?days=7|30|90`（5s TTL 缓存**按范围分键**，读盘不读进程）：
`days` 把 `models`/`totals`/`series` 一并裁剪到最后 N 个本地日历日（非法值一律退化
为全量而非报错）；`series` 按会话**最后活动日**归桶出每日费用/ tokens 趋势（投影缓存
只有会话级时间戳，跨天会话整份记入最后一天；无时间戳的会话留在 `totals` 但不进
`series`，也不进任何有限范围）。界面由 `public/harness-usage-panel.js` 注入 harness
自己的**设置对话框**（外部脚本拿不到 cordis slot 账本，只能 DOM 注入：实测注入的
导航行/面板在 React 重渲染后存活，类名复制兄弟按钮，颜色挂载时从对话框计算样式
复制以适配明暗主题）。面板是复刻版仪表盘：范围 tab + 四张统计卡 + **手写 SVG 面积图**
（CSP 只放行 'self'、public/ 无构建步骤，不引图表库）+ 按模型条形分解 + 明细表。

## 3. 测试策略

原套件混有大量"对源码文本做正则断言"的测试（断言 CSS 选择器、app.js 源码片段），
锁死实现细节且不验证行为，已全部删除。现套件按层组织：

- `sse-stream` / `credentials` / `validation` / `memory` / `personalization`：纯函数单测；
- `token-budget` / `model-limits`：上下文预算换算与 models.dev 窗口提取（含"未知窗口
  回落固定值"与"客户端值优先、不触网"的回归用例）；
- `local-models` / `local-providers` / `provider-models`：本机 Ollama / LM Studio 探测（真实 loopback HTTP
  服务、拒绝/超时/重定向路径）、发现结果并入供应商列表的纯函数规则，以及用户自配供应商的
  `GET {baseUrl}/models` 拉取（同一 SSRF 闸、重定向拒跟、元数据多形状解析与 models.dev 补缺）；
- `chat-pipeline`：mock fetch 的行为测试（含"图片描述归属"回归用例），以及按上下文窗口
  裁剪历史、窗口回传的三条用例；
- `sync-store` / `sync-client` / `sync-e2e` / `sync-idle` / `sync-route`：同步协议、
  LWW 与"晚到的删除"回归用例；
- `dsh-service` / `harness-proxy` / `ws-proxy` / `shell-status`：Harness 生命周期与代理；
- `code-usage`：投影缓存两种格式解析、聚合与计价（含坏文件/缺 home/目录未知单价的
  降级路径、TTL 缓存按范围分键的命中与失效、`?days` 范围裁剪与按日 `series` 分桶
  ——含"无时间戳会话留在 totals 不进 series"与"切范围不串缓存"的回归用例）；
- `app` / `server-boot` / `origin-guard` / `route-validation`：真实 HTTP 层——校验错误、404、
  Host 防护、SPA fallback、健康检查、启动失败路径；
- `storage`：IndexedDB 仓库（fake-indexeddb），含备份脱敏回归用例；
- `kb` / `frontend-utils` / `prompt-lib`：以 `node:vm` 沙箱装载 `public/` 纯函数模块
  （分块与全文注入、预算公式与服务端同值、`/命令` 与 `@` 的触发片段解析）；
- `docs-check`：文档门禁自身的可证伪测试（版本漂移、DB_VERSION、i18n 死键与缺失键、
  文档点名的测试套件是否存在）。

> 历史上的 `agent-engine` / `agent-tools` 套件随 Work Agent 移除，**已不存在**。

## 4. 迁移说明（v1.5.3 → v1.6.0）

| 旧 | 新 | 备注 |
|---|---|---|
| `GET /api/models` | 移除 | 目录纯前端；前端已不再请求 |
| `POST /api/test-connection` | `POST /api/providers/test` | 增加 URL 协议校验 |
| agent decision 返回 SSE | 返回 JSON ack | 后续事件在原聊天流上继续 |
| `ChatRequest.search` / `image` | 移除 | 自 v1.5 起已被服务端忽略 |
| `OPENROUTER_*` env | 移除 | 用前端自定义供应商配置 OpenRouter |
| `@langchain/langgraph` 依赖 | 移除 | 自研引擎替代 |

浏览器端数据（IndexedDB `DB_VERSION = 11`，`public/storage.js`）与 v1.6.0 相比已多次升版，
由 `openDatabase()` 内的版本化迁移处理，无需手工操作。
