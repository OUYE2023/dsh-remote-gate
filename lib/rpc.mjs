// dsh-remote-gate 设置页 RPC。
//
// 两条注册路径，按可用性自动选择：
//   1) 首选 dsh 的 `ctx.connection.rpc.handle(channel, handler, {authority:'loopback'})`；
//   2) 若该 API 在当前 dsh 版本上不可用（0.1.5 起官方换了新版 cordis，
//      其内部 effect() 里访问 webServer 会被守卫拒绝，导致插件加载失败），
//      则退化为「自行注册 webServer 前缀路由」，说同一套线协议：
//        POST <channel>/<endpoint>  body {type:'client-request',rpcId,method,payload}
//        resp {type:'server-response',rpcId,result:{ok,value|error}}
//      客户端无需任何改动。
//
// 两条路径都做同样的门禁：优先复用 connection.requestRejection（Host/Origin
// 栅栏 + 浏览器会话鉴权），不可用时退回仅回环 Host 校验。

import { classifyHost } from './proxy.mjs';

export const RPC_CHANNEL = '/dsh-remote-gate';

export const ENDPOINTS = Object.freeze({
  status: 'gate.status',
  credentialSet: 'credential.set',
  lanSetEnabled: 'lan.setEnabled',
  tunnelStart: 'tunnel.start',
  tunnelStop: 'tunnel.stop',
  tunnelSetConfig: 'tunnel.setConfig',
});

const ok = (value) => ({ ok: true, value });
const fail = (message) => ({ ok: false, error: { code: 'bad-request', message, details: { issues: [{ message }] } } });

/** 业务分发：端点 → 结果信封（两条注册路径共用）。 */
async function dispatch(api, endpoint, payload, signal) {
  if (signal?.aborted) return { ok: false, error: { code: 'cancelled', message: 'cancelled', details: {} } };
  try {
    if (endpoint === ENDPOINTS.status) return ok(await api.status());
    if (endpoint === ENDPOINTS.credentialSet) {
      await api.setCredentials(payload?.user, payload?.pass);
      return ok(await api.status());
    }
    if (endpoint === ENDPOINTS.lanSetEnabled) {
      await api.setLanEnabled(payload?.on === true);
      return ok(await api.status());
    }
    if (endpoint === ENDPOINTS.tunnelStart) {
      if (payload?.disclaimer !== true) return fail('开启公网访问前请先阅读并确认安全提示 | please accept the security disclaimer first');
      await api.startTunnel();
      return ok(await api.status());
    }
    if (endpoint === ENDPOINTS.tunnelStop) {
      await api.stopTunnel();
      return ok(await api.status());
    }
    if (endpoint === ENDPOINTS.tunnelSetConfig) {
      await api.setTunnelConfig(payload);
      return ok(await api.status());
    }
    return fail(`未知端点 | unknown endpoint: ${endpoint}`);
  } catch (err) {
    api.log?.(`rpc ${endpoint} 失败 | failed: ${err?.message ?? err}`);
    return fail(err?.message ?? String(err));
  }
}

/** 门禁：返回 403 / 401 / undefined。 */
export function gate(ctx, req) {
  const svc = ctx?.connection;
  // 0.2.x：connection.requestRejection（Host/Origin 栅栏 + 浏览器会话鉴权）
  if (svc && typeof svc.requestRejection === 'function') {
    try {
      return svc.requestRejection(req);
    } catch { /* 落到后续检查 */ }
  }
  // 0.3.x：requestRejection 被移除，改由 connection.authentication.authenticate(facts)
  // 返回 { peer } 或 { rejection }；该类路由同时受 webServer 默认 auth 策略保护。
  const authn = svc?.authentication;
  if (authn && typeof authn.authenticate === 'function') {
    try {
      const facts = {
        headers: req?.headers ?? {},
        method: req?.method,
        url: typeof req?.url === 'string' ? req.url : String(req?.url ?? '/'),
        transport: 'http',
        signal: req?.signal,
        socket: req?.socket,
      };
      const admission = authn.authenticate(facts);
      if (admission && 'rejection' in admission) return admission.rejection;
      if (admission && admission.peer) return undefined;
      return 401;
    } catch { /* 落到后续检查 */ }
  }
  const host = String(req?.headers?.host ?? '');
  return classifyHost(host) === 'loopback' ? undefined : 403;
}

/** 读取请求体（有上限，防滥用）。 */
async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 注册 RPC 通道（首选官方 API，失败自动退化为自注册路由）。
 * @param {object} ctx cordis 上下文
 * @param {object} api 由 lib/index.mjs 注入的业务接口
 * @returns {() => void} disposer
 */
export function registerGateRpc(ctx, api) {
  const log = (m) => api.log?.(m);

  // 路径 1：官方 RPC 通道（0.1.1 / 0.1.2 系列验证可用）
  if (ctx?.connection?.rpc?.handle) {
    try {
      return ctx.connection.rpc.handle(RPC_CHANNEL, (endpoint, payload = {}, signal) => dispatch(api, endpoint, payload, signal), { authority: 'loopback' });
    } catch (err) {
      log(`官方 RPC 通道不可用（${err?.message ?? err}），改用自注册路由 | falling back to self-hosted route`);
    }
  }

  // 路径 2：自注册 webServer 前缀路由（0.1.5+ 必需）
  if (typeof ctx?.webServer?.register !== 'function') {
    ctx?.logger?.('dsh-remote-gate')?.warn?.('webServer.register 不可用，设置页功能关闭 | settings RPC unavailable');
    return () => {};
  }
  const route = {
    kind: 'prefix',
    path: RPC_CHANNEL,
    handler: async (req, res) => {
      const rejection = gate(ctx, req);
      if (rejection !== undefined) {
        res.writeHead(rejection);
        res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://dsh.invalid');
      const endpoint = url.pathname.startsWith(`${RPC_CHANNEL}/`) ? url.pathname.slice(RPC_CHANNEL.length + 1) : '';
      if (req.method !== 'POST' || endpoint === '') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      let envelope;
      try {
        envelope = JSON.parse(await readBody(req));
      } catch {
        res.writeHead(400);
        res.end('body is not JSON');
        return;
      }
      if (envelope?.type !== 'client-request' || typeof envelope?.rpcId !== 'string') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'server-response', rpcId: envelope?.rpcId ?? 'invalid-request', result: fail('invalid client-request message') }));
        return;
      }
      const result = await dispatch(api, endpoint, envelope.payload ?? {}, undefined);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result }));
    },
  };
  const dispose = ctx.webServer.register(route);
  log('设置页 RPC 以自注册路由方式注册 | settings RPC registered as self-hosted route');
  return typeof dispose === 'function' ? dispose : () => {};
}
