import { spawn } from 'child_process';

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  /** Present when the process could not be run or was killed. */
  error?: string;
  /** True when stdout/stderr were clipped at maxOutputChars. */
  truncated?: boolean;
}

/**
 * Run a command asynchronously (no shell) and capture output.
 *
 * Spawn-based (not execFile) so we can (a) clip output at maxOutputChars
 * instead of relying on maxBuffer, which made Node kill the process outright
 * when the buffer filled, and (b) kill the whole process group on timeout /
 * abort so grandchildren (e.g. npm child scripts) do not keep running.
 */
export function runCommand(
  file: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    maxOutputChars: number;
    signal?: AbortSignal;
  }
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      detached: true, // own process group so we can kill grandchildren
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options.signal,
    });
    // Deliberately NOT calling child.unref(): it also unrefs the stdio pipes,
    // which can let the event loop exit before the child's 'close' fires,
    // leaving the runCommand promise forever pending. The ref'd child handle
    // keeps the loop alive until close; the bounded killTimer handles hangs.

    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let sigkillTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      // Drop the abort listener once the command is settled so a late abort
      // cannot signal a stale (or reused) pid's process group.
      options.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const collect = (chunk: Buffer | string, into: 'stdout' | 'stderr') => {
      // Once truncated, keep consuming (drain) so the pipes reach EOF and
      // 'close' fires, but stop accumulating anything.
      if (truncated) return;
      const text = String(chunk);
      if (into === 'stdout') {
        const room = options.maxOutputChars - stdout.length;
        if (text.length > room) {
          stdout += text.slice(0, Math.max(0, room));
          truncated = true;
          return;
        }
        stdout += text;
      } else {
        const room = options.maxOutputChars - stderr.length;
        if (text.length > room) {
          stderr += text.slice(0, Math.max(0, room));
          truncated = true;
          return;
        }
        stderr += text;
      }
    };

    const killTree = (signal: NodeJS.Signals) => {
      // Guard: when spawn failed (ENOENT etc.) child.pid is undefined and
      // process.kill(-0, sig) would signal OUR OWN process group — killing
      // the server. A stale pid after settle is equally unsafe.
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // group may already be gone — fall back to the child only
        try {
          child.kill(signal);
        } catch {
          // already dead
        }
      }
    };

    const armSigkill = () => {
      if (sigkillTimer) clearTimeout(sigkillTimer);
      sigkillTimer = setTimeout(() => killTree('SIGKILL'), 500);
      sigkillTimer.unref();
    };

    const killTimer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      armSigkill();
    }, options.timeoutMs);
    // NOTE: killTimer deliberately NOT unref'd. With `child.unref()` above,
    // an unref'd timeout would leave the event loop with zero ref'd handles
    // and the process could exit before the command's 'close' fires (the
    // runCommand promise would never resolve). The timer is cleared in
    // `finish()` on close, so it only lingers for the command's lifetime.

    // Abort must also kill the process group: the spawn `signal` option only
    // terminates the direct child, leaving grandchildren (e.g. npm child
    // scripts) running. { once: true } + already-dead group makes this a no-op
    // if the close/error path settled first.
    const onAbort = () => {
      killTree('SIGTERM');
      armSigkill();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d: Buffer) => collect(d, 'stdout'));
    child.stderr?.on('data', (d: Buffer) => collect(d, 'stderr'));
    child.on('error', (err) => {
      finish({
        ok: false,
        stdout,
        stderr,
        code: null,
        error: err.message.slice(0, 500),
        truncated,
      });
    });
    child.on('close', (code) => {
      if (timedOut) {
        finish({
          ok: false,
          stdout,
          stderr,
          code: null,
          error: `command timed out after ${options.timeoutMs}ms`,
          truncated,
        });
        return;
      }
      finish({ ok: code === 0, stdout, stderr, code, truncated });
    });
  });
}
