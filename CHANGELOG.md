# Changelog

All notable changes to HLabs are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/) with semantic versioning.

## [2.7.0] — 2026-10-05

### Added

- **普通 Chat 支持工具调用（v1：联网搜索）。** 设置 → 个人化新增「工具调用」开关
  （随设备同步，随消息以 `toolSettings` 上报）。开启后服务端向模型 advertised
  内置工具 `web_search`（ Tavily 复用，结果带 `[n]` 编号并强制包
  `untrusted_search_results` 边界——搜索结果是数据不是指令），模型可自主决定
  检索、按引用作答；工具调用与结果作为步骤出现在过程时间线上（一个静默执行
  工具的回合与一个凭空编造的回合在时间线上不可区分）。供应商能力按 host/model
  判定：`deepseek-reasoner` 不上架工具、Ollama 不发 `tool_choice`、未配置 Tavily
  密钥不上架；供应商拒绝 `tools` 字段时自动降级为普通对话一次（第二次失败照实
  报错），并在 `done` 事件带 `toolDegraded` 说明原因，重载会话后可见。工具模式
  下跳过启发式搜索漏斗（两个检索机制同时跑等于对同一问题付两次费）。单轮上限
  8 次工具调用（`maxToolRounds` 可由浏览器请求、服务端夹顶）。`tool_calls` 历史
  完整回放（此前只保留 role+content，工具历史回上游会变成「没调工具却来了结果」）。

- **深色模式。** 设置 → 个人化新增「主题」三态：跟随系统 / 浅色 / 深色。偏好存在
  `localStorage` 的 `hlabs_theme`，由新增的 `public/theme-boot.js` 在**任何样式表
  解析之前**完成解析并写到 `<html>` 的 `data-theme` 上——首帧即是正确主题，没有
  白闪；CSP 是 `script-src 'self'`，所以引导脚本是外部同源文件而非内联。选「跟随
  系统」时，系统深浅色切换会实时生效（`matchMedia` 订阅），显式选择永远压过系统。
  `theme.css` 新增 145 项颜色令牌的暗色副本（玻璃四层、边框、阴影、代码面、状态
  色与旧字面色值 `--bg-chrome`/`--hover-quiet`/`--btn-disabled-*`/`--logo-ink`），
  声明在无 `backdrop-filter` 回退块**之后**（同特异性，源码顺序决定暗色玻璃在旧
  浏览器上不变回浅色实面）。`styles.css` 中 20 余处写死色值改为令牌引用（浅色主题
  像素不变）；Code 模式覆盖层（退出按钮 / 团队开关 / toast）与桌面版窗口底色、
  启动图同步适配。实测深色正文对比度 16.1:1、浅色 17.4:1，全页面无白块残留。
  旧 build 写在 `hlabs_theme` 的残留偏好不再被清除（此前 V1 只有浅色，会主动
  `removeItem`）。桌面版启动图 CSP 为 `default-src 'none'`（禁脚本），深浅色由
  `prefers-color-scheme` 媒体查询决定，与主进程 `nativeTheme.shouldUseDarkColors`
  取色一致；若用户显式选深色而系统是浅色，窗口首帧仍有一帧白（渲染进程偏好存在
  localStorage，主进程读不到）。

- **聊天输入支持 PDF / DOCX 附件。** 此前拖 PDF 进聊天会被静默路由进知识库摄取，文本
  附件路径（单文件 20k / 总量 60k）也容不下真实文档。现在拖入/选择的 PDF、DOCX 在浏览器
  端解析出全文（复用知识库的 vendored pdf.js 3.11.174，CJK cmaps 与 CVE-2024-4367 防护
  照常生效），作为消息附件直接随请求给模型读；附件条目先显示「正在解析…」，完成后回填
  并标记截断。行为变化：聊天窗口拖 PDF = 附件直接读（不再自动进知识库）；知识库页面
  上传入口不变。附件文本上限随之放宽至单文件 60k / 总量 120k（与 KB 全文注入单块上限
  对齐，最终裁剪由上下文预算兜底）。无文本层的扫描版 PDF 移除占位并提示（无 OCR）；
  解析中的附件不点亮发送键，提前发送则保留在输入卡随下一条消息走。

## [2.6.0] — 2026-09-29

### Added

- **Chat 模式新增「深度研究」**（对标 ChatGPT Deep Research 的本地实现）。入口在输入卡
  `+` 菜单（该菜单随新条目回归：添加附件 + 深度研究）：点「深度研究」进入一次性待发
  状态（输入卡出现可点击的「深度研究」胶囊，发送后自动清除），发送后先经澄清环节——
  `POST /api/research/clarify` 生成最多 3 个澄清问题，前端渲染成「研究澄清」卡片，可
  逐条作答或跳过；确认后进入多轮研究循环：规划研究子问题 → Tavily 并行检索（深入档
  附带全文抓取）→ 分轮阅读分析（要点流式进过程时间线）→ 缺口裁决决定续搜或收束 →
  生成报告大纲（新 SSE 事件 `research_outline`）→ 流式产出带 [n] 引用的结构化长报告
  （系统提示词切换为报告规则，`max_tokens` 放宽至 16384，可配）。快速/深入两档在澄清
  卡片里切换（快速 ≈ 2 轮 / 2 分钟，深入默认 5 轮 / 6 分钟预算），档位偏好存设置行
  `deepResearch` 随设备同步；时间预算耗尽或检索中断时降级为「用已收集材料出报告」，
  不让整轮失败。服务端核心是新的 `src/services/research-agent.ts`（复用 search-agent 的
  REASONING/QUERIES 解析与 `search_*` 事件词汇，前端时间线零改动复用，仅新增大纲步骤
  与「已完成深度研究 · N 轮 · N 来源」完成标签）；重载会话后澄清简报、大纲与轮数照常
  回填。规模可调：`HLABS_RESEARCH_DEEP_ROUNDS` / `HLABS_RESEARCH_TIME_BUDGET_MS` /
  `HLABS_RESEARCH_REPORT_MAX_TOKENS`。研究请求与普通对话共用 `MAX_CONCURRENT_CHAT=4`
  并发闸，深入档单次约占位 3-8 分钟，Tavily 用量上升（深入档单次最多 25 次检索）。
- **Code 模式设置页的模型行会自动补齐元数据与思考等级。** 自定义供应商的模型此前只有
  供应商 `/models` 能列出的裸信息——显示名与 id 相同、没有输入模态、`settings.yaml` 里
  没有 `reasoningEfforts`，于是对话框的模型选择器永远显示不出推理档位（pi-ai 的目录按
  provider 路由键查，用户自建的路由键查不到任何条目）。现在 `ui-settings-models` 的模型
  列表（新增 `dsh-hlabs-model-meta.patch`，vendor 时排在 input-types 之后）在挂载、采纳
  「获取可用模型」的结果、以及手输 id 失焦时，向 HLabs 放行的
  `GET /api/providers/model-meta` 批量回填显示名 / `contextWindow` / `maxTokens` / 输入
  模态 / pi-ai `reasoningEfforts` 线格式表（端点新增数值字段与 `reasoningEfforts`，与
  托管 provider 同源同词表）。只补空缺：网关已披露或用户改过的值一律不覆盖；保存后
  `settings.yaml` 热加载，选择器即点亮对应档位。独立部署的 harness（前面没有 HLabs）
  拿不到端点时静默降级为手填。
- **Code 模式有了自己的「用量与成本」。** 入口在 Harness 自己的设置对话框里（代理注入
  `harness-usage-panel.js`/`.css`，导航栏多出「用量与成本」一行），内容是一个仪表盘：
  时间范围 tab（7/30/90 天/全部）、四张统计卡（总费用 / 总 tokens / 会话数 / 缓存命中率）、
  手写 SVG 的每日估算费用面积图（不引图表库——CSP 只放行 'self'、public/ 无构建步骤）、
  按模型的横向条形分解与明细表。按 provider/model 汇总全部会话的 token 用量（未命中输入 /
  缓存读取 / 缓存写入 / 输出）与估算费用。LLM 流量不经过 HLabs（Harness 自己直连 provider），
  数据取自 Harness 落盘的投影缓存 `<DSH_HOME>/storages/session_projcache/`（现行
  `sessions/<id>.json` 与遗留单体 `session_projcache.json` 两种格式都读，同 id 以目录格式
  为准），`?days=` 把汇总与趋势一并裁到最后 N 个本地日历日（TTL 缓存按范围分键）；趋势按
  会话**最后活动日**归桶——投影只有会话级时间戳，跨天会话整份计入最后一天。单价走 Chat 侧
  同一份 models.dev 目录；缓存读/写 token 按 input 单价计入（models.dev 不发布缓存折扣价，
  按原价只会高报不会低报）。目录未收录的模型显示 token 与 `—`，不编造 $0。
  界面在对话框内是 DOM 注入而非 slot 插件：slot 账本在 Harness 客户端包内部，
  外部脚本拿不到；实测注入的导航行与面板在其 React 重渲染（切分区/切语言）后存活，
  颜色挂载时从对话框计算样式复制，明暗主题都不用改文件。

### Removed

- **设置里的「联网搜索」页已删除。** 开关收口到输入框旁的「智能搜索」按钮；触发方式
  （自动判断 / 每次都搜索）与已保存的 Tavily 密钥沿用存储里的值继续生效，密钥留空则走
  服务器 `.env` 的 `TAVILY_API_KEY`，只是不再提供编辑入口。

### Fixed

- **`.gitignore` 里的裸模式 `dsh/` 收窄为 `/网页版/dsh/`。** 该模式会匹配**任意层级**的
  `dsh` 目录，于是把 `src/services/dsh/`（`services/dsh.ts` 导入的模块目录）也排除在版本库
  之外 —— 全新克隆会拿到一个引用了不存在文件的 `dsh.ts`，构建直接失败，而本地因为文件都在
  磁盘上，任何门禁都不会报警。其余几处 `dsh` 目录（`dist/`、`.runtime/`、`release/` 下）本来
  就由各自的规则忽略，因此收窄到供应商 harness 的确切路径即可。
- **Code 模式崩溃后能自己恢复，不再需要重启整个应用。** 无主写锁的清理
  （`sweepStaleLocks`）原先只挂在启动路径 `boot()` 上，而崩溃自动重启、以及手动重启 /
  「+」菜单团队开关切换这两条路径直接调用 `launch()`。harness 被强杀时可能正持有
  `settings.yaml.lock` / `.credentials.yaml.lock`，这类锁此后会一直挡住每一个写入方：
  每次启动都等满超时后 exit 1，重启循环无限重复，Code 模式直到整个应用重启前都不会
  回来。两条重启路径现在都先扫一遍无主锁（新增回归测试：回退该修复即失败）。
- **Harness 崩溃的原因不再只出现在 debug 日志里。** 子进程 stderr 原先只按 `debug`
  级别记录，而默认 `LOG_LEVEL=info` 会把它滤掉，用户能看到的全部解释只有
  「exit code 1」；状态里的 `logTail` 又只在 `state === 'error'` 时暴露，而崩溃重启
  期间状态一直是 `starting`，界面就永远停在「启动中」。现在每次安排重启时会把 stderr
  尾部以 `warn` 打出来。
- **共享数据目录下，两个同版本实例同时落盘不再互相覆盖。** `flush()` 的「检测外部改动」
  与「整文件重写」原先是两步：两个进程可能都读到「无外部改动」、各自构建不含对方记录的
  快照，然后先后 rename —— 后写者静默丢弃先写者的记录（README 里「同毫秒同尺寸的写入
  仍可能相撞」说的就是这个窗口）。现在两步收进一个**只覆盖单次落盘**的锁
  （`<数据目录>/sync-store.lock`）：`openSync(..., 'wx')` 原子创建，持有者 pid 记在文件
  里，持有者已退出则自动破锁，抢不到锁就退化成既有的「保持脏 + 有界重试」路径。因此它
  不新增失败模式，也**不会**让第二个实例起不来 —— 锁在落盘期间持有，不是进程生命周期。

### Changed

- **`src/app.ts` 的 harness 反向代理与请求信任边界各自成为独立模块（1288 → 640 行）。**
  `proxyToHarness` 原本是 `createApp` 里一个 **459 行**的箭头函数（约占该文件 40%），现在
  是 `src/services/harness-proxy.ts` 里的 `createHarnessProxy({ faviconCache })` ——
  `faviconCache` 原是 `createApp` 的闭包变量，改为工厂参数后，代理可以脱离整个 app 单独
  构造与验证。host/origin 守卫（`stripHostPort` / `readHostPolicy` / `createHostGuard` /
  `originGuard` …）搬进 `src/middleware/http-guards.ts`；`app.ts` 仍 re-export
  `isAllowedHost` / `isAllowedHostWithPolicy` / `originAllowed` / `originGuard`，公开面不变
  （`server.ts` 与守卫测试继续从 `app.js` 导入）。
  顺带一提：行长棘轮立刻发现那行 675 字符的 503 页面**随函数搬了家** —— `app.ts` 的旧基线
  条目被判定为陈旧而失败，新文件被标为超限。基线跟着代码走，这是它该有的行为。
- **`src/services/dsh.ts` 按职责拆成 7 个模块（2376 → 1192 行）。** 这个文件同时装着进程监管、
  僵尸回收、无主锁清理、YAML 块写入、凭据读写、models.dev 目录拉取、工作区播种和模型同步，
  改动任何一处都要在 2000 多行里定位。现在拆为：
  `dsh/reaper.ts`（pid 与写锁的存活判定）、`dsh/yaml-config.ts`（`settings.yaml` 的块级
  手术）、`dsh/credentials.ts`、`dsh/catalog.ts`、`dsh/workspace.ts`、`dsh/llm-sync.ts`、
  `dsh/shared.ts`（后两者共用的小件，单独存在是为了避免 catalog ⇄ llm-sync 互相 import）。
  **纯搬迁**：`DshService` 类原地不动（它的方法共享实例状态，拆开是重构而非搬迁），
  对外公开 API 面逐一比对过（27 个导出，无增无减），行为由既有测试与实机 harness 启动验证。
  `dsh/shared.ts` 的存在理由写在该文件头部 —— 它不是整理癖，是为了打断循环依赖。
- **Code 模式页面的注入样式从 `app.ts` 的内联字符串搬到 `public/code-mode-overlay.css`。**
  退出按钮 / 团队开关 / toast 三个控件的样式原先是 `src/app.ts` 里一个约 2 kB 的
  `<style>` 模板字符串 —— Prettier 无法折行、编辑器无法高亮、只能横向滚动阅读，该文件
  的最长行因此达到 2001 字符。现在它是同源样式表，在 `<head>` 里以 `<link>` 引入（合法
  位置，也不再依赖 CSP 的 `'unsafe-inline'`）。行长棘轮的基线随之 **2001 → 675**；剩余
  的 675 字符行是 harness 503 页面，它自带 `default-src 'none'` 的 CSP，抽出样式必须
  放宽为 `style-src 'self'`、脚本则只能保持内联 —— 那是有意的自包含设计，基线里已注明。

### Added

- **两道新的质量门禁。**
  `桌面版/scripts/check-server-fresh.mjs` 以内容哈希比对 `网页版/dist + public` 与 runtime
  里的拷贝（首次运行即报出打包应用落后一个版本：侧栏仍是 v2.4.0 而源码已是 2.5.0）；
  `网页版/scripts/check-line-length.mjs` 用 400 字符阈值 + 基线棘轮阻止新的内嵌 HTML blob
  （`src/app.ts` 现有的 2001 字符注入 blob 列入基线，只能降不能升，抽出后陈旧条目会失败）。
  `check-docs.mjs` 另加一节，校验 `index.html` 引用的 23 个 script 都存在。

## [2.5.0] — 2026-09-19

### Added

**Code 模式：团队（Agent Teams）**

- **Code 模式的会话里可以组队干活了。** 内嵌 harness 现在带一个生成的
  `--patch` 叠加层启动（`<HLABS_DSH_HOME>/hlabs-dsh-team.patch.yml`），启用
  harness 自带的实验性 Agent Teams 层：Lead 获得 `spawn_teammate` /
  `send_message` / `list_agents` / `wait_agent` / `interrupt_agent` 与
  `team_task_create|list|get|update` 任务板工具，对话页头出现 roster 与共享任务板
  面板。叠加层照搬上游 `dsh-experimental-agent-team-profile` +
  `-web-profile` 两个 bundle 的语义（禁用名字冲突的全局 continuable-subagent
  控制项，`subagent` / `subagent_fork` 退化为一次性委派），因此启用后的 Code
  模式与上游 Team profile 行为一致。新增 `HLABS_DSH_AGENT_TEAM`（默认开）。
- **输入框「+」菜单里可直接开关团队。** 该行读取服务端状态（`agentTeam` /
  `agentTeamAvailable`）而不是本地猜测：点击即写入 `.env` 并原地重启 harness
  （约 2-3 秒，无需重启 HLabs），失败会把服务端原话弹出来。组件缺失时该行显示
  「当前 Harness 不含团队组件」而不是给一个按不动的开关。关闭时 harness 命令行
  逐字回到未启用状态（不再传 `--patch`）。
- **加载器按 profile 目录解析插件名，因此包链接要落在 harness home 里。**
  vendored 安装只 link 了部分包，而 `--patch` 叠加层的行由 profile 树
  （`ctx.baseUrl`）导入 —— 少一个就是启动期 `ERR_MODULE_NOT_FOUND`。服务端启动
  时把所需包链接进 `<HLABS_DSH_HOME>/profiles/web/node_modules/@deepseek-ai/`
  （幂等；pnpm 管理的真实目录不覆盖；悬空链接会被修复）。

**Code 模式：用量统计**

- **harness 自带的统计条现在真的有数字了。** 输入框下方的 stats strip 展示本会话
  总 token、缓存命中率、轮次/步数、首字延迟与解码吞吐；宿主侧投影单元
  （`dsh-token-meter`、`dsh-session-stats`）由 stock `web` profile 挂载，但
  vendored 安装没有把它们 link 进 profile 目录，于是统计条一直是空的。现在只补
  链接、**不重复插入行** —— 重复插入会以
  `duplicate loader entry id: token-meter` 直接拒绝启动（本轮踩过）。状态里以
  `codeUsage` 暴露结果。

- **按模型上下文窗口裁剪提示词（B1）。** 之前所有模型共用 80 000 字符的固定预算，
  32K 的本地模型收到塞不下的请求、200K 的托管模型被无谓截断。现在按模型窗口算：
  客户端已配置的 `contextLength` 优先（零网络往返），缺失时查 models.dev 目录
  （1.5 s 超时 + 按模型记忆），再退回原常量。换算刻意保守（2 字符/token、预留
  8 192 输出 token、钳制 24K–400K 字符）：早裁一点可以补救，超窗丢答案不行。
  实际使用的窗口随 `done` 事件回传，回答下方显示「上下文 12,345 / 32,768（38%）」——
  没有窗口信息就不显示，不编造百分比。
- **本地模型一键发现（C11）。** 设置 → 模型里新增「发现本地模型」，探测本机
  Ollama（`127.0.0.1:11434`）与 LM Studio（`127.0.0.1:1234`）并导入模型列表。
  探测目标是**固定常量表**，不接受请求参数指定的 host/端口——否则这就成了任意网页
  驱动的内网扫描器，正是 SSRF 闸与 harness 反代要防的那类暴露。
- **提示词库 + `/` 命令 + `{{变量}}`（C4）。** 保存常用提示词，输入框输入 `/` 唤起，
  正文里的 `{{变量}}` 插入前弹表单填写。库存在 `settings` 表的 `promptLibrary` 一行里，
  因此跨端同步与导出/导入都是现成的，**不需要新建 store、不需要升 DB_VERSION**。
- **`@` 引用知识库文档 + 全文注入模式（C9）。** 输入框打 `@` 列出文档，选中即挂载到
  当前对话（并清掉刚打的 `@片段`，挂载本身就是引用，不往问题里塞 token）。输入框尾部
  新增「检索 / 全文」切换：全文模式不再做相关度筛选，把整篇文档放进上下文——这是
  「检索质量差」的对症妥协。**文档被截断时会如实标注「已截断」**，不会把半篇文档
  标成「全文」。

- **项目（文件夹）真正生效**：`projects.instructions` 自 V1 起就在 schema 里，却没有任何
  读取方——`listProjects()` 只被导出/同步调用，`init()` 每次启动都把 `activeProjectId`
  硬写回默认值。现在补齐：侧栏切换器（原生 `<select>`）、设置里的项目面板（名称 / 常驻
  系统提示词 / 绑定知识库文档 / 新建 / 删除）、历史按文件夹过滤、新对话继承当前文件夹，
  检索时把文件夹绑定的文档与对话自己挂载的文档取并集。项目指令走新的
  `personalization.projectInstructions`，由服务端插在语调与自定义指令之间。
- **跨会话全文搜索**：⌘/Ctrl+K 现在搜索**全部对话的消息正文**，而不只是已加载的那一页
  标题加最多 20 条会话的正文。新增派生表 `messageSearch`（`DB_VERSION` 10 → 11），由各写入
  路径内联维护并为旧库一次性回填；`updatedAt` 降序游标凑够结果即停。支持
  `folder:名称` 作用域（含带空格的引号写法），打开跨文件夹命中会先切换文件夹。
- **用量与成本看板**：流式请求带 `stream_options.include_usage`，网关拒绝时自动去掉重试；
  `done` 事件携带 `usage`，每条回复下方显示 token 数（有单价时附估算成本），设置新增
  「用量与成本」面板按模型汇总。单价取自 `GET /api/pricing`（models.dev 公开目录，与
  Code 模式共用缓存），并支持手动填写单价作为兜底。
- `scripts/check-docs.mjs` 文档一致性门禁（接入 `npm run check`）：校验发布版本号、文档里的
  `DB_VERSION` 声明、i18n 死键、以及 §3 里点名的测试套件是否真实存在。

- 网页版测试 **684** 项、桌面版 **48** 项全部通过，逐文件覆盖率底线 **32** 项全过。

- 请求级 `searchApiKey`：设置面板保存的 Tavily 密钥随请求发送（仅本机浏览器保存，
  长度/注入字符校验），缺省或为空时回退服务器 `TAVILY_API_KEY`。
- 设置面板显示联网搜索可用性：已关闭 / 已配置（本机密钥）/ 已配置（服务器密钥）/
  未配置密钥（警示色）/ 状态未知（远程部署未带令牌时不误报）。

**桌面版（Electron）**

桌面版（Electron）发布准备：仓库拆分为 `网页版/` 与 `桌面版/`，网页版行为不变；
新增 `HLabs.app` / `.dmg` 桌面交付物，内置 Node Runtime、Express 服务与 DeepSeek
Harness，双击即用（无需安装 Node、无需终端、无需手动启动 dsh）。

- `HLABS_NODE_BIN`：指定拉起嵌入式 DeepSeek Harness 的 Node 可执行文件（桌面版
  指向包内 Node；未设置时沿用 `PATH` 中的 `node`，网页版行为不变）。
- `HLABS_DEFAULT_WORKSPACE`：自定义首次播种的 Harness 默认工作目录；未设置时仍
  为项目根目录，标题固定为 `HLabs`（不再取目录名）。
- Electron 外壳：`contextIsolation`/`sandbox`/`nodeIntegration:false`，preload 仅暴露
  最小 IPC；严格 CSP 与服务端安全策略原样保留。
- ServerManager：稳定端口（默认 3001，冲突时探测/回收旧实例，必要时回退并持久化）、
  健康就绪门控、崩溃有界自动重启、退出进程组清理 + Harness pidfile 兜底。
- 窗口大小/位置记忆（退出时显式落盘）、macOS 菜单与快捷键、滚动日志、启动 splash。
- electron-builder 打包 `.app`/`.dmg`（ad-hoc 签名，首版不公证），运行时布局
  `Resources/runtime/{node,server,dsh}`。
- **网页版与桌面版共享 Code 模式数据**：Harness home 统一到
  `~/Library/Application Support/HLabs/dsh-home`（网页版通过 `HLABS_DSH_HOME` 指向它），
  新增 `npm run merge:dsh-home` 一次性合并既有会话/工作区/设置/凭据（自动备份、增量追加）。

**Chat 数据互通**

- `HLABS_DATA_HOME`：跨版本共享 Chat 数据目录（默认 `<HLabs>/.hlabs-data`；桌面版注入
  `<userData>/data`）。网页版指向桌面版同一目录即实现：
  会话/项目/供应商与 API 配置/记忆/知识库文本双向同步。
- `HLABS_PROVIDER_HEADERS`：按 host 为上游供应商请求注入自定义请求头（JSON 对象，
  精确匹配主机名；不影响 Authorization/Content-Type）。主 Chat 由此可直连要求
  `x-opencode-session` 的 opencode 网关（与 Harness 的 `HLABS_DSH_LLM_HEADERS` 同思路）。
- `GET|POST /api/sync/changes`：本地服务端的共享存储接口，按 revision 增量拉取/推送，
  逐条 LWW + 删除 tombstone；设备本地设置（`activeConversationId` 等）与
  `kbVectors` 不参与同步（向量跨版本后重建索引）。
- 前端 `public/js/sync.js` + `storage.js` v10（`syncTombstones`/`syncMeta` 存储、
  `collectSyncChanges`/`applySyncChanges`）：启动、写入后 ~1s、窗口聚焦与每 8s 轮询自动收敛；
  `clearAll` 以 tombstone 传播重置，`importAll` 后自动全量重推。

### Changed

- **检索块上限放宽到 8 / 60 000 / 120 000（块数 / 单块 / 总量）。** 原来的 4 000 字符
  单块上限会在路由层直接拒掉任何一篇真实文档，等于让全文注入功能"在管道运行之前就
  变成没有上下文"。新上限仍是天花板：客户端先按自己的上下文预算分配（只占半个窗口，
  另一半留给对话本身），流水线的裁剪是第二道闸。
- 文档门禁新增两项 i18n 检查：`app.*` 字典纳入死键扫描（原来只扫 `i18n*.js`），
  并新增"反向"检查——public/ 里引用但任何字典都没定义的键。**这正是一个真实缺陷的
  形状**：提示词库的「编辑」按钮渲染出了字面量 `app.edit`，因为该键从未定义；`t()`
  按设计回退到键名，所以不报错、不掉测试，界面上直接显示键名。
- 顺带清掉 18 个 Work Agent 时代遗留的死 i18n 键（`app.capChat`、`app.permAsk`、
  `app.workCluster` 等）。

- **知识库从抽屉改成主区域整页，布局对齐参考图。** 侧栏「知识库」入口不再打开浮层，
  而是把主区域切到 `/library` 整页（聊天视图与输入框让位；`/library` 已登记为 shell
  路由，刷新与浏览器前进后退都落在这一页）。页面结构照参考图：左上标题，右上依次是
  列表/网格密度切换、`搜索知识库` 搜索框、`新建`（上传）按钮、索引设置齿轮；下面一行
  筛选 chips（`本项目` / `全部`），再下面是无边框表格 —— `名称 / 状态 / 最近活动` 三列
  加行内操作列，行悬停时浮出 `本项目` 开关、`重建索引`、`挂载`/`取消挂载`、`删除`。
  表格按 `updatedAt` 倒序，`最近活动` 用新加的 `HLabsUtils.relativeTime` 输出
  「修改于 2 天前」，超过 30 天回落成日期。
- **状态列改为短标签**：`kbDocStatusText` 是给旧设置列表写的，整句
  「未向量化（仅关键词检索）」塞进 170px 的列会截成「未向量化（仅关键…」，看起来像
  排版坏了。表格里只留结论（未向量化 / 需重建索引 / 已索引 · N 块），完整说明进
  `title`。
- 窄屏（≤900px）收起状态与最近活动两列，只留名称 + 操作；抽屉相关的 markup、CSS 与
  `openKbDrawer`/`closeKbDrawer` 一并删除。

- **知识库有了侧边栏入口，文档管理从设置弹窗搬进右侧抽屉。** 侧栏「开启新对话」
  下面新增一行「知识库」（图标 + 文案 + 当前项目的文档数角标），点开是从右侧滑出的
  抽屉（复刻搜索结果抽屉的玻璃柱样式，宽度放宽到 `min(460px, 94vw)` 以容纳每行的
  状态与操作按钮）。抽屉内容：项目名 + 文档数、`本项目` / `全部` 过滤、上传按钮、
  拖放上传区、以及每篇文档一行（类型徽标、名称、大小 · 分块数 · 索引状态，
  外加 `属于本项目` 开关、`挂载` / `取消挂载`、`重建索引`、`删除`）。
  原先这套列表只能从「设置 → 知识库」进入，而挂载到对话的唯一入口也埋在那里。
- **文档↔项目的绑定换成抽屉里的开关。** 「设置 → 项目」里的复选框列表（`#project-docs`）
  换成一行摘要 + 「打开知识库」，绑定改由抽屉里每篇文档的「属于本项目」开关写入
  `project.kbDocIds`。规则抽到 `public/js/project.js` 的 `toggleDocId`（纯函数，
  可单测）：已存在则原样返回（不重排、不去尾）、50 篇上限时「添加」直接丢弃而不是
  挤掉旧条目。设置 → 知识库只剩 embedding provider/model 配置。
- 抽屉与设置弹窗互斥（打开其一会关掉另一个）：两者都占同一块遮罩区域，且
  `setModalBackgroundInert` 只覆盖 `#sidebar` / `#main-area` / `#sidebar-scrim`，
  同时打开会出现「一个盖着另一个却都能点」的状态。

- 前端：`done` 事件的 `fullResponse` 为空时补一条可见提示（旧客户端 + 新服务端组合
  下也不会出现"空白但已完成"的气泡）。

- 自动判断的判定标准重写并带上当天日期：明确列出必须联网（时事/发布会/价格/版本/
  评测/时效表述/需外部核实/专有名词不确定）与不必联网（闲聊/翻译改写总结/数学/
  代码与语法/稳定常识）的情形，并要求「不确定时回答 YES」，减少漏搜。
- 分类器不可用时的兜底由窄关键词表改为「疑问句 + 专有名词/时效词」判断，
  例如「M4 MacBook Air 的售价是多少」在判定失败时也会联网。
- 快速通道新增处理类任务豁免：含「翻译/改写/润色/总结/排版…」的请求不再因为正文里
  出现「今天天气」等词而强制联网（交给模型判断），但显式「搜一下」仍然优先。
- 设置 → 联网搜索 的「自动判断」说明补充「拿不准时会联网；翻译/改写/代码等稳定任务不联网」。

- 输入框工具栏移除「智能搜索」按钮（与之前知识库入口的收口方式一致）；联网搜索的
  开关、触发方式（自动判断 / 每次都搜索）与 Tavily 密钥统一放到 **设置 → 联网搜索**。
- `/api/chat` 新增 `searchEnabled`：为 `false` 时即使 `forceSearch=true` 也不联网，
  且跳过自动判断；字段缺省仍视为开启，旧客户端行为不变。
- 旧版 localStorage 开关 `hlabs_smart_search` 首次启动自动迁移为「每次都搜索」并落库。

**桌面版（Electron）**

- IndexedDB 初始化失败提示中的端口改用 `location.host`，兼容动态端口。
- Harness 启动超时（打包应用首启可能受 macOS 文件扫描影响）不再直接进入错误态：
  改为按崩溃预算自动重试（最多 3 次），重试期间状态保持「启动中」；
  `START_TIMEOUT_MS` 为 45s。

### Fixed

**本轮修复（批次 1）**

- **侧栏重命名会话不再清空该会话的消息**：header 写回带上 `rev`，存储层拒绝「更少的写
  覆盖更多的存量」。
- **超长会话（>100 条消息）不再永久发送失败**：客户端按服务端上限发送尾部窗口，本地
  历史保持完整。
- **流式请求现在检查 HTTP 状态码**：401/429/400/5xx 会带状态码与上游原文报错，429/5xx
  与非流式路径一样退避重试。
- **空回答重试失败时透出真实原因**，而不是「模型没有返回任何内容」。
- **知识库文档不再在两端之间无限推拉**；拉取不再抹掉本机仍有效的向量记账。
- **两条设备各自产生的同文本记忆不再让拉取永久失败。**
- **同步失败后不再永久停摆**：失败也排退避重试，另有 5 分钟兜底。
- **思考模型的推理文本不再毒化记忆判定。**
- **提示词库达到 200 条上限时明确报错**，而不是静默丢弃却提示「已保存」。
- **知识库重建索引失败不再留下「自称已就绪」的半成品。**
- **错误轮次不再被标记为「已完成」**（runs 记录、时间线、读屏播报）。
- **停止生成后立刻再发不再让消息顺序错乱。**
- **Code 模式在服务端禁用时入口置灰**（不再进入 1.5s 自刷新页）。
- **模式胶囊在浏览器后退（bfcache）后不再卡死。**
- **桌面版：打包不再必然失败**（bundle 内的悬空符号链接会让 `codesign --verify --strict`
  失败，现在在打包阶段就报出真因）。
- **桌面版：「就绪」不再可被同机另一个实例满足**（每次拉起带一个随机 token，子进程必须
  原样回传才算就绪）。
- **桌面版：崩溃恢复窗口内退出/重启不再卡住最多 150 秒**（停摆前先发布 stopped 状态，
  让等在 `waitForSettled` 的启动流程立刻结算）。
- **桌面版：`restart()` 等旧 harness 退出后再启动新进程**，不再出现两个进程并发整写同一个
  harness home。

- **Code 模式启动参数顺序。** `--patch` 必须在 app 自己的 flag（`--trusted-host` /
  `--port` / `--no-open`）之前：launcher 遇到第一个不认识的 token 就不再解析自己的
  flag，放错位置会让子进程以 `error: unknown option '--patch'` 崩溃重启循环。
  参数拼装抽成 `harnessLaunchArgs()` 并加了顺序回归测试。
- **输入框不再有蓝色描边。** `.input-wrapper:focus-within` 的品牌色描边与
  `.input-content:focus-visible` 的品牌色 ring 都改成中性色（焦点仍可见）。
- **空回答会带上服务端给出的真实原因。** 之前只显示「模型这次没有返回任何内容」，
  把唯一可操作的那句话（例如「该供应商的 API Format 是 responses，本版本无法用于
  聊天」）藏了起来；现在把 `error` 事件的原话附在后面。
- **eslint 的 `maximumDefaultProjectFileMatchCount` 由 50 提到 64。** 测试文件到
  51 个时，整个 lint 门禁会在任意一个文件上报 "Too many files (>50)"。

第二轮只读诊断（13 个子代理 + 对抗性复核）之后的止血修复。诊断报告见
`../完善升级诊断-2026-09-18.md`。

**数据丢失 / 破坏性操作**

- **点历史消息上的「重新生成」不再静默删除后续轮次。** `retryConversation` 会
  `slice(0, idx+1)` 掉该消息之后的全部对话并落库、再同步到对端，而触发它的是与
  「复制」并排的同一个按钮。现在会先确认（新增 `app.retryDropsLater`）。正解（保留旧
  回答作为候选版本）列入编辑/分支功能项。

**失败路径**

- **上游报错后 Retry/Copy 不再是死按钮。** 服务端在 `error` 之后必发一个 `done`，而
  `case 'done'` 会把 `.message-actions` 显示出来；但两个监听器挂在
  `if (streamFailed) return;` 之后 —— 401/429/400/5xx/空回答全都得到一个可见、可聚焦、
  点了没反应的按钮，唯一出路是刷新页面。绑定移到任何提前返回之前。

**正确性**

- **`supportsVision` 终于被发送。** 前端从不带这个字段，服务端 `=== true` 恒为 false：
  把模型标成"输入类型：图片"也永远走"先用视觉模型描述、再把描述当文本注入"的降级路径
  （多一次调用、多一段延迟、描述有损耗）。现在按所选模型的 `inputTypes` 上报。

**性能（详见诊断报告 §14）**

- **冷启动不再为一次"判空"读整个会话库。** 备份提醒调的是没有 limit 的
  `listConversations()`，会把每条会话的完整记录（含内联 base64 图片）读进内存再判断
  `.length`（实测 80 条图重会话 = 121MB 峰值）。改用 `countConversations()` 走索引计数。
- **搜索可取消。** `searchMessages` 接 `options.signal`，输入变化即停掉仍在跑的那次扫描：
  一个没有命中的词原本要走满 `MAX_SEARCH_SCANNED_ROWS`（50k 行，实测 24k 行 ≈1s）并阻塞
  主线程，而每次按键都会在未结束的扫描上再叠一次。

**安全**

- **`/API/*` 不再绕过 originGuard。** Express 路由默认大小写不敏感，`app.use('/api')`
  能匹配 `/API/…`，而守卫的 `req.path.startsWith('/api')` 大小写敏感 → 跨站守卫被整体
  跳过（实测 `/API/health`、`/API/sync/changes`、`/API/dsh/start` 全部进了 handler）。
  现在 `app.set('case sensitive routing', true)`，且 `originGuard`/`isHlabsApi` 一律
  小写比较（双保险）。
- **`/api/sync` 的体积闸门真的在解析前生效。** 之前它共享 50MB 的 chat 解析器，只剩路由
  层那个 `Content-Length` 预检 —— chunked 请求一绕就过，40MB 会一路走到 store 的同步
  `JSON.stringify`，把事件循环冻 ~95ms（期间所有在途 SSE 停摆）。现在 `/api/sync` 挂
  自己的 26MB 解析器，超限在**读 body 的过程中**就被拒（chunked 同样覆盖）。

**依赖与供应链**

- **`npm audit --omit=dev` 归零**：`express` 4.22.2 → **4.22.3**、`body-parser` →
  **1.20.8**、`qs` 6.15.3 → **6.16.0**，清掉 3 条 prod moderate 公告（不需要升 express 5）。
- **重新 vendor `mammoth.browser.min.js` 1.8.0 → 1.12.3**：清掉 CVE-2025-11849
  （`< 1.11.0` 受影响）与内嵌 `@xmldom/xmldom` 的 7 条 high。browserify 产物里的传递依赖
  对 `npm audit` 完全不可见，这次是手工比对 unpkg 哈希确认的版本。API/全局名不变，仅
  `?v=` 升到 2。
- **补上 pdf.js 的 `cmaps/` 与 `standard_fonts/`**（并把 `pdfjs-LICENSE` 一起 vendor）：
  未内嵌字体的 PDF（尤其中文）此前抽出来是豆腐块/空白，整篇文档不可检索。`getDocument`
  现在传 `cMapUrl`/`cMapPacked`/`standardFontDataUrl`，并加 `isEvalSupported: false`
  作为 CVE-2024-4367 的第二道锁（CSP 已挡住 eval 原语）。
- **`@types/node` 24 → 22**：`@types/node@24` 的 `/// <reference lib="esnext.float16" />`
  会覆盖项目自己的 `"lib": ["ES2022"]`，实测让 `new Float16Array(2)` 通过类型检查、然后在
  Node 22 上 `ReferenceError`。现在这类 API 会被 tsc 拒绝。
- **DMG 不再夹带 96MB source map**：`electron-builder.yml` 的 `!**/*.map` 只作用于 asar，
  `extraResources` 里的 `.runtime` 实测带 **12,066 个 `.map`**。已在 extraResources 的
  filter 里补上。

**门禁与文档**

- **前端终于进入覆盖率视野。** 20 处 `vm` 调用点全部漏传 `filename`，而 floor 解析正则只
  匹配 `.ts` —— 13.8k 行前端（产品的一半）从未被测量。现在每个调用点传
  `{ filename: <url>.href }`（实测：绝对路径或 `file://` 有效，**裸相对文件名无效**），
  正则放宽到 `.ts|.mjs|.js`，并新增 **9 条前端 floor**（`storage.js` 84/68、
  `sync.js` 72/58、`hlabs-utils.js` 80/72、`i18n.js` 68/58、`kb.js` 95/76、
  `project.js` 95/92、`prompt-lib.js` 95/90、`search-query.js` 95/80、
  `local-providers.js` 95/80）。全局 93.13% lines / 84.73% branches（高于 85/75）。
- **release 门禁补齐**：`release.yml` 增加 `npm run test:coverage`（此前只跑 `verify`，
  per-file floor 在发布时形同虚设）、新增"tag 必须等于 `package.json` 版本"断言、
  CHANGELOG 缺当前版本段由"静默写占位正文"改为 **`exit 1`**。
- 文档陈旧事实更正：`docs/i18n.md` 的键数 440 → **482**；`docs/ARCHITECTURE.md` 的检索上限
  12 块 × 4000 字符 / 40k → **60 000 / 120 000**（差 15 倍，前端镜像本来就是对的）；
  `桌面版/docs/ACCEPTANCE.md` 的签名命令 `npm run dist` → **`npm run dist:signed`**
  （`dist` 因 `identity: null` 永远不签名）；`README.md` 的端点清单补上漏掉的
  `pricing`/`sync`/`providers/local`。
- `.env.example` 补上 4 个"读了但没记录"的开关（`HLABS_CHAT_MODEL_CATALOG`、
  `HLABS_MAX_CONCURRENT_CHAT`、`HLABS_DEFAULT_WORKSPACE`、`HLABS_NODE_BIN`），并把
  `HLABS_AGENT_TOKEN` 的注释改成实话：随机生成的那个**不会**写进日志（日志世界可读），
  远程/局域网客户端应显式设置。

**桌面版**

- **健康探针带上 bearer。** `/api/health` 走 `agentAuth`，而 `HLABS_ALLOW_REMOTE=1`
  且未设 `HLABS_TRUST_LOOPBACK=1` 时连 loopback 也要令牌 —— 用户按 README 往
  `~/Library/Application Support/HLabs/.env` 写这一行，探针 401、应用报"服务未就绪"，
  而服务其实是健康的。现在有显式令牌就带上；没设令牌时记一条可操作的中文错误（说明该
  变量是给网页版远程部署用的），不再让人对着 30 秒超时猜。

一轮只读深度 review（8 个领域并行审计 + 逐条复核）之后的修复。评审报告见
`../深度Review-2026-09-18.md`。

**同步与数据安全**

- **一条被拒的条目不再钉死推送游标（P0）。** 服务端随 `rejected` 计数一并回传
  `rejectedEntries`（表 / id / 时间戳 / 原因，上限 200 条），客户端把「服务端永远不会
  接受」的条目（输掉 LWW 的删除、被拒的设置键、未知表）记入 `syncQuarantine` 后推进
  游标，并在同一轮做一次全量拉取让本地回到服务端状态。此前任何非零 `rejected` 都保留
  游标：一条输掉 LWW 的删除会让每一轮重推自旧游标以来的全部数据，批次单调增长，撞上
  25 MiB / 30 MB 上限后同步永久失效，且界面没有任何提示。
- **超出单次请求的批次按时间戳切分。** `collectSyncChanges(since, { until })` 支持上界，
  游标停在切点；客户端在序列化超过 8 MB、或服务端整批拒绝时，取中位数时间戳对半切分
  重试。此前一个超过上限的数据集首次同步必然整批被拒，而游标不动、永远重试。
- **同步上限统一为字节。** store 的 25 MiB 上限此前按 UTF-16 码元计算，而路由的 30 MB
  闸门按字节——中文数据在约 10M–17M 汉字区间会出现「store 收下、路由 413」的永久重试。
  `MAX_PUSH_ENTRIES` 也从「顶层键数」（对真实形状无效的防护）改为真实的条目计数。
- **删除与 tombstone 同事务提交。** `deleteConversation` / `deleteMemory` /
  `deleteProject` / `replaceKbChunks` 与 `deleteKbDoc` 对齐：崩溃在两次事务之间会让对端
  永久保留行（tombstone 是唯一的删除信号，而且全量拉取还会把它们塞回来）。
- **导入备份同时归零 `lastServerRev` 并清空隔离表。** 否则导入的旧行既拉不到服务端新
  版本、又必然输掉 LWW，永久停在备份版本。
- **删除文件夹时会话的 header 一并移动并 bump `rev`。** 侧栏按 header 的 projectId 索引
  取列表，此前被移动的会话在两个文件夹里都看不见，另一标签页还能把陈旧副本写回去。
- TOMBSTONE_TTL 的注释改为与实现一致（回收后该 id 在快照与差分里都不再出现，离线超过
  30 天的设备会保留幽灵行，编辑它即在全端复活）。

**聊天与上下文**

- **系统提示不再吃掉整个预算（P0）。** 系统提示超过预算时只截断到一半，另一半留给本轮
  问题；此前 8K/16K 窗口配上较长的自定义指令会让**用户消息整条被丢弃**，而 `done` 仍
  上报成功，界面看不出任何异常。
- **`done` 事件新增 `trimmedRetrieved`**：如实报告提交的检索块有多少被最终裁剪截断或
  整块丢弃——此前前端会把没送达模型的文档继续标成「已引用」。
- **方言拒绝接线。** `apiFormat` 从前端经 `/api/chat` 校验进入管线入口，配了
  `anthropic-messages` / `responses` 的供应商会收到一句可操作的拒绝，而不是把 OpenAI
  形状的请求体发给不认识的端点（此前只有 helper 和测试，生产链路零调用）。
- 客户端预算镜像与服务端对齐（删掉 24 000 字符下限、预留量钳制到半个窗口），
  `hlabs-utils.js` 与 `token-budget.ts` 的 parity 测试重新变绿。

**知识库**

- **全文注入模式按服务端上限裁剪**（≤12 块 / 单块 ≤60 000 / 总量 ≤120 000）。此前 13 篇
  以上文档、单篇 ≥6 万字符或总量超限，会让**每一次发送都 400**，界面只显示英文
  `invalid retrieved blocks`。被整篇排除的文档现在以 toast 如实告知。

**前端**

- 流式回答期间收到远端会话变更不再替换会话对象、不再重建消息列表：此前本轮回答会当场
  从屏幕消失，且因为写进了被替换掉的对象而永不落库。
- 欢迎页第一次发送时，已暂存的图片 / 文本附件不再被静默丢弃（路由切换会清空 composer，
  而读取发生在切换之后）。
- `searchSources[].index` 与自定义价格输入框的值做了收敛 / 转义：导入的备份与同步数据
  可以经此注入 DOM。
- `@` 提及补全不再折叠空行（此前会把用户排好的多段结构压成一行）；代码块高亮按块唯一
  id 定位（相同内容的第二块此前永不高亮）；提示词编辑器 / 变量对话框补上焦点陷阱与背景
  inert；模式胶囊的 ResizeObserver 不再随欢迎屏重渲染泄漏。
- Code 模式：隐藏 iframe 不再在每次打开聊天页时预热整套 Harness UI（改为真正打开时加载）。

**门禁与工程**

- `test:coverage` 由 `;` 改为 `&&`：此前测试进程的退出码被丢弃，套件全红也能返回 0，
  而这是 CI 里唯一的全量测试步骤。
- CI 的 desktop job 补 `npm ci --prefix 网页版` 并去掉 `--skip-web-build`：此前在干净
  checkout 上必然失败（`dist/` 不入库，而 stage 会断言它是最新的）。
- 文档门禁：死键判定改为词边界精确匹配、字典发现改为扫描整个 `public/`（此前
  `dsh.*` / `util.*` / `store.*` 共 35 个键双向都不检查），并清掉两个真死键
  （`app.projectCreate`、`ui.collapse`）。
- 覆盖率地板按实测值重设（`chat.ts` 70→87、`search-agent.ts` 55→90、`sync-store.ts`
  80→90 等 22 条），弱断言（`local-models` 的 512 KB 上限用例从不检查返回值）改为断言
  实际结果。

- 提示词编辑器渲染在设置弹窗**下面**（z-index 200 vs 1000），点击「新建」看起来毫无
  反应；改用既有的 `--z-modal-top` 层。
- 提示词编辑器的按钮缺少样式：按钮样式作用域是 `.settings-modal button.primary`，
  而该对话框挂在 `<body>` 上，首屏渲染出的是浏览器默认灰按钮。

- 表格里的重复行不会被误当成 bug：`本项目` 开关改成按钮后仍需读回项目记录——
  `toggleKbProject` 依旧写 `project.kbDocIds` 并同步 `state.projects`。
- 索引设置齿轮直接跳进「设置 → 知识库」面板（`openSettings('knowledge')`），
  补上默认跳转首面板之间缺失的入口。

- **侧栏角标数的是「仍然存在的文档」，不是项目记录里的绑定条数。**
  删除文档不会回写每个绑过它的项目记录（绑定按既有设计在发送时惰性清理），
  所以直接数 `kbDocIds` 会让角标在删空知识库之后还挂着 1——实测发现的。
- `.kb-dropzone` 的 `hidden` 失效：类选择器优先级高于 UA 样式表的
  `[hidden] { display: none }`，拖放提示框会一直盖在列表上（截图里是那圈蓝色虚线）。
  补 `.kb-dropzone[hidden] { display: none }`。

- **任何思考深度下都看不到「思考」（连"只有思考没有正文"的回答都会直接报错）。**
  前端与后端的 `isLeakedSearchMetaThought` / `LEAKED_SEARCH_META_THOUGHT` 用
  `系统提示|知识截止|不要讨论能否搜索|…` 这类**裸词**判定"这段思考是关于搜索管道的
  内耗，不该给用户看"。问题是这几个词正是应用**自己的系统提示词**每轮都喂给模型的
  （`prompts.ts` 的 `SHARED_SYSTEM_RULES`：「…不要讨论能否搜索或知识截止日期限制」），
  于是模型只要在思考里复述一遍自己的指令——「需要注意**系统提示**说的…」「以及
  **知识截止**时间」——整段思考就被判为泄漏：前端 `thinking` 分支直接 `break` 不渲染
  也不落盘（`asstMsg.thinking` 为空），后端在"只有思考、没有正文"时也拒绝把它当回退
  回答，改为抛 `模型没有返回任何内容`。模型忠实地转述自己的指令不是泄漏，是正常推理。
  修复：判定收窄为**真正的自我能力断言**（没有搜索工具 / 无法联网·搜索·检索 / 不具备
  联网能力 / 没有提供任何检索），并把这条规则移进可测试的 `public/js/hlabs-utils.js`
  （`assistantMessageFields` 的注释早就要求"规则放在可测试的 helper 里"，这条却一直
  只存在于流式路径上），两端共用同一套模式。顺带补上旧模式漏掉的「无法联网查询」。
  实测：用真实系统提示词 + `deepseek-v4.1-flash` 抓取三个普通问题（「你是什么模型」
  「你的思考等级是多少」「介绍一下量子计算」）的正常思考，旧判定 **3/3 全部误伤**，
  新判定 0 误伤且仍拦得住自我能力断言。两个回归测试先按旧行为确认失败（前端用例的
  3 条真实文本、后端用例报出 `模型没有返回任何内容`）再验证通过。

- **文档开始描述不存在的功能**：README 宣称 Code 顶栏的「Agent Studio」与 Git 工具面板
  （status / checkout / commit+push），`ARCHITECTURE` §2.6 甚至把「Git 面板写操作」列为一条
  **安全属性**——而它们随 Work Agent 一并删除，代码里只剩死 i18n 键和一句过期注释。
  同时修正过期的版本号（V2.0.1 / v2.2.0 → 2.3.0）、失效的存储版本描述，以及 §3 里
  `agent-engine` / `agent-tools` 两个已不存在的测试套件。
- 清理 12 个只定义、无引用的 i18n 死键；新增门禁防止复发。

对 HEAD `6e86f42` 逐条复核后确认：评审文档的「剩余」清单低估了未完成量，
以下 5 条 P0 当时仍然开着。每条都补了**可证伪**的回归测试
（先还原旧行为确认测试会失败，再验证修复后通过）。

- **P0-1 悬空符号链接导致发布版过不了 `codesign --verify --strict`。**
  `scripts/vendor-dsh.sh` 里未锚定的 `--exclude 'python'` 把上游顶层 `python/`
  整体排除，而 `node_modules/.pnpm/node_modules/dsh-python-runtime-closure`
  正指向 `../../../python/sdk-runtime`，于是留下**恰好 1 个悬空链接**（7,082 个链接中）。
  后果：`codesign --verify` 返回 0，`--strict` 返回 1 并报误导性的
  "No such file or directory"，而 `--strict` 是公证与 `spctl` 的前置检查。
  **注意：评审文档给出的修复方案（改成 `--exclude '/python'`）本身是错的**——
  前导 `/` 锚定后匹配的正是那个必须保留的目录。正确做法是直接删掉该 exclude
  （顶层 `python/` 仅 356 KB）。现已在 vendor 后加悬空链接断言，
  并在 `after-pack.cjs` / `notarize.mjs` / `sync-server.mjs` 补上 `--strict` 校验。
- **P0-3 晚到的删除会吃掉其间更新的记录（永久数据丢失）。**
  客户端推送删除时只发裸 id（`storage.js`），服务端 `sync-store.ts` 于是用
  **推送到达时间**兜底；由于 LWW 里 `record.at <= delete.at` 即删除生效，
  一台离线设备在 T 删除、另一台在 T+1 编辑、前者在 T+2 才推送时，
  那个更新的编辑会被静默销毁。现在客户端携带删除发生时间，
  服务端不再臆造时间戳（缺失时按 epoch 处理并告警：宁可少删，不可错删）。
- **P0-5 `ready()` 清空崩溃预算 → 就绪即崩则无限重启。**
  子进程只要打印过就绪行就重置预算，于是"重启→就绪→崩溃"可以永远循环，
  `MAX_RESTARTS` 永不触发、永远进不了 `error`。现在改由**稳定期计时器**
  （默认 60s，可注入）在子进程真正存活足够久之后才豁免预算。
- **P0-6 Harness 以仓库根为工作区，`.env` 在模型可读范围内。**
  子进程 `cwd` 与默认工作区都指向 checkout，而 `safe-env.ts` 只清理环境变量——
  一次 `cat .env` 即可绕过全部脱敏，拿到供应商密钥与 agent bearer。
  现在 `cwd` 与默认工作区都改为隔离 home 下的独立目录（`HLABS_DEFAULT_WORKSPACE`
  仍然优先）。
- **生命周期互斥缺失：并发 restart 会杀掉刚拉起的新服务。**
  `server-manager.ts` 的 `stop()` 没有等待在飞的 `startPromise`，
  于是它看到 `child === null`、什么都没杀就返回，随后启动完成的子进程无人接管；
  在应用里表现为"重启后服务不再可用，只能手动救"。现在 `stop()` 等待在飞启动、
  `doStart()` 在发现已被 stop 接管时主动回收子进程、`restart()` 经队列串行化。
- **服务端启动失败不再只有裸栈**：补 `server.on('error')`（端口被占用/无权限时
  给出可读原因并以 1 退出）、`createApp()` 包 try/catch、`public/` 不可读时
  降级为一张说明问题的诊断页而不是拒绝启动（原先对应桌面版"双击图标没反应"）。
- **P1-28 清理残留 Harness 时可能误杀无关进程**：身份判定由裸子串 `bin.js`
  改为匹配真实入口点，SIGKILL 前复核身份，并清理失效的 pidfile 锚点。

- **联网检索完成后没有任何回答，只留下一条"已完成"的搜索时间线。** 推理模型把
  `max_tokens` 大量花在 `reasoning_content` 上：实测 `deepseek-v4.1-flash`
  （opencode 网关，思考深度「最高」= `reasoning_effort:'max'`, `max_tokens:8192`）
  一次普通问候就烧掉 7185 个思考 token；稍难的请求（带着检索资料作答）会在思考阶段
  用尽预算，流以 `finish_reason:'stop'` + **空 content** 正常结束。该结果此前被当作
  "成功"落库，前端也只看到 `done`，于是 `content` 为空、界面上什么都没渲染。
  现在三层兜底：① 流为空时缓冲整轮、在**尚未外发任何 token** 的前提下重试一次（失败
  那次请求的 `reasoning_content` 已产生数万字符，说明重试值得）；
  ② 重试仍为空 → 把该次思考文本作为回答回退（先过 `LEAKED_SEARCH_META_THOUGHT`
  闸门，命中系统提示词/搜索元讨论则不回退）；
  ③ 连思考都没有 → 抛错，前端显示"模型没有返回任何内容"而不是空白。
- 思考深度的输出预算上调（`high` 4096→16384、`max` 8192→32768）：`max_tokens` 同时约束
  思考与正文，原上限下"思考很深"等于"没有正文"。
- 搜索规划 / 结果分析两步也启用同样的空流重试（原来会静默退化成兜底查询或空分析）。

- 自动判断模式的分类调用 `max_tokens` 由 20 提升到 1024：推理模型（如
  `deepseek-v4.1-flash`）会把 20 token 全部花在 `reasoning_content` 上，`content`
  返回空串，判定解析失败后静默退化成关键词匹配 —— 表现为「很多该联网的问题都不搜」。
- YES/NO 解析改为「最终回答优先」：`content` 有判定就以它为准，只有 `content`
  没有判定时才回退 `reasoning_content`（此前把两者拼接后取最后一个关键词，
  推理里出现的 NO 会覆盖回答里的 YES）。
- 判定解析新增中文兜底（需要 / 不需要 / 无需 …，先判否定，并忽略「是否」中的「否」）。

### Known limitations

- teammate 共享同一工作目录（上游不提供 worktree 隔离与文件锁）；面板是快照，
  没有实时事件流；面板本身不提供 spawn / rename / delete / interrupt。
- 该实验层仍在上游孵化中：随版本升级，叠加层引用的行 id 或包名可能变化，
  届时需要同步 `src/services/dsh-overlay.ts`。
- 用量只覆盖 Code 模式（harness 自己的统计口径：会话级 token 与缓存命中）。跨
  Code 会话的 token/费用总览尚未实现，需要读 harness 的 zstd 压缩会话日志。

## [2.3.0] — 2026-09-10

Embedded DeepSeek Harness upgraded from `0.1.2-alpha.1` (upstream `cd5ef81481`) to
`0.1.5-rc.1` (upstream `aa8262ec09`). No integration code changes were needed —
the CLI contract, readiness line, `DSH_HOME`/`settings.yaml`, credentials layout,
workspace store (`version: 2`), `/api` + `/api/remote.mux` surface and the
`dsh-auth-*` cookie bootstrap are all unchanged — so this is a re-vendor plus a
data migration.

### Added

- `HLABS_DSH_LLM_HEADERS`: extra request headers (JSON object) written into the
  managed Code-mode provider entry, for gateways that refuse a generic
  OpenAI-compatible client without their own header — opencode.ai's "Go" endpoint
  answers `400 MissingSessionID` unless `x-opencode-session` is sent. The managed
  entry is rebuilt on every sync, so such a header has to be emitted by HLabs
  rather than edited into `settings.yaml` by hand.

### Fixed

- **Every DNS-pinned outbound request failed at the transport layer.** The SSRF
  gate builds its dispatcher from the npm `undici` package, but the request went
  out through Node's _built-in_ fetch, which refuses a per-request dispatcher
  from another undici copy (`UND_ERR_INVALID_ARG`) — surfacing as a bare
  `fetch failed`. (The global `setGlobalDispatcher` path is symbol-shared and
  does interoperate, which is why this stayed hidden; the test doubles never
  touch real transport either.) Pinned requests now go through the same undici
  build that minted the agent, via `outboundFetch`. This affected chat with
  custom providers, title, memory, embeddings, provider connectivity tests, the
  models.dev catalog and the Code-mode model sync.
- With the transport repaired, the Code-mode model sync works again: the gateway
  model list populates on boot (36 models in the local setup) instead of failing
  with `拉取模型列表失败：fetch failed`.

### Changed

- Vendored harness refreshed to upstream `aa8262ec09` (`dsh/`, gitignored, pinned
  by `dsh/PROVENANCE`).
- `scripts/vendor-dsh.sh` no longer excludes `native/`: from 0.1.5 the harness's
  `sandbox-local` imports `@deepseek-ai/node-addon-system` from
  `native/system/packages/` (~520 KB in total), and the script's boot probe failed
  with `ERR_MODULE_NOT_FOUND` while it was excluded.
- Both HLabs customisations re-applied to the new upstream and regenerated as
  proper `git diff` patches: `dsh-hlabs-branding.patch` (7 files) and
  `dsh-hlabs-model-input-types.patch` (3 files). The latter's old header pointed
  at an absolute path inside the vendored copy, so it could not apply cleanly.
- Branding now covers the empty-state hero as well: 0.1.5 replaced the hero brand
  mark with an animated whale derived from the upstream fish path, so that slot
  renders the HLabs logo again (as in 0.1.2) instead of an off-brand mark.

### Breaking

- **Existing Code-mode sessions are not readable by the new engine.** The session
  format moved from version `0` to `3`, and the harness refuses any other version.
  Old sessions were archived rather than deleted, to
  `.dsh-home/sessions.archive-0.1.2`.
- The profile cache was archived to `.dsh-home/profiles.archive-0.1.2` (its bundle
  symlinks pointed into the replaced `dsh/` tree) and is rebuilt automatically on
  first start.
- `settings.yaml`, `.credentials.yaml` and `storages/` are reused unchanged, so
  provider configuration, credentials and the workspace registry survive.
- A full pre-upgrade backup of `.dsh-home` is kept outside the repo at
  `~/hlabs-dsh-home-backup-0.1.2-<timestamp>`.

### Fixed

- Code mode's WebSocket channel (`/api/remote.mux`) was refused with 403 whenever
  `HOST` was not `127.0.0.1` (e.g. the LAN setup `HOST=0.0.0.0`): the WS proxy
  rewrote the forwarded `Host` to the bind address while the browser's `Origin`
  still carried the authority the user typed, and the harness's `/api` fence
  requires `Origin === Host`. The WS path now forwards the browser's `Host`
  verbatim — as the HTTP proxy path already did — and uses it for the upgrade
  redirect rewrite too. The harness is also handed the concrete authorities a
  browser can reach HLabs by (`localhost`, `127.0.0.1`, plus each local IPv4)
  instead of the wildcard bind address, which is not a browser authority.

## [2.2.0] — 2026-09-05

Deep-review hardening release: 12-agent code review findings fixed across
security, stability, performance, UX and engineering; frontend split into
modules; KB retrieval made corpus-indexed.

### Security

- `/harness` proxy now enforces Origin==Host and rate limiting inside its auth
  chain (previously mounted outside the middleware stack — the old limiter
  mount was unreachable dead code); proxied request bodies capped at 25MB with
  a 30s socket-idle timeout.
- SSRF: upstream fetches are DNS-pinned to the vetted addresses via an undici
  dispatcher (`assertUrlAllowedWithPin`); unvetted hostnames fail closed.
  Wired through chat / title / memory / embeddings / providers / dsh sync.
- `HLABS_TRUSTED_PROXIES`: with `HLABS_ALLOW_REMOTE=1` + `HLABS_TRUST_LOOPBACK=1`,
  the frictionless local pass now only applies to explicitly trusted proxy
  sockets (IP/CIDR list).
- WS upgrade: Host allowlist shared with the HTTP DNS-rebinding guard;
  `/harness` prefix stripped only on exact boundaries; 10s handshake timeout.
- Frontend: `data:image/svg+xml` no longer passes `safeExternalUrl` (SVG can
  carry scripts); DOMPurify hook whitelists `data:` URIs to raster images;
  remote bearer token removable from settings.
- dsh: settings.yaml write-time re-read closes a lost-update race with the
  harness child; seed writes are atomic (tmp+rename); sync logs strip userinfo.

### Fixed

- Memory extraction silently failed forever once a user had more than 50
  memories (route 400 swallowed by the frontend).
- KB: documents stuck in `indexing` after a crash are now recovered to `error`
  on boot and can be re-indexed; re-embedding clears old vectors first so a
  failed re-embed can no longer mix vectors from two models; importing a backup
  resets vector markers instead of claiming a model it has no vectors for;
  re-uploading a previously failed file rebuilds it automatically.
- Chat: SSE backpressure drop now aborts the upstream request (was burning
  tokens to nobody); absolute stream time budget (30min, `HLABS_STREAM_MAX_MS`)
  ends "immortal" streams the watchdog could not.
- The harness 503 error page's "重试启动" button sent `confirm`-less body and
  always got 400 — the only recovery entry from that page was broken.

### Performance

- undici global dispatcher: keep-alive tuned to 60s (was Node's 4s default —
  every user pause paid a fresh TLS handshake) with per-origin connection cap.
- `/api/chat` concurrency gate is configurable (`HLABS_MAX_CONCURRENT_CHAT`)
  and overflows into a bounded FIFO queue (32 × 60s) instead of instant 429.
- `/api/health` reports real signals: event-loop lag, heap, uptime, dsh state.
- Asset version rebuilds are async (stale-while-revalidate) — no more periodic
  event-loop blocking on the request path; plain chats skip the second budget
  trim pass.
- KB: BM25 keyword search uses a cached corpus index (tokenize once, reuse
  across turns); the in-memory chunk/vector cache is LRU-capped at 20 docs.

### Frontend architecture

- app.js split 5605 → ~4450 lines: i18n dictionaries (`js/app-i18n-dict.js`)
  and the knowledge-base UI (`js/kb-ui.js`, context-bridged) are modules now.
- mode-capsule no longer writes app state directly — `__appApi` command
  interface with proper UI sync on stuck-stream self-heal.
- Multi-tab invalidation via BroadcastChannel: remote deletes/updates propagate
  live; in-flight local edits still win (local-first LWW); import/clear in
  another tab triggers a guided reload.
- Per-message render error boundary + global error surface; storage quota
  errors get a dedicated export-backup toast; boot no longer scans the whole
  conversations store (one-time purge flag).
- Hardcoded Chinese strings in the history/pagination paths moved to i18n.

### UX

- Removed brand-blue glows and gradients (pure-light theme spec compliance);
  text tokens raised to WCAG AA (≥4.5:1); dead CSS/markup removed
  (.chip/.model-selector/.upload-icon-btn/.settings-popover/.welcome-logo/
  .theme-option/#tools-popover); mobile sidebar gets a scrim; messages stream
  with aria-live; settings modal traps focus and restores it on close.

### Engineering

- Tests typechecked (`tsc -p tsconfig.test.json` in `npm run check`); CI no
  longer runs the suite twice; 270 tests including a full-chain abort
  integration test and a real marked+DOMPurify XSS guardrail (jsdom).
- MIT LICENSE added; this changelog started; release workflow on tags.

## [2.1.0] — 2026-09-04

- Knowledge-base RAG end-to-end (chunking, embeddings proxy, BM25 fallback,
  citation chips) with first-run experience fixes.
- models.dev metadata sync powering the thinking-level selector in Code mode.
- chat⇄code transition polish; model settings input/output type editing.
- Work mode fully removed (frontend + backend + stored work sessions).
