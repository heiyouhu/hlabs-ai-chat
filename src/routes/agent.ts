import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Router } from 'express';
import { config } from '../config.js';
import {
  runAgentSession,
  runGoalSession,
  runPlanSession,
  stopSession,
  submitDecision,
} from '../agent/engine.js';
import { runCodeSession } from '../agent/code/runner.js';
import {
  stopCodeSession,
  submitCodeDecision,
} from '../agent/code/sessions.js';
import { getAgentTools } from '../agent/tools/index.js';
import { runCommand } from '../agent/tools/exec.js';
import {
  checkoutBranch,
  commitChanges,
  getGitDiff,
  getGitSummary,
  listGitBranches,
} from '../agent/git-service.js';
import type { AgentDecision, AgentWorkMode, PermissionMode } from '../agent/types.js';
import { createRequestAbort, initSSE } from '../utils/sse.js';
import { agentAuth } from '../utils/agent-auth.js';
import { assertUrlAllowed } from '../utils/outbound.js';
import { sanitizeErrorMessage } from '../utils/abort.js';
import { log } from '../utils/logger.js';
import {
  isApiKey,
  isModelId,
  isPermissionMode,
  isProviderBaseUrl,
  isValidMessageList,
  sanitizeModifiedArgs,
} from '../utils/validation.js';
import type { ChatMessage } from '../types.js';

export const agentRouter = Router();

// Remote (non-loopback) callers need the bearer token; local stays frictionless.
agentRouter.use(agentAuth);

interface AgentChatBody {
  messages?: ChatMessage[];
  permissionMode?: PermissionMode;
  workMode?: AgentWorkMode;
  /** When true, parent agent may use spawn_agent (cluster mode). */
  cluster?: boolean;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  workspaceRoot?: string;
}

const PICKED_ROOTS_FILE = path.join(os.homedir(), '.hlabs', 'picked-roots.json');

async function loadPickedRoots(): Promise<Set<string>> {
  try {
    const raw = await fs.readFile(PICKED_ROOTS_FILE, 'utf-8');
    const list = JSON.parse(raw) as unknown;
    if (Array.isArray(list)) {
      return new Set(
        list.filter((x): x is string => typeof x === 'string' && path.isAbsolute(x))
      );
    }
  } catch {
    // no file yet or corrupt — start empty
  }
  return new Set();
}

/** Roots chosen through the native folder picker — server-endorsed for agent runs. */
const pickedRoots: Set<string> = await loadPickedRoots();

async function persistPickedRoots(): Promise<void> {
  try {
    await fs.mkdir(path.dirname(PICKED_ROOTS_FILE), { recursive: true });
    await fs.writeFile(PICKED_ROOTS_FILE, JSON.stringify([...pickedRoots], null, 2), 'utf-8');
  } catch (err) {
    log.warn('failed to persist picked roots', err);
  }
}

/** Register a directory chosen via the native picker (also a test hook). */
export async function registerPickedRoot(dir: string): Promise<boolean> {
  try {
    pickedRoots.add(await fs.realpath(dir));
    await persistPickedRoots();
    return true;
  } catch {
    return false;
  }
}

/** Validate a client-supplied workspace root against the allowlist. */
async function resolveWorkspaceRoot(
  requested: unknown
): Promise<{ root: string } | { error: string }> {
  const raw = requested === undefined ? config.agent.workspaceRoot : requested;
  if (typeof raw !== 'string' || !path.isAbsolute(raw) || raw.length > 1_000) {
    return { error: 'workspaceRoot must be an existing absolute directory path' };
  }

  let configReal: string;
  try {
    configReal = await fs.realpath(config.agent.workspaceRoot);
  } catch {
    return { error: '默认工作区配置无效，请检查 HLABS_WORKSPACE_ROOT' };
  }

  let resolved: string;
  try {
    const stat = await fs.stat(path.resolve(raw));
    if (!stat.isDirectory()) {
      return { error: 'workspaceRoot must be an existing absolute directory path' };
    }
    resolved = await fs.realpath(path.resolve(raw));
  } catch {
    return { error: 'workspaceRoot must be an existing absolute directory path' };
  }

  const allowed = new Set([
    configReal,
    ...config.agent.allowedRoots,
    ...pickedRoots,
  ]);
  if (!allowed.has(resolved)) {
    return { error: 'workspaceRoot 不在允许列表（请使用项目目录选择器选择）' };
  }
  return { root: resolved };
}

/**
 * POST /api/agent/chat — run one agent turn.
 *
 * A single SSE stream carries the whole turn, including tool execution after
 * human approvals; approvals arrive out-of-band via the decision endpoint.
 */
agentRouter.post('/api/agent/chat', async (req, res) => {
  const body = (req.body ?? {}) as AgentChatBody;

  if (!isValidMessageList(body.messages)) {
    res.status(400).json({ error: 'messages must be a non-empty array of valid messages' });
    return;
  }
  if (!isModelId(body.model) || !isProviderBaseUrl(body.baseUrl) || !isApiKey(body.apiKey)) {
    res.status(400).json({
      error:
        'invalid provider configuration（检查 model / baseUrl / apiKey；baseUrl 须 http(s)，局域网地址请用 127.0.0.1）',
    });
    return;
  }
  // Code mode needs an explicit OpenAI-compatible endpoint (no env fallback).
  if (body.workMode === 'code' && (!body.baseUrl || !body.model)) {
    res.status(400).json({ error: 'Code 模式需要在设置中配置 model 与 baseUrl' });
    return;
  }
  // DNS-layer SSRF guard, same as chat/title/memory/providers: a client-supplied
  // baseUrl whose hostname resolves to a private / cloud-metadata address is
  // rejected before any upstream request is made.
  const urlAllowed = await assertUrlAllowed(body.baseUrl ?? '');
  if (urlAllowed) {
    res.status(400).json({ error: urlAllowed });
    return;
  }
  const workspace = await resolveWorkspaceRoot(body.workspaceRoot);
  if (!('root' in workspace)) {
    res.status(400).json({ error: workspace.error });
    return;
  }
  const workspaceRoot = workspace.root;
  const permissionMode: PermissionMode = isPermissionMode(body.permissionMode)
    ? body.permissionMode
    : 'ask';
  const workMode: AgentWorkMode =
    body.workMode === 'goal'
      ? 'goal'
      : body.workMode === 'plan'
        ? 'plan'
        : body.workMode === 'code'
          ? 'code'
          : 'agent';
  // Cluster mode enables spawn_agent on the parent. Default false for safer solo runs.
  // Code mode never uses the HLabs spawn cluster.
  const clusterEnabled = workMode !== 'code' && body.cluster === true;

  if (workMode === 'code' && !config.agent.codeModeEnabled) {
    res.status(400).json({ error: 'Code 模式已禁用（HLABS_CODE_MODE_ENABLED）' });
    return;
  }

  const sendEvent = initSSE(res);
  const controller = createRequestAbort(req, res);

  try {
    if (workMode === 'code') {
      await runCodeSession({
        messages: body.messages!,
        permissionMode,
        workspaceRoot,
        model: body.model,
        baseUrl: body.baseUrl,
        apiKey: body.apiKey,
        signal: controller.signal,
        sendEvent,
      });
    } else {
      const allTools = getAgentTools();
      const tools = clusterEnabled
        ? allTools
        : allTools.filter((t) => t.definition.function.name !== 'spawn_agent');

      if (clusterEnabled && !tools.some((t) => t.definition.function.name === 'spawn_agent')) {
        log.warn('cluster=true but tools lack spawn_agent');
      }

      const sessionInput = {
        messages: body.messages!,
        tools,
        permissionMode,
        workMode,
        cluster: clusterEnabled,
        workspaceRoot,
        model: body.model,
        baseUrl: body.baseUrl,
        apiKey: body.apiKey,
        signal: controller.signal,
        sendEvent,
      };

      if (workMode === 'goal') {
        await runGoalSession(sessionInput);
      } else if (workMode === 'plan') {
        await runPlanSession(sessionInput);
      } else {
        await runAgentSession(sessionInput);
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      sendEvent('error', { message: sanitizeErrorMessage(msg) });
    }
  }

  if (!res.writableEnded) res.end();
});

/**
 * POST /api/agent/:taskId/decision — resolve a pending tool approval.
 * The agent's SSE stream (already open) continues once the decision lands.
 */
agentRouter.post('/api/agent/:taskId/decision', (req, res) => {
  const { taskId } = req.params;

  // Validate taskId
  if (!taskId || typeof taskId !== 'string' || taskId.length === 0) {
    res.status(400).json({ error: 'taskId is required' });
    return;
  }

  const body = (req.body ?? {}) as Partial<AgentDecision>;

  if (!body.action || !['approve', 'reject', 'modify'].includes(body.action)) {
    res.status(400).json({ error: 'action must be approve, reject, or modify' });
    return;
  }
  if (typeof body.decisionToken !== 'string' || body.decisionToken.length < 8) {
    res.status(400).json({ error: 'decisionToken is required' });
    return;
  }
  let modifiedArgs: Record<string, unknown> | undefined;
  if (body.modifiedArgs !== undefined) {
    const cleaned = sanitizeModifiedArgs(body.modifiedArgs);
    if (!cleaned) {
      res.status(400).json({ error: 'modifiedArgs must be a plain JSON object' });
      return;
    }
    modifiedArgs = cleaned;
  }

  const decision: AgentDecision = {
    action: body.action,
    modifiedArgs,
    toolCallId: typeof body.toolCallId === 'string' ? body.toolCallId : undefined,
    decisionToken: body.decisionToken,
  };
  const accepted = submitDecision(taskId, decision) || submitCodeDecision(taskId, decision);

  if (!accepted) {
    res.status(404).json({ error: '找不到等待审批的 Agent 任务' });
    return;
  }
  res.json({ ok: true, taskId });
});

/** POST /api/agent/:taskId/stop — abort a running agent task server-side. */
agentRouter.post('/api/agent/:taskId/stop', (req, res) => {
  const { taskId } = req.params;

  // Validate taskId
  if (!taskId || typeof taskId !== 'string' || taskId.length === 0) {
    res.status(400).json({ error: 'taskId is required' });
    return;
  }

  const body = (req.body ?? {}) as { decisionToken?: string };
  if (typeof body.decisionToken !== 'string' || body.decisionToken.length < 8) {
    res.status(400).json({ error: 'decisionToken is required' });
    return;
  }

  const stopped =
    stopSession(taskId, body.decisionToken) || stopCodeSession(taskId, body.decisionToken);
  if (!stopped) {
    res.status(404).json({ ok: false, taskId, status: 'not_found' });
    return;
  }
  res.json({ ok: true, taskId, status: 'stopped' });
});

/**
 * POST /api/agent/register-workspace — endorse a client-chosen absolute directory
 * for agent runs (manual path entry). Loopback-only; remote callers get 403.
 */
agentRouter.post('/api/agent/register-workspace', async (req, res) => {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!loopback) {
    res.status(403).json({ ok: false, error: '仅本机可注册工作区路径' });
    return;
  }
  const raw = (req.body as { path?: unknown } | null)?.path;
  if (typeof raw !== 'string' || !path.isAbsolute(raw) || raw.length > 1_000) {
    res.status(400).json({ ok: false, error: 'path 必须是绝对目录路径' });
    return;
  }
  try {
    const resolved = path.resolve(raw);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      res.status(400).json({ ok: false, error: 'path 不是目录' });
      return;
    }
    const real = await fs.realpath(resolved);
    await registerPickedRoot(real);
    res.json({ ok: true, path: real });
  } catch {
    res.status(400).json({ ok: false, error: '路径无效或不存在' });
  }
});

// ─── Git panel APIs (workspace allowlist + agentAuth) ───

function workspaceFromQuery(req: { query?: Record<string, unknown>; body?: unknown }): unknown {
  const q = req.query?.workspaceRoot;
  if (typeof q === 'string') return q;
  const body = (req.body ?? {}) as { workspaceRoot?: unknown };
  return body.workspaceRoot;
}

/** GET /api/agent/git/summary */
agentRouter.get('/api/agent/git/summary', async (req, res) => {
  const workspace = await resolveWorkspaceRoot(workspaceFromQuery(req));
  if (!('root' in workspace)) {
    res.status(400).json({ error: workspace.error });
    return;
  }
  const abort = createRequestAbort(req, res);
  try {
    const summary = await getGitSummary(workspace.root, abort.signal);
    res.json(summary);
  } catch (err) {
    res.status(500).json({
      error: sanitizeErrorMessage(err instanceof Error ? err.message : 'git summary failed'),
    });
  }
});

/** GET /api/agent/git/branches */
agentRouter.get('/api/agent/git/branches', async (req, res) => {
  const workspace = await resolveWorkspaceRoot(workspaceFromQuery(req));
  if (!('root' in workspace)) {
    res.status(400).json({ error: workspace.error });
    return;
  }
  const abort = createRequestAbort(req, res);
  try {
    const info = await listGitBranches(workspace.root, abort.signal);
    res.json(info);
  } catch (err) {
    res.status(500).json({
      error: sanitizeErrorMessage(err instanceof Error ? err.message : 'git branches failed'),
    });
  }
});

/** GET /api/agent/git/diff */
agentRouter.get('/api/agent/git/diff', async (req, res) => {
  const workspace = await resolveWorkspaceRoot(workspaceFromQuery(req));
  if (!('root' in workspace)) {
    res.status(400).json({ error: workspace.error });
    return;
  }
  const filePath = typeof req.query.path === 'string' ? req.query.path : undefined;
  const cached = req.query.cached === '1' || req.query.cached === 'true';
  const abort = createRequestAbort(req, res);
  try {
    const result = await getGitDiff(workspace.root, {
      path: filePath,
      cached,
      signal: abort.signal,
    });
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, diff: result.diff ?? '' });
  } catch (err) {
    res.status(500).json({
      error: sanitizeErrorMessage(err instanceof Error ? err.message : 'git diff failed'),
    });
  }
});

/**
 * POST /api/agent/git/checkout — body: { workspaceRoot?, branch, confirm: true }
 * Same high-impact policy as commit: loopback + explicit confirm.
 */
agentRouter.post('/api/agent/git/checkout', async (req, res) => {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!loopback) {
    res.status(403).json({ ok: false, error: '仅本机可切换分支' });
    return;
  }
  const body = (req.body ?? {}) as {
    workspaceRoot?: unknown;
    branch?: unknown;
    confirm?: unknown;
  };
  if (body.confirm !== true) {
    res.status(400).json({ ok: false, error: '切换分支需要显式确认（confirm: true）' });
    return;
  }
  const workspace = await resolveWorkspaceRoot(body.workspaceRoot);
  if (!('root' in workspace)) {
    res.status(400).json({ error: workspace.error });
    return;
  }
  if (typeof body.branch !== 'string') {
    res.status(400).json({ error: 'branch is required' });
    return;
  }
  const abort = createRequestAbort(req, res);
  const result = await checkoutBranch(workspace.root, body.branch, abort.signal);
  if (!result.ok) {
    res.status(400).json({ ok: false, error: result.error });
    return;
  }
  log.info(`git checkout ${result.branch} @ ${workspace.root}`);
  res.json({ ok: true, branch: result.branch });
});

/**
 * POST /api/agent/git/commit — body: { workspaceRoot?, message, push?, confirm: true }
 *
 * High-impact write: loopback-only (same policy as register-workspace) and
 * requires explicit `confirm: true`. Client permissionMode is NOT trusted.
 */
agentRouter.post('/api/agent/git/commit', async (req, res) => {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!loopback) {
    res.status(403).json({ ok: false, error: '仅本机可提交/推送' });
    return;
  }
  const body = (req.body ?? {}) as {
    workspaceRoot?: unknown;
    message?: unknown;
    push?: unknown;
    confirm?: unknown;
  };
  if (body.confirm !== true) {
    res.status(400).json({
      ok: false,
      error: '提交需要显式确认（confirm: true）',
    });
    return;
  }
  const workspace = await resolveWorkspaceRoot(body.workspaceRoot);
  if (!('root' in workspace)) {
    res.status(400).json({ error: workspace.error });
    return;
  }
  if (typeof body.message !== 'string') {
    res.status(400).json({ error: 'message is required' });
    return;
  }
  const abort = createRequestAbort(req, res);
  const result = await commitChanges(workspace.root, body.message, {
    push: body.push === true,
    signal: abort.signal,
  });
  if (!result.ok) {
    res.status(400).json({ ok: false, error: result.error });
    return;
  }
  log.info(
    `git commit${result.pushed ? '+push' : ''} @ ${workspace.root}${result.error ? ` (${result.error})` : ''}`
  );
  res.json({
    ok: true,
    pushed: !!result.pushed,
    stdout: result.stdout,
    warning: result.error,
  });
});

/**
 * Only one native picker dialog at a time.
 *
 * Safety note: This flag is safe under Node.js single-thread semantics because
 * there is no `await` between the `if (pickerOpen)` check and the
 * `pickerOpen = true` assignment, so no interleaving is possible. The
 * `finally` block guarantees the flag is always reset.
 */
let pickerOpen = false;

/**
 * POST /api/agent/pick-directory — open the native macOS folder picker
 * (Finder dialog via osascript) and return the chosen absolute path.
 * Takes no client input, so there is no injection surface. On non-macOS
 * platforms the frontend falls back to manual path entry.
 */
agentRouter.post('/api/agent/pick-directory', async (req, res) => {
  if (process.platform !== 'darwin') {
    res.json({ ok: false, error: '仅 macOS 支持系统文件夹选择器' });
    return;
  }
  if (pickerOpen) {
    res.json({ ok: false, error: '已有一个选择窗口打开' });
    return;
  }
  pickerOpen = true;
  const abort = createRequestAbort(req, res);
  try {
    const result = await runCommand(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "选择 Work Agent 项目目录")'],
      {
        cwd: process.cwd(),
        timeoutMs: 180_000,
        maxOutputChars: 4_000,
        signal: abort.signal,
      }
    );
    if (!result.ok) {
      // Exit code 1 with "User canceled" is the normal cancel path.
      const cancelled = /-128|User canceled/i.test(result.stderr || '');
      res.json(cancelled ? { ok: false, cancelled: true } : { ok: false, error: '选择目录失败' });
      return;
    }
    const chosen = path.resolve(result.stdout.trim());
    const stat = await fs.stat(chosen);
    if (!stat.isDirectory()) {
      res.json({ ok: false, error: '所选路径不是目录' });
      return;
    }
    await registerPickedRoot(chosen);
    res.json({ ok: true, path: chosen });
  } catch {
    res.json({ ok: false, error: '选择目录失败' });
  } finally {
    pickerOpen = false;
  }
});
