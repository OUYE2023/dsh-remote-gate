// dsh-remote-gate 状态持久化：凭据与设置存放在 $DSH_HOME/dsh-remote-gate/。
// 与 dsh 自身的数据目录（会话/模型/插件配置）完全隔离，互不影响。

import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

/** 数据目录：优先 $DSH_HOME，否则 ~/.dsh（与 dsh 默认一致）。 */
export function stateHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh');
}

/** 本插件的数据目录，不存在则创建。 */
export function stateDir() {
  const dir = join(stateHome(), 'dsh-remote-gate');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(file) {
  try {
    // 容忍 UTF-8 BOM（记事本等编辑器保存时常带）：否则解析失败会被当成"无凭据"而静默重置密码
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  // 先写临时文件再改名，避免写一半崩溃留下损坏的 JSON。
  renameSync(tmp, file);
}

/** 生成随机密码：默认 20 位，含大小写字母与数字（去掉了易混淆字符 0/O/1/l/I）。 */
export function generatePass(length = 20) {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

/** 读取凭据；不存在时返回 null（由调用方决定是否生成）。 */
export function loadCredentials() {
  return readJson(join(stateDir(), 'credentials.json'));
}

/** 保存凭据（user + pass）。 */
export function saveCredentials(creds) {
  writeJson(join(stateDir(), 'credentials.json'), creds);
  return creds;
}

/** 读取设置；不存在时返回空对象（调用方补默认值）。 */
export function loadSettings() {
  return readJson(join(stateDir(), 'settings.json')) ?? {};
}

/** 保存设置（浅合并进现有文件，保留未提及的键）。 */
export function saveSettings(patch) {
  const cur = loadSettings();
  const next = { ...cur, ...patch };
  writeJson(join(stateDir(), 'settings.json'), next);
  return next;
}

/** 凭据解析：config.pass 优先；否则读状态文件；否则生成并持久化。 */
export function resolveCredentials(config = {}) {
  const stored = loadCredentials();
  const user = typeof config.user === 'string' && config.user.trim()
    ? config.user.trim()
    : (stored?.user ?? 'dsh');
  let pass = typeof config.pass === 'string' && config.pass
    ? config.pass
    : (stored?.pass ?? null);
  if (!pass) {
    pass = generatePass(20);
    saveCredentials({ user, pass });
  } else if (user !== (stored?.user ?? null) || pass !== (stored?.pass ?? null)) {
    // config 与状态不一致时以 config 为准，并回写状态（保持单一事实来源）。
    saveCredentials({ user, pass });
  }
  return { user, pass };
}

/** 运行中更新凭据（设置页触发）：立即回写状态，代理逐请求读取。 */
export function updateCredentials(user, pass) {
  const u = String(user ?? '').trim();
  const p = String(pass ?? '');
  if (!u || u.length > 64) throw new Error('用户名不能为空且不超过 64 字符 | username is required (max 64 chars)');
  if (p.length < 8) throw new Error('密码至少 8 位 | password must be at least 8 characters');
  return saveCredentials({ user: u, pass: p });
}
