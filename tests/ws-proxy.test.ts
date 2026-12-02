import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { proxyWsUpgrade } from '../src/utils/ws-proxy.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface HarnessHandle {
  server: http.Server;
  url: string;
  upgradePaths: string[];
  sawUpgrade: boolean;
  close: () => Promise<void>;
}

/** Minimal fake harness: accepts WS upgrades and immediately pushes a text frame. */
function startFakeHarness(): Promise<HarnessHandle> {
  const handle = {
    server: http.createServer(),
    url: '',
    upgradePaths: [] as string[],
    sawUpgrade: false,
    close: async () => {},
  } as HarnessHandle;
  // The harness never answers WS close frames, so server.close() would wait
  // forever — track sockets and destroy them on shutdown.
  const sockets = new Set<Socket>();
  handle.server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  handle.close = async () => {
    const closed = once(handle.server, 'close');
    for (const s of sockets) s.destroy();
    handle.server.close();
    await closed;
  };
  handle.server.on('request', (_req, res) => {
    res.writeHead(404).end();
  });
  handle.server.on('upgrade', (req, socket, head) => {
    handle.sawUpgrade = true;
    handle.upgradePaths.push(req.url || '');
    const connection = String(req.headers.connection || '').toLowerCase();
    // A node:http server only emits 'upgrade' when Connection: Upgrade is
    // present, but assert it explicitly so the contract is pinned here too.
    assert.ok(connection.includes('upgrade'), 'fake harness requires Connection: Upgrade');
    assert.equal(req.headers.upgrade, 'websocket');
    const accept = crypto
      .createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}${WS_GUID}`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    if (head.length) socket.write(head);
    // Unmasked text frame "ready" (server→client frames are never masked).
    socket.write(Buffer.from([0x81, 0x05, 0x72, 0x65, 0x61, 0x64, 0x79]));
    socket.on('data', () => {});
  });
  return new Promise((resolve) => {
    handle.server.listen(0, '127.0.0.1', () => {
      const { port } = handle.server.address() as AddressInfo;
      handle.url = `http://127.0.0.1:${port}`;
      resolve(handle);
    });
  });
}

/** HLabs stand-in: routes upgrades through the proxy under test. */
function startProxyServer(
  internalUrl: string
): Promise<{ server: http.Server; base: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket, head) => {
    proxyWsUpgrade(req, socket, head, {
      internalUrl,
      publicHost: '127.0.0.1',
      publicPort: (server.address() as AddressInfo).port,
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const close = async () => {
        const closed = once(server, 'close');
        server.close();
        await closed;
      };
      resolve({ server, base: `ws://127.0.0.1:${port}`, close });
    });
  });
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', () => reject(new Error(`websocket failed to open: ${url}`)));
  });
}

test('proxyWsUpgrade forwards Connection: Upgrade and bridges the socket', async () => {
  const harness = await startFakeHarness();
  const proxy = await startProxyServer(harness.url);
  try {
    const ws = await openWs(`${proxy.base}/api/events.mux`);
    const firstMessage = await new Promise<string>((resolve) => {
      ws.addEventListener('message', (ev) => resolve(String(ev.data)));
    });
    assert.equal(firstMessage, 'ready');
    assert.ok(harness.sawUpgrade);
    ws.close();
  } finally {
    await harness.close();
    await proxy.close();
  }
});

test('proxyWsUpgrade strips the /harness prefix from the forwarded path', async () => {
  const harness = await startFakeHarness();
  const proxy = await startProxyServer(harness.url);
  try {
    const ws = await openWs(`${proxy.base}/harness/api/events.mux`);
    ws.close();
    assert.ok(harness.upgradePaths.includes('/api/events.mux'));
  } finally {
    await harness.close();
    await proxy.close();
  }
});

test('proxyWsUpgrade does not strip lookalike prefixes (/harnessXYZ)', async () => {
  const harness = await startFakeHarness();
  const proxy = await startProxyServer(harness.url);
  try {
    const ws = await openWs(`${proxy.base}/harnessXYZ/api/events.mux`);
    ws.close();
    assert.ok(harness.upgradePaths.includes('/harnessXYZ/api/events.mux'));
  } finally {
    await harness.close();
    await proxy.close();
  }
});
