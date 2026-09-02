// dsh-remote-gate 网页客户端：设置页「手机访问」面板。
// 注册在 settings.section 插槽；通过 loopback RPC 与 host 端通信。
// 全部使用 React.createElement（无 JSX），跟随 DSH 设计系统 CSS 变量。

import { createElement as h, useEffect, useState } from 'react';
import { RPC_CHANNEL, ENDPOINTS, qrDataUrl } from './api.js';
import { NS, zh, en } from './locales.js';

const name = 'dsh-remote-gate';
const inject = ['slots', 'connection', 'locale'];

function fmt(t, key, vars = {}) {
  let s = t(key);
  for (const [k, v] of Object.entries(vars)) s = String(s).split(`{${k}}`).join(String(v));
  return s;
}

const styles = {
  card: { background: 'var(--dsw-alias-bg-layer-1,#fff)', border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', borderRadius: 12, padding: '16px 20px', maxWidth: 520 },
  block: { borderTop: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', marginTop: 16, paddingTop: 16 },
  muted: { color: 'var(--dsw-alias-label-tertiary,#8b93a1)', fontSize: 12, lineHeight: 1.5 },
  warn: { color: 'var(--dsw-alias-state-warn-primary,#b45309)', fontSize: 12, lineHeight: 1.5 },
  err: { color: 'var(--dsw-alias-state-error-primary,#dc2626)', fontSize: 12, lineHeight: 1.5 },
  code: { fontFamily: 'ui-monospace,Menlo,monospace', fontSize: 12, wordBreak: 'break-all', color: 'var(--dsw-alias-label-primary,inherit)' },
  primary: { font: 'inherit', cursor: 'pointer', border: 'none', background: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary,#4f6ef7))', color: 'var(--dsw-alias-label-primary-foreground,#fff)', height: 32, padding: '0 14px', borderRadius: 999, fontSize: 13, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
  btn: { font: 'inherit', cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2,#d1d5db)', background: 'var(--dsw-alias-bg-layer-1,#fff)', color: 'var(--dsw-alias-label-primary,inherit)', height: 32, padding: '0 12px', borderRadius: 999, fontSize: 13, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
  input: { font: 'inherit', padding: '5px 10px', fontSize: 13, border: '1px solid var(--dsw-alias-border-l2,#d1d5db)', borderRadius: 8, outline: 'none', background: 'var(--dsw-alias-bg-layer-1,#fff)', color: 'var(--dsw-alias-label-primary,inherit)' },
  qr: { width: 200, height: 200, borderRadius: 10, border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', margin: '8px 0' },
  row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 13, marginTop: 10 },
  modal: { position: 'fixed', inset: 0, zIndex: 10000, background: 'rgba(0,0,0,.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 },
  modalCard: { background: 'var(--dsw-alias-bg-layer-1,#fff)', borderRadius: 12, maxWidth: 440, width: '100%', padding: '20px 22px', boxShadow: '0 8px 32px rgba(0,0,0,.18)' },
};

function Switch({ on, onToggle }) {
  return h('button', {
    onClick: onToggle,
    style: { ...styles.btn, width: 46, background: on ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : undefined },
  }, on ? '开' : '关');
}

function GateSettingsPanel({ rpcCall, t }) {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [showPass, setShowPass] = useState(false);
  const [credForm, setCredForm] = useState(null);
  const [disclaimer, setDisclaimer] = useState({ open: false, checked: false });
  const [namedForm, setNamedForm] = useState(null);

  const call = async (endpoint, payload) => {
    // payload 必须显式给对象：undefined 会被 JSON.stringify 丢弃，
    // 导致信封缺 payload 键而被宿主以 "invalid client-request message" 拒绝。
    const res = await rpcCall(endpoint, payload ?? {});
    if (!res?.ok) throw new Error(res?.error?.message ?? 'RPC failed');
    return res.value;
  };
  const load = async () => {
    try { setStatus(await call(ENDPOINTS.status)); setError(null); } catch (e) { setError(e?.message ?? String(e)); }
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!busy) return undefined;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [busy]);

  const lanUrl = status?.proxy?.lanUrls?.[0] ?? '';
  const tunnelRunning = Boolean(status?.tunnel?.running && status?.tunnel?.url);

  const saveCreds = async () => {
    try {
      await call(ENDPOINTS.credentialSet, { user: credForm?.user, pass: credForm?.pass });
      setCredForm(null);
      setNotice(t('credSaved'));
      setError(null);
      await load();
    } catch (e) { setError(e?.message ?? String(e)); }
  };
  const toggleLan = async () => {
    try {
      await call(ENDPOINTS.lanSetEnabled, { on: status?.lanEnabled === false });
      await load();
    } catch (e) { setError(e?.message ?? String(e)); }
  };
  const confirmTunnel = async () => {
    setDisclaimer({ open: false, checked: false });
    setBusy(true);
    try {
      await call(ENDPOINTS.tunnelStart, { disclaimer: true });
      await load();
    } catch (e) { setError(e?.message ?? String(e)); }
    setBusy(false);
  };
  const stopTunnel = async () => {
    try {
      await call(ENDPOINTS.tunnelStop);
      await load();
    } catch (e) { setError(e?.message ?? String(e)); }
  };
  const saveNamed = async () => {
    try {
      await call(ENDPOINTS.tunnelSetConfig, { mode: 'named', hostname: namedForm?.hostname, token: namedForm?.token });
      setNamedForm(null);
      setNotice(t('namedSaved'));
      await load();
    } catch (e) { setError(e?.message ?? String(e)); }
  };
  const switchQuick = async () => {
    try {
      await call(ENDPOINTS.tunnelSetConfig, { mode: 'quick' });
      await load();
    } catch (e) { setError(e?.message ?? String(e)); }
  };

  const namedMode = (status?.tunnelConfig?.mode ?? 'quick') === 'named';

  return h('div', { style: styles.card },
    h('div', null,
      h('strong', null, '📱 ' + t('section')),
      h('div', { style: styles.muted }, t('subtitle'))),

    // ---------- 局域网 ----------
    h('div', { style: styles.block },
      h('div', { style: styles.row },
        h('span', { style: { fontWeight: 600 } }, t('lanTitle')),
        h(Switch, { on: status?.lanEnabled !== false, onToggle: toggleLan })),
      status?.lanEnabled === false
        ? h('div', { style: { ...styles.warn, marginTop: 8 } }, t('lanAccess') + ' ' + '已关闭 | off')
        : status?.proxy?.running
          ? h('div', null,
            lanUrl && h('img', { src: qrDataUrl(lanUrl), style: styles.qr, alt: 'QR' }),
            lanUrl && h('div', { style: styles.code }, lanUrl),
            h('div', { style: { ...styles.muted, marginTop: 10, fontWeight: 600 } }, t('credTitle')),
            h('div', { style: styles.row },
              h('span', null, t('credUser') + '：' + (status?.credentials?.user ?? '')),
              h('span', null, t('credPass') + '：' + (showPass ? (status?.credentials?.pass ?? '') : '••••••••')),
              h('button', { style: styles.btn, onClick: () => setShowPass((v) => !v) }, showPass ? t('credHide') : t('credShow'))),
            credForm
              ? h('div', { style: { marginTop: 8 } },
                h('input', { style: { ...styles.input, width: 140 }, value: credForm.user, placeholder: t('credUser'), onChange: (e) => setCredForm({ ...credForm, user: e.target.value }) }),
                ' ',
                h('input', { style: { ...styles.input, width: 180 }, type: showPass ? 'text' : 'password', value: credForm.pass, placeholder: t('credPlaceholder'), onChange: (e) => setCredForm({ ...credForm, pass: e.target.value }) }),
                ' ',
                h('button', { style: styles.btn, onClick: () => setCredForm({ ...credForm, pass: Array.from({ length: 20 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'[Math.floor(Math.random() * 56)]).join('') }) }, t('credGenerate')),
                ' ',
                h('button', { style: styles.primary, onClick: saveCreds }, t('credSave')))
              : h('div', { style: { marginTop: 8 } },
                h('button', { style: styles.primary, onClick: () => setCredForm({ user: status?.credentials?.user ?? 'dsh', pass: '' }) }, '✏️ ' + t('credEdit'))))
          : h('div', { style: styles.muted }, '代理未就绪 | gateway not ready')),

    // ---------- 公网 ----------
    h('div', { style: styles.block },
      h('div', { style: styles.row },
        h('span', { style: { fontWeight: 600 } }, t('wanTitle')),
        tunnelRunning
          ? h('button', { style: { ...styles.btn, color: 'var(--dsw-alias-state-error-primary,#dc2626)' }, onClick: stopTunnel }, t('wanStop'))
          : h('button', { style: styles.primary, onClick: () => setDisclaimer({ open: true, checked: false }), disabled: busy }, busy ? t('wanOpening') : t('wanEnable'))),
      busy && h('div', { style: { ...styles.muted, marginTop: 8 } }, t('wanDownloading')),
      tunnelRunning && status?.tunnel?.url && h('div', null,
        h('img', { src: qrDataUrl(status.tunnel.url), style: styles.qr, alt: 'QR' }),
        h('div', { style: styles.code }, status.tunnel.url),
        namedMode ? null : h('div', { style: { ...styles.warn, marginTop: 6 } }, t('wanEphemeral')),
        h('div', { style: { ...styles.muted, marginTop: 6 } }, t('wanCredHint'))),
      h('div', { style: styles.row },
        h('span', null, t('modeLabel')),
        h('span', { style: { display: 'inline-flex', gap: 6 } },
          h('button', { style: { ...styles.btn, background: !namedMode ? 'var(--dsw-alias-bg-layer-2,#f3f4f6)' : undefined }, onClick: switchQuick }, t('modeQuick')),
          h('button', { style: { ...styles.btn, background: namedMode ? 'var(--dsw-alias-bg-layer-2,#f3f4f6)' : undefined }, onClick: () => setNamedForm({ hostname: status?.tunnelConfig?.hostname ?? '', token: '' }) }, t('modeNamed')))),
      namedForm
        ? h('div', { style: { marginTop: 8 } },
          h('input', { style: { ...styles.input, width: 200 }, value: namedForm.hostname, placeholder: t('namedHost'), onChange: (e) => setNamedForm({ ...namedForm, hostname: e.target.value }) }),
          ' ',
          h('input', { style: { ...styles.input, width: 240 }, type: 'password', value: namedForm.token, placeholder: t('namedToken'), onChange: (e) => setNamedForm({ ...namedForm, token: e.target.value }) }),
          ' ',
          h('button', { style: styles.primary, onClick: saveNamed }, t('namedSave')),
          ' ',
          h('button', { style: styles.btn, onClick: () => setNamedForm(null) }, t('namedCancel')),
          h('div', { style: { ...styles.muted, marginTop: 6 } }, t('namedHint')))
        : namedMode && h('div', { style: { ...styles.muted, marginTop: 6 } },
          status?.tunnelConfig?.tokenSet ? t('namedHost') + '：' + (status?.tunnelConfig?.hostname ?? '') : t('namedNeedCfg'))),

    error && h('div', { style: { ...styles.err, marginTop: 10 } }, t('error') + error),
    notice && h('div', { style: { ...styles.warn, marginTop: 10 } }, notice),

    // ---------- 免责弹窗 ----------
    disclaimer.open && h('div', { style: styles.modal },
      h('div', { style: styles.modalCard },
        h('div', { style: { fontWeight: 600, fontSize: 15, color: 'var(--dsw-alias-state-warn-primary,#b45309)', marginBottom: 10 } }, t('disclaimerTitle')),
        h('div', { style: { fontSize: 13, lineHeight: 1.7, color: 'var(--dsw-alias-label-primary,inherit)' } }, t('disclaimerBody')),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 14, fontSize: 13, cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: disclaimer.checked, onChange: (e) => setDisclaimer({ ...disclaimer, checked: e.target.checked }) }),
          t('disclaimerAgree')),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 16 } },
          h('button', { style: { ...styles.btn, flex: 1 }, onClick: () => setDisclaimer({ open: false, checked: false }) }, t('namedCancel')),
          h('button', { style: { ...styles.primary, flex: 1, opacity: disclaimer.checked ? 1 : 0.5 }, disabled: !disclaimer.checked, onClick: confirmTunnel }, t('wanEnable'))))));
}

function apply(ctx) {
  const rpcCall = (endpoint, payload, signal) => ctx.connection.rpc.call(RPC_CHANNEL, endpoint, payload ?? {}, signal);
  const translate = ctx.locale.bind(NS);
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-remote-gate: locale');
  ctx.slots.inject('settings.section', () => ctx.slots.register(
    {
      name: 'settings.section',
      id: 'dsh-remote-gate',
      order: 10,
      label: () => translate('section'),
      inject: () => ({ rpcCall, t: translate }),
    },
    GateSettingsPanel,
  ));
}

export { apply, inject, name };
