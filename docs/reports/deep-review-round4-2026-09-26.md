# 第四轮全项目深度评审报告（2026-09-26）

- **评审方式**：`/agent-swarm`，12 个一级子代理（单层、禁止递归），按模块拆分并行评审
- **基线**：HEAD `0a2a69d`（v2.5.0）+ 约 51 项未提交工作树改动（以磁盘实际代码为准）
- **上一轮**：第三轮 2026-09-10（`1c55b76`），其后新落约 40 个提交（v2.3.0 DSH 升级、v2.4.0 Agent Teams/用量、v2.5.0 provider 面板重构等）
- **实测状态**：`npm test` 751/751 全绿；`npm run check` 磁盘全绿；`npm run test:coverage` 当前磁盘**红**（见 F-12）
- **规模**：78 项发现 —— **1 P0 / 12 P1 / 65 P2**；另判定 1 项 P1 为误报、关闭 2 项历史已知项

## 执行摘要

本轮最重要的结论分四类：

1. **未提交改动集是当前最大的操作性风险**（F-11/F-12）：12 个已被已跟踪文件引用的源文件/脚本/资产处于 untracked 状态，按习惯 `git commit -am` 提交后，干净检出上 build/check/test 三链全崩，vendor 脚本在干净克隆上直接失败。这批改动必须整体 `git add` 后作为一体提交。
2. **数据丢失面新增四处**（F-1/F-5/F-8/F-10）：流式中切换项目导致本轮回答永不落盘（P0，已独立复核）；提示词库整库单行 LWW 跨设备互相覆盖；同步幂等重推谎报 `persisted:true` 可让游标越过仅存内存的数据；purge Work 会话留下永久幽灵搜索命中。
3. **安全面**：SSRF 出站闸对「公网域名解析到 127.0.0.1」的回环 rebinding 不设防（F-6）；凭据 tmp 文件先写后 chmod、子进程环境泄漏代理凭据（P2 若干）。09-19 架构评审的 A4（`?v=` 撞号）已被未提交的内容哈希机制实质性关闭，A2 已修，但 **A1（桌面 parseInt 读 JSON pidfile）确认未修**（F-13）。
4. **新功能集成缺口**：`trimmedRetrieved` 信号服务端算完前端无人消费，「检索依据」虚报（F-4）；SSE 行上限检查位置错误使大块投递误判中断（F-2）；思考型模型上 `refineOrStop` 预算不足使多轮搜索静默退化为单轮（P2）。

---

## F-1 [P0] 流式进行中切换项目（或搜索跨文件夹跳转）后，本轮回答永不落盘

- **位置**：`public/app.js:603`（flushPersist 从 `state.conversations` 取快照）、`:5696-5703`（流结束写孤儿对象）、`:1838`（refreshHistory 整体替换为无 messages 的 header 数组）、`:1096`/`:6428`（switchProject/openSearchHit 触发点）
- **机制**（主代理已独立复核三点承重证据）：doSend 在发送时捕获全量 `conv` 对象；流式期间 `refreshHistory()` 把 `state.conversations` 整体替换为轻量 header 数组，`conv` 成为孤儿；流结束时 `conv.messages.splice(...)` 写的是孤儿对象，`markDirty` 后 `flushPersist` 按 id 从 `state.conversations` 滤出的是 **header 对象**，`saveConversation` 对无 messages 的写回保留 stored.messages——旧消息保住，**新回答只存在于孤儿对象里，永远到不了 IndexedDB**。
- **触发条件**：侧栏文件夹 select 流式时未禁用；搜索命中跨文件夹跳转同样触发。
- **建议**：flushPersist 快照时若 state 中的条目缺 `messages`，改用 dirty 对象本身落盘；或流式期间冻结 refreshHistory 的整体替换、改为按 id 原位合并。

## P1 发现（11 项，按主题归组）

### 数据丢失 / 持久化

- **F-5 [P1] 提示词库整库存为单条 settings 行，跨设备 LWW 无合并**（`public/js/prompt-lib.js:7-11`、`public/app.js:1196-1208`、`src/services/sync-store.ts:535-560`）——两台设备各自编辑后整行覆盖，先保存方的 prompt 静默丢失。建议拆逐记录同步或客户端按 id/updatedAt 合并。
- **F-6 [P1] 同一批次幂等重推在数据未落盘时谎报 `persisted:true`**（`src/services/sync-store.ts:521-532`，P-05 已实测复现）——首次 push 合并成功但 flush 失败 → 503；重推同一批次命中 identical-put 跳过，`puts=0` 却返回 `persisted:true`，客户端游标推进；此后崩溃即永久丢数据。建议无合并时也检查脏标记 `persisted: this.dirty ? this.flush() : true`。
- **F-8 [P1] purgeWorkConversations 不清 messageSearch，留下永久幽灵搜索命中**（`public/storage.js:1770-1806`、init 顺序 `:1894-1908`；P-08 用 fake-indexeddb 实测复现）——v11 首启 repairMessageSearch 先回填并置一次性标记，随后 purge 只删会话行；索引行因标记已置位永不修复。建议 purge 事务加入 messageSearch 级联。

### 安全

- **F-7 [P1] SSRF 出站闸接受解析到 127.0.0.1/::1 的任意域名——回环 rebinding 不设防**（`src/utils/outbound.ts:67-70、256-258`；根源 `src/utils/validation.ts:127、208`）——为本地 Ollama 放行 `127.0.0.1` 字面量的豁免被复用到 DNS 解析结果上。建议仅对 localhost 族名字或显式 IP 字面量放行回环。

### 跨仓库契约（09-19 架构评审 A1 确认未修）

- **F-13 [P1] 桌面 killStaleDsh 按裸 pid 读 JSON pidfile → NaN → 只删锚点不杀 Harness**（`桌面版/electron/server-manager.ts:723`，写侧 `src/services/dsh.ts:726`；`smoke-runtime.mjs:265`、`acceptance-runtime.mjs:357` 同病；桌面单测只喂裸 pid 故全绿）——server 被杀后 harness 成为孤儿且唯一锚点被删。建议复用网页版 `dsh/reaper.ts` 的 `parsePidRecord`。

### 工程 / 发布完整性

- **F-11 [P1] 未提交改动集整体引用约 12 个未跟踪文件——`git commit -am` 后干净检出与三个 CI job 全崩**（P-11 全链路验证，P-09 首报两例）——untracked 清单：`scripts/check-line-length.mjs`、`src/middleware/http-guards.ts`、`src/services/harness-proxy.ts`、`src/services/dsh/*`（6 文件）、`src/services/code-usage.ts`、`tests/code-usage.test.ts`、`tests/markdown-stream.test.ts`、`public/code-mode-overlay.css`、`public/harness-usage-panel.{css,js}`、`桌面版/scripts/check-server-fresh.mjs`、`scripts/dsh-hlabs-model-meta.patch`（vendor-dsh.sh:114 硬依赖）。**处置：整批 `git add` 一体提交，不要 `-am`。**
- **F-12 [P1] 覆盖率 per-file 门禁在当前工作树必然红：basename 撞名**（`scripts/check-coverage-floors.mjs:96-99、:33`；P-11 实测 exit 1）——新文件 `src/services/dsh/credentials.ts`（76.92/66.67）与 floored 的 `providers/credentials.ts`（80.47/73.47）同名，取最差值逻辑把低分记到后者的头上。建议按完整相对路径匹配 + 为新模块补 floor。

### 前端可靠性

- **F-3 [P1] doSend 的 finally 中 `await saveRun` 位于流式状态清理之前**（`public/app.js:5758-5774`、`:4989-4996`）——run 日志（辅助数据）写失败会让 UI 半卡死在「停止」态；首个 saveRun 失败则整轮对话直接判死。建议两处 saveRun 包 try/catch。
- **F-9 [P1] SSE 行上限检查在 split 之前执行，大块投递被误判为超长行**（`src/providers/sse-stream.ts:22-31`；P-01 用 294KB 合法多行块实测触发）——缓冲型中转供应商把整段 SSE 一次性冲出时长回答以伪协议错误 502 中断；live-reasoning 落地后触发面显著变大。建议先 split 再只对未终结余量做长度检查。
- **F-10 [P1] vendor 脚本 tier-3「已打过但上下文漂移」识别对 model-meta 补丁必然失败**（`scripts/vendor-dsh.sh:53、:89-95`；`dsh-hlabs-model-meta.patch:3-4`）——补丁头部带时间戳被算进文件名/marker，实测 5 个 marker 全部 miss 后 FATAL。建议 awk 剥离 `\t.*` 或重新生成无时间戳补丁。

### 新功能集成缺口

- **F-4 [P1] 服务端 `trimmedRetrieved` 信号无任何前端消费者，「检索依据」据此虚报**（`src/services/chat-pipeline.ts:733-736` 计算下发；`public/` 全目录 grep 零命中）——全文注入被第二道预算截断后，UI 照常列出全部文档且无截断标记。建议 done 处理器消费该字段并渲染徽标。

## P2 发现（65 项，按主题归组；完整证据见各节行号）

### 同步与存储（9）
| # | 位置 | 摘要 |
|---|------|------|
| S1 | `sync-store.ts:645-657` | `SYNC_SETTING_SKIP` 可用 entry.id 与 data.key 不一致绕过，明文 apiKey 可入共享数据集 |
| S2 | `validation.ts:185-194` | `::a.b.c.d` 点分形式绕过私网字面量拦截（当前内核不可达，防御不一致） |
| S3 | `routes/sync.ts:51-58` | GET /api/sync/changes 在 loadFailed 时返回空全量快照而非 503，游标被重置 0 |
| S4 | `sync-store.ts:844-877` | mergeForeignWrite 采纳对端 rev 不采纳对端 journal，双实例场景部分变更永不可拉 |
| S5 | `storage.js:478-514` | deleteProject 迁移会话后 messageSearch 行 projectId 过期（与 F-8 同族） |
| S6 | `storage.js:2180-2186` | applySyncChanges 拉取会话级联 messageSearch 不级联 conversationHeaders |
| S7 | `storage.js:2243-2259` | 同步拉取的 kbChunks 删除不级联清 kbVectors，孤儿向量累积 |
| S8 | `storage.js:2217-2223` | 同步拉取的 projects 行不经 normalizeProjectRecord，isDefault 可伪造 |
| S9 | `storage.js:1712-1716` | clearAll 用 getAll() 全量物化含 base64 图片的会话只为取 id（同文件已有 getAllKeys 先例） |

### KB 与检索注入（8）
| # | 位置 | 摘要 |
|---|------|------|
| K1 | `storage.js:1279-1286` | saveKbDoc 无条件 put，删除与嵌入流水线竞态复活幽灵文档并同步到对端 |
| K2 | `public/js/kb.js:265` | 全文模式 12 块上限按「项目文档优先」消耗，@-mention 显式指涉的文档可被整体挤出 |
| K3 | `public/app.js:1613-1621` | chooseMentionItem 对整条消息做 `[ \t]{2,}` 折叠（第三轮 `\s` 收敛后残留） |
| K4 | `public/js/kb-ui.js:520` | KB_MAX_CHUNKS_PER_DOC=3000 截断无提示，textChars 仍记全文 |
| K5 | `public/app.js:4832` | 发送后 @/slash 补全菜单不关闭 |
| K6 | `public/js/kb-ui.js:809-818` | renderKbDocList 会话挂载按钮分支不可达死代码（@-mention 成唯一挂载入口） |
| K7 | `storage.js:1977-1979` | 同步拉入的 status:'indexing' 文档接收端无自愈，状态列永久「索引中…」 |
| K8 | `public/app.js:6425-6428` | openSearchHit 采信死 projectId 直写 activeProjectId，新会话可「失踪」 |

### 搜索与提示词库（5）
| # | 位置 | 摘要 |
|---|------|------|
| Q1 | `public/app.js:6277-6283` | 标题搜索只覆盖当前文件夹已加载第一页 headers，索引行 denormalize 了 title 却无查询 |
| Q2 | `public/app.js:6368-6377` | folder: 匹配多文件夹时退化为全库 top-40 再过滤，定向结果被静默挤出 |
| Q3 | `public/app.js:1168-1181` | 删除文件夹后已迁入默认文件夹的打开会话被误踢回欢迎页 |
| Q4 | `public/js/kb-ui.js:856-862` | 项目文档绑定达 50 上限时静默 no-op 却弹「已更新」成功提示 |
| Q5 | `public/app.js:6207-6217` | 搜索弹窗关闭不中止进行中的 messageSearch 扫描（主线程白扫 ~1s） |

### chat 与 provider 链路（7）
| # | 位置 | 摘要 |
|---|------|------|
| C1 | `search-agent.ts:351` | refineOrStop max_tokens=400 在思考型模型上烧尽 reasoning，多轮搜索恒单轮 |
| C2 | `chat-pipeline.ts:608-613` | planDegraded 标记只走空结果分支，成功路径把本地兜底文案冒充模型思考 |
| C3 | `openai-compatible.ts:28` | 120s 空闲超时对不流式回 reasoning 的模型不可存活且无 env 覆盖 |
| C4 | `routes/providers.ts:105-113` | model-meta/pricing 调用面无等待上限、底层无并发去重，坏网络下每请求阻塞 ~15s |
| C5 | `provider-models.ts:315-321` | normalizeModelsUrl 不剥离 userinfo，与 chat/embeddings 行为不一致 |
| C6 | `routes/providers.ts:292-295` | /api/providers/test 上游错误体先全量缓冲再截断（同批代码已有 readCapped 未复用） |
| C7 | `local-models.ts:137-139` | parseLocalModels 对 openai 方言 name 优先于 id，展示名可被存成模型 id |

### dsh / harness（4）
| # | 位置 | 摘要 |
|---|------|------|
| D1 | `src/services/dsh.ts:289` | trustedHarnessAuthorities 缺 `::1`/127/8，HOST=:: 双栈下 Code mode 静默半瘫 403 |
| D2 | `src/services/dsh.ts:1050` | restart() 在旧子进程排水期触发 llm-sync，退出落盘可回滚 managed provider |
| D3 | `src/services/dsh/reaper.ts:118` | 兜底 cmdline 匹配过宽（`bin.js web`），pid 回收时可误杀无关进程 |
| D4 | `src/services/dsh.ts:614-648` | setAgentTeam 连点竞态：overlay 文件内容可与最终开关状态相反 |

### 安全横切（6）
| # | 位置 | 摘要 |
|---|------|------|
| X1 | `middleware/http-guards.ts:104-110` | Host 闸 configured 分支未排除 0.0.0.0/`*`（bindHost 分支已排除） |
| X2 | `src/app.ts:163-170` | /harness 及透传分支不校验 Sec-Fetch-Site 且无 Origin 一律放行（/api 已拦） |
| X3 | `utils/outbound.ts:51-54` | HLABS_TRUSTED_PROVIDER_HOSTS 粒度为纯主机名，任意端口免检且放弃钉扎 |
| X4 | `utils/safe-env.ts:19-33` | sanitizeChildEnv 黑名单漏 `HTTP_PROXY` 等携带 userinfo 凭据的代理变量 |
| X5 | `dsh/credentials.ts:35-39` | 凭据/settings 原子写「先写后 chmod」，崩溃遗留 0644 明文密钥 tmp 文件 |
| X6 | `utils/rate-limit.ts:82-97` | XFF 取键不读 HLABS_TRUSTED_PROXIES，限流桶可被远端轮换 |

### 前端 UI / 模块（9）
| # | 位置 | 摘要 |
|---|------|------|
| U1 | `public/app.js:4221-4223` | add-model 弹窗 Esc 连带关闭整个设置弹窗 |
| U2 | `public/app.js:777-791` | 远端删除正在流式的会话不中止流：token 继续烧、回答静默丢弃 |
| U3 | `public/index.html:449-470` | `#scroll-bottom-btn` 全仓无绑定死按钮；:667 孤儿 file input |
| U4 | `public/app.js:5814` | `hlabs:storage-blocked` toast 硬编码中文绕过 i18n |
| U5 | `public/app.js:1914-1970` | 改名输入框被并发 renderHistory 移除时 blur 不触发，新标题静默丢失 |
| U6 | `public/harness-usage-panel.js:660-663` | 用量面板切时间范围数据与 tab 错位且再点同档无法恢复 |
| U7 | `public/harness-usage-panel.js:437` | 趋势图把「费用未知」null 画成 $0，违背自家 never-fabricated-$0 规则 |
| U8 | `public/js/usage-cost.js:84-87` | 取价不带 provider 参数，同名模型可能按其他供应商条目计价 |
| U9 | `public/js/prompt-lib.js` 等 | 模块间全局耦合与注释漂移（usage-cost.js:4-5 加载顺序注释与实际相反） |

### Agent Teams / 用量后端（3）
| # | 位置 | 摘要 |
|---|------|------|
| T1 | `services/code-usage.ts:308` | 遗留单体 projcache 每请求全量解析无大小上限 |
| T2 | `services/code-usage.ts:429-443` | cache write 按输入价计费，注释「只高不低」对 write 类反向（Anthropic 1.25×） |
| T3 | `routes/dsh.ts:116-161` | `agentTeamSwitchable`/`agentTeamRequested` 已无消费者（开关已移入 harness UI） |

### 工程门禁（9）
| # | 位置 | 摘要 |
|---|------|------|
| G1 | `check-coverage-floors.mjs:23-78` | ratchet 未跟上新模块：kb-ui.js 36%/harness-proxy 79%/routes/dsh 61% 均无 floor |
| G2 | `scripts/check-docs.mjs:373-397` | §6 只扫 index.html，harness-proxy 注入的模板串资产在门外 |
| G3 | `harness-proxy.ts:375-395` | 注入资产手写 `?v=1` 游离在内容哈希机制外，可长期供发陈旧面板 |
| G4 | `.env.example` | 缺 `HLABS_DSH_SCHEDULE`（唯一已实现无文档的运营开关） |
| G5 | `.github/workflows/ci.yml:19-75` | 三 job 全钉 Node 22.19，engines 无上界，无版本矩阵 |
| G6 | `scripts/check-docs.mjs:94-175` | i18n 门禁缺 zh/en 键集对齐检查（当前 467=467 无现行缺陷，纯盲区） |
| G7 | `桌面版/tests/server-manager.test.ts:374` | 桌面单测只喂裸 pid，JSON pidfile 契约从未被测（F-13 的掩护） |
| G8 | `e2e/code-mode.spec.ts:27-28` | 第二用例负向断言无正向证据，死按钮与正确拦截同样通过 |
| G9 | 环境变量/桌面文档 | check-docs 对 README 环境变量表、桌面文档无机检（K9 类漂移持续发生） |

### 文档漂移（4）
| # | 位置 | 摘要 |
|---|------|------|
| W1 | 根 `README.md:35`、`桌面版/docs/MIGRATION_AUDIT.md:70` | 端口偏好文件名仍写 config.json，实际已拆为 server-port.json |
| W2 | `桌面版/README.md:129、162` | 仍称「共享存储没有跨进程锁」，与 v2.5.0 已落地的 sync-store.lock 矛盾 |
| W3 | `网页版/docs/ARCHITECTURE.md` | 自标 V2.5.0 但章节止于 V2.3.0 增量；总览图缺 middleware 层与 harness-proxy/provider-models |
| W4 | `桌面版/electron/server-manager.ts:452-466` | probeToken 与 buildEnv 对 HLABS_AGENT_TOKEN 来源不对称，终端注入 token 时 401 循环（偏契约缺陷，列此备查） |

## 已知项现状总账

### 第三轮遗留（K1-K10）
| 项 | 现状 |
|----|------|
| K1 消息列表全量重绘 | 仍在；已有 MESSAGE_PAGE_SIZE=50 尾部分页缓解，风险下降 |
| K2 KB 检索 | 大多仍在（非融合/全量 cosine/chunk 无 offset/PDF 抹平/无编码检测）；**跨模型混合向量已大体修复**（有测试钉住）；BM25 语料索引缓存为部分改善 |
| K3 前端首屏 | 仍在（mode-bridge.js 仍同步加载，无 defer/gzip） |
| K4 非 chat 路由无并发上限 | 部分缓解：新增 /api 全局限流 + chat 并发闸（上限 4 + 队列 32）；title/memory/embeddings 仍无并发闸 |
| K5 死 CSS | 仍在且略恶化：实测 51 个类名零引用 |
| K6 DSH 加固 | K6-1 generation 守卫仍在；K6-2 部分改善（接管时有备份）；K6-3 seedWorkspaces 仍非原子；**K6-4 pidfile 归属校验已修** |
| K7 app.js 巨型函数 | 恶化：doSend ~1067 行 / init ~936 行 |
| K8 SSE 规范兼容 | 部分已修：截断诊断顺序、truncated 上抛已落；多行 data:/event: 仍未聚合 |
| K9 文档漂移 | 部分修复：HLABS_MAX_CONCURRENT_CHAT 已入 .env.example（README 仍缺）；ARCHITECTURE 头部 V2.5.0 内容滞后；aboutText 仍 V2.0.1；新增 W1-W3 三处 |
| K10 上游 4xx 回显 | 仍在（有意保留，redact+截断后回显） |

### 09-19 架构评审（A1-A4）
| 项 | 现状 |
|----|------|
| A1 pidfile 跨仓库契约 | **未修**（本轮 F-13 确认，读侧三处全是 parseInt） |
| A2 getModelCatalog 寄生 | **已修**（迁至 dsh/catalog.ts，dsh.ts 仅 re-export） |
| A3 同步时钟偏移半边防御 | 仍在（P-05 实测复现：far-future 行两次推送 rev 1→2） |
| A4 `?v=` 撞号无门禁 | **实质性关闭**：未提交的 asset-version.ts 启动时把 index.html 全部 `?v=` 重写为内容哈希（主代理实测运行中服务器已吐 `?v=55840af1f1` 形态）；残余缺口仅 G3 的 harness 注入串 |

## 误报与分歧判定

- **P-07「6 个资源改了但 `?v=` 未 bump」判误报**：该发现基于 index.html 中的手写数字版本号，但工作树新增的 `buildAssetVersions()` 在服务端启动时把所有 `?v=数字` 重写为内容哈希，手写数字只是占位符。主代理以运行中服务器的实际响应核实（见 A4 行）。P-06 的相反结论正确。
- **P-07 对 storage 层的怀疑被其自身核实排除**：saveConversation 对无 messages 写回保留 stored.messages 的防护真实存在——丢失点精确在「孤儿对象」链路（F-1），不在 storage 层。
- **P-05 与 P-11 对未提交 sync-store 锁改动的交叉结论一致**：`acquireFlushLock` 三用例与实现配套，锁机制本身无新缺陷，属「check-then-rename 临界区闭合」的正确修复。

## 修复优先级建议

1. **立即（提交卫生）**：整批 `git add` 当前改动集一体提交（F-11），随后修 F-12（basename 撞名）与 F-10（vendor tier-3），否则下一次 re-vendor / CI coverage 必炸。
2. **本周（数据丢失）**：F-1（P0 流式丢回答）、F-5（提示词库 LWW）、F-6（persisted 谎报）、F-8（幽灵搜索）、F-3（saveRun 卡死）。
3. **本周（安全）**：F-7（回环 rebinding）、X5（tmp 0644）、X4（代理凭据）；A1/F-13 桌面侧一行改动（复用 parsePidRecord）顺手带走。
4. **短期（体验与正确性）**：F-4、F-9、C1、C3、D1、U2、K1、Q1-Q3。
5. **随缘清理**：死 CSS（51 类）、K7 巨型函数、T3/G 系门禁盲区、W 系文档。

## 修复状态（2026-09-26，评审当日）

P0 全部修复，P1 修复 12/12（含误报判定 1 项），另修复部分 P2。验证：`npm run check` 全绿，**759/759 测试通过**（新增 8 个回归测试），覆盖率 93.24 行 / 85.37 分支（门槛 85/75），50 个 per-file floor 全绿（每维 ≥1 点余量）；桌面版 `npm run check` + 50/50 测试绿（lib 重编译、server 运行时已同步）。

| 批次 | 提交 | 内容 |
|------|------|------|
| 改动集入库 | `cc8b8bd` | **F-11**（12 个 untracked 文件随 55 文件整批提交，消除干净检出崩溃） |
| A 批 | `839c0b4` | **F-13/A1**（桌面 pidfile JSON 解析 + owner 门 + 测试/脚本三处）、**F-10**（vendor tier-3 时间戳）、**X5**（tmp 0600）、**X4**（代理凭据脱敏）、**F-12**（覆盖率门禁按目录树重建路径 + ratchet 到实测） |
| B 批 | `2c600e9` | **F-1/P0**（refreshHistory 保留活对象 + 脏对象快照兜底）、**F-5**（提示词库 mergeLibraries 并集 + 删除墓碑）、**F-6**（幂等重推不再谎报 persisted）、**F-8**（purge 级联 + 幽灵清扫 + 标记 v2）、**F-3**（saveRun 双处隔离） |
| C 批 | `d06fcd9` | **F-9**（SSE 行上限只查未终结余量）、**F-7**（DNS 回环一律拒绝，localhost 族豁免）、**C1**（refineOrStop 改流式 + retryOnEmpty + 1024）、**C3**（HLABS_STREAM_IDLE_MS）、**D1**（[::1] 信任）、**F-4**（trimmedRetrieved 前端落地：注记 + 持久化 + zh/en 键）、**U2**（远端删除中止流）、G4（HLABS_DSH_SCHEDULE 入 .env.example） |
| 收尾 | `a610ecf` | floors 按 C 批后实测重定（每维 ≥1 点余量）+ 格式化 |

**仍未修复**（按价值排序，均为 P2）：S1（SYNC_SETTING_SKIP 绕过）、K1-K8（KB 八项）、Q1-Q3（搜索标题/多文件夹/删除级联体验）、C2（planDegraded 标记）、C4-C7（provider P2 四项）、D2-D4（dsh 竞态三件）、X1-X3/X6（围栏四件）、U1/U3-U9（UI 九件）、T1-T3、G1-G3/G5-G9、W1-W4、S2-S9；以及第三轮遗留清单（K 系历史项，见上文总账）。



- 12 子代理（P-01 chat 流式 / P-02 providers / P-03 dsh / P-04 KB / P-05 同步 / P-06 安全 / P-07 app.js / P-08 模块 JS / P-09 Teams 用量 / P-10 提示词搜索 / P-11 测试门禁 / P-12 桌面文档），单层禁止递归。
- 当日并发上限实测约 2（12 个同时派发 10 个秒败），改为 2 个一波共 6 波；期间 3 次 provider 验证超时（P-01/P-02、P-06/P-08）重派后成功。
- 各子代理完整原始报告（含代码片段与「核对过但无问题的点」清单）留存于会话记录；本报告为主代理逐条去重、归组、复核后的版本，P0 与 ?v= 误报判定由主代理独立验证。
