// dsh-remote-gate 核心：带认证的「改头」反向代理。
//
// 背景：dsh web 的 /api 浏览器信任栅栏只接受 Host/Origin 为回环地址
// （127.0.0.1）或显式 --trusted-host 白名单的请求，且官方刻意禁止把
// dsh web 直接绑定到 0.0.0.0（防止把远程执行能力暴露到网络）。
//
// 本代理监听 0.0.0.0:<port>，对每个请求：
//   1) 校验 HTTP Basic 认证（用户名/密码可在设置页自定义，失败计数限速）；
//   2) 把 Host / Origin 头改写为回环权威（127.0.0.1:<dsh端口>）；
//   3) 原样转发给本机 dsh web，HTTP 与 WebSocket 升级都透传。
// 于是栅栏永远看到 loopback：局域网手机直接连 http://<电脑IP>:<port>，
// 公网则由 cloudflared 隧道回连本代理，全程无需修改 dsh 的任何配置。

import { createServer, request as httpRequest } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

const WS_PING_FRAME = Buffer.from([0x89, 0x00]); // 协议层 Ping（server→client 不掩码）

// 非安全上下文（http://<局域网IP>）里老版本 WebView 缺少的 API：
// crypto.randomUUID（dsh 连接层生成 RPC id 用）与 AbortSignal.any（发送消息用）。
// 仅在缺失时生效，不覆盖原生实现；带标记防重复注入。
const INJECT_MARK = 'data-dsh-remote-gate-polyfill="1"';
const POLYFILL_SCRIPT = `<script ${INJECT_MARK}>!function(){try{if(self.crypto&&!self.crypto.randomUUID){self.crypto.randomUUID=function(){var b=new Uint8Array(16);self.crypto.getRandomValues(b);b[6]=b[6]&15|64;b[8]=b[8]&63|128;var h="";for(var i=0;i<16;i++){var x=b[i].toString(16);h+=(x.length<2?"0":"")+x;if(i===3||i===5||i===7||i===9)h+="-";}return h;}}}catch(e){}}();!function(){try{if(self.AbortSignal&&!self.AbortSignal.any){self.AbortSignal.any=function(list){var c=new AbortController();var done=false;var hs=[];function go(s){if(done)return;done=true;hs.forEach(function(p){try{p.s.removeEventListener("abort",p.f);}catch(e){}});try{c.abort(s.reason);}catch(e){c.abort();}}var arr=Array.from(list||[]);for(var i=0;i<arr.length;i++){(function(sig){if(sig.aborted){go(sig);return;}var f=function(){go(sig);};hs.push({s:sig,f:f});sig.addEventListener("abort",f,{once:true});})(arr[i]);}return c.signal;};}}catch(e){}}();</script>`;

/** 响应是否已压缩（压缩流不能做文本注入）。 */
function isCompressed(headers) {
  return /(^|,\s*)(gzip|br|deflate)(\s*,|$)/i.test(String(headers['content-encoding'] ?? ''));
}

/** Host 信任边界分类：loopback / lan / public（fail closed）。 */
export function classifyHost(host) {
  let name = String(host ?? '').trim().toLowerCase();
  if (name.startsWith('[')) {
    const end = name.indexOf(']');
    if (end >= 0) name = name.slice(1, end);
  } else {
    name = name.replace(/:\d+$/, '');
  }
  if (name === 'localhost' || name === '0.0.0.0' || name === '::1' || /^127\./.test(name)) return 'loopback';
  if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1(?:0\d|1\d|2[0-7]))\.)/.test(name)) return 'lan';
  if (/^(?:fe80:|f[cd][0-9a-f]{2}:)/.test(name) && name.includes(':')) return 'lan';
  if (name === '' || name.includes(':')) return 'loopback';
  if (name.endsWith('.local') || !name.includes('.')) return 'lan';
  return 'public';
}

/** 常量时间比较两个字符串（先取摘要再比对，避免长度与时序侧信道）。 */
function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return ha.length === hb.length && timingSafeEqual(ha, hb);
}

/** 极简失败限速：每 IP 5 分钟内失败 ≥10 次 → 锁 5 分钟（内存态）。 */
function createFailLimiter({ windowMs = 5 * 60_000, maxFails = 10, lockMs = 5 * 60_000 } = {}) {
  const fails = new Map(); // ip -> { count, since }
  const locks = new Map(); // ip -> until
  return {
    locked(ip) {
      const until = locks.get(ip) ?? 0;
      return until > Date.now() ? Math.ceil((until - Date.now()) / 1000) : 0;
    },
    record(ip) {
      const now = Date.now();
      const rec = fails.get(ip);
      if (!rec || now - rec.since > windowMs) fails.set(ip, { count: 1, since: now });
      else rec.count++;
      if ((fails.get(ip)?.count ?? 0) >= maxFails) locks.set(ip, now + lockMs);
      if (fails.size > 2000) {
        for (const [k, v] of fails) if (now - v.since > windowMs) fails.delete(k);
      }
    },
    clear(ip) {
      fails.delete(ip);
      locks.delete(ip);
    },
  };
}

/** 把请求头里的浏览器可见权威统一改写为回环权威。 */
function rewriteAuthority(headers, upstream) {
  const authority = `${upstream.host}:${upstream.port}`;
  const out = { ...headers };
  out.host = authority;
  if (out.origin) out.origin = `http://${authority}`;
  // dsh 的 Host/Origin 栅栏（isTrustedApiRequest）会把 `Sec-Fetch-Site: cross-site` 直接判 403。
  // 手机从聊天 App 等跨站上下文点开链接时，浏览器会在“登录后重试/重定向”请求上带这个标记，
  // 结果是网关认证通过后 dsh 回 "forbidden"。请求到达 dsh 时已是网关认证后的同源转发，
  // 这个浏览器侧标记不再适用，删除它以免误判。
  delete out['sec-fetch-site'];
  delete out['x-forwarded-for'];
  delete out['x-forwarded-host'];
  delete out['x-forwarded-proto'];
  return out;
}

/** 是否浏览器导航（需要回 HTML 登录页/提示页，而不是 401 JSON）。 */
function wantsHtml(req) {
  const accept = String(req.headers.accept ?? '');
  return accept.includes('text/html') || req.url === '/' || /\.html?$/i.test(String(req.url));
}

/**
 * 启动网关。
 * @param {object} opts
 * @param {number} opts.port 监听端口
 * @param {string} [opts.host='0.0.0.0'] 监听地址
 * @param {{host:string,port:number}} opts.upstream dsh web 地址
 * @param {() => {user:string,pass:string}} opts.getCredentials 动态凭据（设置页改密码即时生效）
 * @param {() => boolean} [opts.lanEnabled] 局域网开关（关闭时拒绝经局域网 Host 的请求）
 * @param {() => string} [opts.launchToken] 新版 dsh 的浏览器会话启动 token（可选）
 * @param {(line:string)=>void} [opts.log]
 * @returns {Promise<{port:number, close:()=>Promise<void>, status:()=>object}>}
 */
export function createGateway({
  port = 3088,
  host = '0.0.0.0',
  upstream = { host: '127.0.0.1', port: 3080 },
  getCredentials = () => ({ user: 'dsh', pass: '' }),
  lanEnabled = () => true,
  launchToken = () => '',
  log = null,
} = {}) {
  const limiter = createFailLimiter();
  const clientSockets = new Set();
  const stats = { http: 0, ws: 0, rejected: 0 };

  const credentialOk = (req) => {
    const header = String(req.headers.authorization ?? '');
    if (!header.startsWith('Basic ')) return false;
    const { user, pass } = getCredentials();
    return safeEqual(header, `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`);
  };

  const clientIp = (req) => {
    const cf = String(req.headers['cf-connecting-ip'] ?? '').trim();
    if (cf) return cf;
    return String(req.socket?.remoteAddress ?? 'unknown');
  };

  const reject401 = (res, ip, lockedSec) => {
    stats.rejected++;
    if (wantsHtml({ headers: res.req?.headers, url: res.req?.url })) {
      res.writeHead(lockedSec ? 429 : 401, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': String(lockedSec || 0),
        ...(lockedSec ? {} : { 'www-authenticate': 'Basic realm="dsh-remote-gate"' }),
      });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>dsh-remote-gate</title></head><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>🔐 需要登录 | Authentication required</h2>${lockedSec ? `<p>尝试次数过多，请 ${lockedSec} 秒后再试 | Too many attempts, retry in ${lockedSec}s</p>` : '<p>请在浏览器登录框输入用户名与密码 | Enter the username and password in the browser prompt</p>'}</body></html>`);
    } else {
      res.writeHead(lockedSec ? 429 : 401, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'retry-after': String(lockedSec || 0),
        ...(lockedSec ? {} : { 'www-authenticate': 'Basic realm="dsh-remote-gate"' }),
      });
      res.end(JSON.stringify({ error: lockedSec ? 'rate-limited' : 'unauthorized' }));
    }
  };

  // dsh web 新版会话启动 token：根路径 GET 且尚未持有会话凭据时补一次 ?token=
  //
  // 背景与兜底：dsh 0.1.2+ 的浏览器会话 cookie 是 `SameSite=Strict`。当浏览器是从
  // 跨站上下文（微信/应用内跳转）打开公网地址时，Strict cookie 在 303 后的请求里
  // 不会被发送 → 网关又会注入 token → dsh 再 303 → 无限重定向（ERR_TOO_MANY_REDIRECTS）。
  // 因此网关做两件事：
  //   1) 把转发给浏览器的 Set-Cookie 里 SameSite=Strict 放宽为 Lax（顶级导航可携带）；
  //   2) 同时把一个「镜像 cookie」(HttpOnly+Lax) 种给浏览器，其中内嵌 dsh 会话 cookie
  //      的原始名值；后续请求若浏览器没带 dsh 的 cookie 但带了镜像，网关自动补出上游
  //      Cookie 头完成认证——即使浏览器完全不发 Strict cookie 也能正常使用。
  const MIRROR_COOKIE = 'drg-mirror';

  /** 在 Cookie 头中查找某个 cookie 的原始值。 */
  const cookieValue = (headerValue, name) => {
    for (const part of String(headerValue ?? '').split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
    return null;
  };

  const hasAuthCookie = (req) => String(req.headers.cookie ?? '').includes('dsh-auth-');
  const mirrorRaw = (req) => cookieValue(req.headers.cookie, MIRROR_COOKIE);

  /** 依据浏览器携带的 cookie 决定是否需要为上游补出会话 Cookie 头。 */
  const synthesizedUpstreamCookie = (req) => {
    if (hasAuthCookie(req)) return null;              // 浏览器自带，原样透传
    const raw = mirrorRaw(req);
    if (raw === null) return null;
    try {
      const payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      if (typeof payload?.n !== 'string' || typeof payload?.v !== 'string') return null;
      if (!payload.n.startsWith('dsh-auth-')) return null;
      const cookie = String(req.headers.cookie ?? '');
      return cookie ? `${cookie}; ${payload.n}=${payload.v}` : `${payload.n}=${payload.v}`;
    } catch {
      return null;
    }
  };

  /** 把上游 Set-Cookie 放宽 SameSite，并为 dsh 会话 cookie 追加镜像 cookie。 */
  const relaxAndMirrorCookies = (headers) => {
    const raw = headers['set-cookie'];
    if (raw === undefined) return headers;
    const list = Array.isArray(raw) ? raw : [raw];
    const next = [];
    for (const item of list) {
      const relaxed = String(item).replace(/SameSite=Strict/gi, 'SameSite=Lax');
      next.push(relaxed);
      const first = relaxed.split(';')[0] ?? '';
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (!name.startsWith('dsh-auth-')) continue;
      try {
        const payload = Buffer.from(JSON.stringify({ n: name, v: value }), 'utf8').toString('base64url');
        const maxAge = /max-age=(\d+)/i.exec(relaxed);
        next.push(`${MIRROR_COOKIE}=${payload}; Path=/; HttpOnly; SameSite=Lax${maxAge ? `; Max-Age=${maxAge[1]}` : ''}`);
      } catch { /* 忽略镜像失败 */ }
    }
    return { ...headers, 'set-cookie': next };
  };

  const withLaunchToken = (reqUrl, req) => {
    if (req.method !== 'GET') return reqUrl;
    const token = launchToken();
    if (!token) return reqUrl;
    if (hasAuthCookie(req) || mirrorRaw(req) !== null) return reqUrl; // 已有凭据（含镜像）无需再换
    let u;
    try { u = new URL(reqUrl ?? '/', 'http://gate.invalid'); } catch { return reqUrl; }
    if (u.pathname !== '/') return reqUrl;
    u.searchParams.set('token', token);
    return `${u.pathname}${u.search}`;
  };

  const server = createServer((req, res) => {
    const hostName = String(req.headers.host ?? '');
    const kind = classifyHost(hostName);
    // 局域网开关：拒绝经局域网地址进入的请求；loopback（本机/隧道回连）与公网不受影响
    if (kind === 'lan' && !lanEnabled()) {
      stats.rejected++;
      res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'lan-disabled' }));
      return;
    }
    // 认证：所有来源一律要求（fail closed）
    const ip = clientIp(req);
    const lockSec = limiter.locked(ip);
    if (lockSec) return reject401(res, ip, lockSec);
    if (!credentialOk(req)) {
      limiter.record(ip);
      return reject401(res, ip, 0);
    }
    limiter.clear(ip);

    const headers = rewriteAuthority(req.headers, upstream);
    // 浏览器没带 dsh 会话 cookie（如 Strict cookie 被跨站导航链拦下）时，用镜像 cookie 补出
    const synthesized = synthesizedUpstreamCookie(req);
    if (synthesized !== null) headers.cookie = synthesized;
    const upstreamUrl = withLaunchToken(req.url, req);
    const proxyReq = httpRequest(
      { host: upstream.host, port: upstream.port, method: req.method, path: upstreamUrl, headers, agent: false },
      (proxyRes) => {
        stats.http++;
        log?.(`${req.method} ${req.url} -> ${proxyRes.statusCode}`);
        // 未压缩的 HTML 文档注入 polyfill（局域网 HTTP 非安全上下文兼容），并修正 Content-Length
        const contentType = String(proxyRes.headers['content-type'] ?? '');
        if (contentType.includes('text/html') && !isCompressed(proxyRes.headers)) {
          const chunks = [];
          proxyRes.on('data', (c) => chunks.push(c));
          proxyRes.on('end', () => {
            let html = Buffer.concat(chunks).toString('utf8');
            if (!html.includes(INJECT_MARK)) {
              html = html.replace(/<head[^>]*>/i, (m) => `${m}${POLYFILL_SCRIPT}`);
            }
            const out = Buffer.from(html, 'utf8');
            const outHeaders = relaxAndMirrorCookies({ ...proxyRes.headers });
            delete outHeaders['content-length'];
            delete outHeaders['transfer-encoding'];
            outHeaders['content-length'] = String(out.length);
            res.writeHead(proxyRes.statusCode ?? 200, outHeaders);
            res.end(out);
          });
          proxyRes.on('error', () => res.destroy());
          return;
        }
        res.writeHead(proxyRes.statusCode ?? 502, relaxAndMirrorCookies(proxyRes.headers));
        proxyRes.pipe(res);
        res.on('close', () => proxyRes.destroy());
        proxyRes.on('error', () => res.destroy());
        proxyRes.on('close', () => { if (!res.writableEnded) res.destroy(); });
      },
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`dsh-remote-gate: 无法连接 dsh web（${upstream.host}:${upstream.port}），请先启动 dsh web | ${err.message}`);
    });
    req.pipe(proxyReq);
  });

  // WebSocket 升级透传（dsh 的 /api 事件下行流）
  server.on('upgrade', (req, socket, head) => {
    const hostName = String(req.headers.host ?? '');
    const kind = classifyHost(hostName);
    if (kind === 'lan' && !lanEnabled()) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const ip = clientIp(req);
    const lockSec = limiter.locked(ip);
    if (lockSec || !credentialOk(req)) {
      if (!lockSec) limiter.record(ip);
      socket.write(`HTTP/1.1 ${lockSec ? 429 : 401} ${lockSec ? 'Too Many Requests' : 'Unauthorized'}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }

    const headers = rewriteAuthority(req.headers, upstream);
    const proxyReq = httpRequest({
      host: upstream.host, port: upstream.port, method: req.method, path: req.url, headers, agent: false,
    });
    proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
      stats.ws++;
      log?.(`WS ${req.url} established`);
      const raw = [`HTTP/1.1 101 Switching Protocols`];
      for (const [k, v] of Object.entries(proxyRes.headers)) raw.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      socket.write(raw.join('\r\n') + '\r\n\r\n');
      if (proxyHead?.length) socket.write(proxyHead);

      socket.pipe(proxySocket, { end: false });
      proxySocket.pipe(socket, { end: false });

      // 心跳保活：NAT/手机省电会静默掐断空闲 WS；定期协议层 Ping，
      // 连续两个周期无任何入站字节则主动断开，让浏览器触发自动重连。
      let silent = 0;
      const heartbeat = setInterval(() => {
        silent++;
        if (silent >= 2) { socket.destroy(); return; }
        if (!socket.destroyed) { try { socket.write(WS_PING_FRAME); } catch { /* 忽略 */ } }
      }, 30_000);
      heartbeat.unref?.();
      const onTraffic = () => { silent = 0; };
      socket.on('data', onTraffic);
      proxySocket.on('data', onTraffic);

      const teardown = () => {
        clearInterval(heartbeat);
        socket.off('data', onTraffic);
        proxySocket.off('data', onTraffic);
        try { proxySocket.destroy(); } catch { /* 忽略 */ }
        try { socket.destroy(); } catch { /* 忽略 */ }
      };
      proxySocket.on('error', () => { try { socket.destroy(); } catch { /* 忽略 */ } });
      socket.on('error', () => { try { proxySocket.destroy(); } catch { /* 忽略 */ } });
      proxySocket.on('close', teardown);
      socket.on('close', teardown);
      proxySocket.on('end', teardown);
      socket.on('end', teardown);
    });
    proxyReq.on('response', (proxyRes) => {
      if (proxyRes.statusCode === 101) return;
      try {
        const raw = [`HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage ?? ''}`.trim()];
        for (const [k, v] of Object.entries(proxyRes.headers)) raw.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
        socket.end(raw.join('\r\n') + '\r\n\r\n');
        proxyRes.resume();
      } catch { socket.destroy(); }
    });
    proxyReq.on('error', () => socket.destroy());
    if (head?.length) proxyReq.write(head);
    proxyReq.end();
    socket.on('error', () => socket.destroy());
  });

  server.on('connection', (sock) => {
    clientSockets.add(sock);
    sock.on('close', () => clientSockets.delete(sock));
    sock.on('error', () => {});
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({
        port: actual,
        stats,
        close: () => new Promise((done) => {
          for (const s of clientSockets) { try { s.destroy(); } catch { /* 忽略 */ } }
          server.close(() => done());
        }),
      });
    });
  });
}
