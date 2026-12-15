(() => {
'use strict';

const $ = (id) => document.getElementById(id);

const STATE_LABEL = {
  connected: '已连接',
  connecting: '连接中...',
  reconnecting: '重连中...',
  qr: '待扫码',
  error: '连接异常',
  stopped: '未连接',
};

function showAlert(message, type = 'success') {
  const el = $('alert-banner');
  if (!message) {
    el.className = 'alert hidden';
    el.textContent = '';
    return;
  }
  el.className = `alert ${type}`;
  el.textContent = message;
}

async function requestJson(url, method = 'GET', body = undefined) {
  const init = {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
  const fetchFn =
    typeof window !== 'undefined' && typeof window.sidecar?.fetch === 'function'
      ? (target, opts) => window.sidecar.fetch(target, opts)
      : (target, opts) => fetch(target, opts);
  const res = await fetchFn(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatModelLabel(modelId, models = []) {
  const clean = String(modelId || '').trim();
  if (!clean) return '跟随默认';
  const found = Array.isArray(models) ? models.find((m) => m.id === clean) : null;
  return found?.label || clean;
}

function renderModelSelect(selectId, models = [], defaultModelId = '', selectedValue = '') {
  const select = $(selectId);
  if (!select) return;
  const prevValue = String(selectedValue || '').trim();
  const list = Array.isArray(models) ? models : [];
  const defaultEntry =
    list.find((m) => m.id === defaultModelId) || list.find((m) => m.isDefault);
  const defaultLabel = defaultEntry?.label || defaultModelId || '';

  const options = [
    {
      value: '',
      label: defaultLabel
        ? `跟随 Antigravity 默认 (${defaultLabel})`
        : '跟随 Antigravity 默认',
    },
    ...list.map((m) => ({
      value: m.id,
      label: `${m.label || m.id}${m.tag ? ` · ${m.tag}` : ''}`,
    })),
  ];

  if (prevValue && !options.some((opt) => opt.value === prevValue)) {
    options.push({
      value: prevValue,
      label: `${prevValue} (自定义/旧别名)`,
    });
  }

  select.innerHTML = options
    .map(
      (opt) =>
        `<option value="${escapeHtml(opt.value)}">${escapeHtml(opt.label)}</option>`
    )
    .join('');
  select.value = prevValue;
}

const QR_ACTIVE_STATES = new Set(['starting', 'waiting', 'scanned', 'domain_switched', 'connecting']);
let lastRenderedQrKey = '';
let lastHandledQrSuccessId = '';
let lastHandledQrErrorKey = '';
let lastRenderedQqQrKey = '';
let lastHandledQqQrSuccessId = '';
let lastHandledQqQrErrorKey = '';
let lastRenderedDtQrKey = '';
let lastHandledDtQrSuccessId = '';
let lastHandledDtQrErrorKey = '';
let lastRenderedWxQrKey = '';
let lastHandledWxQrSuccessId = '';
let lastHandledWxQrErrorKey = '';
let lastRenderedWcQrKey = '';
let lastHandledWcQrSuccessId = '';
let lastHandledWcQrErrorKey = '';
let lastRenderedWaQrKey = '';
let lastHandledWaQrSuccessId = '';
let lastHandledWaQrErrorKey = '';
let pollTimerId = null;
let currentPollIntervalMs = 5000;

function setActiveTab(tab) {
  const validTabs = [
    'feishu',
    'qq',
    'dingtalk',
    'wechat',
    'wecom',
    'slack',
    'telegram',
    'discord',
    'whatsapp',
  ];
  const target = validTabs.includes(tab) ? tab : 'feishu';
  document.querySelectorAll('.tab-btn[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === target);
  });
  for (const name of validTabs) {
    $(`panel-${name}`).classList.toggle('hidden', target !== name);
  }
}

function renderWhatsappQrState(qr, fullState) {
  const panel = $('wa-qr-panel');
  const svgBox = $('wa-qr-svg-box');
  const statusEl = $('wa-qr-status-text');
  const cancelBtn = $('btn-wa-qr-cancel');
  const startBtn = $('btn-wa-qr-start');

  if (!qr || qr.state === 'idle' || qr.state === 'cancelled') {
    panel.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    startBtn.disabled = false;
    lastRenderedWaQrKey = '';
    svgBox.innerHTML = '';
    return;
  }

  const isActive = QR_ACTIVE_STATES.has(qr.state);
  cancelBtn.classList.toggle('hidden', !isActive);
  startBtn.disabled = qr.state === 'starting';

  if (qr.qrSvg) {
    panel.classList.remove('hidden');
    const renderKey = `${qr.sessionId}:${qr.qrSvg}`;
    if (lastRenderedWaQrKey !== renderKey) {
      svgBox.innerHTML = qr.qrSvg;
      lastRenderedWaQrKey = renderKey;
    }
    const remainSec = qr.expiresAt
      ? Math.max(0, Math.ceil((qr.expiresAt - Date.now()) / 1000))
      : 0;
    statusEl.textContent =
      remainSec > 0
        ? `请使用手机 WhatsApp「已关联的设备」扫码（自动刷新剩余 ${remainSec}s）`
        : '请使用手机 WhatsApp「已关联的设备」扫码';
    return;
  }

  panel.classList.add('hidden');
  svgBox.innerHTML = '';
  lastRenderedWaQrKey = '';

  if (qr.state === 'success' && qr.sessionId && qr.sessionId !== lastHandledWaQrSuccessId) {
    lastHandledWaQrSuccessId = qr.sessionId;
    const phoneLabel = qr.result?.phoneNumber ? ` (${qr.result.phoneNumber})` : '';
    showAlert(`WhatsApp 已成功关联设备${phoneLabel}！`, 'success');
    if (fullState) {
      renderState(fullState, { hydrateForm: true });
    }
  } else if (qr.state === 'error') {
    const errKey = `${qr.sessionId}:${qr.state}:${qr.error || ''}`;
    if (errKey !== lastHandledWaQrErrorKey) {
      lastHandledWaQrErrorKey = errKey;
      showAlert(qr.error || 'WhatsApp 扫码绑定失败，请重试。', 'error');
    }
  }
}

function renderWecomQrState(qr, fullState) {
  const panel = $('wc-qr-panel');
  const svgBox = $('wc-qr-svg-box');
  const statusEl = $('wc-qr-status-text');
  const linkEl = $('wc-qr-open-link');
  const cancelBtn = $('btn-wc-qr-cancel');
  const startBtn = $('btn-wc-qr-start');

  if (!qr || qr.state === 'idle' || qr.state === 'cancelled') {
    panel.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    startBtn.disabled = false;
    lastRenderedWcQrKey = '';
    svgBox.innerHTML = '';
    return;
  }

  const isActive = QR_ACTIVE_STATES.has(qr.state);
  cancelBtn.classList.toggle('hidden', !isActive);
  startBtn.disabled = qr.state === 'starting' || qr.state === 'connecting';

  if (qr.qrSvg) {
    panel.classList.remove('hidden');
    const renderKey = `${qr.sessionId}:${qr.qrSvg.length}`;
    if (lastRenderedWcQrKey !== renderKey) {
      svgBox.innerHTML = qr.qrSvg;
      lastRenderedWcQrKey = renderKey;
    }
    if (qr.url) {
      linkEl.href = qr.url;
      linkEl.classList.remove('hidden');
    } else {
      linkEl.classList.add('hidden');
    }

    const remainSec = qr.expiresAt
      ? Math.max(0, Math.ceil((qr.expiresAt - Date.now()) / 1000))
      : 0;
    const prefix =
      qr.state === 'connecting'
        ? '授权成功，正在保存凭证并建立企业微信 WebSocket 长连接...'
        : '请使用手机企业微信扫码确认授权';
    statusEl.textContent =
      remainSec > 0 && qr.state !== 'connecting'
        ? `${prefix}（剩余 ${remainSec}s）`
        : prefix;
    return;
  }

  panel.classList.add('hidden');
  svgBox.innerHTML = '';
  lastRenderedWcQrKey = '';

  if (qr.state === 'success' && qr.sessionId && qr.sessionId !== lastHandledWcQrSuccessId) {
    lastHandledWcQrSuccessId = qr.sessionId;
    const botLabel = qr.result?.botName ? `「${qr.result.botName}」` : '';
    showAlert(`企业微信扫码授权成功！已自动保存凭证并连接机器人${botLabel}。`, 'success');
    if (fullState) {
      renderState(fullState, { hydrateForm: true });
    }
  } else if (qr.state === 'expired' || qr.state === 'error') {
    const errKey = `${qr.sessionId}:${qr.state}:${qr.error || ''}`;
    if (errKey !== lastHandledWcQrErrorKey) {
      lastHandledWcQrErrorKey = errKey;
      showAlert(qr.error || '企业微信扫码授权失败，请重试。', 'error');
    }
  }
}

function renderWechatQrState(qr, fullState) {
  const panel = $('wx-qr-panel');
  const svgBox = $('wx-qr-svg-box');
  const statusEl = $('wx-qr-status-text');
  const linkEl = $('wx-qr-open-link');
  const cancelBtn = $('btn-wx-qr-cancel');
  const startBtn = $('btn-wx-qr-start');

  if (!qr || qr.state === 'idle' || qr.state === 'cancelled') {
    panel.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    startBtn.disabled = false;
    lastRenderedWxQrKey = '';
    svgBox.innerHTML = '';
    return;
  }

  const isActive = QR_ACTIVE_STATES.has(qr.state);
  cancelBtn.classList.toggle('hidden', !isActive);
  startBtn.disabled = qr.state === 'starting' || qr.state === 'connecting';

  if (qr.qrSvg) {
    panel.classList.remove('hidden');
    const renderKey = `${qr.sessionId}:${qr.qrSvg.length}`;
    if (lastRenderedWxQrKey !== renderKey) {
      svgBox.innerHTML = qr.qrSvg;
      lastRenderedWxQrKey = renderKey;
    }
    if (qr.url) {
      linkEl.href = qr.url;
      linkEl.classList.remove('hidden');
    } else {
      linkEl.classList.add('hidden');
    }

    const remainSec = qr.expiresAt
      ? Math.max(0, Math.ceil((qr.expiresAt - Date.now()) / 1000))
      : 0;
    const prefix =
      qr.state === 'connecting'
        ? '授权成功，正在保存凭证并启动微信长轮询...'
        : qr.state === 'scanned'
          ? '已扫码，请在手机微信上点击确认授权'
          : '请使用手机微信扫码确认授权';
    statusEl.textContent =
      remainSec > 0 && qr.state !== 'connecting'
        ? `${prefix}（剩余 ${remainSec}s）`
        : prefix;
    return;
  }

  panel.classList.add('hidden');
  svgBox.innerHTML = '';
  lastRenderedWxQrKey = '';

  if (qr.state === 'success' && qr.sessionId && qr.sessionId !== lastHandledWxQrSuccessId) {
    lastHandledWxQrSuccessId = qr.sessionId;
    const botLabel = qr.result?.botName ? `「${qr.result.botName}」` : '';
    showAlert(`微信扫码授权成功！已自动保存凭证并连接机器人${botLabel}。`, 'success');
    if (fullState) {
      renderState(fullState, { hydrateForm: true });
    }
  } else if (qr.state === 'expired' || qr.state === 'error') {
    const errKey = `${qr.sessionId}:${qr.state}:${qr.error || ''}`;
    if (errKey !== lastHandledWxQrErrorKey) {
      lastHandledWxQrErrorKey = errKey;
      showAlert(qr.error || '微信扫码授权失败，请重试。', 'error');
    }
  }
}

function renderDingtalkQrState(qr, fullState) {
  const panel = $('dt-qr-panel');
  const svgBox = $('dt-qr-svg-box');
  const statusEl = $('dt-qr-status-text');
  const linkEl = $('dt-qr-open-link');
  const cancelBtn = $('btn-dt-qr-cancel');
  const startBtn = $('btn-dt-qr-start');

  if (!qr || qr.state === 'idle' || qr.state === 'cancelled') {
    panel.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    startBtn.disabled = false;
    lastRenderedDtQrKey = '';
    svgBox.innerHTML = '';
    return;
  }

  const isActive = QR_ACTIVE_STATES.has(qr.state);
  cancelBtn.classList.toggle('hidden', !isActive);
  startBtn.disabled = qr.state === 'starting' || qr.state === 'connecting';

  if (qr.qrSvg) {
    panel.classList.remove('hidden');
    const renderKey = `${qr.sessionId}:${qr.qrSvg.length}`;
    if (lastRenderedDtQrKey !== renderKey) {
      svgBox.innerHTML = qr.qrSvg;
      lastRenderedDtQrKey = renderKey;
    }
    if (qr.url) {
      linkEl.href = qr.url;
      linkEl.classList.remove('hidden');
    } else {
      linkEl.classList.add('hidden');
    }

    const remainSec = qr.expiresAt
      ? Math.max(0, Math.ceil((qr.expiresAt - Date.now()) / 1000))
      : 0;
    const prefix =
      qr.state === 'connecting'
        ? '授权成功，正在保存凭证并建立钉钉 Stream 长连接...'
        : '请使用手机钉钉扫码确认授权';
    statusEl.textContent =
      remainSec > 0 && qr.state !== 'connecting'
        ? `${prefix}（剩余 ${remainSec}s）`
        : prefix;
    return;
  }

  panel.classList.add('hidden');
  svgBox.innerHTML = '';
  lastRenderedDtQrKey = '';

  if (qr.state === 'success' && qr.sessionId && qr.sessionId !== lastHandledDtQrSuccessId) {
    lastHandledDtQrSuccessId = qr.sessionId;
    const botLabel = qr.result?.botName ? `「${qr.result.botName}」` : '';
    showAlert(`钉钉扫码授权成功！已自动保存凭证并连接机器人${botLabel}。`, 'success');
    if (fullState) {
      renderState(fullState, { hydrateForm: true });
    }
  } else if (qr.state === 'expired' || qr.state === 'error') {
    const errKey = `${qr.sessionId}:${qr.state}:${qr.error || ''}`;
    if (errKey !== lastHandledDtQrErrorKey) {
      lastHandledDtQrErrorKey = errKey;
      showAlert(qr.error || '钉钉扫码授权失败，请重试。', 'error');
    }
  }
}

function renderQqQrState(qr, fullState) {
  const panel = $('qq-qr-panel');
  const svgBox = $('qq-qr-svg-box');
  const statusEl = $('qq-qr-status-text');
  const linkEl = $('qq-qr-open-link');
  const cancelBtn = $('btn-qq-qr-cancel');
  const startBtn = $('btn-qq-qr-start');

  if (!qr || qr.state === 'idle' || qr.state === 'cancelled') {
    panel.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    startBtn.disabled = false;
    lastRenderedQqQrKey = '';
    svgBox.innerHTML = '';
    return;
  }

  const isActive = QR_ACTIVE_STATES.has(qr.state);
  cancelBtn.classList.toggle('hidden', !isActive);
  startBtn.disabled = qr.state === 'starting' || qr.state === 'connecting';

  if (qr.qrSvg) {
    panel.classList.remove('hidden');
    const renderKey = `${qr.sessionId}:${qr.qrSvg.length}:${qr.url || ''}`;
    if (lastRenderedQqQrKey !== renderKey) {
      svgBox.innerHTML = qr.qrSvg;
      lastRenderedQqQrKey = renderKey;
    }
    if (qr.url) {
      linkEl.href = qr.url;
      linkEl.classList.remove('hidden');
    } else {
      linkEl.classList.add('hidden');
    }

    const remainSec = qr.expiresAt
      ? Math.max(0, Math.ceil((qr.expiresAt - Date.now()) / 1000))
      : 0;
    const prefix =
      qr.state === 'connecting'
        ? '授权成功，正在保存凭证并建立 QQ 长连接...'
        : qr.error || '请使用手机 QQ 扫码确认授权';
    statusEl.textContent =
      remainSec > 0 && qr.state !== 'connecting'
        ? `${prefix}（剩余 ${remainSec}s）`
        : prefix;
    return;
  }

  panel.classList.add('hidden');
  svgBox.innerHTML = '';
  lastRenderedQqQrKey = '';

  if (qr.state === 'success' && qr.sessionId && qr.sessionId !== lastHandledQqQrSuccessId) {
    lastHandledQqQrSuccessId = qr.sessionId;
    const botLabel = qr.result?.botName ? `「${qr.result.botName}」` : '';
    showAlert(`QQ 扫码授权成功！已自动保存凭证并连接机器人${botLabel}。`, 'success');
    if (fullState) {
      renderState(fullState, { hydrateForm: true });
    }
  } else if (qr.state === 'expired' || qr.state === 'error') {
    const errKey = `${qr.sessionId}:${qr.state}:${qr.error || ''}`;
    if (errKey !== lastHandledQqQrErrorKey) {
      lastHandledQqQrErrorKey = errKey;
      showAlert(qr.error || 'QQ 扫码授权失败，请重试。', 'error');
    }
  }
}

function renderQrState(qr, fullState) {
  const panel = $('qr-panel');
  const svgBox = $('qr-svg-box');
  const statusEl = $('qr-status-text');
  const linkEl = $('qr-open-link');
  const cancelBtn = $('btn-qr-cancel');
  const startBtn = $('btn-qr-start');

  if (!qr || qr.state === 'idle' || qr.state === 'cancelled') {
    panel.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    startBtn.disabled = false;
    lastRenderedQrKey = '';
    svgBox.innerHTML = '';
    return;
  }

  const isActive = QR_ACTIVE_STATES.has(qr.state);
  cancelBtn.classList.toggle('hidden', !isActive);
  startBtn.disabled = qr.state === 'starting' || qr.state === 'connecting';

  if (qr.qrSvg) {
    panel.classList.remove('hidden');
    const renderKey = `${qr.sessionId}:${qr.qrSvg.length}`;
    if (lastRenderedQrKey !== renderKey) {
      svgBox.innerHTML = qr.qrSvg;
      lastRenderedQrKey = renderKey;
    }
    if (qr.url) {
      linkEl.href = qr.url;
      linkEl.classList.remove('hidden');
    } else {
      linkEl.classList.add('hidden');
    }

    const remainSec = qr.expiresAt
      ? Math.max(0, Math.ceil((qr.expiresAt - Date.now()) / 1000))
      : 0;
    const prefix =
      qr.state === 'domain_switched'
        ? '已自动切换至 Lark 国际版，请在手机端确认授权'
        : qr.state === 'connecting'
          ? '授权成功，正在保存凭证并建立飞书长连接...'
          : '请使用飞书 / Lark 手机端扫码确认授权';
    statusEl.textContent = remainSec > 0 && qr.state !== 'connecting'
      ? `${prefix}（剩余 ${remainSec}s）`
      : prefix;
    return;
  }

  panel.classList.add('hidden');
  svgBox.innerHTML = '';
  lastRenderedQrKey = '';

  if (qr.state === 'success' && qr.sessionId && qr.sessionId !== lastHandledQrSuccessId) {
    lastHandledQrSuccessId = qr.sessionId;
    const botLabel = qr.result?.botName ? `「${qr.result.botName}」` : '';
    showAlert(`扫码授权成功！已自动保存凭证并连接机器人${botLabel}。`, 'success');
    if (fullState) {
      renderState(fullState, { hydrateForm: true });
    }
  } else if (qr.state === 'expired' || qr.state === 'error') {
    const errKey = `${qr.sessionId}:${qr.state}:${qr.error || ''}`;
    if (errKey !== lastHandledQrErrorKey) {
      lastHandledQrErrorKey = errKey;
      showAlert(qr.error || '扫码授权失败，请重试。', 'error');
    }
  }
}

function scheduleNextPoll(feishuQr, qqQr, dingtalkQr, wechatQr, wecomQr, whatsappQr) {
  const active =
    (feishuQr && QR_ACTIVE_STATES.has(feishuQr.state)) ||
    (qqQr && QR_ACTIVE_STATES.has(qqQr.state)) ||
    (dingtalkQr && QR_ACTIVE_STATES.has(dingtalkQr.state)) ||
    (wechatQr && QR_ACTIVE_STATES.has(wechatQr.state)) ||
    (wecomQr && QR_ACTIVE_STATES.has(wecomQr.state)) ||
    (whatsappQr && QR_ACTIVE_STATES.has(whatsappQr.state));
  const targetMs = active ? 2000 : 5000;
  if (pollTimerId && currentPollIntervalMs === targetMs) return;
  if (pollTimerId) clearInterval(pollTimerId);
  currentPollIntervalMs = targetMs;
  pollTimerId = setInterval(() => {
    void refreshState({ hydrateForm: false }).catch(() => {});
  }, targetMs);
}

function renderState(state, { hydrateForm = false } = {}) {
  const status = state?.status || {};
  const badge = $('status-badge');
  const statusKey = status.state || 'stopped';
  badge.className = `badge badge-${statusKey}`;
  badge.textContent = `飞书: ${STATE_LABEL[statusKey] || statusKey}`;

  const qqStatus = state?.qqStatus || {};
  const qqBadge = $('qq-status-badge');
  const qqStatusKey = qqStatus.state || 'stopped';
  qqBadge.className = `badge badge-${qqStatusKey}`;
  qqBadge.textContent = `QQ: ${STATE_LABEL[qqStatusKey] || qqStatusKey}`;

  const dtStatus = state?.dingtalkStatus || {};
  const dtBadge = $('dt-status-badge');
  const dtStatusKey = dtStatus.state || 'stopped';
  dtBadge.className = `badge badge-${dtStatusKey}`;
  dtBadge.textContent = `钉钉: ${STATE_LABEL[dtStatusKey] || dtStatusKey}`;

  const wxStatus = state?.wechatStatus || {};
  const wxBadge = $('wx-status-badge');
  const wxStatusKey = wxStatus.state || 'stopped';
  wxBadge.className = `badge badge-${wxStatusKey}`;
  wxBadge.textContent = `微信: ${STATE_LABEL[wxStatusKey] || wxStatusKey}`;

  const wcStatus = state?.wecomStatus || {};
  const wcBadge = $('wc-status-badge');
  const wcStatusKey = wcStatus.state || 'stopped';
  wcBadge.className = `badge badge-${wcStatusKey}`;
  wcBadge.textContent = `企微: ${STATE_LABEL[wcStatusKey] || wcStatusKey}`;

  const slackStatus = state?.slackStatus || {};
  const slackBadge = $('slack-status-badge');
  const slackStatusKey = slackStatus.state || 'stopped';
  slackBadge.className = `badge badge-${slackStatusKey}`;
  slackBadge.textContent = `Slack: ${STATE_LABEL[slackStatusKey] || slackStatusKey}`;

  const tgStatus = state?.telegramStatus || {};
  const tgBadge = $('tg-status-badge');
  const tgStatusKey = tgStatus.state || 'stopped';
  tgBadge.className = `badge badge-${tgStatusKey}`;
  tgBadge.textContent = `TG: ${STATE_LABEL[tgStatusKey] || tgStatusKey}`;

  const dcStatus = state?.discordStatus || {};
  const dcBadge = $('dc-status-badge');
  const dcStatusKey = dcStatus.state || 'stopped';
  dcBadge.className = `badge badge-${dcStatusKey}`;
  dcBadge.textContent = `Discord: ${STATE_LABEL[dcStatusKey] || dcStatusKey}`;

  const waStatus = state?.whatsappStatus || {};
  const waBadge = $('wa-status-badge');
  const waStatusKey = waStatus.state || 'stopped';
  waBadge.className = `badge badge-${waStatusKey}`;
  waBadge.textContent = `WA: ${STATE_LABEL[waStatusKey] || waStatusKey}`;

  const botParts = [];
  if (status.botName) botParts.push(`机器人: ${status.botName}`);
  if (status.botOpenId) botParts.push(`OpenID: ${status.botOpenId}`);
  $('bot-meta').textContent = botParts.join(' · ');

  const qqBotParts = [];
  if (qqStatus.botName) qqBotParts.push(`机器人: ${qqStatus.botName}`);
  if (qqStatus.appId) qqBotParts.push(`AppID: ${qqStatus.appId}`);
  $('qq-bot-meta').textContent = qqBotParts.join(' · ');

  const dtBotParts = [];
  if (dtStatus.botName) dtBotParts.push(`机器人: ${dtStatus.botName}`);
  if (dtStatus.clientId) dtBotParts.push(`ClientID: ${dtStatus.clientId}`);
  $('dt-bot-meta').textContent = dtBotParts.join(' · ');

  const wxBotParts = [];
  if (wxStatus.botId) wxBotParts.push(`BotID: ${wxStatus.botId}`);
  if (wxStatus.userId) wxBotParts.push(`UserID: ${wxStatus.userId}`);
  $('wx-bot-meta').textContent = wxBotParts.join(' · ');

  const wcBotParts = [];
  if (wcStatus.botId) wcBotParts.push(`BotID: ${wcStatus.botId}`);
  $('wc-bot-meta').textContent = wcBotParts.join(' · ');

  const slackBotParts = [];
  if (slackStatus.botName) slackBotParts.push(`Bot: ${slackStatus.botName}`);
  if (slackStatus.teamName) slackBotParts.push(`Workspace: ${slackStatus.teamName}`);
  $('slack-bot-meta').textContent = slackBotParts.join(' · ');

  const tgBotParts = [];
  if (tgStatus.botName) tgBotParts.push(`Bot: ${tgStatus.botName}`);
  if (tgStatus.botUsername) tgBotParts.push(`@${tgStatus.botUsername}`);
  $('tg-bot-meta').textContent = tgBotParts.join(' · ');

  const dcBotParts = [];
  if (dcStatus.botName) dcBotParts.push(`Bot: ${dcStatus.botName}`);
  if (dcStatus.botUserId) dcBotParts.push(`ID: ${dcStatus.botUserId}`);
  $('dc-bot-meta').textContent = dcBotParts.join(' · ');

  const waBotParts = [];
  if (waStatus.phoneNumber) waBotParts.push(`手机号: ${waStatus.phoneNumber}`);
  if (waStatus.hasAuth) waBotParts.push('已保留本地凭证');
  $('wa-bot-meta').textContent = waBotParts.join(' · ');

  const errMsg =
    status.lastError ||
    qqStatus.lastError ||
    dtStatus.lastError ||
    wxStatus.lastError ||
    wcStatus.lastError ||
    slackStatus.lastError ||
    tgStatus.lastError ||
    dcStatus.lastError ||
    waStatus.lastError;
  if (errMsg) {
    showAlert(`连接状态异常: ${errMsg}`, 'error');
  }

  const models = Array.isArray(state?.models) ? state.models : [];
  const defaultModelId = String(state?.defaultModelId || '');

  if (hydrateForm) {
    const cfg = state?.config?.feishu || {};
    $('enabled').checked = Boolean(cfg.enabled);
    $('domain').value = cfg.domain === 'lark' ? 'lark' : 'feishu';
    $('appId').value = cfg.appId || '';
    $('appSecret').value = '';
    $('appSecret').placeholder = cfg.hasAppSecret
      ? `已保存 (${cfg.appSecretMasked})，留空保持不变`
      : '输入飞书 App Secret';
    renderModelSelect('defaultModel', models, defaultModelId, cfg.defaultModel || '');
    $('defaultProjectId').value = cfg.defaultProjectId || '';
    $('allowOpenIds').value = Array.isArray(cfg.allowOpenIds) ? cfg.allowOpenIds.join(', ') : '';
    $('groupRequireMention').checked = cfg.groupRequireMention !== false;
    $('threadMode').checked = Boolean(cfg.threadMode);

    const qqCfg = state?.config?.qq || {};
    $('qq-enabled').checked = Boolean(qqCfg.enabled);
    $('qq-appId').value = qqCfg.appId || '';
    $('qq-appSecret').value = '';
    $('qq-appSecret').placeholder = qqCfg.hasAppSecret
      ? `已保存 (${qqCfg.appSecretMasked})，留空保持不变`
      : '输入 QQ App Secret';
    renderModelSelect('qq-defaultModel', models, defaultModelId, qqCfg.defaultModel || '');
    $('qq-defaultProjectId').value = qqCfg.defaultProjectId || '';
    $('qq-allowOpenIds').value = Array.isArray(qqCfg.allowOpenIds)
      ? qqCfg.allowOpenIds.join(', ')
      : '';
    $('qq-markdownSupport').checked = Boolean(qqCfg.markdownSupport);

    const dtCfg = state?.config?.dingtalk || {};
    $('dt-enabled').checked = Boolean(dtCfg.enabled);
    $('dt-clientId').value = dtCfg.clientId || '';
    $('dt-clientSecret').value = '';
    $('dt-clientSecret').placeholder = dtCfg.hasClientSecret
      ? `已保存 (${dtCfg.clientSecretMasked})，留空保持不变`
      : '输入钉钉 Client Secret';
    renderModelSelect('dt-defaultModel', models, defaultModelId, dtCfg.defaultModel || '');
    $('dt-defaultProjectId').value = dtCfg.defaultProjectId || '';
    $('dt-allowUserIds').value = Array.isArray(dtCfg.allowUserIds)
      ? dtCfg.allowUserIds.join(', ')
      : '';

    const wxCfg = state?.config?.wechat || {};
    $('wx-enabled').checked = Boolean(wxCfg.enabled);
    $('wx-botId').value = wxCfg.botId || '';
    $('wx-botToken').value = '';
    $('wx-botToken').placeholder = wxCfg.hasBotToken
      ? `已保存 (${wxCfg.botTokenMasked})，留空保持不变`
      : '输入微信 Bot Token';
    renderModelSelect('wx-defaultModel', models, defaultModelId, wxCfg.defaultModel || '');
    $('wx-defaultProjectId').value = wxCfg.defaultProjectId || '';
    $('wx-allowUserIds').value = Array.isArray(wxCfg.allowUserIds)
      ? wxCfg.allowUserIds.join(', ')
      : '';

    const wcCfg = state?.config?.wecom || {};
    $('wc-enabled').checked = Boolean(wcCfg.enabled);
    $('wc-botId').value = wcCfg.botId || '';
    $('wc-secret').value = '';
    $('wc-secret').placeholder = wcCfg.hasSecret
      ? `已保存 (${wcCfg.secretMasked})，留空保持不变`
      : '输入企业微信 Bot Secret';
    renderModelSelect('wc-defaultModel', models, defaultModelId, wcCfg.defaultModel || '');
    $('wc-defaultProjectId').value = wcCfg.defaultProjectId || '';
    $('wc-allowUserIds').value = Array.isArray(wcCfg.allowUserIds)
      ? wcCfg.allowUserIds.join(', ')
      : '';

    const slackCfg = state?.config?.slack || {};
    $('slack-enabled').checked = Boolean(slackCfg.enabled);
    $('slack-botToken').value = '';
    $('slack-botToken').placeholder = slackCfg.hasBotToken
      ? `已保存 (${slackCfg.botTokenMasked})，留空保持不变`
      : 'xoxb-xxxxxxxxxx';
    $('slack-appToken').value = '';
    $('slack-appToken').placeholder = slackCfg.hasAppToken
      ? `已保存 (${slackCfg.appTokenMasked})，留空保持不变`
      : 'xapp-xxxxxxxxxx';
    renderModelSelect('slack-defaultModel', models, defaultModelId, slackCfg.defaultModel || '');
    $('slack-defaultProjectId').value = slackCfg.defaultProjectId || '';
    $('slack-allowUserIds').value = Array.isArray(slackCfg.allowUserIds)
      ? slackCfg.allowUserIds.join(', ')
      : '';
    $('slack-groupRequireMention').checked = slackCfg.groupRequireMention !== false;
    $('slack-threadMode').checked = slackCfg.threadMode !== false;

    const tgCfg = state?.config?.telegram || {};
    $('tg-enabled').checked = Boolean(tgCfg.enabled);
    $('tg-botToken').value = '';
    $('tg-botToken').placeholder = tgCfg.hasBotToken
      ? `已保存 (${tgCfg.botTokenMasked})，留空保持不变`
      : '123456789:AAxxxxxxxxxx';
    $('tg-apiBaseUrl').value = tgCfg.apiBaseUrl || 'https://api.telegram.org';
    renderModelSelect('tg-defaultModel', models, defaultModelId, tgCfg.defaultModel || '');
    $('tg-defaultProjectId').value = tgCfg.defaultProjectId || '';
    $('tg-allowUserIds').value = Array.isArray(tgCfg.allowUserIds)
      ? tgCfg.allowUserIds.join(', ')
      : '';
    $('tg-groupRequireMention').checked = tgCfg.groupRequireMention !== false;

    const dcCfg = state?.config?.discord || {};
    $('dc-enabled').checked = Boolean(dcCfg.enabled);
    $('dc-botToken').value = '';
    $('dc-botToken').placeholder = dcCfg.hasBotToken
      ? `已保存 (${dcCfg.botTokenMasked})，留空保持不变`
      : '输入 Discord Bot Token';
    renderModelSelect('dc-defaultModel', models, defaultModelId, dcCfg.defaultModel || '');
    $('dc-defaultProjectId').value = dcCfg.defaultProjectId || '';
    $('dc-allowUserIds').value = Array.isArray(dcCfg.allowUserIds)
      ? dcCfg.allowUserIds.join(', ')
      : '';
    $('dc-groupRequireMention').checked = dcCfg.groupRequireMention !== false;

    const waCfg = state?.config?.whatsapp || {};
    $('wa-enabled').checked = Boolean(waCfg.enabled);
    $('wa-selfOnly').checked = waCfg.selfOnly !== false;
    renderModelSelect('wa-defaultModel', models, defaultModelId, waCfg.defaultModel || '');
    $('wa-defaultProjectId').value = waCfg.defaultProjectId || '';
    $('wa-allowNumbers').value = Array.isArray(waCfg.allowNumbers)
      ? waCfg.allowNumbers.join(', ')
      : '';
  } else {
    if (models.length > 0 || $('defaultModel').options.length <= 1) {
      renderModelSelect('defaultModel', models, defaultModelId, $('defaultModel').value);
    }
    if (models.length > 0 || $('qq-defaultModel').options.length <= 1) {
      renderModelSelect('qq-defaultModel', models, defaultModelId, $('qq-defaultModel').value);
    }
    if (models.length > 0 || $('dt-defaultModel').options.length <= 1) {
      renderModelSelect('dt-defaultModel', models, defaultModelId, $('dt-defaultModel').value);
    }
    if (models.length > 0 || $('wx-defaultModel').options.length <= 1) {
      renderModelSelect('wx-defaultModel', models, defaultModelId, $('wx-defaultModel').value);
    }
    if (models.length > 0 || $('wc-defaultModel').options.length <= 1) {
      renderModelSelect('wc-defaultModel', models, defaultModelId, $('wc-defaultModel').value);
    }
    if (models.length > 0 || $('slack-defaultModel').options.length <= 1) {
      renderModelSelect('slack-defaultModel', models, defaultModelId, $('slack-defaultModel').value);
    }
    if (models.length > 0 || $('tg-defaultModel').options.length <= 1) {
      renderModelSelect('tg-defaultModel', models, defaultModelId, $('tg-defaultModel').value);
    }
    if (models.length > 0 || $('dc-defaultModel').options.length <= 1) {
      renderModelSelect('dc-defaultModel', models, defaultModelId, $('dc-defaultModel').value);
    }
    if (models.length > 0 || $('wa-defaultModel').options.length <= 1) {
      renderModelSelect('wa-defaultModel', models, defaultModelId, $('wa-defaultModel').value);
    }
  }

  const rt = state?.runtime || {};
  $('runtime-info').innerHTML = [
    ['Language Server', rt.lsAvailable ? '已连接' : 'CLI 回退模式'],
    ['Hook 端口', rt.hookPort ? `127.0.0.1:${rt.hookPort}` : '-'],
    ['进行中回合', String(rt.activeTurnCount ?? 0)],
    ['数据目录', rt.dataDir || '-'],
  ]
    .map(
      ([label, val]) =>
        `<div class="runtime-item"><div class="label">${escapeHtml(label)}</div><div class="val">${escapeHtml(val)}</div></div>`
    )
    .join('');

  const bindings = Array.isArray(state?.bindings) ? state.bindings : [];
  $('bindings-count').textContent = `${bindings.length} 条`;
  if (bindings.length === 0) {
    $('bindings-container').innerHTML = '<p class="empty">暂无绑定会话。向机器人发消息后会自动创建。</p>';
  } else {
    $('bindings-container').innerHTML = `
      <table>
        <thead>
          <tr>
            <th>IM 聊天键</th>
            <th>Antigravity 会话</th>
            <th>模型</th>
            <th>消息数</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${bindings
            .map(
              (b) => `
              <tr>
                <td><code>${escapeHtml(b.chatKey)}</code></td>
                <td><code>${escapeHtml(b.conversationId || '(待创建)')}</code>${b.title ? `<br/><span class="meta">${escapeHtml(b.title)}</span>` : ''}</td>
                <td><code>${escapeHtml(formatModelLabel(b.model, models))}</code></td>
                <td>${escapeHtml(String(b.messageCount ?? 0))}</td>
                <td><button type="button" class="btn btn-ghost btn-sm" data-unbind="${escapeHtml(b.chatKey)}">解绑</button></td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>`;
  }

  const logs = Array.isArray(state?.logs) ? state.logs : [];
  if (logs.length === 0) {
    $('logs-container').innerHTML = '<p class="empty">暂无运行日志。</p>';
  } else {
    $('logs-container').innerHTML = logs
      .map(
        (entry) =>
          `<div class="log-row"><span class="log-ts">${escapeHtml((entry.ts || '').slice(11, 19))}</span><span>${escapeHtml(entry.message)}</span></div>`
      )
      .join('');
  }

  renderQrState(state?.qr, hydrateForm ? null : state);
  renderQqQrState(state?.qqQr, hydrateForm ? null : state);
  renderDingtalkQrState(state?.dingtalkQr, hydrateForm ? null : state);
  renderWechatQrState(state?.wechatQr, hydrateForm ? null : state);
  renderWecomQrState(state?.wecomQr, hydrateForm ? null : state);
  renderWhatsappQrState(state?.whatsappQr, hydrateForm ? null : state);
  scheduleNextPoll(
    state?.qr,
    state?.qqQr,
    state?.dingtalkQr,
    state?.wechatQr,
    state?.wecomQr,
    state?.whatsappQr
  );
}

function readDiscordFormConfig() {
  return {
    discord: {
      enabled: $('dc-enabled').checked,
      botToken: $('dc-botToken').value.trim(),
      defaultModel: $('dc-defaultModel').value.trim(),
      defaultProjectId: $('dc-defaultProjectId').value.trim(),
      allowUserIds: $('dc-allowUserIds').value,
      groupRequireMention: $('dc-groupRequireMention').checked,
    },
  };
}

function readWhatsappFormConfig() {
  return {
    whatsapp: {
      enabled: $('wa-enabled').checked,
      selfOnly: $('wa-selfOnly').checked,
      defaultModel: $('wa-defaultModel').value.trim(),
      defaultProjectId: $('wa-defaultProjectId').value.trim(),
      allowNumbers: $('wa-allowNumbers').value,
    },
  };
}

function readWecomFormConfig() {
  return {
    wecom: {
      enabled: $('wc-enabled').checked,
      botId: $('wc-botId').value.trim(),
      secret: $('wc-secret').value.trim(),
      defaultModel: $('wc-defaultModel').value.trim(),
      defaultProjectId: $('wc-defaultProjectId').value.trim(),
      allowUserIds: $('wc-allowUserIds').value,
    },
  };
}

function readSlackFormConfig() {
  return {
    slack: {
      enabled: $('slack-enabled').checked,
      botToken: $('slack-botToken').value.trim(),
      appToken: $('slack-appToken').value.trim(),
      defaultModel: $('slack-defaultModel').value.trim(),
      defaultProjectId: $('slack-defaultProjectId').value.trim(),
      allowUserIds: $('slack-allowUserIds').value,
      groupRequireMention: $('slack-groupRequireMention').checked,
      threadMode: $('slack-threadMode').checked,
    },
  };
}

function readTelegramFormConfig() {
  return {
    telegram: {
      enabled: $('tg-enabled').checked,
      botToken: $('tg-botToken').value.trim(),
      apiBaseUrl: $('tg-apiBaseUrl').value.trim(),
      defaultModel: $('tg-defaultModel').value.trim(),
      defaultProjectId: $('tg-defaultProjectId').value.trim(),
      allowUserIds: $('tg-allowUserIds').value,
      groupRequireMention: $('tg-groupRequireMention').checked,
    },
  };
}

function readWechatFormConfig() {
  return {
    wechat: {
      enabled: $('wx-enabled').checked,
      botId: $('wx-botId').value.trim(),
      botToken: $('wx-botToken').value.trim(),
      defaultModel: $('wx-defaultModel').value.trim(),
      defaultProjectId: $('wx-defaultProjectId').value.trim(),
      allowUserIds: $('wx-allowUserIds').value,
    },
  };
}

function readDingtalkFormConfig() {
  return {
    dingtalk: {
      enabled: $('dt-enabled').checked,
      clientId: $('dt-clientId').value.trim(),
      clientSecret: $('dt-clientSecret').value.trim(),
      defaultModel: $('dt-defaultModel').value.trim(),
      defaultProjectId: $('dt-defaultProjectId').value.trim(),
      allowUserIds: $('dt-allowUserIds').value,
    },
  };
}

function readQqFormConfig() {
  return {
    qq: {
      enabled: $('qq-enabled').checked,
      appId: $('qq-appId').value.trim(),
      appSecret: $('qq-appSecret').value.trim(),
      defaultModel: $('qq-defaultModel').value.trim(),
      defaultProjectId: $('qq-defaultProjectId').value.trim(),
      allowOpenIds: $('qq-allowOpenIds').value,
      markdownSupport: $('qq-markdownSupport').checked,
    },
  };
}

function readFormConfig() {
  return {
    feishu: {
      enabled: $('enabled').checked,
      domain: $('domain').value,
      appId: $('appId').value.trim(),
      appSecret: $('appSecret').value.trim(),
      defaultModel: $('defaultModel').value.trim(),
      defaultProjectId: $('defaultProjectId').value.trim(),
      allowOpenIds: $('allowOpenIds').value,
      groupRequireMention: $('groupRequireMention').checked,
      threadMode: $('threadMode').checked,
    },
  };
}

async function refreshState({ hydrateForm = false } = {}) {
  const data = await requestJson('/api/state', 'GET');
  renderState(data, { hydrateForm });
}

$('config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-save').disabled = true;
  try {
    showAlert('正在保存并重连...', 'info');
    const nextState = await requestJson('/api/config', 'POST', readFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.status?.lastError) {
      showAlert('配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-save').disabled = false;
  }
});

$('btn-test').addEventListener('click', async () => {
  $('btn-test').disabled = true;
  try {
    showAlert('正在测试飞书凭证...', 'info');
    const info = await requestJson('/api/feishu/test', 'POST', readFormConfig());
    showAlert(
      `凭证有效！机器人名称: ${info.botName || '(未命名)'} (${info.botOpenId || info.openId || '-'})`,
      'success'
    );
  } catch (err) {
    showAlert(`凭证校验失败: ${err.message}`, 'error');
  } finally {
    $('btn-test').disabled = false;
  }
});

$('btn-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/feishu/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开飞书长连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('btn-qr-start').addEventListener('click', async () => {
  $('btn-qr-start').disabled = true;
  try {
    showAlert('正在生成飞书授权二维码...', 'info');
    const nextState = await requestJson('/api/feishu/qr/start', 'POST', {
      domain: $('domain').value,
      addSelfToAllowlist: $('qr-allow-self').checked,
    });
    showAlert('');
    renderState(nextState, { hydrateForm: false });
  } catch (err) {
    $('btn-qr-start').disabled = false;
    showAlert(`生成二维码失败: ${err.message}`, 'error');
  }
});

$('btn-qr-cancel').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/feishu/qr/cancel', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已取消扫码连接。', 'info');
  } catch (err) {
    showAlert(`取消失败: ${err.message}`, 'error');
  }
});

document.querySelectorAll('.tab-btn[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    setActiveTab(btn.getAttribute('data-tab'));
  });
});

$('qq-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-qq-save').disabled = true;
  try {
    showAlert('正在保存并重连 QQ 机器人...', 'info');
    const nextState = await requestJson('/api/qq/config', 'POST', readQqFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.qqStatus?.lastError) {
      showAlert('QQ 配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`QQ 保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-qq-save').disabled = false;
  }
});

$('btn-qq-test').addEventListener('click', async () => {
  $('btn-qq-test').disabled = true;
  try {
    showAlert('正在测试 QQ 凭证...', 'info');
    const info = await requestJson('/api/qq/test', 'POST', readQqFormConfig());
    showAlert(`QQ 凭证有效！AppID: ${info.appId || '-'}`, 'success');
  } catch (err) {
    showAlert(`QQ 凭证校验失败: ${err.message}`, 'error');
  } finally {
    $('btn-qq-test').disabled = false;
  }
});

$('btn-qq-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/qq/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开 QQ 长连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('btn-qq-qr-start').addEventListener('click', async () => {
  $('btn-qq-qr-start').disabled = true;
  try {
    showAlert('正在生成 QQ 授权二维码...', 'info');
    const nextState = await requestJson('/api/qq/qr/start', 'POST', {
      addSelfToAllowlist: $('qq-qr-allow-self').checked,
    });
    showAlert('');
    renderState(nextState, { hydrateForm: false });
  } catch (err) {
    $('btn-qq-qr-start').disabled = false;
    showAlert(`生成 QQ 二维码失败: ${err.message}`, 'error');
  }
});

$('btn-qq-qr-cancel').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/qq/qr/cancel', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已取消 QQ 扫码连接。', 'info');
  } catch (err) {
    showAlert(`取消失败: ${err.message}`, 'error');
  }
});

$('dt-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-dt-save').disabled = true;
  try {
    showAlert('正在保存并重连钉钉机器人...', 'info');
    const nextState = await requestJson('/api/dingtalk/config', 'POST', readDingtalkFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.dingtalkStatus?.lastError) {
      showAlert('钉钉配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`钉钉保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-dt-save').disabled = false;
  }
});

$('btn-dt-test').addEventListener('click', async () => {
  $('btn-dt-test').disabled = true;
  try {
    showAlert('正在测试钉钉凭证...', 'info');
    const info = await requestJson('/api/dingtalk/test', 'POST', readDingtalkFormConfig());
    showAlert(`钉钉凭证有效！Client ID: ${info.clientId || '-'}`, 'success');
  } catch (err) {
    showAlert(`钉钉凭证校验失败: ${err.message}`, 'error');
  } finally {
    $('btn-dt-test').disabled = false;
  }
});

$('btn-dt-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/dingtalk/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开钉钉长连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('btn-dt-qr-start').addEventListener('click', async () => {
  $('btn-dt-qr-start').disabled = true;
  try {
    showAlert('正在生成钉钉授权二维码...', 'info');
    const nextState = await requestJson('/api/dingtalk/qr/start', 'POST', {});
    showAlert('');
    renderState(nextState, { hydrateForm: false });
  } catch (err) {
    $('btn-dt-qr-start').disabled = false;
    showAlert(`生成钉钉二维码失败: ${err.message}`, 'error');
  }
});

$('btn-dt-qr-cancel').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/dingtalk/qr/cancel', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已取消钉钉扫码连接。', 'info');
  } catch (err) {
    showAlert(`取消失败: ${err.message}`, 'error');
  }
});

$('wx-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-wx-save').disabled = true;
  try {
    showAlert('正在保存并重连微信机器人...', 'info');
    const nextState = await requestJson('/api/wechat/config', 'POST', readWechatFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.wechatStatus?.lastError) {
      showAlert('微信配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`微信保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-wx-save').disabled = false;
  }
});

$('btn-wx-test').addEventListener('click', async () => {
  $('btn-wx-test').disabled = true;
  try {
    showAlert('正在测试微信凭证...', 'info');
    const info = await requestJson('/api/wechat/test', 'POST', readWechatFormConfig());
    showAlert(`微信凭证有效！BotID: ${info.botId || info.botName || '-'}`, 'success');
  } catch (err) {
    showAlert(`微信凭证校验失败: ${err.message}`, 'error');
  } finally {
    $('btn-wx-test').disabled = false;
  }
});

$('btn-wx-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/wechat/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开微信长轮询连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('btn-wx-qr-start').addEventListener('click', async () => {
  $('btn-wx-qr-start').disabled = true;
  try {
    showAlert('正在生成微信授权二维码...', 'info');
    const nextState = await requestJson('/api/wechat/qr/start', 'POST', {
      addSelfToAllowlist: $('wx-qr-allow-self').checked,
    });
    showAlert('');
    renderState(nextState, { hydrateForm: false });
  } catch (err) {
    $('btn-wx-qr-start').disabled = false;
    showAlert(`生成微信二维码失败: ${err.message}`, 'error');
  }
});

$('btn-wx-qr-cancel').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/wechat/qr/cancel', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已取消微信扫码连接。', 'info');
  } catch (err) {
    showAlert(`取消失败: ${err.message}`, 'error');
  }
});

$('wc-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-wc-save').disabled = true;
  try {
    showAlert('正在保存并重连企业微信机器人...', 'info');
    const nextState = await requestJson('/api/wecom/config', 'POST', readWecomFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.wecomStatus?.lastError) {
      showAlert('企业微信配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`企业微信保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-wc-save').disabled = false;
  }
});

$('btn-wc-test').addEventListener('click', async () => {
  $('btn-wc-test').disabled = true;
  try {
    showAlert('正在测试企业微信凭证...', 'info');
    const info = await requestJson('/api/wecom/test', 'POST', readWecomFormConfig());
    showAlert(`企业微信凭证有效！BotID: ${info.botId || '-'}`, 'success');
  } catch (err) {
    showAlert(`企业微信凭证校验失败: ${err.message}`, 'error');
  } finally {
    $('btn-wc-test').disabled = false;
  }
});

$('btn-wc-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/wecom/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开企业微信 WebSocket 长连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('btn-wc-qr-start').addEventListener('click', async () => {
  $('btn-wc-qr-start').disabled = true;
  try {
    showAlert('正在生成企业微信授权二维码...', 'info');
    const nextState = await requestJson('/api/wecom/qr/start', 'POST', {});
    showAlert('');
    renderState(nextState, { hydrateForm: false });
  } catch (err) {
    $('btn-wc-qr-start').disabled = false;
    showAlert(`生成企业微信二维码失败: ${err.message}`, 'error');
  }
});

$('btn-wc-qr-cancel').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/wecom/qr/cancel', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已取消企业微信扫码连接。', 'info');
  } catch (err) {
    showAlert(`取消失败: ${err.message}`, 'error');
  }
});

$('slack-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-slack-save').disabled = true;
  try {
    showAlert('正在保存并重连 Slack 机器人...', 'info');
    const nextState = await requestJson('/api/slack/config', 'POST', readSlackFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.slackStatus?.lastError) {
      showAlert('Slack 配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`Slack 保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-slack-save').disabled = false;
  }
});

$('btn-slack-test').addEventListener('click', async () => {
  $('btn-slack-test').disabled = true;
  try {
    showAlert('正在测试 Slack 凭证...', 'info');
    const info = await requestJson('/api/slack/test', 'POST', readSlackFormConfig());
    showAlert(
      `Slack 凭证有效！机器人: ${info.botName || '-'} (${info.teamName || info.teamId || '-'})`,
      'success'
    );
  } catch (err) {
    showAlert(`Slack 凭证校验失败: ${err.message}`, 'error');
  } finally {
    $('btn-slack-test').disabled = false;
  }
});

$('btn-slack-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/slack/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开 Slack Socket Mode 长连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('tg-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-tg-save').disabled = true;
  try {
    showAlert('正在保存并重连 Telegram 机器人...', 'info');
    const nextState = await requestJson('/api/telegram/config', 'POST', readTelegramFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.telegramStatus?.lastError) {
      showAlert('Telegram 配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`Telegram 保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-tg-save').disabled = false;
  }
});

$('btn-tg-test').addEventListener('click', async () => {
  $('btn-tg-test').disabled = true;
  try {
    showAlert('正在测试 Telegram 凭证...', 'info');
    const info = await requestJson('/api/telegram/test', 'POST', readTelegramFormConfig());
    const userSuffix = info.botUsername ? ` (@${info.botUsername})` : '';
    showAlert(`Telegram 凭证有效！机器人: ${info.botName || '-'}${userSuffix}`, 'success');
  } catch (err) {
    showAlert(`Telegram 凭证校验失败: ${err.message}`, 'error');
  } finally {
    $('btn-tg-test').disabled = false;
  }
});

$('btn-tg-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/telegram/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开 Telegram 长轮询连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('dc-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-dc-save').disabled = true;
  try {
    showAlert('正在保存并重连 Discord 机器人...', 'info');
    const nextState = await requestJson('/api/discord/config', 'POST', readDiscordFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.discordStatus?.lastError) {
      showAlert('Discord 配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`Discord 保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-dc-save').disabled = false;
  }
});

$('btn-dc-test').addEventListener('click', async () => {
  $('btn-dc-test').disabled = true;
  try {
    showAlert('正在测试 Discord 凭证...', 'info');
    const info = await requestJson('/api/discord/test', 'POST', readDiscordFormConfig());
    showAlert(`Discord 凭证有效！机器人: ${info.botName || info.botUsername || '-'}`, 'success');
  } catch (err) {
    showAlert(`Discord 凭证校验失败: ${err.message}`, 'error');
  } finally {
    $('btn-dc-test').disabled = false;
  }
});

$('btn-dc-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/discord/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开 Discord Gateway 长连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('wa-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('btn-wa-save').disabled = true;
  try {
    showAlert('正在保存并重连 WhatsApp...', 'info');
    const nextState = await requestJson('/api/whatsapp/config', 'POST', readWhatsappFormConfig());
    renderState(nextState, { hydrateForm: true });
    if (!nextState?.whatsappStatus?.lastError) {
      showAlert('WhatsApp 配置已保存，已应用最新连接状态。', 'success');
    }
  } catch (err) {
    showAlert(`WhatsApp 保存失败: ${err.message}`, 'error');
  } finally {
    $('btn-wa-save').disabled = false;
  }
});

$('btn-wa-disconnect').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/whatsapp/disconnect', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已断开 WhatsApp 连接。', 'success');
  } catch (err) {
    showAlert(`断开失败: ${err.message}`, 'error');
  }
});

$('btn-wa-qr-start').addEventListener('click', async () => {
  $('btn-wa-qr-start').disabled = true;
  try {
    showAlert('正在启动 WhatsApp 扫码关联...', 'info');
    const nextState = await requestJson('/api/whatsapp/qr/start', 'POST', {});
    showAlert('');
    renderState(nextState, { hydrateForm: false });
  } catch (err) {
    $('btn-wa-qr-start').disabled = false;
    showAlert(`生成 WhatsApp 二维码失败: ${err.message}`, 'error');
  }
});

$('btn-wa-qr-cancel').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/whatsapp/qr/cancel', 'POST', {});
    renderState(nextState, { hydrateForm: false });
    showAlert('已取消 WhatsApp 扫码。', 'info');
  } catch (err) {
    showAlert(`取消失败: ${err.message}`, 'error');
  }
});

$('btn-wa-logout').addEventListener('click', async () => {
  try {
    const nextState = await requestJson('/api/whatsapp/logout', 'POST', {});
    renderState(nextState, { hydrateForm: true });
    showAlert('已退出 WhatsApp 并清除本地认证凭证。', 'success');
  } catch (err) {
    showAlert(`退出失败: ${err.message}`, 'error');
  }
});

$('btn-refresh').addEventListener('click', async () => {
  try {
    await refreshState({ hydrateForm: false });
  } catch (err) {
    showAlert(`刷新失败: ${err.message}`, 'error');
  }
});

$('bindings-container').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-unbind]');
  if (!btn) return;
  const chatKey = btn.getAttribute('data-unbind');
  try {
    const nextState = await requestJson('/api/bindings/delete', 'POST', { chatKey });
    renderState(nextState, { hydrateForm: false });
    showAlert(`已解绑 ${chatKey}`, 'success');
  } catch (err) {
    showAlert(`解绑失败: ${err.message}`, 'error');
  }
});

void refreshState({ hydrateForm: true }).catch((err) => {
  showAlert(`初始化失败: ${err.message}`, 'error');
});

scheduleNextPoll(null, null, null, null, null, null);

})();
