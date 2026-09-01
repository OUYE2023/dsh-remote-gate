// dsh-remote-gate 设置页 RPC：仅注册在 loopback authority 下（与 dsh 自身的
// /api 栅栏同级防护），供客户端设置面板调用。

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

/**
 * 注册 RPC 通道。
 * @param {object} ctx cordis 上下文
 * @param {object} api 由 lib/index.mjs 注入的业务接口
 */
export function registerGateRpc(ctx, api) {
  if (!ctx?.connection?.rpc?.handle) {
    ctx?.logger?.('dsh-remote-gate')?.warn?.('Host Connection RPC 不可用，设置页功能关闭 | host RPC unavailable');
    return () => {};
  }
  return ctx.connection.rpc.handle(RPC_CHANNEL, async (endpoint, payload = {}, signal) => {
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
  }, { authority: 'loopback' });
}
