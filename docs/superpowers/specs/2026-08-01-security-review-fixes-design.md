# HLabs 深度审查修复设计（v1.1 分支）

日期：2026-08-01
状态：已批准（用户确认"启动"）
范围：分支 v1.1 未提交 diff 的审查发现 — Critical 1 / High 6 / Medium 4（低成本项）/ Should-fix 4

## 背景

HLabs 是 local-first 应用：默认绑定 127.0.0.1，信任边界是本机。远程暴露需显式 `HLABS_ALLOW_REMOTE=1`。本次审查发现 agent 端点存在 RCE 面：无鉴权 + 客户端可控任意 workspaceRoot + 客户端可控 `full` 权限模式 + 客户端可控模型端点。

设计原则：**本地回环零摩擦，远程必须显式授权**；修复不改变 local-first 默认体验。

## 1. Critical — Agent 端点鉴权 + 根目录白名单

### 1.1 远程鉴权中间件（新增 `src/utils/agent-auth.ts`）

- `createAgentAuth()` 返回 express 中间件。
- 令牌来源：`HLABS_AGENT_TOKEN` env；未设置时启动时随机生成（`crypto.randomBytes(24).toString('hex')`），在 `src/server.ts` 启动日志打印一次：`HLabs agent remote token: <token>`。
- 规则：`req.ip ?? req.socket.remoteAddress` ∈ 回环集合（`127.0.0.1`、`::1`、`::ffff:127.0.0.1`）→ `next()` 放行；非回环 → 校验 `Authorization: Bearer <token>`，用 `crypto.timingSafeEqual`（长度不等直接 false），失败 `401 { error: 'Unauthorized' }`。
- 挂载：`agentRouter.use(agentAuth)`，覆盖 chat / decision / stop / pick-directory 全部端点。

### 1.2 workspaceRoot 白名单（`src/routes/agent.ts`、`src/config.ts`）

- `config.ts` 新增 `agent.allowedRoots: string[]`：env `HLABS_ALLOWED_ROOTS` 按 `:` 分隔的绝对路径列表；恒含 `config.agent.workspaceRoot`。
- `src/routes/agent.ts` 新增模块级 `pickedRoots = new Set<string>()`：`/api/agent/pick-directory` 成功时把 `fs.realpath(chosen)` 登记。
- `resolveWorkspaceRoot` 改造：解析 + `fs.stat` 目录校验 + `fs.realpath` 后，必须 ∈ allowedRoots ∪ pickedRoots，否则返回 null（400 `workspaceRoot 不在允许列表`）。
- 效果：客户端不再能指定任意绝对路径；UI 流程（pick-directory → localStorage → 回传）不变。

### 1.3 originGuard 远程修复（`src/app.ts:36-43`）

- `localApiOrigins()` 的精确 origin 匹配改为：**Origin 的 host（含端口）必须等于请求 Host header**（hostGuard 已先验 Host 属于 localhost/127.0.0.1/[::1]/config.host）。
- 实现：`new URL(origin).host === req.headers.host` 即放行；仍保留 Referer 兜底（同规则）。
- 效果：LAN IP（`http://192.168.x.x:3001`）与自定义 HOST 的浏览器请求不再被 403。

### 1.4 前端远程令牌输入

- 设置面板（agent 设置区）新增「远程访问令牌」输入框，存 `localStorage['hlabs_agent_remote_token']`。
- `public/app-agent.js` 的 agent 请求（chat / decision / stop / pick-directory）统一带 `Authorization: Bearer <token>`（有则带）。
- 本地回环时后端放行，token 可留空。

## 2. High 修复

### 2.1 abort 链流读取阶段（`src/providers/openai-compatible.ts:268-299`）

- `chatStream` 读取循环：外层 `options.signal` abort → 主动 `await reader.cancel()` 使 `reader.read()` 立即返回（或 reject）。
- 流 watchdog：读取期间保留一个 idle timeout（复用 `STREAM_TIMEOUT_MS` 全程上限），每次收到 chunk 重置；超时 `reader.cancel()` 并抛 `ChatApiError`。
- `sleep()`（:122-136）：abort 分支补 `clearTimeout(timer)`。

### 2.2 断开后写入兜底（`src/utils/sse.ts:24-27`）

- `sendEvent` 内 `res.write` 包 try/catch：写失败静默（连接已断开；`createRequestAbort` 的 `close` 监听会中止运行，无需额外上报）。

### 2.3 git_diff 敏感文件过滤（`src/agent/tools/git.ts:106-126`）

- 无 `path` 参数：按 `diff --git` 头分段（`diff --git a/X b/X` 到下一个 `diff --git`），`isSensitiveRelativePath(X)` 的段整体丢弃。
- 有 `path` 参数：先 `resolveTarget` + `isSensitiveRelativePath` 拒绝（与 read_file 一致）。
- 复用 `src/agent/permission.ts` 的 `isSensitiveRelativePath`。

### 2.4 SSRF：providers/test 重定向转发头（`src/routes/providers.ts:66`）

- fetch 加 `redirect: 'manual'`；响应 `status >= 300 && < 400` → 返回 `{ success: false, error: '重定向不被允许' }`，绝不转发 Authorization / x-api-key 到重定向目标。
- `isProviderBaseUrl` 已限制 http(s)，保持。

### 2.5 run_project_script 白名单失效（`src/agent/tools/script.ts:20-22`）

- 移除 full 模式绕过；任何 `permissionMode` 下仅允许 `test / build / typecheck / lint`。工具 schema 的 enum 已同步。

## 3. Medium 修复（低成本项）

### 3.1 rate-limit 顺序（`src/app.ts:93-97`）

- `app.use('/api', rateLimit())` 移到 `express.json` 之前（body 解析前限流）。

### 3.2 /stop token 校验（`src/routes/agent.ts:179-194` + `src/agent/engine.ts`）

- engine 导出 `stopSession(taskId, decisionToken)`：session 存在且 token 匹配才 abort；token 不匹配返回 false（404 语义保留）。
- 前端 `stopAgent` 携带 `agentState.decisionToken`（POST body `{ decisionToken }`）。

### 3.3 search_text 敏感文件盲区（`src/agent/tools/fs.ts:151-197`）

- `searchInDir` 读文件前对 `path.relative(workspaceRoot, full)` 做 `isSensitiveRelativePath` 检查，跳过 `.env` 等。

### 3.4 CSP（`src/app.ts` 安全头）

```
default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'
```

- 已确认 index.html 无内联脚本（marked/highlight.js 来自 cdnjs，vendor 本地）。

### 3.5 暂缓（记录在案，不在本次范围）

- fs.ts TOCTOU（resolveTarget 与写入之间路径可被替换）——需 openat 级改造，收益/成本比低。
- spawn 集群成本放大（32 并发 × 30 步 × 3 重试）——产品策略问题，后续可加 `HLABS_MAX_SUBAGENTS` 上限。

## 4. Should-fix

1. `git add` 两个未跟踪文件：`src/utils/rate-limit.ts`、`tests/openai-compatible.test.ts`（构建依赖，`git commit -a` 会漏）。
2. `sleep()` abort 未 clearTimeout（并入 2.1）。
3. 批量拒绝前端可见性：验证 spawn_confirm 拒绝后前端每个 toolCall 行显示「已拒绝」（engine.ts:634 已发 `tool_result rejected` 事件，确认 app-agent.js:812/1250 路径覆盖；缺失则补）。
4. plan 步骤失败 continue 补测试（engine.ts:1117-1126）。

## 5. 测试

- 新增 `tests/agent-auth.test.ts`：回环放行 / 远程 401 / 正确 token 放行 / 错误 token 401。
- `tests/app.test.ts` 扩展：workspaceRoot 白名单（默认根 ✓ / allowedRoots ✓ / picked ✓ / 任意路径 400）、/stop 无 token 拒绝、providers/test 重定向不转发、CSP 头存在、rate-limit 先于 body 解析。
- 新增 git_diff 敏感过滤测试（engine 工具级）。
- search_text 敏感跳过测试。
- `tests/agent-engine.test.ts` 扩展：plan 步骤失败 continue、spawn 批量拒绝事件。
- `tests/openai-compatible.test.ts` 扩展：sleep abort 清理、流读取阶段 abort。

## 6. 验证与提交

- 复跑：`npm run typecheck` → `npm run lint` → `npm test` → `npm run build`。
- `git add` 全部变更（含两个未跟踪文件），提交前征询用户；提交信息建议：`fix(security): agent 远程鉴权、根目录白名单与审查修复 [v1.1]`。
