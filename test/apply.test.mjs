// dsh-remote-gate 宿主侧 apply 路径测试：用 mock cordis 上下文调用 apply()，
// 验证：网关真实监听、Basic 认证、改头转发到真实 dsh、RPC 通道注册与 status 响应。
// 依赖本机运行中的 dsh web（127.0.0.1:3080）；CI/无 dsh 环境自动跳过。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import net from 'node:net';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'gate-test-'));

const { apply } = await import('../lib/index.mjs');

/** 127.0.0.1:<port> 是否有监听（集成测试的前置条件探测）。 */
function portOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.setTimeout(1000, () => { sock.destroy(); resolve(false); });
  });
}

function mockCtx() {
  const calls = { rpcHandle: null };
  let disposer = null;
  const ctx = {
    webServer: { port: 3080 }, // 真实 dsh web 端口（本测试环境运行中）
    connection: {
      rpc: {
        handle: (channel, handler, opts) => {
          calls.rpcHandle = { channel, handler, opts };
          return () => {};
        },
      },
    },
    logger: () => console,
    effect: (fn) => {
      disposer = fn(); // 捕获清理函数，测试结束时显式调用（模拟 cordis 卸载）
      return disposer;
    },
  };
  return { ctx, calls, dispose: async () => { await disposer?.(); } };
}

const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

test('apply()：网关启动 + RPC 注册 + 改头认证全链路', async (t) => {
  if (!(await portOpen(3080))) {
    t.skip('本机无运行中的 dsh web（CI 环境），跳过集成路径 | no live dsh web, skipping integration path');
    return;
  }
  const { ctx, calls, dispose } = mockCtx();
  apply(ctx, { port: 3092, user: 'gateuser', pass: 'applytest123' });

  // 等待异步网关启动
  await new Promise((r) => setTimeout(r, 800));

  // 1) RPC 通道已注册且 authority 为 loopback
  assert.ok(calls.rpcHandle, 'RPC handle 应被注册');
  assert.equal(calls.rpcHandle.channel, '/dsh-remote-gate');
  assert.equal(calls.rpcHandle.opts.authority, 'loopback');

  // 2) status 端点返回完整状态
  const statusRes = await calls.rpcHandle.handler('gate.status', {}, undefined);
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.value.proxy.running, true);
  assert.equal(statusRes.value.proxy.port, 3092);
  assert.equal(statusRes.value.credentials.user, 'gateuser');
  assert.equal(statusRes.value.credentials.pass, 'applytest123');
  assert.ok(statusRes.value.proxy.lanUrls.length >= 1);

  // 3) 网关真实工作：无认证 401；认证 + 公网 Host → 200 且改头（真实 dsh 收到）
  const noAuth = await new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port: 3092, path: '/', agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', (e) => resolve(`err:${e.message}`));
    req.end();
  });
  assert.equal(noAuth, 401);

  const okRes = await new Promise((resolve) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: 3092,
        path: '/',
        agent: false,
        headers: {
          authorization: basic('gateuser', 'applytest123'),
          host: 'gate.example.com:3092',
          origin: 'http://gate.example.com:3092',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', (e) => resolve(`err:${e.message}`));
    req.end();
  });
  assert.equal(okRes, 200);

  const apiRes = await new Promise((resolve) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: 3092,
        path: '/api/',
        agent: false,
        headers: {
          authorization: basic('gateuser', 'applytest123'),
          host: 'gate.example.com:3092',
          origin: 'http://gate.example.com:3092',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', (e) => resolve(`err:${e.message}`));
    req.end();
  });
  // 改头成功 → 栅栏放行 → 非 403（404 = 无该路径处理器）
  assert.notEqual(apiRes, 403);

  // 清理：关闭网关，让事件循环可退出
  await dispose();
});
