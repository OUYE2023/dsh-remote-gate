// dsh-remote-gate 网关单元测试（node --test）。
// 覆盖：Basic 认证、Host/Origin 改写、失败限速、局域网开关、WebSocket 升级透传。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import net from 'node:net';
import { createGateway, classifyHost } from '../lib/proxy.mjs';

const creds = { user: 'tester', pass: 'secret123' };

/** 原生 http 请求（fetch 会忽略自定义 Host 头，此处必须用 http.request）。 */
function rawRequest(gatePort, { path = '/', method = 'GET', headers = {} }) {
  return new Promise((resolve) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: gatePort, method, path, headers, agent: false },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', (err) => resolve({ error: err.message }));
    req.end();
  });
}

/** 记录请求头的上游 echo 服务器。 */
function echoUpstream() {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  server.on('upgrade', (req, socket, head) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, upgrade: true });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
    socket.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, seen, port: server.address().port });
  }));
}

async function withGateway(opts, fn) {
  const up = await echoUpstream();
  const gate = await createGateway({
    port: 0,
    host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.port },
    getCredentials: () => creds,
    ...opts,
  });
  try {
    await fn(gate, up);
  } finally {
    await gate.close();
    await new Promise((r) => up.server.close(r));
  }
}

const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

test('classifyHost 分类', () => {
  assert.equal(classifyHost('127.0.0.1:3088'), 'loopback');
  assert.equal(classifyHost('localhost'), 'loopback');
  assert.equal(classifyHost('192.168.1.5:3088'), 'lan');
  assert.equal(classifyHost('10.7.2.75'), 'lan');
  assert.equal(classifyHost('100.103.55.50'), 'lan');
  assert.equal(classifyHost('evil.example.com'), 'public');
  assert.equal(classifyHost('cache-abc.trycloudflare.com'), 'public');
});

test('无认证 401 / 错误密码 401 / 正确密码放行且改头', async () => {
  await withGateway({}, async (gate, up) => {
    const noAuth = await rawRequest(gate.port, { path: '/api/ping' });
    assert.equal(noAuth.status, 401);

    const bad = await rawRequest(gate.port, { path: '/api/ping', headers: { authorization: basic('tester', 'wrongpass') } });
    assert.equal(bad.status, 401);

    const good = await rawRequest(gate.port, {
      path: '/api/ping',
      headers: {
        authorization: basic('tester', 'secret123'),
        host: 'evil.example.com:9999',
        origin: 'http://evil.example.com:9999',
      },
    });
    assert.equal(good.status, 200);
    const seen = up.seen.find((s) => s.url === '/api/ping' && s.method === 'GET');
    assert.ok(seen, '请求应到达上游');
    assert.equal(seen.headers.host, `127.0.0.1:${up.port}`);
    assert.equal(seen.headers.origin, `http://127.0.0.1:${up.port}`);
  });
});

test('剥离浏览器侧 sec-fetch-site，避免 dsh 0.3 栅栏误判 403', async () => {
  await withGateway({}, async (gate, up) => {
    const r = await rawRequest(gate.port, {
      path: '/',
      headers: {
        authorization: basic('tester', 'secret123'),
        host: 'evil.example.com:9999',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'user-agent': 'phone-browser',
      },
    });
    assert.equal(r.status, 200);
    const seen = up.seen.find((s) => s.url === '/' && s.method === 'GET');
    assert.ok(seen, '请求应到达上游');
    assert.equal(seen.headers['sec-fetch-site'], undefined, 'sec-fetch-site 应被移除');
    assert.equal(seen.headers['user-agent'], 'phone-browser', '其它请求头应原样透传');
  });
});

test('失败限速：连续 10 次错误密码后锁 429', async () => {
  await withGateway({}, async (gate) => {
    for (let i = 0; i < 10; i++) {
      const r = await rawRequest(gate.port, { path: '/x', headers: { authorization: basic('tester', 'nope') } });
      assert.equal(r.status, 401);
    }
    const locked = await rawRequest(gate.port, { path: '/x', headers: { authorization: basic('tester', 'nope') } });
    assert.equal(locked.status, 429);
    // 正确密码在锁定期也拒绝（fail closed）
    const evenGood = await rawRequest(gate.port, { path: '/x', headers: { authorization: basic('tester', 'secret123') } });
    assert.equal(evenGood.status, 429);
  });
});

test('局域网开关关闭时拒绝局域网 Host，放行 loopback', async () => {
  await withGateway({ lanEnabled: () => false }, async (gate) => {
    const lanReq = await rawRequest(gate.port, { path: '/', headers: { authorization: basic('tester', 'secret123'), host: '192.168.1.8:3088' } });
    assert.equal(lanReq.status, 403);
    const loopReq = await rawRequest(gate.port, { path: '/', headers: { authorization: basic('tester', 'secret123'), host: '127.0.0.1:3088' } });
    assert.equal(loopReq.status, 200);
  });
});

test('WebSocket 升级：认证 + 改头透传', async () => {
  await withGateway({}, async (gate, up) => {
    const result = await new Promise((resolve) => {
      const sock = net.connect(gate.port, '127.0.0.1', () => {
        sock.write(
          `GET /api/events.host HTTP/1.1\r\nhost: evil.example.com:9999\r\norigin: http://evil.example.com:9999\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\nauthorization: ${basic('tester', 'secret123')}\r\n\r\n`,
        );
      });
      let data = '';
      sock.on('data', (c) => { data += c; });
      sock.on('close', () => resolve(data));
      sock.setTimeout(3000, () => { sock.destroy(); resolve(data); });
    });
    assert.match(result, /101 Switching Protocols/);
    const seen = up.seen.find((s) => s.upgrade);
    assert.ok(seen, '升级应到达上游');
    assert.equal(seen.headers.host, `127.0.0.1:${up.port}`);
    assert.equal(seen.headers.origin, `http://127.0.0.1:${up.port}`);
    // 未认证的 WS 拒绝
    const denied = await new Promise((resolve) => {
      const sock = net.connect(gate.port, '127.0.0.1', () => {
        sock.write(`GET /api/events.host HTTP/1.1\r\nhost: x.example.com\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n`);
      });
      let d = '';
      sock.on('data', (c) => { d += c; });
      sock.on('close', () => resolve(d));
      sock.setTimeout(3000, () => { sock.destroy(); resolve(d); });
    });
    assert.match(denied, /401/);
  });
});
