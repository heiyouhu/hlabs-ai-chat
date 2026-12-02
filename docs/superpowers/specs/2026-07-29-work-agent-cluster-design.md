# Work Agent 集群（主从子代理）设计

**Date:** 2026-07-29  
**Status:** Approved for implementation  
**Base:** HLabs v1.6.0 Work Agent

## 1. 目标

在 Work 模式增加 **主从子代理集群**：主 Agent 通过 `spawn_agent` 派生子 Agent，子 Agent 复用现有工具循环，结果汇总回主 Agent。同轮修复 Work 稳定性、Goal/Plan 契约与体验问题。

## 2. 非目标

- 多 workspace / 跨机器 worker
- 任意深度递归 swarm（默认仅 1 层嵌套）
- 自由 shell、git commit/push
- 本轮不处理空 API Key / Ollama 回归

## 3. 架构

```
POST /api/agent/chat  (parent SSE)
  → runAgentSession(parent, depth=0)
    → tool_calls 含 spawn_agent × N
    → 并行（软上限）runAgentSession(child, depth=1, no spawn)
         事件映射为 subagent_* 写入同一 SSE
         approval_required 使用 child.taskId + agentLabel
    → spawn_agent tool_result = 结构化摘要
  → agent_done
```

### 软上限

| 常量 | 值 |
|------|-----|
| `MAX_CONCURRENT_SUBAGENTS` | 16 |
| `MAX_SUBAGENTS_PER_TURN` | 32 |

### 权限

子代理 **继承** 主代理 `permissionMode`。审批 UI 标注来源子代理。

### 嵌套

`depth >= 1` 的会话工具列表 **不含** `spawn_agent`；若仍被调用则返回错误。

## 4. 工具 `spawn_agent`

```json
{
  "name": "spawn_agent",
  "parameters": {
    "task": "string (required)",
    "role": "researcher | implementer | reviewer | custom",
    "tools": ["optional tool name subset"],
    "context": "optional extra context"
  },
  "risk": "risky"
}
```

`tool_result` 摘要：

```json
{
  "agentId": "agent_…",
  "status": "success|error|aborted",
  "role": "researcher",
  "summary": "…",
  "stepCount": 4
}
```

## 5. SSE 事件（父流）

| Event | 说明 |
|-------|------|
| `subagent_start` | parentTaskId, agentId, task, role |
| `subagent_delta` / `subagent_thinking` | agentId + token |
| `subagent_tool_call` / `subagent_tool_result` | agentId + tool payload |
| `subagent_complete` | 单轮 LLM 完成 |
| `subagent_done` | agentId, status, summary, stepCount |
| `approval_required` | 增加可选 agentId / agentLabel；taskId 为实际 session |
| `tool_result` | 增加 `status: ok\|error\|rejected` |
| `goal_status` | phase, step, message（Goal 模式） |

## 6. Session 模型

- `pendingApprovals: Map<toolCallId, Pending>`（多槽，支持并行审批等待）
- `parentTaskId?`, `children: Set<taskId>`, `depth`
- `stopSession(parent)` 级联 abort 子会话
- `decision` 直接打到持有 pending 的 session（父或子）

## 7. Goal / Plan 修复

- Goal：每步循环边界 emit `goal_status`
- Plan：强制 JSON schema prompt；稳健解析；phase2 走与 agent 相同的权限门 / `executeToolCall`

## 8. 前端

- 权威 `taskId` 来自 `agent_start`
- Stop：`POST /api/agent/:taskId/stop` + abort fetch
- 子代理卡片挂在 `spawn_agent` 工具步骤下
- 审批队列（一次一个弹窗）+ 有限重试
- 完整多轮 Work 历史保存与刷新恢复
- tools popover 可切回 Agent
- 上滚不强制 stick-to-bottom
- tool 状态优先读结构化 `status`

## 9. 测试重点

- 多槽审批、级联 stop
- spawn 成功 / depth 禁止 / 软上限 / 并行
- plan 解析与 phase2 审批
- goal_status 发射
- 注册表含 `spawn_agent`
