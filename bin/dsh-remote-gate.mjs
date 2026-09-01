#!/usr/bin/env node
// dsh-remote-gate 命令行工具：
//   status   查看代理/凭据/设置状态
//   rotate   重新生成随机密码（重启 dsh web 后生效；运行中改密码请用设置页）

import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { stateDir, loadCredentials, loadSettings, generatePass, saveCredentials } from '../lib/state.mjs';
import { lanUrls } from '../lib/lan.mjs';

const cmd = process.argv[2] ?? 'status';

function portListening(port) {
  return new Promise((resolvePort) => {
    const sock = createConnection({ host: '127.0.0.1', port }, () => {
      sock.destroy();
      resolvePort(true);
    });
    sock.on('error', () => resolvePort(false));
    sock.setTimeout(1500, () => { sock.destroy(); resolvePort(false); });
  });
}

async function printStatus() {
  const settings = loadSettings();
  const creds = loadCredentials();
  const port = Number(settings.port ?? 3088);
  const listening = await portListening(port);
  console.log('dsh-remote-gate 状态');
  console.log('──────────────────');
  console.log(`数据目录: ${stateDir()}`);
  console.log(`代理端口: ${port} ${listening ? '(监听中)' : '(未监听——dsh web 未运行或插件未启用)'}`);
  if (creds) console.log(`用户名:   ${creds.user}`);
  if (creds) console.log(`密码:     ${creds.pass}`);
  console.log(`局域网:   ${settings.lanEnabled === false ? '关闭' : '开启'}`);
  console.log(`公网隧道: ${settings.tunnelEnabled ? '开启(上次状态)' : '关闭'}（模式: ${settings.tunnelMode ?? 'quick'}）`);
  if (listening) {
    console.log('局域网地址:');
    for (const u of lanUrls(port)) console.log(`  ${u}`);
  }
}

if (cmd === 'rotate') {
  const user = loadCredentials()?.user ?? 'dsh';
  const fresh = generatePass(20);
  saveCredentials({ user, pass: fresh });
  console.log(`新密码: ${fresh}`);
  console.log('提示: 重启 dsh web 后生效；运行中修改密码请到 设置 → 手机访问。');
} else if (cmd === 'status' || cmd === undefined) {
  await printStatus();
} else {
  console.log('用法: dsh-remote-gate [status|rotate]');
  process.exit(1);
}
