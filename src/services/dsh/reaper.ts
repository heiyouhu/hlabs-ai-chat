/**
 * Reaping of harness processes and writer locks left behind by a previous run.
 *
 * Split out of services/dsh.ts, which had grown to ~2 400 lines and mixed
 * process supervision, YAML editing, credential storage, the model catalog and
 * workspace seeding in one file. This module holds the code that decides whether
 * a pid or a lock file still belongs to a live harness — the part where a wrong
 * answer either leaks a process or kills one that is still working.
 *
 * Nothing here touches the DshService instance: every function takes the harness
 * home (and, where identity matters, the resolved bin path) as an argument, so
 * the module has no dependency on the service and cannot form an import cycle
 * with it.
 */
import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { log } from '../../utils/logger.js';

/**
 * Escalation delay before a signalled child that ignores SIGTERM is SIGKILLed.
 *
 * Deliberately longer than the harness's own shutdown grace
 * (PROCESS_SHUTDOWN_TIMEOUT_MS = 5s, `dsh/apps/cli/src/process-shutdown.ts`): a
 * SIGKILL landing inside that window kills the child mid-dispose, and the
 * harness's writer locks (`<file>.lock`, taken through `withFileLock`) are never
 * released by a dead holder — every later writer of that file then waits out its
 * deadline and fails. 6s gives the tree its full grace plus a second of slack,
 * and stays below the service's CHILD_EXIT_GRACE_MS so the escalation still lands
 * inside a replacement's wait for the exit.
 */
export const SIGKILL_DELAY_MS = 6_000;

/** Records the running child so the next server start can reap stale ones. */
const PID_FILE = 'hlabs-dsh.pid';

export function pidFilePath(home: string): string {
  return path.join(home, PID_FILE);
}

/**
 * What a pidfile says about the child it anchors.
 *
 * A bare pid cannot tell an orphan (the HLabs that spawned it is gone) from the
 * harness of a still-running HLabs instance — shared-home use is the documented
 * way to run the harness, and killing a live instance's child is exactly what
 * the record must not cause. `owner` (the HLabs server pid) answers that
 * question; `instance` and `startedAt` name the generation for diagnostics.
 */
export interface PidRecord {
  /** Harness child pid. */
  pid: number;
  /** Pid of the HLabs server that spawned it. */
  owner?: number;
  /** Instance id minted for that launch. */
  instance?: string;
  /** When the launch happened (ISO 8601). */
  startedAt?: string;
}

/** Parse a pidfile: today's JSON record, or the bare pid older builds wrote. */
function parsePidRecord(raw: string): PidRecord | undefined {
  const text = raw.trim();
  if (/^\d+$/.test(text)) return { pid: Number.parseInt(text, 10) };
  try {
    const parsed = JSON.parse(text) as Partial<PidRecord>;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      ...(typeof parsed.owner === 'number' && { owner: parsed.owner }),
      ...(typeof parsed.instance === 'string' && { instance: parsed.instance }),
      ...(typeof parsed.startedAt === 'string' && { startedAt: parsed.startedAt }),
    };
  } catch {
    return undefined; // torn write or foreign content — nothing to act on
  }
}

/** Whether `pid` is a live process (EPERM means it exists under another user). */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Drop the pidfile unless it was rewritten for another child in the meantime.
 *
 * Called once the child the record anchors has actually exited: the anchor has
 * to outlive the signal, because a shutdown that is itself killed (SIGKILL, a
 * crashed shell) would otherwise leave a live harness with nothing left to reap
 * it by. The pid comparison is what keeps a stale generation's cleanup from
 * deleting its successor's record.
 */
export async function clearPidFile(home: string, pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  const file = pidFilePath(home);
  try {
    const record = parsePidRecord(await readFile(file, 'utf-8'));
    if (record?.pid !== pid) return;
    await unlink(file);
  } catch {
    // already gone or unreadable — nothing to drop
  }
}

/** True when `pid` still runs a command that looks like the harness CLI. */
async function pidRunsHarness(pid: number, bin: string): Promise<boolean> {
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { stdout } = await promisify(execFile)('ps', ['-p', String(pid), '-o', 'command=']);
    return stdout.includes(bin) || /bin\.js\s+web/.test(stdout);
  } catch {
    return false; // ps unavailable or no such process
  }
}

/** Outcome of the boot-time reap: what (if anything) was left alone. */
interface ReapOutcome {
  /** Another live HLabs instance owns this home; nothing was signalled. */
  foreign?: { pid: number; startedAt?: string };
}

/**
 * Kill a harness child left behind by a previous HLabs run that exited without
 * its own shutdown path (e.g. tsx watch SIGKILLing the dev server), then drop
 * the anchor it left.
 *
 * Two identity gates stand between the record and a signal: the child must
 * still be running the harness CLI (`pidRunsHarness` — a recycled pid is never
 * hit), and the HLabs instance that recorded it must be gone. A live owner
 * means the harness belongs to a running instance — the documented
 * shared-`dsh-home` setup — so it is left alone and reported upward instead.
 */
export async function reapStaleChild(home: string, bin: string): Promise<ReapOutcome> {
  let record: PidRecord | undefined;
  try {
    record = parsePidRecord(await readFile(pidFilePath(home), 'utf-8'));
  } catch {
    return {}; // no pidfile — nothing recorded
  }
  if (record === undefined) return {};
  if (record.owner !== undefined && processAlive(record.owner)) {
    log.warn(
      `[dsh] 同一 DSH home 上还有另一个运行中的 HLabs 实例（pid ${record.owner}），` +
        '不回收它的 harness；同一时间只应运行一个版本'
    );
    return {
      foreign: {
        pid: record.owner,
        ...(record.startedAt !== undefined && { startedAt: record.startedAt }),
      },
    };
  }
  if (!(await pidRunsHarness(record.pid, bin))) {
    // Dead, or the pid now belongs to something else: the anchor is stale.
    await clearPidFile(home, record.pid);
    return {};
  }
  const groupSignal = (sig: NodeJS.Signals): boolean => {
    if (process.platform === 'win32') return false;
    try {
      process.kill(-record.pid, sig);
      return true;
    } catch {
      return false; // pid 不是组长（旧版本记录的锚点）或已退出
    }
  };
  try {
    if (!groupSignal('SIGTERM')) process.kill(record.pid, 'SIGTERM');
    log.warn(
      `[dsh] reaped stale harness from a previous run (pid ${record.pid}` +
        `${record.instance === undefined ? '' : `, instance ${record.instance}`})`
    );
  } catch {
    await clearPidFile(home, record.pid);
    return {}; // died on its own between the ps check and the signal
  }
  // A hung stale child may ignore SIGTERM; follow up with SIGKILL after the
  // grace the harness itself would have had, re-verifying identity so a
  // recycled pid is never hit. Deliberately NOT unref'd: this timer is the only
  // thing that guarantees the escalation happens, and an orphaned harness is
  // exactly what a drained event loop would leave behind.
  setTimeout(() => {
    void pidRunsHarness(record.pid, bin).then(async (stillRuns) => {
      if (stillRuns) {
        try {
          if (!groupSignal('SIGKILL')) process.kill(record.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      // Spent either way: the process is gone, or SIGKILL (uncatchable) is on
      // its way — nothing left for a later start to anchor.
      await clearPidFile(home, record.pid);
    });
  }, SIGKILL_DELAY_MS);
  return {};
}

/**
 * Directories under a harness home in which the harness takes writer locks
 * (`<file>.lock` siblings created by `withFileLock`): `settings.yaml` and
 * `.credentials.yaml` at the root, the DeepSeek upload index, and the shared
 * profile module fallback. Deliberately shallow — nothing here may walk into
 * `sessions/`, `attachments/`, or a user workspace.
 */
const HARNESS_LOCK_DIRS = ['', 'llm-deepseek', 'profiles'] as const;

/** A lock this young with unreadable content may be a live acquisition mid-write. */
const LOCK_ORPHAN_MIN_AGE_MS = 30_000;

/**
 * Drop harness writer locks left behind by a process killed while holding one.
 *
 * `withFileLock` never removes an existing lock — from the file alone its owner
 * cannot be proven — so a harness SIGKILLed mid-write poisons that file for
 * every later writer: each one waits out its deadline and fails, and the
 * harness cannot rewrite its own settings. The recorded holder pid is the proof
 * the lock protocol deliberately refuses to guess at, so a lock whose holder is
 * gone is removed and nothing else is touched — a lock any live process may
 * hold, including another instance's harness on a shared home, stays.
 */
export async function sweepStaleLocks(home: string): Promise<void> {
  for (const dir of HARNESS_LOCK_DIRS) {
    const absolute = dir === '' ? home : path.join(home, dir);
    let entries: string[];
    try {
      entries = await readdir(absolute);
    } catch {
      continue; // the home (or that subdirectory) does not exist yet
    }
    for (const entry of entries) {
      if (!entry.endsWith('.lock')) continue;
      const file = path.join(absolute, entry);
      try {
        const raw = (await readFile(file, 'utf-8')).trim();
        const holder = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : undefined;
        if (holder !== undefined && processAlive(holder)) continue;
        if (
          holder === undefined &&
          Date.now() - (await stat(file)).mtimeMs < LOCK_ORPHAN_MIN_AGE_MS
        ) {
          continue; // unreadable but fresh: a live acquisition writes its pid at once
        }
        await unlink(file);
        log.warn(`[dsh] 清理了无主写锁 ${file}（持有进程 ${holder ?? '未知'} 已退出）`);
      } catch {
        // vanished under us, or unreadable — nothing to clean
      }
    }
  }
}
