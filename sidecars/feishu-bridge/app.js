const $ = (id) => document.getElementById(id);

const STATE_LABEL = {
  connected: '已连接',
  connecting: '连接中...',
  reconnecting: '重连中...',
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
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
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

function renderState(state, { hydrateForm = false } = {}) {
  const status = state?.status || {};
  const badge = $('status-badge');
  const statusKey = status.state || 'stopped';
  badge.className = `badge badge-${statusKey}`;
  badge.textContent = STATE_LABEL[statusKey] || statusKey;

  const botParts = [];
  if (status.botName) botParts.push(`机器人: ${status.botName}`);
  if (status.botOpenId) botParts.push(`OpenID: ${status.botOpenId}`);
  $('bot-meta').textContent = botParts.join(' · ');

  if (status.lastError) {
    showAlert(`连接状态异常: ${status.lastError}`, 'error');
  }

  if (hydrateForm) {
    const cfg = state?.config?.feishu || {};
    $('enabled').checked = Boolean(cfg.enabled);
    $('domain').value = cfg.domain === 'lark' ? 'lark' : 'feishu';
    $('appId').value = cfg.appId || '';
    $('appSecret').value = '';
    $('appSecret').placeholder = cfg.hasAppSecret
      ? `已保存 (${cfg.appSecretMasked})，留空保持不变`
      : '输入飞书 App Secret';
    $('defaultModel').value = cfg.defaultModel || 'flash';
    $('defaultProjectId').value = cfg.defaultProjectId || '';
    $('allowOpenIds').value = Array.isArray(cfg.allowOpenIds) ? cfg.allowOpenIds.join(', ') : '';
    $('groupRequireMention').checked = cfg.groupRequireMention !== false;
    $('threadMode').checked = Boolean(cfg.threadMode);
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
            <th>飞书聊天键</th>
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
                <td><code>${escapeHtml(b.model || '-')}</code></td>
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
}

function readFormConfig() {
  return {
    feishu: {
      enabled: $('enabled').checked,
      domain: $('domain').value,
      appId: $('appId').value.trim(),
      appSecret: $('appSecret').value.trim(),
      defaultModel: $('defaultModel').value.trim() || 'flash',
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
    showAlert('');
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
    showAlert('');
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

setInterval(() => {
  void refreshState({ hydrateForm: false }).catch(() => {});
}, 5000);
