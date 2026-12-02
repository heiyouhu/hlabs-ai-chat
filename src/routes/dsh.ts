/**
 * Embedded DeepSeek Harness status/control routes.
 *
 * `GET /api/dsh/status` is what the Code-mode overlay polls; `POST
 * /api/dsh/restart` is a loopback-only manual recovery hatch (requires
 * `confirm: true`). It is the only endpoint left using that high-impact
 * convention — the Work Agent's git endpoints that shared it were removed
 * along with `src/agent/*` and `routes/agent.ts`.
 */

import { Router } from 'express';
import { config } from '../config.js';
import { getCodeUsageSummary, parseUsageDays } from '../services/code-usage.js';
import {
  getDshStatus,
  restartDshServer,
  setAgentTeamEnabled,
  startDshServer,
} from '../services/dsh.js';
import { wrapAsync } from '../utils/async-handler.js';
import { agentAuth } from '../utils/agent-auth.js';
import { isLoopbackRequest } from '../utils/net.js';

export const dshRouter = Router();

// The status payload exposes the embedded harness URL — same remote-access
// policy as the agent routes (loopback passes, remote needs the bearer).
dshRouter.use(agentAuth);

/** GET /api/dsh/status — current embedded-harness state for the overlay. */
dshRouter.get('/api/dsh/status', (_req, res) => {
  res.json(getDshStatus());
});

/**
 * GET /api/dsh/usage — Code-mode usage & cost.
 *
 * Aggregated from the harness's persisted session projections (per-session
 * `tokenUsage` + `modelSelection`), priced through the same models.dev catalog
 * the chat panel uses. `?days=7|30|90` bounds models/totals/series to that
 * many local calendar days (anything else = full history) for the panel's
 * range tabs; `series` is a per-day trend bucketed by each session's LAST
 * activity — sessions that spanned days land wholly on their last day. Read-only
 * and cheap (5s TTL cache, keyed per range): it reads plain JSON from the
 * harness home, never the harness process, so a busy Code session cannot make
 * this endpoint slow. Cache-read/write tokens bill at the input unit price —
 * see services/code-usage.ts for why that direction of error is the honest one.
 */
dshRouter.get(
  '/api/dsh/usage',
  wrapAsync(async (req, res) => {
    res.json(await getCodeUsageSummary(config.agent.dsh.home, parseUsageDays(req.query.days)));
  })
);

/** POST /api/dsh/start — lazy boot on first Code open; loopback + explicit confirm only. */
dshRouter.post('/api/dsh/start', (req, res) => {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ ok: false, error: '仅本机可启动 Code 服务' });
    return;
  }
  if ((req.body as { confirm?: unknown } | null)?.confirm !== true) {
    res.status(400).json({ ok: false, error: '启动需要显式确认（confirm: true）' });
    return;
  }
  if (config.agent.dsh.disabled || !config.agent.codeModeEnabled) {
    res.status(403).json({ ok: false, error: 'Code 模式已禁用' });
    return;
  }
  const state = getDshStatus().state;
  if (state === 'starting') {
    res.status(409).json({ ok: false, error: 'Code 服务正在启动中', status: getDshStatus() });
    return;
  }
  startDshServer();
  res.json({ ok: true, status: getDshStatus() });
});

/**
 * POST /api/dsh/restart — manual restart; loopback + explicit confirm only.
 *
 * Awaits the restart: it resolves once the replacement child is spawned, and
 * the response is meant to carry the state the caller will actually observe.
 */
dshRouter.post(
  '/api/dsh/restart',
  wrapAsync(async (req, res) => {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ ok: false, error: '仅本机可重启 Code 服务' });
      return;
    }
    if ((req.body as { confirm?: unknown } | null)?.confirm !== true) {
      res.status(400).json({ ok: false, error: '重启需要显式确认（confirm: true）' });
      return;
    }
    const state = getDshStatus().state;
    if (state === 'starting') {
      res
        .status(409)
        .json({ ok: false, error: 'Code 服务正在启动中，请稍后再试', status: getDshStatus() });
      return;
    }
    await restartDshServer();
    res.json({ ok: true, status: getDshStatus() });
  })
);

/**
 * POST /api/dsh/team — the `+` menu's Code-mode team switch.
 *
 * Loopback-only: it writes `HLABS_DSH_AGENT_TEAM` into HLabs' own `.env` and
 * restarts the child, which is a state change on the operator's machine, not a
 * per-conversation preference. The switch is live — no HLabs restart — and the
 * response carries the resulting status so the caller can render the truth
 * instead of its own optimistic guess. Every answer, refusals included, carries
 * that status plus `agentTeamSwitchable` (false when this client may not flip
 * the switch at all): a failed press must repaint the real state, not a blank
 * one that reads as "off".
 */
dshRouter.post(
  '/api/dsh/team',
  wrapAsync(async (req, res) => {
    const loopback = isLoopbackRequest(req);
    const canSwitch = loopback && !config.agent.dsh.disabled && config.agent.codeModeEnabled;
    if (!loopback) {
      res.status(403).json({
        ok: false,
        error: '仅本机可切换 Code 模式团队开关',
        status: getDshStatus(),
        agentTeamSwitchable: canSwitch,
      });
      return;
    }
    if (!canSwitch) {
      res.status(403).json({
        ok: false,
        error: 'Code 模式已禁用',
        status: getDshStatus(),
        agentTeamSwitchable: canSwitch,
      });
      return;
    }
    const body = req.body as { enabled?: unknown } | null;
    if (typeof body?.enabled !== 'boolean') {
      res.status(400).json({
        ok: false,
        error: 'enabled 必须是布尔值',
        status: getDshStatus(),
        agentTeamSwitchable: canSwitch,
      });
      return;
    }
    try {
      const status = await setAgentTeamEnabled(body.enabled);
      res.json({ ok: true, status, agentTeamSwitchable: canSwitch });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : '切换团队开关失败',
        status: getDshStatus(),
        agentTeamSwitchable: canSwitch,
      });
    }
  })
);
