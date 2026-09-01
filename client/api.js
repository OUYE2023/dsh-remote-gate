// dsh-remote-gate 客户端 API 常量与工具。

import qrcode from 'qrcode-generator';

export const RPC_CHANNEL = '/dsh-remote-gate';

export const ENDPOINTS = Object.freeze({
  status: 'gate.status',
  credentialSet: 'credential.set',
  lanSetEnabled: 'lan.setEnabled',
  tunnelStart: 'tunnel.start',
  tunnelStop: 'tunnel.stop',
  tunnelSetConfig: 'tunnel.setConfig',
});

/** 把文本渲染成二维码 GIF data URL（供 <img> 直接显示）。 */
export function qrDataUrl(text, cellSize = 8, margin = 3) {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(String(text ?? ''));
    qr.make();
    return qr.createDataURL(cellSize, margin);
  } catch {
    return '';
  }
}
