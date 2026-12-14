// dsh-remote-gate 插件入口（host 端）。
//
// 随 dsh web 启动自动拉起「改头代理」网关，并把设置页 RPC 注册到
// /dsh-remote-gate 通道。配置（cordis.patch.yml / --patch 可覆盖）：
//   dsh-remote-gate:
//     enabled: true          # 总开关
//     port: 3088             # 手机访问端口（默认 3088）
//     user: dsh              # 手机登录用户名（可自定义）
//     pass: ""               # 密码；留空自动生成 20 位随机并持久化
//
// 说明：网关只监听 0.0.0.0:<port>，把通过认证的请求改头转发给
// 127.0.0.1:<dsh端口>，dsh 自身零改动、零重启。

import { createGateway } from './proxy.mjs';
import { lanUrls } from './lan.mjs';
import { startTunnel, resolveCloudflared } from './tunnel.mjs';
import { registerGateRpc } from './rpc.mjs';
import { resolveCredentials, updateCredentials, loadSettings, saveSettings, stateDir, generatePass } from './state.mjs';

const name = 'dsh-remote-gate';
const inject = ['connection', 'webServer'];

/**
 * 新版 dsh（>= 0.1.2-alpha.1）的浏览器会话启动 token（本机 0.1.1 无此接口，自动跳过）。
 *
 * 来源随版本变化：
 *   - 0.2.x：`ctx.connection.authenticatedUrl(baseUrl)` 返回 `?token=...`；
 *   - 0.3.x：该方法被移除，启动 URL 改由 `webserver/entry-url` 事件发布（鉴权插件把自己的
 *     带 token URL 推入 entries 数组）。本函数先收集事件里的 token，取不到再回退旧接口。
 */
function launchTokenProvider(ctx, dshPort) {
  let fromEntry = '';
  try {
    ctx.on?.('webserver/entry-url', (_baseUrl, entries) => {
      const read = () => {
        try {
          for (const entry of Array.isArray(entries) ? entries : []) {
            if (typeof entry?.url !== 'string') continue;
            const token = new URL(entry.url).searchParams.get('token');
            if (token) { fromEntry = token; return; }
          }
        } catch { /* ignore */ }
      };
      // 事件监听器按注册顺序同步执行；本监听器可能先于鉴权插件执行，
      // 所以立即读一次，再在微任务里（所有监听器都已执行完）补读一次。
      read();
      queueMicrotask(read);
    });
  } catch { /* 旧版没有该事件 */ }
  return () => {
    if (fromEntry) return fromEntry;
    try {
      const fn = ctx.connection?.authenticatedUrl;
      if (typeof fn !== 'function') return '';
      const u = new URL(fn.call(ctx.connection, `http://127.0.0.1:${dshPort}`));
      return u.searchParams.get('token') ?? '';
    } catch {
      return '';
    }
  };
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger?.(name) ?? console;
  const dshPort = ctx.webServer?.port;
  if (!dshPort) {
    logger.error('dsh-remote-gate: 拿不到 dsh web 端口，网关不启动 | webServer port unavailable');
    return () => {};
  }
  if (config.enabled === false) {
    logger.info('dsh-remote-gate: 已禁用（enabled: false）| disabled');
    return () => {};
  }

  // 凭据解析失败（磁盘/权限等）也不能让 apply() 抛出拖垮 dsh 启动：降级为内存随机凭据。
  let creds;
  try {
    creds = resolveCredentials(config);
  } catch (err) {
    logger.warn(`dsh-remote-gate: 凭据读取失败，本次会话使用临时随机凭据 | credential read failed: ${err?.message ?? err}`);
    creds = { user: 'dsh', pass: generatePass(20) };
  }
  let currentCreds = { ...creds };
  let settings = loadSettings();
  let gateway = null;
  let tunnel = null;      // { stop(), promise }
  let tunnelUrl = null;
  let tunnelMode = settings.tunnelMode ?? 'quick';
  const state = { downloaded: false };

  const getLaunchToken = launchTokenProvider(ctx, dshPort);

  // ---------- 业务接口（RPC / CLI 共用语义） ----------

  const api = {
    log: (line) => logger.info(`dsh-remote-gate: ${line}`),
    async status() {
      const port = gateway?.port ?? Number(config.port ?? 3088);
      return {
        proxy: { running: Boolean(gateway), port, lanUrls: lanUrls(port), stats: gateway?.stats ?? {} },
        credentials: { user: currentCreds.user, pass: currentCreds.pass },
        lanEnabled: settings.lanEnabled !== false,
        tunnel: { running: Boolean(tunnel && tunnelUrl), url: tunnelUrl, mode: tunnelMode },
        tunnelConfig: { mode: settings.tunnelMode ?? 'quick', hostname: settings.tunnelHostname ?? '', tokenSet: Boolean(settings.tunnelToken) },
        stateDir: stateDir(),
      };
    },
    async setCredentials(user, pass) {
      currentCreds = updateCredentials(user, pass);
      api.log('凭据已更新 | credentials updated');
    },
    async setLanEnabled(on) {
      settings = saveSettings({ lanEnabled: on === true });
    },
    async startTunnel() {
      if (tunnel && tunnelUrl) return;
      const mode = tunnelMode;
      const bin = await resolveCloudflared(settings.cloudflaredPath, (p) => api.log(`cloudflared: ${p}`));
      if (mode === 'named' && (!settings.tunnelToken || !settings.tunnelHostname)) {
        throw new Error('命名隧道需要 Token 与固定域名 | named tunnel requires token and hostname');
      }
      const handle = startTunnel({
        mode,
        url: `http://127.0.0.1:${gateway.port}`,
        token: settings.tunnelToken ?? '',
        cloudflaredPath: bin,
        onUrl: (u) => { tunnelUrl = u; api.log(`公网隧道就绪 | tunnel ready: ${u}`); },
        onExit: (why) => { api.log(why); tunnelUrl = null; tunnel = null; },
        log: (l) => api.log(l),
      });
      tunnel = handle;
      const { url } = await handle.promise;
      tunnelUrl = url;
      if (mode === 'quick') settings = saveSettings({ tunnelEnabled: true });
    },
    async stopTunnel() {
      tunnel?.stop();
      tunnel = null;
      tunnelUrl = null;
      settings = saveSettings({ tunnelEnabled: false });
    },
    async setTunnelConfig(payload = {}) {
      if (payload.mode !== undefined && payload.mode !== 'quick' && payload.mode !== 'named') {
        throw new Error('隧道模式只能是 quick 或 named | invalid tunnel mode');
      }
      settings = saveSettings({
        ...(payload.mode !== undefined ? { tunnelMode: payload.mode } : {}),
        ...(payload.hostname !== undefined ? { tunnelHostname: String(payload.hostname).trim() } : {}),
        ...(payload.token !== undefined && String(payload.token) ? { tunnelToken: String(payload.token).trim() } : {}),
      });
      tunnelMode = settings.tunnelMode ?? 'quick';
    },
  };

  // 设置页 RPC：任何异常都不能让 apply() 抛出——否则 loader 会判定插件行加载失败
  // 并拒绝启动整个 dsh（0.1.5 曾因此导致 dsh 无法启动）。失败时仅在日志中降级提示。
  let disposeRpc = () => {};
  try {
    disposeRpc = registerGateRpc(ctx, api);
  } catch (err) {
    logger.warn(`dsh-remote-gate: 设置页 RPC 注册失败（网关与隧道不受影响）| settings RPC registration failed: ${err?.message ?? err}`);
  }

  // ---------- 启动网关（代理） ----------
  // 端口被占（例如旧版独立代理还在跑）时自动向后让位，最多尝试 10 个端口，
  // 实际端口通过日志与 status() 暴露——避免用户直接重启后手机访问静默失效。
  const basePort = Number(config.port ?? 3088);
  void (async () => {
    let bound = null;
    let lastError = null;
    for (let attempt = 0; attempt < 10 && bound === null; attempt++) {
      const port = basePort + attempt;
      try {
        bound = await createGateway({
          port,
          host: '0.0.0.0',
          upstream: { host: '127.0.0.1', port: dshPort },
          getCredentials: () => currentCreds,
          lanEnabled: () => settings.lanEnabled !== false,
          launchToken: getLaunchToken,
          log: (line) => logger.info(`dsh-remote-gate: ${line}`),
        });
        if (port !== basePort) {
          logger.warn(`dsh-remote-gate: 端口 ${basePort} 被占用，已改用 ${port} | port busy, using ${port} instead`);
        }
      } catch (err) {
        lastError = err;
        if (!String(err?.code ?? '').includes('EADDRINUSE')) break; // 非端口冲突直接放弃
      }
    }
    if (!bound) {
      logger.error(`dsh-remote-gate: 网关启动失败（${lastError?.message ?? '未知错误'}）| gateway failed`);
      return;
    }
    gateway = bound;
    const urls = lanUrls(gateway.port);
    logger.info(`手机访问已就绪 | gateway ready on :${gateway.port} -> 127.0.0.1:${dshPort}（${urls.join('，')}）`);
    // 上次退出前开着公网隧道 → 自动恢复
    if (settings.tunnelEnabled) {
      void api.startTunnel().catch((err) => logger.warn(`dsh-remote-gate: 隧道自动恢复失败 | tunnel restore failed: ${err?.message ?? err}`));
    }
  })();

  ctx.effect(() => async () => {
    tunnel?.stop();
    tunnel = null;
    if (gateway) await gateway.close().catch(() => {});
    disposeRpc();
  }, 'dsh-remote-gate: stop gateway and tunnel');

  return () => {};
}

export { name, inject, launchTokenProvider };
