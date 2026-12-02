/** Loopback addresses as they appear on `req.ip` / `socket.remoteAddress`. */
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Whether a peer address is loopback (127/8, ::1, IPv4-mapped IPv6). */
export function isLoopbackIp(ip: string): boolean {
  if (!ip) return false;
  if (LOOPBACK_IPS.has(ip)) return true;
  // Linux treats entire 127/8 as loopback; Никита also see ::ffff:127.x
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice('::ffff:'.length);
    if (v4 === '127.0.0.1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4)) return true;
  }
  return false;
}

/** Whether an Express-ish request originates from this machine. */
export function isLoopbackRequest(req: {
  ip?: string;
  socket?: { remoteAddress?: string };
}): boolean {
  return isLoopbackIp(req.ip ?? req.socket?.remoteAddress ?? '');
}
