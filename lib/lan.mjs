// dsh-remote-gate 局域网地址枚举：找出本机可被手机访问的 IPv4 地址。

import { networkInterfaces } from 'node:os';

/** 列出所有非内部 IPv4 地址（去重、按接口顺序）。 */
export function lanAddresses() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (!out.includes(iface.address)) out.push(iface.address);
    }
  }
  return out;
}

/** 生成局域网访问 URL 列表（含端口）。 */
export function lanUrls(port, override = '') {
  const ips = override ? [override] : lanAddresses();
  return ips.map((ip) => `http://${ip}:${port}`);
}
