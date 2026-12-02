# HLabs 第三轮深度评审报告

- **日期**：2026-09-10
- **基线**：v2.2.0（`2eaf2fb`）→ 评审时 HEAD `2eaf2fb`
- **规模**：12 个子代理 / 单层 / 12 次调用（`agent-swarm`）
- **性质**：只读评审，未修改任何产品代码
- **方法**：12 个维度并行评审 → 主代理对**每一条 P1 级发现独立读码验证** → 实测复现关键工程结论 → 去重合并

---

## 一、执行摘要

v2.2.0 的两轮修复基本落地，**没有发现 P0 级产品缺陷**：渲染护栏、SSRF 主机钉扎、鉴权链、限流、密钥脱敏、KB 缓存失效、仓库卫生都经得起检查（XSS 专项给出 8/10，并明确"无可用注入"）。

但本轮暴露出 **7 类"用户真实会遇到、平时不易察觉"的 P1**，集中在五个位置：

1. **进程可被意外杀死** —— WS 握手窗口内未监听 socket `error`，客户端重置（含正常关闭标签页）会让 `uncaughtException` 触发 `process.exit(1)`。
2. **数据可被静默清除** —— 全仓从未调用 `navigator.storage.persist()`，IndexedDB 处于 best-effort 模式，而本应用没有云端备份。
3. **多标签写冲突** —— 同一会话在两标签并发编辑会互相覆盖；A 删除、B 仍 dirty 会让已删会话"复活"。
4. **模型收到错误输入** —— 上下文二次裁剪把注入的附件/检索片段排在用户提问之后，按"新→旧"保留时会把**用户的问题静默丢掉**，产出无意义回答且不报错。
5. **工程门禁失效** —— `.env` 里的 `HLABS_ALLOW_REMOTE=1` 让本地 `npm test` 恒定 16/270 失败、CI 的 `npm audit` 也必然红灯；同时无覆盖率门槛，`/api/embeddings` 路由零测试。

此外 SSRF 钉扎漏了一条出站路径（联网分类器），KB 的"混合检索"名不副实，前端有 3 项交互/性能缺陷，无障碍有 5 项 P1，CSS 有约 585 行已确认无消费者的死代码。

**结论**：产品功能与安全基线扎实，本轮要补的是**可靠性、数据安全与工程闭环**，而非重写。其中 6 项属于"改一行到十几行"即可消除的高危问题，建议立即处理。

---

## 二、各维度评分

| 维度 | 子代理 | 评分 | 一句话理由 |
|---|---|---|---|
| 后端安全 | W2 | 7/10 | 主体防护完备且经测试锁定，SSRF 钉扎漏一处出站路径 |
| Chat 流式与并发 | W3 | 7/10 | 双看门狗/中止链/FIFO 槽位正确，但预算裁剪语义错误致静默答错 |
| DSH 集成 | W4 | 7/10 | 生命周期与配置同步扎实（50 测试全绿），WS 崩溃面与写坏配置无回滚是实缺口 |
| KB RAG | W5 | 7/10 | 功能完整、边界稳，检索为"二选一+全量扫描"，引用无页码 |
| app.js 架构与性能 | W6 | 6/10 | 状态/持久化设计成熟，渲染与流式交互有明确可感知缺陷，巨型函数未拆 |
| 前端渲染安全 | W7 | 8/10 | 无可用注入；扣分来自链接加固可绕过与同源 iframe 沙箱失效 |
| storage 数据层 | W8 | 6/10 | CRUD 与导入原子性好，但无持久化申请、无并发写锁，属结构性风险 |
| UI / CSS 架构 | W9 | 6/10 | 基座规范好（令牌层+z 表），死代码与令牌一致性债明显 |
| 无障碍 | W10 | 6/10 | 结构/i18n/reduced-motion 达标，焦点管理与流式播报有可复现缺陷 |
| 测试与工程化 | W11 | 6.5/10 | 单测质量高、类型干净，但测试非隔离+CI 红灯+无覆盖率门槛 |
| 性能与可观测性 | W12 | 6/10 | 出站超时体系扎实，入站超时/内存放大/健康信号在长跑弱网下有缺口 |
| 设置弹窗重构（新代码） | W1 | 7/10 | 功能正确、无断链，焦点圈闭有实证缺陷且留下可定位死代码 |

**综合**：**6.7 / 10**——工程底子好于评分给人的印象（类型严格、依赖仅 3 个、仓库干净），扣分主要来自"最后一个闭环没合上"。

---

## 三、Top 10 问题（按严重度 × 真实触发概率排序）

> 以下每条均经主代理**独立读码复核**；标注「实测」的由主代理亲自执行命令复现。

### 1. 【P1｜可用性】WS 握手窗口未监听 socket error，可致进程退出
- **位置**：`src/utils/ws-proxy.ts:27-105`（`socket.on('error')` 仅在第 101 行、即收到上游 101 之后才挂载）；`src/server.ts:162-169`
- **机制**：Node 在发出 `upgrade` 事件前会移除自身的临时 socket error 监听。握手窗口最长 10s（`HANDSHAKE_TIMEOUT_MS`），窗口内客户端 RST 触发无监听的 `'error'` → 抛出 → `uncaughtException` → `process.exit(1)`。
- **触发**：**不限于恶意**——浏览器正常关闭标签页或网络抖动即可。
- **修复**：函数入口加 `socket.on('error', () => socket.destroy());`（幂等），成本 1 行。

### 2. 【P0｜工程质量】本地测试门禁恒红，CI 末步必失败
- **位置**：`src/config.ts:7`（无条件 `dotenv.config()`）；`.env:5`（`HLABS_ALLOW_REMOTE=1`）；`.github/workflows/ci.yml:23`（`npm audit --omit=dev` 无 `--audit-level`）
- **实测**：`npm test` → `1..270 / pass 254 / fail 16`；失败全为 HTTP 测试 `401 !== 400/200`。加 `HLABS_TRUST_LOOPBACK=1` 后降至 2 条。`npm audit --omit=dev` → `exit 1`（body-parser→qs 3 moderate）。
- **影响**：README 推荐的 `npm run verify` 在开发机永远失败；CI（无 `.env`）却恒绿——本地与 CI 行为背离，真实回归会淹没在 16 条噪音里。
- **修复**：`NODE_ENV==='test'` 时跳过 dotenv + 测试脚本清空 `HLABS_ALLOW_REMOTE`；`npm audit fix` 升级 express/qs 或设 `--audit-level=high`。

### 3. 【P1｜正确性】上下文二次裁剪静默丢弃用户问题
- **位置**：`src/services/chat-pipeline.ts:259`（首次 fit）→ `:276/:302/:452` 把附件、检索片段、搜索上下文 `push` 到数组**末尾** → `:472` 二次 `fitMessagesWithinBudget`；`src/utils/context-budget.ts:98,115-117`
- **机制**：`budgeted` 先在 :259 裁剪（正确）。随后附件/检索/搜索上下文被追加到数组末尾，于是它们比用户提问"更新"。:472 的二次裁剪按**新→旧**保留，`room <= 0` 时 `break` 丢弃更旧的消息——**用户提问正是被丢的那条**。附件上限 60k + 检索上限 40k 已超 80k 预算。
- **影响**：模型只收到 system + 上下文片段，产出无意义回答，无任何报错。属"静默答错"。
- **修复**：裁剪时钉住最后一条 user 问题与首条 system，把上下文视为可丢弃部分；或把上下文合并进提问同一条消息。

### 4. 【P1｜数据安全】从未申请持久化存储
- **位置**：全仓无 `navigator.storage.persist()`；仅有 `storage.js:1161` 的 `navigator.storage.estimate()` 用于展示
- **机制**：IndexedDB 默认 best-effort，磁盘紧张时浏览器可**无提示整体清除**会话与知识库；本应用无云端备份。
- **修复**：`init()` 成功后调用 `navigator.storage.persist()`，未授予时在设置页提示。

### 5. 【P1｜数据安全】多标签并发写无锁，编辑覆盖 / 已删会话复活
- **位置**：`public/storage.js:92-99`（仅广播失效）；`public/app.js:746`（本标签 dirty 的 id 直接 `return` 忽略远程变更）；`public/app.js:658-677`（`flushPersist` 全量覆盖）
- **机制**：两标签同时编辑同一会话 → 后写覆盖前者，编辑静默丢失；A 删除、B 仍 dirty → B 落盘**复活已删会话**。
- **修复**：记录增加 `rev`/`updatedAt` 乐观锁，`saveConversation` 前比对；收到远程 delete 时清理对应 dirty。

### 6. 【P1｜安全】SSRF 钉扎漏一条出站路径（联网分类器）
- **位置**：`src/providers/openai-compatible.ts:611-624`（`classifyYesNo` 的 options **无 dispatcher 字段**，内部 `chatComplete` 未传）；`src/services/chat-pipeline.ts:193-208`（调用处未传，而同文件 `:346/:417/:478` 均正确透传）
- **机制**：`postChat`（`:116`）仅当传入 dispatcher 时才 DNS 钉扎，否则回落到全局 Agent + OS DNS。T1 `assertUrlAllowedWithPin` 放行并钉住公网 IP 后，T2 分类器用 OS DNS 重解析，可被 DNS 重绑定翻转为内网地址，把最近 6 条对话上下文 POST 到内网。
- **前提**：攻击者能影响 `baseUrl` + 已配置 Tavily 搜索 + 未命中 fast-path。属纵深防御被绕过的真实缺口。
- **修复**：`classifyYesNo` 增加 `dispatcher` 参数，由 `shouldSearchForChat` 透传 `input.dispatcher`。

### 7. 【P1｜交互正确性】切换会话无代次守卫 + 流式上翻被立即拽回
- **位置**：`public/app.js:308-357`（`await getConversation` 后无序号校验直接改 `activeId` 并渲染）；`public/app.js:402-425`（`if (!isAtBottom && !state.isStreaming) state.userScrolledUp = true;`）
- **机制**：① 快速 A→B 时 A 的慢响应后到会覆盖 B 的视图；② 流式期间上翻**根本不置位** `userScrolledUp`，自动滚动**立即**把用户拽回（比"3 秒后"更严重），若流式前已置位则 3s 后被强制清标志并拽底。
- **修复**：加 `routeSeq` 代次守卫；滚动判定与 `isStreaming` 解耦、删除 3s 强制拽底。

### 8. 【P1｜性能】消息列表全量重绘
- **位置**：`public/app.js:1251-1354`（`renderMessages` 清空后逐条 `appendMsg`）、`:3166`、`:1475`
- **机制**：每次发送/切路由都对最多 50 条可见消息逐条重跑 `marked.parse` + template 解析 + `DOMPurify.sanitize` + 链接改写，静态估算 80–250ms 主线程阻塞；长会话每条新消息都重复解析历史。
- **修复**：抽出 `renderMessageNode(msg)` 返回节点，只 append 新增消息，维护 `msgId→node`。预计发送耗时降约 90%。
- **注意**：此项与 W6 报出的"发送周期 `renderHistory` 调用 3–4 次 + 首屏历史重建约 3 次"叠加，是同一根因的两处表现。

### 9. 【P1｜无障碍】读屏用户无法正常使用（三处叠加）
- **流式刷屏**：`public/index.html:171` `#messages aria-live="polite"`；`public/app.js:552-556` 每个 rAF 改写回复区文本 → 读屏持续播报且 `renderMessages` 整段替换 innerHTML 再触发一次。
- **焦点圈闭失效**：`public/app.js:2170-2182` 的 `trapFocus` 未过滤隐藏元素，DOM 末尾的 `#settings-import-file[hidden]` 被当作 last → 在最后一个可见控件按 Tab **直接跳出弹窗**进入背景（背景无 `inert`）。**此项由 W1（设置弹窗专项）与 W10（无障碍专项）在互不知情下独立发现，置信度高。**
- **主输入框无可访问名称**：`public/index.html:265-273` 仅有 placeholder，且该 placeholder 由 CSS 伪元素渲染，AT 完全读不到。
- **修复**：流式期 `aria-live="off"`（或 `role="log"` + busy）、done 时一次性播报；`trapFocus` 按可见性过滤 + 背景 `inert`；composer 补 `aria-label`。

### 10. 【P1｜功能质量】KB 的"混合检索"实为二选一，且每轮全量扫描
- **位置**：`public/js/kb-ui.js:166-206`（向量优先，候选为空才落 BM25）；`kb-ui.js:170-181`、`public/js/kb.js:168-191`（对每个 chunk 算 cosine 且每次重算 `normB`，再全量 `sort`）
- **机制**：编号、专名、代码符号等词面精确匹配在向量可用时被完全丢弃，且不足 TOP_K 也不补齐；20 文档×3000 块×1536 维 ≈ 9×10⁷ 次乘加跑在主线程，发送卡顿数百毫秒至秒级。
- **修复**：向量归一化入库 + 预存范数 + 堆选 topK；两路各取 top-N 做 RRF/加权融合后按 `chunk.id` 去重。
- **附带（P2）**：并发重嵌仍可写入跨模型混合向量（`kb-ui.js:315-344` 无锁）；chunk 无 `page/offset` 元数据致引用不可精确回溯；PDF 抽取把整页抹成一个段落；纯文本无编码检测（GBK 中文变乱码仍入库）。

---

## 四、其余确认发现（按主题，未进 Top 10 但建议排期）

### 安全（纵深）
- `/harness` 代理请求头未剥离 hop-by-hop、未重算 `Content-Length`（`src/app.ts:255-267`）——响应侧有 hop 集合，请求侧没有。
- 限流键取 `X-Forwarded-For` **最左**值可伪造（`src/utils/rate-limit.ts:83-88`）；反代追加语义下攻击者换桶即可绕过 `RATE_LIMIT_MAX`。仅影响 `HLABS_ALLOW_REMOTE=1` + 反代部署。
- 外链 `rel` 加固可被 `target` 绕过（`public/app.js:509-517` 的 `!anchor.hasAttribute('target')` 判断 + `hlabs-utils.js:194-206` 放行 `target`/`rel`）→ 自定义窗口名不享受隐式 noopener，构成 reverse tabnabbing（需用户点击）。
- DSH iframe `sandbox="allow-scripts allow-same-origin …"`（`public/dsh-frame.js:87`）+ 同源 CSP → 沙箱形同虚设，被框页可访问主应用 IndexedDB。
- DOMPurify 未 `FORBID_ATTR:['style']` / `FORBID_TAGS:['form']`；CSP 缺 `form-action`/`base-uri`。
- 上游错误体经 SSE 回显给客户端（`openai-compatible.ts:277-281` + `routes/chat.ts:114`），`sanitizeErrorMessage` 只抹 API key 形状。

### 性能与资源
- `embedTexts` 响应体无读取截止（`openai-compatible.ts:383-394`）——headers 到达后 `postChat` 的 timer 已 cleanup，`await response.json()` 未与任何 signal race，上游 body 停住要挂到 undici 默认 300s。
- 请求体**先缓冲后排队** + chunked 绕过 1MB 预检（`src/app.ts:627` 取 `content-length`，缺失时为 0 放行；`express.json` 在 `:634`，chat 队列闸门在 `:710`）→ 每请求最多 50MB 堆内存。
- 非 chat 路由无并发上限且 loopback 免限流（`rate-limit.ts:67-70`、`app.ts:701-758`）——`/api/title`、`/api/memory`、`/api/embeddings` 无闸门。
- 入站 server 超时全用 Node 默认（`server.ts:36`）：慢 body 可占资源 5 分钟。
- 出站错误体未 `cancel`（`dsh.ts:404-411,833`）→ keep-alive 池外 socket 游荡。
- 每请求重复 DNS 解析（`outbound.ts:150-211`，allow 结果不缓存）。
- 前端首屏：12 个 classic script 无 `defer`，`app.js` 196KB + `styles.css` 88KB 无 gzip/压缩，无关键 CSS 内联（`index.html:13,620-633`）。

### 数据与状态
- `purgeWorkConversations` 事务缺 `conversationHeaders`（`storage.js:1107` 事务只含 `conversations`/`runs`，`:1116` 却调 `tx.objectStore('conversationHeaders')`）→ 抛 `NotFoundError` 被空 catch 吞掉，header 永不删除 → 历史列表出现点不开的"幽灵会话"。
- `deleteProject` 不更新 `header.projectId`（`storage.js:394-397`）→ 按 project 过滤时会话消失。
- `importAll` 结构校验薄弱、无条数/字节上限；`dryRun` 全量载入（`storage.js:1043-1061,1013`）。
- `exportAll` 一次性 `getAll` 全部会话（含内嵌 base64）+ 全部 `kbChunks` 再 `JSON.stringify`，大库易 OOM；且遗漏 `hlabs_model`/主题等 localStorage 偏好（`storage.js:974-1004`）。
- KB 配额错误静默：`kb-ui.js:382` 的 `saveKbDoc` 在 try 之外，调用方无 catch → unhandled rejection 仅 `console.warn`（`app.js:717`），用户零提示。
- 设置写入无失败处理/回滚（`app.js:2050-2069,2079-2085`）：await 后无条件 `showToast`，IndexedDB 失败时 UI 显示成功。

### 流式链路
- SSE 解析未按规范聚合多行 `data:`、丢弃 `event:`（`sse-stream.ts:44-52`）→ 上游折行输出时碎片全部 parse 失败被静默跳过 → 空回复。
- 超时诊断顺序错误（`openai-compatible.ts:560-572`）：先抛"工具调用不完整"再判超时，超时被误报为截断。
- 截断未上抛（`sse-stream.ts:153-155` 记录 `truncated`，`chat-pipeline.ts:486-494` 忽略）。
- 图片豁免预算（`context-budget.ts:15,51-52`）：`image_url` 记 2000/张且截断时无条件保留全部图片，footprint 可超 `maxChars`。
- 背压 `drain` 无超时且无条件把 `pendingBytes` 归零（`sse.ts:90-98`）。

### DSH
- 陈旧代 readiness 可劫持状态与内部 URL（`dsh.ts:1124` 仅判 `state==='starting'`，无 generation/child 守卫）。
- 同步写 `settings.yaml` 无写后校验、常规路径无备份/回滚（`dsh.ts:877-885`）→ 文本拼接产出畸形 YAML 会原子地写坏用户配置。
- `seedWorkspaces` 仍非原子直写（`dsh.ts:278-284`，而 settings seed 已 tmp+rename）。
- 多实例共享 `HLABS_DSH_HOME` 时误杀他人 harness（`dsh.ts:925-949` + pidfile 不校验归属）。
- `status.logTail` 返回子进程原始 stderr 未过 `logger.redact`（`dsh.ts:1293-1295`）。

### UI / CSS
- 设置弹窗层级用错令牌（`styles.css:2738` 用 `--z-float`=300，而 `.nav-float` 用 `--z-float-top`=500）→ **浮动导航浮在模态遮罩之上且可点击**。
- 类名跨组件冲突：`.search-result-title` 在 `styles.css:2168`（抽屉）与 `:2538`（模态）各定义一次，后者全局覆盖前者。
- `.models-layout` 无 ≤768 断点（`styles.css:3279-3289`）→ 390px 下两列被压爆。
- 令牌绕过与失效引用：23 处硬编码 hex + 24 处 rgba、322 处无刻度间距；`--border`/`--bg-soft`/`--glass-*`/`--brand-gradient` 等被引用但未定义（`styles.css:4098,4279,3761-3804`）。
- 焦点不可见：`.switch input{opacity:0}`（`styles.css:3129`）仍吃全局 outline；`.setting-inline-input:focus{outline:none}`（`:3032`）无替代环。
- 触控目标偏小：`.history-action-btn` ~24px、`.action-btn` 30px、`.search-results-close` 28px，移动端未放大。

### 无障碍（其余）
- 对比度未真正达标：正文链接 `#4d6bfe` on `#fff` = **4.33:1**（<4.5）且默认无下划线；primary 按钮白字蓝底 4.33:1（13px）；`:root` 占位符 `#7d848f` 3.77:1；success 底白字 3.30:1。
- 缺可访问名称：`#memory-enabled`、`#language-select`、`#settings-search`、`#search-modal-input`、附件/挂载"×"按钮。
- 搜索弹窗无 `role="dialog"`/`aria-modal`，关闭不归还焦点，Esc 仅绑输入框。
- 模型/深度菜单 `role="menu"` 但子项无 `role="menuitem"`、无方向键、无 Esc。
- 设置打开时页面出现两个 `<main>`。

### 工程化
- 无覆盖率门槛（`package.json:24` 仅打印）。当前真实 88.32 行 / 81.91 分支，可设 85/75。
- `/api/embeddings` 路由**零测试**（`src/routes/embeddings.ts:22` 的 `normalizeEmbedInputs` 与 SSRF/鉴权全未锁）。
- `runSearchAgent`（`search-agent.ts:372-575`）与 `analyzeResults`（`:214-295`）无测试；`memory.ts` 主流程仅 32.56% 行覆盖。
- `no-floating-promises`/`no-misused-promises` 仅 `warn`，CI 未 `--max-warnings 0`（`eslint.config.js:31-32`）。
- `tsconfig` 未开 `noUncheckedIndexedAccess`/`exactOptionalPropertyTypes`。
- 文档漂移：`docs/ARCHITECTURE.md:191-201` 仍列已删除的 `agent-engine`/`agent-tools` 套件与 `src/agent/*`，标题仍是 V2.0.1；`HLABS_MAX_CONCURRENT_CHAT` 代码在用但 README/`.env.example` 未记；CHANGELOG 缺 `Unreleased`（tag 后已有 2 次 feat 未记录）。

### 死代码（已核实无消费者）
- CSS：约 62 个规则块 / ~585 行（约 13%），含 `.search-sources*`、`.source-chip`、`.popover`、`.depth-popover`、`.settings-row/hint/storage/version`、`.model-selector`/`.model-popover*`/`.model-option*`、`.source-drawer*`、`.skeleton-line`、`.history-search`、`.slash-cmd`、`.input-chips`、`.welcome-logo` 等（已抽查 10 个选择器在 JS/HTML 中零命中）。
- HTML：`#git-commit-dialog`/`#git-diff-dialog`（`index.html:480-595`，约 115 行）全仓无 JS 引用，`role="dialog"` 不会生效。
- JS：KB picker 整条链路（`kb-ui.js:501-565`）、`renderMountedDocs` 空转 —— `openKbPicker` 仅被定义与导出、**全仓无调用者**，且 `dom.kbFileInput` 已不存在，一旦调用必抛 TypeError。
- 令牌：约 41 个未使用令牌（整层 `--layer-1-*`、`--brand-glow`、`--bg-glow-*`、`--shadow-xl`、`--swarm-width` 等）。

---

## 五、关键洞察

| # | 洞察 | 支持子代理 | 置信度 |
|---|---|---|---|
| 1 | 上两轮修复整体落地，本轮**无 P0 产品缺陷**；问题性质从"安全漏洞"转为"可靠性/数据/工程闭环" | W2/W7/W8/W11 | 高 |
| 2 | 最危险的一类问题是**静默失败**：答错不报错（裁剪丢问题）、存不住不提示（配额/写入失败）、删不掉不报错（孤儿 header） | W3/W8 | 高 |
| 3 | "最后闭环未合上"是本轮主线：**本地测试恒红** + 无覆盖率门槛 + 无持久化申请 —— 三者都是"以为有保护、实际没有" | W8/W11 | 高 |
| 4 | 前端瓶颈已从"功能"转为"渲染与状态一致性"：全量重绘、竞态、滚动意图被忽视 | W6/W10 | 高 |
| 5 | 无框架手写 CSS/JS 的债务开始显现：类名冲突、z 层级用错令牌、~585 行死代码、41 个未用令牌 | W9/W1 | 高 |
| 6 | v2.2.0 移除功能后**留下了未清理的 DOM/JS/CSS/i18n**（KB picker、git 弹窗），且其中一处是"坏的死代码"（引用已删 dom 键） | W1/W9/W10 | 高 |
| 7 | 安全纵深已较强，剩余缺口都在"信任边界"：模型输出（target/rel、上游错误体）、同源 iframe、DSH 子进程输出 | W2/W7 | 高 |
| 8 | 多项修复**缺少回归测试锁定**（embeddings 路由、搜索主循环、chat FIFO 队列、KB picker 死代码），下次重构会静默回归 | W11 | 中高 |

---

## 六、Top 10 优化点（按 ROI = 收益 / 成本 排序）

| # | 优化点 | 成本 | 收益 | 关联合并 |
|---|---|---|---|---|
| 1 | `ws-proxy.ts` 入口加 socket `error` 监听 | 1 行 | 消除进程意外退出 | W4 |
| 2 | 测试脚本 `NODE_ENV=test` 跳过 dotenv + 清 `HLABS_ALLOW_REMOTE` | 数行 | 恢复本地 `verify` 绿灯，消除 16 条噪音 | W11 |
| 3 | 裁剪时钉住最后一条 user 问题 + 首条 system | 小改 | 消除"静默答错" | W3 |
| 4 | `navigator.storage.persist()` + 结果提示 | 数行 | 大幅降低数据被整体清除风险 | W8 |
| 5 | 设置弹窗 `z-index` 改 `--z-modal` | 1 行 | 修"导航浮于模态之上可点击" | W9 |
| 6 | `trapFocus` 可见性过滤 + 背景 `inert` | 1–3 行 | 修 Tab 逃出模态（a11y 契约） | W1/W10 |
| 7 | 流式期 `aria-live="off"`、`done` 时一次性播报 | 小改 | 读屏可用性（当前实际不可用） | W10 |
| 8 | 前端脚本全部 `defer` + 零依赖 zlib gzip | 小改 | 首屏 284KB → 约 80KB | W12 |
| 9 | 删除 ~585 行死 CSS + ~115 行死 HTML + KB picker 死链路 + 41 个未用令牌 | 中（需逐项确认） | 体积 −13~15%，消除潜在 TypeError | W1/W9/W10 |
| 10 | 覆盖率门槛（85/75）+ 补 `embeddings` 路由测试 + 修 CI audit | 中 | 质量闭环，防覆盖率腐化与 CI 红灯 | W11 |

**一句话取舍建议**：第 1–7 项合计改动量约几十行，却覆盖了本轮全部"会让用户真实受损"的问题，建议作为同一批立即修完；第 8–10 项排入下一迭代。

---

## 七、Roadmap

### 立即（当天，< 2 小时，合计约几十行）
1. WS 握手期 socket error 监听（防崩溃）
2. 测试环境隔离 `.env`（恢复本地绿）
3. 裁剪钉住用户问题（防答错）
4. `navigator.storage.persist()`（防数据清除）
5. 设置弹窗 z-index 令牌修正（UI 层级 bug）
6. `trapFocus` 可见性过滤 + 背景 `inert`
7. 流式 `aria-live` 治理

### 短期（本周，1–3 天）
8. 多标签写乐观锁（`rev`/`updatedAt` + 远程 delete 清 dirty）
9. `classifyYesNo` 透传 dispatcher（补齐 SSRF 钉扎）
10. 切换会话代次守卫 + 修流式滚动意图
11. 移除已确认死代码（CSS/HTML/JS/i18n）与未用令牌
12. 补 `aria-label`/`label`（composer、记忆开关、语言下拉）+ 链接对比度与下划线
13. 修 `purgeWorkConversations` 事务 store + repair 清理孤儿 header

### 中期（2–4 周）
14. 消息增量渲染（`renderMessageNode` + `msgId→node`），去掉重复 `renderHistory` 与首屏多重渲染
15. KB 检索改造：向量归一化入库 + 预存范数 + 堆选 topK；向量/BM25 RRF 融合；doc 级重嵌锁 + 向量世代号
16. 非 chat 路由加并发闸门；入站超时显式化；body 闸门前移
17. 前端首屏优化（defer + gzip + 关键 CSS）
18. 覆盖率门槛 + embeddings/搜索主循环测试 + CI audit 修复 + lint 硬门禁

### 长期（1–3 个月）
19. `app.js` 巨型函数拆分（`doSend` 724 行、`init` 707 行；建议先抽 `handleStreamEvent` 与 `js/settings-ui.js`，沿用 `kb-ui` 桥接模式）
20. SSE 规范兼容（多行 `data:` 聚合、`event:` 透传、解析失败计数）+ 超时/截断诊断优先级修正
21. 可观测性：`/api/health` 增队列深度/内存/降级信号；请求 id 与访问日志；日志轮转
22. DSH 加固：readiness generation 守卫、managed 写前备份+写后校验、pidfile 归属校验、Harness 移出同源
23. 文档同步（ARCHITECTURE 重写 + CHANGELOG Unreleased + 环境变量补录）

---

## 八、CTO 视角

### 7 天：止血
**目标**：消除"用户会真实受损"与"工程假绿"两类问题。
- 完成立即项 1–7（约几十行改动），把"进程被杀""答案答错""数据被清除""假绿门禁"四类风险关掉。
- 用两个真实标签页复现并修复多标签覆盖/复活；用真实上游验证 SSE 多行 `data:` 行为。
- 验收标准：`npm run verify` 本地与 CI 同绿；WS 握手期 RST 不再致进程退出；会话切换无覆盖；流式可正常上翻阅读。

### 30 天：质量闭环
**目标**：把"靠人盯"换成"靠门禁"。
- 覆盖率门槛（85/75）+ 补高风险零测试模块（embeddings、搜索主循环、chat FIFO 队列）+ CI audit 转绿 + lint 硬门禁。
- a11y 达到**可验证**的 AA（对比度用脚本核验而非人工声称；焦点圈闭/可访问名称/Aria 状态有测试）。
- 性能：消息增量渲染 + 首屏 defer/gzip；KB 检索融合与向量归一化入库。
- 数据：多标签乐观锁 + 配额错误可识别提示 + 导入/导出分批与校验。
- 验收标准：一份可重复执行的"发布前检查单"，全部绿灯才可发版。

### 3 个月：架构债与可持续性
**目标**：降低后续每次改动的边际成本。
- 拆分 `app.js` 两个 700 行巨型函数，建立模块边界（建议沿用已跑通的 `kb-ui` 上下文桥接模式，避免一次性引框架）。
- CSS 建立：间距刻度 + 令牌收敛 + 单一 z 层级来源 + 删除零引用令牌；把"类名跨组件冲突"作为 lint/约定问题解决。
- 可观测性：健康检查具备真实诊断价值（队列/内存/降级），配合请求 id 使长跑问题可定位。
- DSH 可靠性收尾（readiness/写回滚/归属校验）+ Harness 独立 origin 的隔离评估。
- 文档与代码同步机制（架构文档随结构变更更新，CHANGELOG 用 Unreleased 段）。
- 验收标准：新增一个中等功能不再需要触碰 `app.js` 的巨型函数；新增 UI 组件不会引入新的 z-index 魔数或死令牌。

---

## 九、交叉验证与误报澄清

**验证方法**：主代理对每一条 P1 级发现**独立读取源码复核**（不依赖子代理结论），并对关键工程结论**实机执行命令**。

**已独立确认的关键项**：
- W4 WS 崩溃面（`ws-proxy.ts` 全文 + `server.ts:162-169`）
- W3 裁剪丢问题（`chat-pipeline.ts:259/276/302/452/472` + `context-budget.ts:98,115`）
- W2 SSRF 残留（`classifyYesNo` 签名 + 调用处 + `postChat` 分支）
- W8 未 `persist()`（全仓 grep）+ purge 事务缺 store（`storage.js:1107/1116`）
- W6 流式滚动（`app.js:402-425`）+ 会话切换竞态（`app.js:308-357`）
- W1 焦点圈闭 / 非幂等弹窗 / KB picker 死代码（`app.js:2170-2203`、全仓 grep `openKbPicker`）
- W7 链接加固绕过 + DSH sandbox（`app.js:509-517`、`hlabs-utils.js:194-206`、`dsh-frame.js:87`）
- W10 `aria-live` + git 弹窗死标记（`index.html:171`、全仓 grep）
- W12 `embedTexts` 无截止 + chunked 绕过预检（`openai-compatible.ts:383-394`、`app.ts:627/634/710`）
- W9 z-index 令牌错用 + 死选择器抽查（`theme.css:147-151`、`styles.css:429/2738`、10 个选择器零命中）
- W11 P0 **实测**：`npm test` → `pass 254 / fail 16`

**交叉互证**（不同子代理独立得出同一结论，提升置信度）：
- 设置弹窗焦点圈闭：W1（设置专项）与 W10（无障碍专项）**互不知情下均发现**。
- 死代码遗留：W1（KB picker）、W9（CSS/HTML）、W10（git 弹窗）从三个角度独立发现同类问题。

**本轮未产生新的误报**；同时复核确认了上一轮已澄清的判定仍然成立：导出 apiKey 泄漏（`stripSecrets` 已覆盖）、编码 IP 绕过（`validation.ts:121-227` 无洞）、token 恒定时间比较（`agent-auth.ts:19-23`）、KB 缓存失效（前端全部写路径均调 `invalidateKbCache`）、仓库卫生（119 个跟踪文件，`.gitignore` 覆盖完整，无构建产物/截图被误提交）。

---

## 十、评审局限

1. **多数性能数字为静态推算**（消息重绘耗时、KB 检索延迟、导出内存峰值），未在真机 profiling；建议按"数量级"理解，落地前先测量。
2. **浏览器行为未实测**：多标签覆盖/复活、导入损坏 JSON 的浏览器事务 abort 行为、`popover` 层级实际观感，建议用真实浏览器复现确认。
3. **部分结论依赖第三方内部实现**：DSH harness 的 YAML 缩进策略、其是否自带 WS 心跳；`vendor/highlight.min.js` 版本。
4. **`npm run build` 未执行**（会写删 `dist/`，遵守只读约束）；`tsc --noEmit` 通过可隐含编译无类型错误。
5. **威胁模型为本地单用户应用**：安全项定级已按"上游模型返回恶意内容 + 用户导入的第三方文件 + 本机其它页面"评估，未按公网多租户虚高定级。
6. **本期明确不做**：Docker/打包/分发、多用户/云端部署、服务端向量库、深色主题。相关建议未纳入。

---

## 附录：子代理分工

| 编号 | 维度 | 主要范围 |
|---|---|---|
| W1 | 设置弹窗重构专项 | 2eaf2fb/f06532d 新代码：状态、焦点、持久化、死代码 |
| W2 | 后端安全复审 | outbound/net SSRF、app/server 中间件、限流、agent-auth、ws-proxy |
| W3 | Chat 流式与并发 | chat-pipeline、sse-stream、abort、context-budget、FIFO 队列 |
| W4 | DSH 集成 | services/dsh.ts（1355 行）、routes/dsh、ws-proxy、dsh-frame |
| W5 | KB RAG 全链路 | kb-ui、kb.js、storage 向量、embeddings、分块/BM25/融合/引用 |
| W6 | app.js 架构与性能 | public/app.js（4676 行）：渲染、事件、内存、状态、拆分 |
| W7 | 前端渲染安全 | marked+DOMPurify 全渲染点、safeExternalUrl、跨源信任边界 |
| W8 | storage 数据层 | public/storage.js（1274 行）：迁移、配额、导入导出、多标签 |
| W9 | UI / CSS 架构 | styles.css（4353 行）：死代码、令牌、z 层级、响应式 |
| W10 | 无障碍与交互 | index.html、ARIA/焦点/键盘、对比度计算、动效 |
| W11 | 测试与工程质量 | 实测 typecheck/lint/test/覆盖率、类型安全、CI、文档漂移 |
| W12 | 性能与可观测性 | 超时体系、连接池、缓存、日志、健康检查、首屏加载 |
