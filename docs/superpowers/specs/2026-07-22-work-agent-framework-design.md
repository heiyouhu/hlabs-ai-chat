# Work Agent Framework Design (OpenCode-style, Approach A)

**Date:** 2026-07-22  
**Status:** Approved  
**Scope:** Replace HLabs work-agent’s JSON-in-text action loop with a lightweight OpenCode-inspired agent kernel using native tool-calling.

## Goals

- Replace free-form JSON `{ kind: action|final }` protocol with OpenAI-compatible native `tools` / `tool_calls`.
- Introduce OpenCode-style abstractions: Agent profile, Tool.define + registry, Permission rules, Session runner.
- Preserve public contracts: `/api/work*`, SSE event names, frontend timeline, `ask|auto|full`, loopback gate, IndexedDB `workTasks`.
- Keep existing tool capabilities and risk matrix.

## Non-goals (phase 1)

- Effect runtime / OpenCode package dependency
- Subagents / task tool
- SQLite event-sourcing
- SSE or frontend protocol redesign
- Arbitrary shell, install deps, git commit/push
- Dual JSON-action fallback protocol

## Architecture

```
POST /api/work
  → routes/work.ts (gates unchanged)
  → runWorkAgent facade (services/work-agent.ts)
  → SessionRunner (src/agent/runner.ts)
       → streamChatCompletion(..., { tools })
       → if tool_calls: permission → execute → append tool messages → continue
       → else final(assistant text)
  → events mapped to existing SSE
```

### Layers

1. **Public contract** — routes, SSE, UI, storage, security gates (unchanged)
2. **Facade** — `runWorkAgent` assembles context, owns task map / stop / decision
3. **Kernel** — `src/agent/*`
4. **Provider** — native tool-calling in `openai-compatible.ts`
5. **Tools** — migrated `defineTool` implementations

## Kernel modules (`src/agent/`)

| Module | Responsibility |
|--------|----------------|
| `types.ts` | AgentInfo, ToolDef, ToolContext, WorkRisk, RunnerEvent |
| `agent.ts` | Work agent system prompt + step limits |
| `tool.ts` | `defineTool({ name, description, parameters, risk?, execute })` |
| `registry.ts` | register + materialize tool definitions for the model |
| `permission.ts` | ask/auto/full matrix + approval Promise (5 min) |
| `runner.ts` | stream → tool_calls → execute → continue → final |
| `events.ts` | RunnerEvent → SSE payload shapes |
| `tools/*` | existing 10 tools |
| `paths.ts` | path resolve / sensitive / scope helpers shared by tools |

## Provider changes

Extend message types:

- `ChatMessage.role` includes `'tool'`
- optional `tool_calls` on assistant messages
- optional `tool_call_id` / `name` on tool messages
- `ToolDefinition`, `ToolCall` types

`streamChat` / new structured completion API:

- Accept `tools`, `tool_choice`
- Parse streamed `delta.tool_calls` (index/id/name/arguments assembly)
- Return `{ content, reasoning, tool_calls?, finish_reason? }`
- Keep existing content/reasoning streaming callbacks for chat pipeline

No dual protocol: if the model/API rejects tools, fail clearly.

## Permissions (unchanged matrix)

| Mode | Auto-allow | Ask |
|------|------------|-----|
| ask | — | all risks that request approval |
| auto | routine, internet | risky, external, sensitive |
| full | all | none |

Risk tags: `routine | risky | internet | external | sensitive`  
Path outside root → external; sensitive path patterns → sensitive.

## Tools (same surface)

`list_files`, `search_text`, `read_file`, `git_status`, `git_diff`, `replace_in_file`, `write_file`, `delete_file`, `run_project_script`, `web_search`

Limits: max steps 30, task 15 min, file 1MB, walk depth 8, list 200 files, approval timeout 5 min, script allowlist `test|build|typecheck|lint`.

## SSE events (preserved)

`task_started`, `model_started`, `model_delta`, `model_completed`, `model_failed`, `commentary`, `step_started`, `approval_required`, `tool_result`, `step_completed`, `final`, `error`, `stopped`

Mapping notes:

- Assistant text between tool rounds → `commentary` (or `model_delta` while streaming)
- Final assistant text without tool_calls → `final.summary`
- Tool execution → `step_started` / `tool_result` / `step_completed`
- Approval still via `approval_required` + `POST /api/work/:taskId/decision`

## Error handling

- Abort/stop → reject pending approval → `stopped`
- Model failure → `model_failed` / `error`
- Tool failure / unknown tool / bad args → tool result string back to model, continue
- Approval timeout/reject → rejected result back to model
- Step/time limits enforced in runner

## Testing

1. Provider: tools in request body; tool_calls stream assembly
2. Permission matrix + sensitive paths
3. Runner with mock completion: tool loop, approval, abort
4. Path/tool unit tests (ported)
5. Existing app contract tests (SSE names, 403, UI strings)

## Success criteria

- Work UI works without protocol changes
- Permission/sensitive/script behavior unchanged
- Native tool-calling loop only
- Tests green; work default-disabled + loopback-only
