// dsh-remote-gate cloudflared 隧道管理。
//
// 两种模式：
//   - quick：免账号快速隧道，URL 形如 https://xxx.trycloudflare.com，每次重启变化；
//   - named：Cloudflare 命名隧道（固定域名），需要用户在 Zero Trust 里创建并填 token。
//
// 二进制解析顺序：设置里的自定义路径 → 环境变量 DSH_REMOTE_GATE_CLOUDFLARED →
// 数据目录里的已下载副本 → 自动下载（GitHub 官方 + 国内可达镜像兜底，SHA-256 校验）。

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, chmodSync, existsSync, statSync, readFileSync, renameSync } from 'node:fs';
import { get } from 'node:https';
import { join } from 'node:path';
import { stateDir } from './state.mjs';

const BIN_DIR = () => {
  const dir = join(stateDir(), 'bin');
  mkdirSync(dir, { recursive: true });
  return dir;
};

const exeName = () => (process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');

const GITHUB_API = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
// 国内可达的 GitHub 加速镜像（依次尝试；哈希校验保证来源安全）
const PROXIES = ['https://gh-proxy.com/', 'https://mirror.ghproxy.com/', 'https://ghfast.top/'];

/** 从 GitHub API 解析最新 release 的资产信息。 */
async function latestRelease() {
  const res = await fetch(GITHUB_API, { headers: { 'user-agent': 'dsh-remote-gate' } });
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const rel = await res.json();
  const assetName = process.platform === 'win32' ? 'cloudflared-windows-amd64.exe' : 'cloudflared-linux-amd64';
  const asset = (rel.assets ?? []).find((a) => a.name === assetName);
  if (!asset) throw new Error('cloudflared 发布资产不存在 | asset not found');
  return { tag: rel.tag_name, url: asset.browser_download_url, digest: asset.digest ?? '' };
}

/** 下载到临时文件并校验 SHA-256；失败自动换下一个镜像源。 */
async function downloadWithFallback(urls, expectSha256, dest, onProgress) {
  for (const url of urls) {
    try {
      onProgress?.(url);
      const tmp = `${dest}.part`;
      await new Promise((resolve, reject) => {
        const req = get(url, { headers: { 'user-agent': 'Mozilla/5.0' }, timeout: 30_000 }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            reject(Object.assign(new Error(`redirect ${res.statusCode}`), { location: res.headers.location }));
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          const out = createWriteStream(tmp);
          res.pipe(out);
          out.on('finish', () => out.close(() => resolve()));
          out.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
      });
      const hash = createHash('sha256').update(readFileSync(tmp)).digest('hex');
      if (expectSha256 && hash.toLowerCase() !== expectSha256.toLowerCase()) {
        throw new Error(`SHA-256 校验失败 | hash mismatch`);
      }
      renameSync(tmp, dest);
      return dest;
    } catch (err) {
      if (err?.location) {
        // 简单处理一层重定向（镜像代理常见）
        const next = err.location.startsWith('http') ? err.location : new URL(err.location, url).href;
        urls.unshift(next);
        continue;
      }
      onProgress?.(`failed: ${err?.message ?? err}`);
    }
  }
  throw new Error('所有下载源均失败 | all download sources failed');
}

/** 在系统 PATH 中查找已安装的 cloudflared（where / which）。 */
function findOnPath() {
  try {
    const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['cloudflared'], { encoding: 'utf8', timeout: 5000 });
    if (res.status === 0) {
      const hit = String(res.stdout).split(/\r?\n/).map((s) => s.trim())
        .find((s) => s && /cloudflared/i.test(s));
      if (hit && existsSync(hit)) return hit;
    }
  } catch { /* 忽略 */ }
  return null;
}

/** 解析并确保 cloudflared 二进制可用；返回绝对路径。
 *  优先级：自定义路径 → 环境变量 → 系统 PATH → 插件缓存目录 → 自动下载（一次，永久缓存）。 */
export async function resolveCloudflared(customPath = '', onProgress = () => {}) {
  if (customPath && existsSync(customPath)) return customPath;
  if (process.env.DSH_REMOTE_GATE_CLOUDFLARED && existsSync(process.env.DSH_REMOTE_GATE_CLOUDFLARED)) {
    return process.env.DSH_REMOTE_GATE_CLOUDFLARED;
  }
  const onPath = findOnPath();
  if (onPath) return onPath;
  const local = join(BIN_DIR(), exeName());
  if (existsSync(local) && statSync(local).size > 5_000_000) return local;
  const { url, digest } = await latestRelease();
  const sha = digest.startsWith('sha256:') ? digest.slice(7) : '';
  const urls = [url, ...PROXIES.map((p) => `${p}${url}`)];
  await downloadWithFallback(urls, sha, local, onProgress);
  if (process.platform !== 'win32') chmodSync(local, 0o755);
  return local;
}

/**
 * 启动隧道。
 * @param {object} opts { mode:'quick'|'named', url: 代理地址, token, hostname, cloudflaredPath, onUrl, onExit, log }
 * @returns {{stop:()=>void, promise:Promise<{url:string}>}}
 */
export function startTunnel({ mode = 'quick', url = 'http://127.0.0.1:3088', token = '', cloudflaredPath, onUrl = () => {}, onExit = () => {}, log = null } = {}) {
  const args = mode === 'named'
    ? ['tunnel', 'run', '--token', token, '--no-autoupdate']
    : ['tunnel', '--url', url, '--no-autoupdate'];
  log?.(`cloudflared ${args.join(' ')}`);
  const child = spawn(cloudflaredPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let found = null;
  const buffer = [];
  const scan = (chunk) => {
    const text = String(chunk);
    buffer.push(text);
    if (found) return;
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m) {
      found = m[0];
      onUrl(found);
    }
  };
  child.stdout.on('data', scan);
  child.stderr.on('data', scan);
  child.on('error', (err) => onExit?.(`cloudflared 启动失败 | ${err.message}`));
  child.on('exit', (code) => {
    onExit?.(`cloudflared 已退出 (code ${code})`);
  });
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待隧道 URL 超时 | tunnel URL timeout')), 90_000);
    const check = () => {
      if (found) { clearTimeout(timer); resolve({ url: found }); }
    };
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!found) reject(new Error(`cloudflared 退出 (code ${code})：${buffer.join('').slice(-600)}`));
    });
  });
  return {
    stop: () => { try { child.kill(); } catch { /* 忽略 */ } },
    promise,
  };
}
