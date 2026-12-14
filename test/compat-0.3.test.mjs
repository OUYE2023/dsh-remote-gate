// dsh 0.3 兼容性单元测试：启动 token 的新来源（webserver/entry-url 事件）与
// 路由门禁的新接口（connection.authentication.authenticate）。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { launchTokenProvider } = await import('../lib/index.mjs');
const { gate } = await import('../lib/rpc.mjs');

test('launchTokenProvider：0.3 通过 webserver/entry-url 事件捕获 token', async () => {
  const listeners = new Map();
  const ctx = { on: (name, fn) => { listeners.set(name, fn); } };
  const provider = launchTokenProvider(ctx, 3080);
  assert.equal(provider(), '', '事件还没发生时应为空');
  const listener = listeners.get('webserver/entry-url');
  assert.equal(typeof listener, 'function', '应订阅 entry-url 事件');
  const entries = [];
  listener('http://127.0.0.1:3080', entries);
  // 模拟鉴权插件在后续监听器里才把带 token 的 URL 推入 entries
  entries.push({ label: 'dsh web', url: 'http://127.0.0.1:3080/?token=tok123', open: true });
  await new Promise((r) => queueMicrotask(r));
  assert.equal(provider(), 'tok123');
});

test('launchTokenProvider：0.2 仍回退 connection.authenticatedUrl', () => {
  const ctx = {
    on: () => {},
    connection: { authenticatedUrl: (base) => `${base}/?token=tok456` },
  };
  assert.equal(launchTokenProvider(ctx, 3080)(), 'tok456');
});

test('launchTokenProvider：两套接口都没有时返回空串（不抛错）', () => {
  assert.equal(launchTokenProvider({ on: () => {} }, 3080)(), '');
  assert.equal(launchTokenProvider({}, 3080)(), '');
});

test('gate：0.2 的 requestRejection 优先', () => {
  const ctx = { connection: { requestRejection: () => 403, authentication: { authenticate: () => ({ peer: {} }) } } };
  assert.equal(gate(ctx, { headers: {} }), 403);
});

test('gate：0.3 用 connection.authentication.authenticate', () => {
  const reject = { connection: { authentication: { authenticate: () => ({ rejection: 401 }) } } };
  assert.equal(gate(reject, { headers: { host: '127.0.0.1:3080' } }), 401);
  const allow = { connection: { authentication: { authenticate: () => ({ peer: { id: 'p1' } }) } } };
  assert.equal(gate(allow, { headers: { host: '127.0.0.1:3081' } }), undefined);
});

test('gate：两套接口都不可用时回退到 loopback Host 检查', () => {
  assert.equal(gate({ connection: {} }, { headers: { host: '127.0.0.1:3080' } }), undefined);
  assert.equal(gate({ connection: {} }, { headers: { host: 'evil.example.com' } }), 403);
});
