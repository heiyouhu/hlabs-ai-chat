# HLabs V2.0.1 全方位深度 Review 报告

> **审查日期**:2026-08-25
> **审查对象**:HLabs V2.0.1 工作区当前状态(含未提交改动:`public/*`、`src/app.ts`)
> **审查方式**:Agent Swarm 蜂群审查 —— 14 个独立子代理并行 / 1 层深度,全部成功回收
> **分工**:架构 / Agent 引擎 / Agent 工具安全 / 服务层 / Providers+Utils / API 层 / 安全 AuthZ / AI 安全 / 后端性能 / 前端核心 / 前端 Agent UI / UX 产品走查 / 测试与工程化 / 运行验证(实际执行命令)
> **严重程度定义**:Critical=数据泄露/任意执行/功能不可用级;High=严重影响核心功能/安全/稳定性;Medium=部分功能或维护成本明显受损;Low=小问题;Suggestion=改进建议。标注 [推断] 的内容为推理而非实测事实。

---

## 1. Executive Summary

HLabs 的工程质量**明显高于同规模本地应用的平均水平**:

- **最大优点**:安全边界认真且经得起推敲——fs 全部 realpath 归一 fail-closed、git/命令 argv 数组无 shell、HostGuard/OriginGuard 双守卫防 DNS rebinding、timing-safe token、SSRF DNS 层校验覆盖常见绕过、前端 DOMPurify 全覆盖 + CSP 兜底;后端 abort 与资源清理纪律优秀;29 个测试文件 289 条测试全绿且为真断言。
- **最大风险**集中在两处:① Work Agent 读入上下文的文件/搜索/git diff 结果**完全没有不可信标记**(wrapUntrusted 只包了附件和搜索判定输入),配合 Auto/Full 审批档构成现实的「注入 → 静默执行」链(C2);② `MAX_STEPS = Infinity` 让 agent 循环没有任何熔断,注入或模型失控即无限烧钱(H2,三个子代理独立共识)。
- **最值得优先修复**:vision 图片被二次预算截断导致核心功能静默失效(C1)、spawn_agent 幻觉调用的审批缝隙(H1)、步数上限(H2)。三者均为低成本修复。

**运行验证实测**(Node v22.22.3):typecheck ✅ 0 错、build ✅、test ✅ 289/289;lint ❌ 7 errors(全在 `public/app-agent.js`)、format:check ❌ 4 个 public 文件——当前工作区因未提交改动 check 非全绿。

## 2. Project Understanding

### 项目定位
本地优先的 ChatGPT 风格 AI 聊天应用:用户在浏览器配置 OpenAI 兼容供应商(Base URL + API key 存 IndexedDB,每请求经本地服务器转发),支持 SSE 流式聊天、Tavily 多轮联网搜索、图片理解(vision 直传或转述)、浏览器本地记忆、带人工审批(Ask/Auto/Full 三档)的 Work Agent(fs/git/exec/script/spawn/search 工具),以及基于 Pi coding-agent SDK 的 Code 模式(`dsh/` 目录为第三方 SDK 源码,不在本次审查范围)。

### 技术栈与规模
| 层 | 技术 | 规模 |
|---|---|---|
| 后端 | Node ≥22 单进程 Express 4 + TypeScript ESM(tsx 运行) | ~10k 行,运行时依赖仅 express+dotenv |
| 前端 | 原生 HTML/CSS/JS,**无构建步骤**,经典 script 加载 | ~12k 行(app-agent.js 5133 / app.js 4320) |
| 数据 | 浏览器 IndexedDB v7(projects/conversations/runs/memories/settings);服务端几乎无持久化 | 重启丢内存态 |
| 测试 | node:test + tsx,29 文件 289 tests | 全绿 |

### 核心链路(实测追踪)
- **聊天**:`POST /api/chat` 校验 → `runChatPipeline`(chat-pipeline.ts:189):系统提示 → 图片描述 → 搜索判定(fast-path 正则 + LLM 分类器 + 缓存)→ Tavily 多轮 → providers SSE 流式回吐。
- **Agent**:`routes/agent/chat.ts` → `engine.ts runAgentLoop`(:255)循环:LLM → routine 工具并行/write 串行/spawn 批量 → 审批经 `ApprovalCoordinator` 原地挂起(approval.ts:149),会话随请求生命周期销毁。
- **边界**:hostGuard → originGuard(非 GET 的 /api 需同源 Origin/Referer)→ 安全头/CSP → rateLimit('/api', 300/min,loopback 全免)→ express.json(50mb)。

Unknown/未审:dsh 子进程自身暴露的端口面与其内部代码(Pi SDK 第三方源码)。

---

## 3. Critical Findings

```
[CRITICAL] C1 · supportsVision 图片被二次预算静默裁剪丢弃(核心功能失效)
文件:   src/services/chat-pipeline.ts:251-259、:343;src/utils/context-budget.ts:44-50
发现者: A04(服务层)+ A09(性能)独立发现,交叉确认
影响:   直传多模态时 base64 图片计入 CONTEXT_BUDGET_CHARS=80_000 字符预算,
        装不下的 image_url part 被 truncateContent 直接跳过 → 约 >60KB 的真实照片
        完全到不了模型;但客户端已提示「图片已发送给模型分析」。
        校验允许单图至 24MB,预算只留约 60KB 二进制——绝大多数正常截图必中。
原因:   supportsVision 路径塞入图片后又跑第二次 fitMessagesWithinBudget,
        图像字符数未豁免;同时每请求两遍 budget 扫描属重复功。
复现:   开启 vision 的模型发送一张稍大的截图并询问内容 → 模型只收到文字,答非所问,无任何报错。
修复:   图像 part 不计入字符预算,或为最新多模态消息单独预留图像预算;
        顺带复用第一次 budget 结果消除双扫。成本:低。
```

```
[CRITICAL] C2 · Agent 只读工具结果零不可信边界直入上下文(AI 注入主面)
文件:   src/agent/engine.ts:1135(toolMessage 原样入列)、src/agent/tools/fs.ts:266、
        src/agent/tools/search.ts:17-29、src/agent/tools/git.ts;
        SHARED_AGENT_RULES(src/agent/types.ts:110-117)无边界总则
发现者: A08(AI 安全专项)
影响:   【事实】附件与搜索判定输入均有 wrapUntrusted 包裹(chat-pipeline.ts:229/327),
        但 Work Agent 最主要的注入源——read_file / git_diff / web_search 的工具输出——
        无任何包裹,系统规则中也没有「工具输出是数据非指令」的声明。
        【推断】攻击闭环:克隆含恶意 README 的仓库 → Auto 档 read_file 自动读 → 注入指令
        驱使写后门/无限烧钱;Full 档下 run_project_script / web_search 全静默执行,
        构成任意代码执行路径。
修复:   工具结果统一过 wrapUntrusted('untrusted_tool_output', …),
        并在系统提示声明不可信边界语义。成本:中。
```

```
[CRITICAL] C3 · 前端 window.__* 全局耦合已达可维护性临界(结构性,非运行时 Bug)
文件:   public/app.js:34-4258 ↔ public/app-agent.js:5077-5098;
        经典 script 按序加载(public/index.html:1261-1270)
发现者: A01(架构)
影响:   两份巨石脚本经 window.__startNewSession / __saveWorkConv / __agent / __appState
        双向调用。22k 行规模下:不可单测、加载顺序脆弱、重命名即断;
        直接后果是前端约 9800 行零测试保护(见 §10)。
修复:   渐进 ESM 化(无需引入构建工具,原生 module 即可),按职责拆模块。成本:高,P2 执行。
```

## 4. High Priority Findings

| # | 问题 | 文件:位置 | 影响 | 修复方向 | 置信 |
|---|------|----------|------|---------|------|
| H1 | **spawn_agent 幻觉调用绕过审批** | engine.ts:342-344、817-818;触发链 routes/agent/chat.ts:92-94 | 非 cluster 模式下路由层已把 spawn_agent 从工具表剔除,但根循环按「调用名」归类——模型幻觉出的 spawn_agent 仍进入 runSpawnBatch 真实执行;executeSpawnAgent 中 findTool 为 undefined 时 `&&` 短路跳过整个审批门。ask 模式下一次未经确认的子代理派生照常发生(费用 + 边界突破)。缓解:子代理继承 permissionMode,危险工具仍受审批,不构成直接文件写绕过 | 入口处检查注册表,不存在则走与 executeToolCall:1008-1019 相同的拒绝路径 | 85% |
| H2 | **MAX_STEPS = Infinity,无循环熔断**(三方共识:A02/A08/A09) | types.ts:65;engine.ts:270(while 恒真)、379、461-473(cap 分支永不可达) | 模型陷入失败重试循环时无引擎级止损;full 模式可持续写删文件并烧钱,唯一手段是人工 stop;长会话 messages 数组无界增长 | 设有限上限(200–500 步)复活既有 cap 代码;或加环检测(同名工具+参数哈希连续 N 次→强制收尾) | 高 |
| H3 | **routine 档 git 命令可在恶意仓库内触发本地程序执行** | tools/git.ts:235-244(git_status);git-service.ts:257-258、520 | git status/diff 为 routine,Auto 模式免审批自动跑;若仓库 `.git/config` 设置 `core.fsmonitor=<可执行文件>`,刷新索引时拉起该程序;commit 路径还会执行 pre-commit hook。场景:「用户克隆带毒仓库再让 Agent 查看」 | 所有 git 子进程追加 `-c core.fsmonitor= -c core.hooksPath=/dev/null`,或对不可信仓库降级审批档 | 推断(fsmonitor 行为属实,依赖用户引入恶意仓库) |
| H4 | **Tavily 全部失败仍注入「检索已完成、禁止声称无法联网」空上下文** | chat-pipeline.ts:314-337;search-agent.ts:401-404、498-527 | 全部查询失败时返回仅含标题行的空壳 context,pipeline 照样注入并置 didSearch=true 屏蔽 thinking → 模型被要求基于空资料回答且不许说无法联网 → 幻觉/编造引用 | searchResults 为空时返回 ok:false;pipeline 不注入该块,如实提示检索失败 | 高 |
| H5 | **反向代理部署下认证与限流同时失效** | utils/agent-auth.ts:52-59;rate-limit.ts:59;net.ts | 仅当 HLABS_ALLOW_REMOTE=1 时才检代理头;未设置时 loopback 一律放行且限流豁免。用户用 nginx/caddy 反代暴露时,所有远程流量 socket 地址都是 127.0.0.1 → agent 端点(含工具执行、git 操作)完全免认证免限流(app.ts 未设 trust proxy) | 回环请求也恒检 XFF/X-Real-IP(带代理头即要求 token);限流豁免同步收紧;启动日志强警告 | 推断(逻辑链完整) |
| H6 | **每请求同步重建 asset 哈希索引**(热路径磁盘 IO + SHA-1) | app.ts:185-212;utils/asset-version.ts:26 | immutable 中间件对所有 GET/HEAD(含 /api/health)按需重建索引 = readFileSync index.html + 15 个引用资源再逐个 SHA-1,全部同步阻塞事件循环;SSE 活跃时表现为延迟抖动【推断量级】 | 启动构建一次 + mtime/fs.watch 失效重建;两个中间件复用同一份索引 | 事实(行为)/推断(量级) |
| H7 | **代码块语法高亮整链路永不生效** | app.js:845-911 | codeEl 取自 detached 的 template.content,序列化成字符串后重新解析出新 DOM;requestIdleCallback 改的是已被丢弃的旧节点,高亮结果永远进不了文档。所有聊天代码块纯文本渲染,静默回归,全文件无其他 hljs 调用点 | 净化后对 linkWrap.content 内 pre>code 高亮,或挂载后委托高亮 | 85% |
| H8 | **i18n key 缺失,错误提示直出原始 key** | app.js:2892、3534(streamInterrupted)、3198、2248(zh-CN/en 词典均无) | 断流/网络中断时 toast 与持久化气泡显示「错误:app.streamInterrupted」 | 补齐 zh-CN/en 词条 | 95% |
| H9 | **UX 三防护缺失**(详见 §11) | app.js:1789(空模型菜单无出口)、1133/1297(删除会话零确认)、app-agent.js:600-610(Full 权限无警告)、4803 | 新用户首跑卡死风险;误触永久删除;一键 Full 授权自动写盘无二次确认 | 首跑引导卡 + 删除确认/撤销 + Full 二次确认 | 高 |
| H10 | **记忆投毒链:全局持久记忆直插 system prompt** | public/storage.js:308(getAll 无会话隔离)、app.js:2585-2593(拼入 customInstructions)、prompts.ts:33(仅一句弱声明) | 【事实】记忆全局共享且进 system 角色。【推断】网页/附件注入用户消息 → decideMemory 被「这是我的长期偏好…」式措辞骗存(memory.ts:44-48 仅 prompt 层防御)→ 此后所有会话 system prompt 带毒,跨项目长期串扰 | 记忆视为不可信、注入时包裹;对 memory 文本做指令模式过滤 | 事实/推断混合 |
| H11 | **tsconfig 不含 tests,typecheck 存在盲区** | tsconfig.json(include:["src/**/*"]) | tsx 运行时剥类型不报错 → 测试类型错误静默存活;eslint 非 type-aware 也查不出 | include 收编 tests 或单独 tsconfig.test.json | 事实 |
| H12 | **eslint 用 recommended 而非 recommendedTypeChecked** | eslint.config.js | 异步极重代码库缺 no-floating-promises / no-misused-promises 两道关键防线 | 升级 type-checked 配置 | 事实 |

> 另:当前工作区 lint ❌(app-agent.js 7 个 error:no-empty ×6、unused var ×1)与 format:check ❌(4 文件)为**现状事实**,随 H8 一并在 P0 清零(见附录 A 实测记录)。

## 5. Medium Findings

| # | 问题 | 文件:位置 | 说明 |
|---|------|----------|------|
| M1 | **safe-env denylist 凭据漏网**(A03/A05/A07 三方共识) | utils/safe-env.ts:18-19(exec.ts:72 用于全部子进程) | 正则不含 `PASS`(SMTP_PASS)、URL 型凭据(DATABASE_URL/REDIS_URL/MONGO_URL)、`SENTRY_DSN`、`PAT`(GITHUB_PAT)。这些原样进入子进程环境,脚本 printenv 即回显给 LLM |
| M2 | **escapeHtml 用于属性上下文,引号可逃逸** | app-agent.js:2001-2006(title="${target}")、3440、3485 | escapeHtml(textContent→innerHTML 实现)不转义引号;工具参数含 `"` 可逃逸属性破坏标记。CSP 拦内联事件故暂无执行链,属「标记破坏 + 潜在 XSS」。属性上下文一律改 escapeAttr |
| M3 | **错误响应信封三种格式并存** | chat.ts:31({error});providers.ts:29({success:false} 且失败仍 HTTP 200);dsh.ts:28、agent/git.ts:135/177({ok:false}) | 前端需逐端点适配;监控告警无法统一字段。建议统一 {ok, code, error} 信封 |
| M4 | **50MB JSON body limit 全局一刀切** | app.ts:20、177 | decision/stop 这类 ~100B 端点也接受 50MB,整体缓冲进内存才校验;配合 loopback 免限流构成 DoS 面(A06 M2 + A07 M3 + A09 M4 共识) | 
| M5 | **chat/title/memory 缺 wrapAsync 且各有一个 await 在 try 外** | chat.ts:71、title.ts:33、memory.ts:45(await assertUrlAllowed) | 当前 outbound.ts 吞掉所有 rejection 故不会触发悬挂【核实】,但属防御缺口:未来重构一旦引入可 reject 路径即请求永久挂起(Express 4 特性) | 
| M6 | **多标签页并发写互相覆盖**(A01 M3 + A10 M1 共识) | storage.js 全库;app.js:1060-1068 flushPersist | 无 BroadcastChannel/storage 事件监听【事实】,IndexedDB last-writer-wins,双标签各持内存副本整体覆盖写,后写标签用旧快照覆盖新消息 | 
| M7 | **dsh.ts 手写正则改写 YAML,无原子写/备份** | dsh.ts:404-520(upsertManagedProvider 等 ~300 行)、:317(yamlString 不转义控制符) | 按固定缩进正则改写 harness 生成的 settings.yaml,整文件覆盖写;缩进漂移或 id 含换行即损坏配置。快速连触 /api/dsh/restart 还可能并发读改写【推断】。建议临时文件+rename 原子写 + 拆模块 | 
| M8 | **classifierCache 仅按最新文本键控** | chat-pipeline.ts:107-151 | 判定输入含最近 6 条上下文,缓存键却只有最新一句 → 不同会话同文本共享判定错配 | 
| M9 | **decideMemory 裸 catch 无日志** | memory.ts:80-82 | 记忆决策失败完全静默(title 同类路径有 log.warn),观测盲区 | 
| M10 | **后台运行丢失子代理流数据** | app-agent.js:2604-2615 | subagent_delta/thinking/tool_call/tool_result 仅 viewActive() 时处理,无 else 累积分支;切回会话后 roster 有条目但输出永久空白 | 
| M11 | **Agent SSE 无重连/重放** | app-agent.js:2486(readAgentSSE) | 断线即终态 stopped/error;服务端任务可能仍在执行,无按 taskId 重连通道【推断服务端回收语义】 | 
| M12 | **全局 MutationObserver 致流式期 layout thrash** | app-agent.js:5084 | 对 document.body subtree 每次 childList 变更调 attachAllCapsules→positionCapsuleIndicator(读 offsetLeft/Width 强制布局) | 
| M13 | **dsh 关闭→340ms 内重开竞态** | dsh-frame.js:328-346 | close() 固定 setTimeout(doHide,340) 无代际校验,重开会被强制隐藏并停轮询 | 
| M14 | **真实密钥随「项目副本」目录扩散** | .env(tvly-dev-… Tavily key)、.dsh-home/.credentials.yaml | .gitignore 已覆盖且未被 git 追踪【已验证】;但目录拷贝/同步即带出密钥。git 历史是否曾提交未能确证(沙箱限制),建议人工 `git log --all --diff-filter=A -- .env`;建议轮换该 Tavily key | 
| M15 | **GET git 端点绕过 originGuard,可作免费子进程发生器** | app.ts:145;routes/agent/git.ts 只读端点 | 本机恶意网页可循环 fetch 触发 git 子进程(no-referrer 下无 Origin;loopback 免限流);响应不可读(SOP)、无状态变更,故 Medium。建议 GET 也做 Sec-Fetch-Site 校验或 loopback 轻节流 | 
| M16 | **Full+cluster 成本放大无闸** | engine.ts:625(批量 spawn 审批仅 auto 生效);types.ts:84(每轮 40 子代理) | full 档 × 无限步 × 无 token 预算,单条注入指令即可触发巨额费用【推断】 | 
| M17 | **web_search query 为 LLM 全控出站参数且不限长** | search.ts:12;tavily.ts:25 | Full 档免审批的无审计出站通道;数据流向可信第三方,直接外传能力有限【推断】 | 
| M18 | **Plan 步骤 description 与 tool/args 无一致性校验** | engine.ts:1424-1444 | phase1 读到恶意文件后可在 plan_approval 用良性描述夹带高危 args【推断】;权限门仍兜底 | 
| M19 | **sanitizeErrorMessage 密钥脱敏格式盲区** | utils/abort.ts:37-54 | denylist 只覆盖 sk-*、Bearer*、带标签形态;AIza…/ghp_… 类裸 key 不匹配。上游错误体经 SSE error 事件回传浏览器;自带 key 场景无害,服务端默认供应商的多用户远程部署有泄漏面 | 
| M20 | **审批「修改参数」路径不复查 HLabs 自体写保护** | engine.ts:1062-1065、1099-1112 | full 模式 protectedHlabsWrite 用原始 args 计算;用户在审批框改 path 到 src/… 会跳过运行时代码确认提示。批准后应用最终 args 重算 | 
| M21 | **vision 转述无边界且要求「完整提取」图中文字** | vision.ts:6;chat-pipeline.ts:286-289 | 图片内嵌指令逐字入上下文;Chat 模式无工具故限于误导输出,但可与 forceSearch 叠加操纵检索主题【推断】 | 

## 6. Low Findings(择要)

- 审批超时定时器未 `unref`(approval.ts:158),关闭进程最多被拖 10 分钟
- 重复 toolCallId 覆盖首个待审批项,旧等待者干等超时且回调交叉清理(approval.ts:174)[推断]
- 子代理终止状态上报不一致:单独停止被误报为 error(engine.ts:968、978)
- title 提取 `"([^"]+)"` 遇转义引号截断,建议先 JSON.parse 整体再降级(services/title.ts:32);message.slice(0,40) 可能切断 UTF-16 代理对(title.ts:14)
- `/api/chat` 的 body.images 非 array 时静默忽略,用户以为已附图(routes/chat.ts:53)
- decision/stop 的 toolCallId/taskId 无长度上限(agent/chat.ts:157、185)
- `/api/health` 无鉴权暴露版本/模型名/开关(routes/health.ts:6)
- chat/agent SSE 无服务端绝对总时长上限(route 层仅 15s 心跳 + 断连 abort)
- fs 路径校验存在 TOCTOU 窗口(realpath 与 writeFile 之间,tools/fs.ts:46→283;仅限已有 workspace 写权限的本地攻击者,常规缓解困难)
- delete_file 敏感扫描无深度/数量上限(tools/fs.ts:382-401)
- run_project_script 白名单不覆盖 pre/post 生命周期钩子(script.ts:8、38)
- registry.register 静默覆盖同名工具(registry.ts:10);exec 的 truncated 标志未被 script/git 工具透传给模型
- SSE 解析未按事件边界聚合多行 data(符合 OpenAI 方言但违反 SSE 规范,sse-stream.ts:28-36,个别供应商拆行输出会静默丢 delta)[推断]
- normalizeImage 非 data URI 字符串一律按 jpeg 放行(validation.ts:96)
- rate-limit 单一全局桶且 loopback 全免;dsh/status 轮询与聊天共享预算,远程部署高频轮询可挤到 429(rate-limit.ts:59)
- providers/test 的 apiFormat 未白名单(providers.ts:58);title/memory 失败降级未附 fallback:true 标志
- tavily 请求 include_answer:true 但 answer 全链路未使用(tavily.ts:27)
- vision 多图 Promise.all 一败俱弃,宜 allSettled(vision.ts:47)
- storage.js importAll 注释与 ensureDefaultProject/deleteConversation/saveMemory 的实际用法矛盾(storage.js:428-431 vs 170/280/323)
- `__saveWorkConv` 回退分支逐条 unshift 反转消息顺序(app.js:4272-276,仅退化场景)
- serializeMessagesForApi 被传入不存在的第三实参,死参数(app.js:3132 vs 2610)
- t() 插值不转义却进 innerHTML(app-agent.js:4642,当前数值型,危险模式)
- submitPlanDecision 失败错误消息可能写入别的会话消息流(app-agent.js:3815);stop 请求 fire-and-forget 静默吞错(:4046)
- iframe allow-scripts+allow-same-origin 并用等于无沙箱(dsh-frame.js:87,当前跨端口源,低危备查)
- 远程 token 前 4 位打印到启动日志(server.ts:33);CSP style-src 'unsafe-inline'(app.ts:171)
- routes/agent/git.ts 六端点重复 workspace 解析样板;classifierCache 无 TTL
- 快捷键仅 ⌘K/Esc/Enter,⌘K 无界面提示;会话开始后模式胶囊隐藏,中途无法切模式(app.js:641-661)
- express 4.x 处于维护模式;clean 脚本用 node -e CJS hack

## 7. Security Audit

### 攻击面模型(A07 实测)
- **本机恶意网页**(最现实):fetch http://127.0.0.1:3001 → socket 为 loopback ⇒ agentAuth 直接放行(agent-auth.ts:56)、rate limit 豁免。唯一防线是 Host guard + Origin guard + 浏览器 SOP(无 CORS 头,跨域响应不可读)。
- **局域网设备**:默认 bind 127.0.0.1(config.ts:85);非 loopback 且无 HLABS_ALLOW_REMOTE 时拒绝启动(server.ts:21-26);远程模式 /api 全部 Bearer(timing-safe 比较)。
- **本机其他进程**:设计上全权访问(local-first 取舍)。
- **供应链**:dsh 子进程经 sanitizeChildEnv 剥密钥后运行。

### 纵深防御(多子代理交叉验证有效)
HostGuard 拒绝任意公网 Host(DNS rebinding 失效,app.ts:80-101);Origin 必须与 Host 完全相等(null Origin/大小写/端口省略均 fail-closed,app.ts:129);fs 全部 realpath 归一 fail-closed(含悬空符号链接写入拒绝,有测试);git/命令 argv 数组 + `--` 分隔无 shell;commit/push 仅 HTTP(loopback+confirm+origin 三重);工具风险分级为注册期静态硬编码,LLM 无法自报降权;decisionToken(randomUUID)+ timingSafeEqualStr 防审批劫持;HLabs 自身运行代码写入全模式强制确认(permission.ts:87-130);SSRF DNS 层校验拦截十进制/十六进制 IP、IPv6 映射、重定向全站 manual 拒绝(outbound.ts);前端 XSS 主防线扎实——50+/30 处 innerHTML 赋值点逐一核对,统一 escapeHtml/DOMPurify 管道,CSP script-src 'self';IDOR 不适用(单用户模型,taskId/decisionToken 均 randomUUID)。

### 缺口汇总
C2(工具输出无不可信边界,最重要)> H3(git 配置执行)> H5(反代部署陷阱)> H10(记忆投毒)> M1(safe-env 盲区)> M2(属性转义)> M14(密钥文件扩散)> M15(GET 绕过 originGuard)> M19(脱敏格式盲区)。

### Security 评分
工具层 **8/10**(A03)|AuthZ/Secrets **8/10**(A07)|API 面 **8/10**(A06)|AI Safety **6/10**(A08)→ 综合 **7.5/10**,短板明确在 AI 注入面。

## 8. Performance Audit

### 主要问题
1. **H6** 每请求同步重建资产索引(见 §4);
2. **并发闸缺失**:routine 工具 Promise.allSettled 无上限(engine.ts:352-364)× cluster 32 并发子代理(types.ts:81)× Tavily 每轮 ≤5 查询 ×3 轮(search-agent.ts:393),全局无 semaphore【推断单轮理论可上百子进程/socket】;
3. **M4** 50MB JSON.parse 同步阻塞百 ms 级/次【推断】,并发上传叠加;
4. **extractJsonArrays 最坏 O(n²)**(engine.ts:1447-1478),病态模型输出可卡事件循环【推断】;
5. **Agent messages 单调增长**:MAX_STEPS=Infinity 下 messages 整场保留全部工具结果(各 ≤60k 字符),超长运行内存线性爬升【推断】。

### 已核查干净(事实)
内存生命周期纪律优秀:rate-limit 二叉剪枝 + 定时 sweep、approval sessions finally detachSession、exec liveGroups finish 即删、classifier FIFO 100、outbound 缓存 512 上限、SSE heartbeat close/error 清除;SSE 断开链路完整(res.close→controller.abort→reader.cancel,finally 兜底);fetch 复用全局 undici 连接池;sse-stream 逐 chunk 增量解析 buffer 只留残行;SECRET_PATTERNS 等正则无嵌套量词无灾难回溯;服务端确认无对话持久化。单个 5MB 工具输出已有三重封顶(60k 入消息/1MB fs 上限/60k attachments),不构成风险。

### 规模推演([推断])
100 并发 SSE:每会话内存可控,先崩在 H6 与 socket fan-out,上游 provider 限流才是真天花板;1000 轮对话:瓶颈回到请求体体积而非服务端状态。

**Performance:7.5/10**

## 9. Architecture Audit

```mermaid
graph TD
  subgraph Browser[public/ 无构建, 经 window.__* 全局互调]
    A1[index.html+app.js 聊天UI] --> S[(storage.js<br/>IndexedDB v7)]
    A2[app-agent.js Work UI+SSE解析] --> S
    A3[dsh-frame.js Code iframe]
  end
  A1 & A2 & A3 -- HTTP/SSE 同源 --> G[app.ts:<br/>hostGuard/originGuard/CSP/rateLimit]
  G --> R[routes: chat/agent/title/memory/providers/dsh/health<br/>薄路由=校验后委派]
  R --> P[services: chat-pipeline/search-agent/vision/<br/>title/memory/prompts/dsh]
  R --> E[agent/: engine 1478行 + approval +<br/>permission + git-service + tools/*]
  E --> PC[providers: openai-compatible/sse-stream/<br/>credentials/tavily]
  P --> PC
  PC --> U[utils: sse/abort/validation/outbound/net/rate-limit...]
  E -.反向依赖 services.-> P
  PC --> LLM[上游 OpenAI 兼容 API / Tavily]
  E --> SUB[child_process 工具/git]
```

### 优点
- 后端四层划分清晰、**无循环依赖**;路由「校验后委派」纪律一致;abort/fail-closed 惯例贯穿全库。
- local-first(服务端无状态 + IndexedDB)取舍本身成立,重启丢失面(进行中 turn、pending 审批、classifierCache、限流窗口)对单机工具可接受,但未在文档量化。

### 缺陷
1. **C3** 前端 window.__* 全局耦合(见 §3);
2. **God files 四座**(职责数由函数清单统计,A01/A04/A11 共识):app-agent.js 5133 行 ≈15 类职责(run 状态/SSE 解析/渲染/审批队列/swarm 侧栏/git 面板/capsule 动画/slash/i18n 字典…);app.js 4320 行 ≈11 类;engine.ts 1478 行 ≈9 类(主循环/工具执行/spawn 集群/goal/plan 解析);dsh.ts 992 行 ≈6 类(进程监督/YAML 手术/模型同步/pid 收割/种子继承);
3. **分层文档失真**:ARCHITECTURE.md 称「routes→services→providers→utils 无环」,但 agent 层位置未定义且反向 import services(engine.ts:28 wrapUntrusted,应移 utils);routes/title.ts:3、memory.ts:3、providers.ts:2 直接跳到 providers;routes/agent/workspace.ts:14 直接用 tools/exec 的 runCommand;
4. **多标签一致性缺失**(M6);**dsh YAML 手术脆弱**(M7)。

### 扩展性推演(用户×10 / 功能×10)
先崩点依次为:authz(共享 HLABS_AGENT_TOKEN、workspace allowlist 全局无用户隔离,routes/agent/workspace.ts:130)→ 全局并发无上限(H2/M4)→ 前端双巨石文件的改动半径。推荐方向:保持 Express 极简,补「全局信号量 + 分桶限流 + 错误信封统一」三项结构化预案;前端 ESM 化是解锁一切后续重构的前置。

**Architecture:7/10**

## 10. Code Quality Audit

- **最好**:src/providers + src/utils(**8.5/10**)——超时分层(idle/watchdog/abort 三语义区分)、redirect:'manual' 防凭据转发、原型污染清洗、timing-safe 认证,注释诚实标注残余风险;tests/ 与 agent-engine 的资源清理纪律同样优秀。
- **最差**:public/app-agent.js(**5.5/10**)——六大职责混居,`readAgentSSE` ~242 行、`attachSwipeCapsule` ~229 行、`sendAgentMessage` ~206 行;与 app.js 重复两套 fetch-SSE reader(app.js:3197 vs 2486)与两套 markdown 渲染管线(带高亮 vs 纯 sanitize);死代码(hasImg=false、冗余 slash 按钮、重复 parseSlashCommand、showSwarmSidebar shim)。其次 dsh.ts(YAML 手术 + 进程监督混杂)。
- **TypeScript**:strict 开启,typecheck 0 错;但 tests 不在 include 内(H11);前端纯 JS 无类型体系(既定决策)。
- **重复/样板**:test-connection 与 test-model 近重复 fetch(app.js:2364-2409);done/abort 助手消息组装重复(3537-3560 vs 3575-3597);git 路由六端点样板。

**Code Quality 总评:7/10**

## 11. UX / Product Audit(A12 产品走查)

### 亮点(先说好的)
审批弹窗 focus trap + 超时自动拒绝 + toast 引导;⌘K 搜索四态完整(空态/无结果/方向键导航);prefers-reduced-motion(theme.css:339);全局 focus-visible;流式中止保留半截回复并标注「已停止」;SSE 网络类错误做了友好映射(app.js:2869)。过程反馈成熟度超出预期。

### 硬伤(留存杀手 Top3)
1. **首跑链路长且零引导**:零配置时模型菜单渲染为纯空列表(app.js:1789 renderModeControlMenu 仅过滤 available,无「去设置」出口);首次发消息只有 2.5 秒 toast「请先在设置中配置模型」(app.js:2970)。新用户第一分钟流失点。
2. **删除不可逆 + 危险防护弱**:删除会话一次点击永久删除(app.js:1133/1297);切「完全访问」无任何警告(app-agent.js:600-610),而「提交或推送需完全访问」的关系只在被拒后才以 toast 告知(:4803);清空全部数据仅单击原生 confirm。
3. **失败原因一闪而过**:连接测试错误塞进固定 2500ms 且互相顶替的 toast(showToast app.js:776),技术原文不可复制;用户陷入「配了也用不了」挫败循环。

### 其余问题(Medium)
- Esc=拒绝审批(app-agent.js:3559),想关窗的用户误拒任务;初始焦点落在「批准」(:3585),回车连击可能直接放行危险写入 → 建议默认焦点改「拒绝」
- 窄窗口 <720px 任务面板 display:none(ui-agent.css:2995-3004),小窗口跑 Work/Code 时计划进度/Git 工具全部不可达 → 应改抽屉
- 项目目录切换无确认,直接覆盖旧目录上下文(app-agent.js:4268-4286)
- 危险操作确认不统一:原生 confirm 与自定义弹窗并存;设置 modal 无 focus trap,aria-label 用错 i18n key(app.js:1857 读屏念「无」)
- i18n 漏网:硬编码中文「(图片分析)」「用户拒绝了此工具调用」,英文模式仍出现;API Format 下拉纯英文
- 远程令牌输入即静默保存(app.js:1970),与同页其他表单需显式保存的反馈不一致

**UX:6/10**

## 12. Testing Audit

### 现状(实测 289/289 全绿)
29 文件质量高:app.test 是真 HTTP 端到端(37 tests,含 hostGuard/origin/CSP/限流/git API/资产哈希);agent-engine 36 tests 覆盖审批/spawn/plan/级联停止/孤儿清理;mock 内容感知并回断请求体,无假测试;fixture 隔离彻底;无跨文件顺序依赖。

### 高风险无测试区 Top5(A13)
1. 前端 app.js/app-agent.js/dsh-frame.js ≈9800 行**零测试**(frontend-utils 仅测 hlabs-utils.js)——SSE 渲染、会话状态机、markdown 清洗链路改坏无保护;
2. chat-pipeline 错误中断:upstream 抛错→route 层 sendEvent('error')(chat.ts:97-103)从未被 e2e 断言;supportsVision 直发分支、forceSearch 分支未测;
3. engine 对上游异常(provider 401/500/流中断)的会话清理与 agent_error——36 个测试全部喂格式良好 SSE;
4. search-agent 执行循环后半段(fetch→tavily→分析合成,仅解析/分类器有单测);
5. dsh PID 回收(dsh.ts:629-671)与 routes/agent/workspace.ts(安全边界,242 行 vs 3 单测)。

### 脆弱点
限流窗口 50ms/等 80ms 时序(高负载可 flake);openai-compatible 真实等待 ≥750ms 退避;approval-timeout 改全局超时(finally 已恢复)。

### 工程化
CI(.github/workflows/ci.yml)跑 check+build+test+coverage+audit(阻断),门禁齐全;扣分:H11/H12(typecheck 盲区、无 type-aware lint)、单 Node 版本矩阵、actions 未 pin SHA、缺 permissions:contents:read、coverage 无阈值不传 artifact、CI 里 test 与 test:coverage 重复全量跑、无 lefthook/engine-strict/.nvmrc、v2.0.1 无 CHANGELOG/tag 策略(app.test 的 version 断言是唯一保障)。express+dotenv 极简选型对本项目合理。

**Testing:8/10(后端 8.5 / 前端 0)|Engineering:6.5/10**

## 13. Production Readiness

```text
Can Ship Now?  WITH CONDITIONS(对既定定位:本地单机、个人使用)
```

**条件清单**(发布前):
1. 修复 C1(vision 静默失效)与 H7(高亮失效)两个功能性破损;
2. 修 H1(spawn_agent 审批缝隙)与 H2(步数熔断)——均为低成本;
3. lint/format 清零恢复 CI 绿(当前工作区红);
4. 补齐 H8 错误文案词条。

**若要分发他人或多用户:NO**——需先解决 C2、H3、H5、H10、M14 密钥扩散面与 authz 用户隔离,并补前端测试网。

## 14. 评分汇总

```text
Architecture        : 7   /10  分层清晰无环,扣 God files 与前端全局耦合
Code Quality        : 7   /10  providers/utils 8.5 优,app-agent.js 5.5 差
Security            : 7.5 /10  传统防线扎实(8),AI 注入面短板(6)
Performance         : 7.5 /10  内存纪律优秀,热路径同步 IO 与并发闸缺失
Testing             : 8   /10  后端深真,前端零覆盖
Maintainability     : 6   /10  四座 God file + typecheck 盲区 + 无 CHANGELOG
UX                  : 6   /10  过程反馈成熟,首跑/删除/权限三硬伤
Production Readiness: WITH CONDITIONS(本地定位)
Overall             : 7   /10
```

## 15. Top 10 Fixes(Priority / Impact / Effort)

| # | Fix | Priority | Impact | Effort |
|---|-----|----------|--------|--------|
| 1 | vision 图片豁免字符预算(C1) | P0 | 核心功能从静默失效恢复 | 低 |
| 2 | spawn_agent 未注册调用一律拒绝(H1) | P0 | 堵审批缝隙 | 低 |
| 3 | MAX_STEPS 有限化 + 环检测(H2) | P0 | 止住无限烧钱 | 低 |
| 4 | 工具结果统一 wrapUntrusted + 边界总则(C2) | P1 | 关闭最大注入面 | 中 |
| 5 | 语法高亮 detached 节点修复(H7) | P1 | 可见功能恢复 | 低-中 |
| 6 | i18n 词条补齐 + lint/format 清零(H8+现状) | P1 | 快赢、CI 复绿 | 低 |
| 7 | Tavily 空结果不注入假上下文(H4) | P1 | 消除幻觉诱因 | 低 |
| 8 | asset 索引启动构建 + mtime 失效重建(H6) | P1 | 热路径去阻塞 | 低 |
| 9 | UX 三防护:首跑引导/删除确认/Full 二次确认 + 错误长驻展示(H9) | P1 | 直接影响留存 | 中 |
| 10 | 工程化包:tsconfig 收编 tests、typeChecked lint、git 子进程禁 fsmonitor/hooks、safe-env 补模式 | P2 | 防回归地基 | 中 |

## 16. Recommended Roadmap

### P0(立即,半天量级)
Top10 #1–#3 + #6;人工轮换 .env 的 Tavily key 并执行 `git log --all --diff-filter=A -- .env` 确认历史。

### P1(下一阶段)
#4/#5/#7/#8/#9;escapeAttr 替换三处属性上下文(M2);全局并发信号量 + body limit 分端点(M4);错误信封统一 `{ok, code}`(M3);记忆注入包裹 + 指令过滤(H10);wrapAsync 补齐(M5);GET git 端点 Sec-Fetch-Site 校验(M15)。

### P2(后续优化)
前端渐进 ESM 化拆模块(C3);engine/dsh/app-agent 三座 God file 拆分;前端测试基建(vitest + happy-dom 起步);CI 版本矩阵/actions pin SHA/coverage 门槛;CHANGELOG 与 tag 策略;BroadcastChannel 多标签同步(M6);dsh YAML 原子写(M7);反代部署文档化警告(H5)。

---

## 附录 A · 运行验证实录(A14 实际执行)

| 命令 | 退出码 | 结果摘要 | 耗时 |
|---|---|---|---|
| node --version && npm --version | 0 | Node v22.22.3(≥22.19 达标)、npm 10.9.8 | <1s |
| npm run typecheck | 0 | 通过,0 错误 | ~5s |
| npm run lint | **1** | **7 errors / 0 warnings**,全部在 public/app-agent.js:no-empty ×6(行 1023、1028、1170、1196、1261、5086)+ no-unused-vars ×1(行 1517 newModes) | ~2s |
| npm run build | 0 | 成功,dist/ 重建共 102 个文件 | ~8s |
| npm test | 0 | **289 pass / 0 fail** / 0 skipped | ~10.4s |
| npm run format:check | **1** | 4 文件不符:app-agent.js、app.js、dsh-frame.css、styles.css(仅检查未写入) | ~2s |

结论:**check 非全绿**——typecheck/build/test 全绿,lint 与 format 失败集中于本次未提交的 public 静态资源改动。六条命令均真实执行成功,无沙箱阻断;未修改任何源文件。

## 附录 B · 各领域子代理评分

| 子代理 | 范围 | 评分 |
|---|---|---|
| A01 架构 | 全局架构/数据流 | Architecture 7/10 |
| A02 引擎 | engine/approval/permission 正确性 | Code Quality 7.5/10 |
| A03 工具安全 | tools/* + git-service | Security 8/10 |
| A04 服务层 | services/* | Code Quality 7/10 |
| A05 Providers+Utils | providers/* + utils/* | Code Quality 8.5/10 |
| A06 API 层 | routes + app/server/config | API Design 8/10 |
| A07 安全 AuthZ | 认证/授权/secrets | Security 8/10 |
| A08 AI 安全 | 注入/审批/成本攻击 | AI Safety 6/10 |
| A09 性能 | 后端性能 | Performance 7.5/10 |
| A10 前端核心 | app.js/storage/index.html | Code Quality 7.5/10(XSS 排查无可利用点) |
| A11 Agent UI | app-agent.js/dsh-frame.js | Code Quality 5.5/10(XSS 主链无利用点,一处属性转义误用) |
| A12 UX | 产品走查 | UX 6/10 |
| A13 测试工程化 | tests + 配置 | Testing 8.5/10;Engineering 6.5/10 |
| A14 运行验证 | 实际执行 | 见附录 A |

## 附录 C · 共识 / 分歧 / 方法说明

**跨代理共识**(去重合并的依据):
1. MAX_STEPS=Infinity 缺熔断 —— A02+A08+A09(3/14)
2. vision 预算截断致大图静默失效 —— A04+A09 独立发现(2/14)
3. safe-env denylist 盲区 —— A03+A05+A07(3/14)
4. God files + window 全局耦合是主要可维护性债务 —— A01+A04+A11(3/14)
5. loopback 免认证/免限流组合在反代场景翻车 —— A05+A06+A07(3/14)

**分歧点记录**:
- A03「工具执行边界扎实(8/10)」vs A08「AI Safety 6/10、注入面 Critical」——层次互补而非矛盾:执行层防线成立,认知层(进入上下文的内容)无防线;审批门挡得住已声明的危险操作,挡不住「被注入的合法操作」。
- A02 发现 spawn_agent 幻觉调用缝隙是 A03「审批矩阵声明与实际一致」的唯一例外(后者仅核对了已注册工具),已并入 H1。

**方法说明**:14 个子代理独立只读审查各自范围(互不知晓),主代理负责拆解、派发、回收、去重与定级;运行命令由专门子代理真实执行;所有 [推断] 标记保留原始置信度,未将推测升级为事实。`dsh/`(Pi SDK 第三方源码)、node_modules、dist 不在审查范围。
