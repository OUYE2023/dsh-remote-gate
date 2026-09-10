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

/** 原生请求，返回状态码（连接/协议错误返回 null）。 */
function raw(port, { path = '/', headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

test('apply()：网关启动 + RPC 注册 + 改头认证全链路', async (t) => {
  if (!(await portOpen(3080))) {
    t.skip('本机无运行中的 dsh web（CI 环境），跳过集成路径 | no live dsh web, skipping integration path');
    return;
  }
  const { ctx, calls, dispose } = mockCtx();
  apply(ctx, { port: 3092, user: 'gateuser', pass: 'applytest123' });

  // 等待异步网关启动
  await new Promise((r) => setTimeout(r, 800));

  try {
    // 1) RPC 通道已注册且 authority 为 loopback
    assert.ok(calls.rpcHandle, 'RPC handle 应被注册');
    assert.equal(calls.rpcHandle.channel, '/dsh-remote-gate');
    assert.equal(calls.rpcHandle.opts.authority, 'loopback');

    // 2) status 端点返回完整状态
    const statusRes = await calls.rpcHandle.handler('gate.status', {}, undefined);
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.value.proxy.running, true);
    assert.equal(statusRes.value.credentials.user, 'gateuser');
    assert.equal(statusRes.value.credentials.pass, 'applytest123');
    assert.ok(statusRes.value.proxy.lanUrls.length >= 1);
    // 端口可能因占用而后移（插件内置让位机制），以实际端口为准
    const port = statusRes.value.proxy.port;
    assert.ok(port >= 3092 && port <= 3101, `网关端口应在 3092-3101 让位区间内，实际 ${port}`);

    // 3) 网关门禁：无认证 401
    const noAuth = await raw(port, { path: '/' });
    assert.equal(noAuth, 401);

    // 4) 认证 + 公网 Host → 请求确实到达了上游 dsh（改头生效）。
    //    上游状态与 dsh 版本相关：旧版根路径直接 200；0.1.2+ 要求一次性 token
    //    换 cookie，裸请求会得到 303（带 token）或 401。这里只断言「不是网关自身错误」。
    const okRes = await raw(port, {
      path: '/',
      headers: {
        authorization: basic('gateuser', 'applytest123'),
        host: 'gate.example.com:3092',
        origin: 'http://gate.example.com:3092',
      },
    });
    assert.ok(
      okRes === 200 || okRes === 303 || okRes === 401,
      `首页响应应来自上游 dsh（200/303/401），实际 ${okRes}`,
    );

    // 5) 改头成功 → 信任栅栏放行 → /api 非 403
    const apiRes = await raw(port, {
      path: '/api/',
      headers: {
        authorization: basic('gateuser', 'applytest123'),
        host: 'gate.example.com:3092',
        origin: 'http://gate.example.com:3092',
      },
    });
    assert.notEqual(apiRes, 403);
    assert.ok(apiRes !== null, '网关应转发 /api 而非拒绝');
  } finally {
    // 清理：无论断言是否失败都关闭网关，否则监听的服务器会让测试进程挂住
    await dispose();
  }
});
