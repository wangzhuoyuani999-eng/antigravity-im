import { atomicWriteJson, readJsonSafe } from './config.mjs';

export function makeChatKey({ channel = 'feishu', chatId, rootId = '', threadMode = false }) {
  const cleanChannel = String(channel || 'feishu').trim().toLowerCase() || 'feishu';
  const cleanChatId = String(chatId || '').trim();
  const cleanRootId = String(rootId || '').trim();
  if (cleanChannel === 'qq') {
    return `qq:${cleanChatId}`;
  }
  if (cleanChannel === 'dingtalk') {
    return `dingtalk:${cleanChatId}`;
  }
  if (cleanChannel === 'wechat') {
    return `wechat:${cleanChatId}`;
  }
  if (cleanChannel === 'wecom') {
    return `wecom:${cleanChatId}`;
  }
  if (cleanChannel === 'slack') {
    return threadMode && cleanRootId ? `slack:${cleanChatId}:thread:${cleanRootId}` : `slack:${cleanChatId}`;
  }
  if (cleanChannel === 'telegram') {
    return cleanRootId ? `telegram:${cleanChatId}:topic:${cleanRootId}` : `telegram:${cleanChatId}`;
  }
  if (cleanChannel === 'discord') {
    return `discord:${cleanChatId}`;
  }
  if (cleanChannel === 'whatsapp') {
    return `whatsapp:${cleanChatId}`;
  }
  if (threadMode && cleanRootId) {
    return `feishu:${cleanChatId}:thread:${cleanRootId}`;
  }
  return `feishu:${cleanChatId}`;
}

export class BindingStore {
  constructor(filePath) {
    this.filePath = filePath;
    this._data = this._load();
  }

  _load() {
    const raw = readJsonSafe(this.filePath, null);
    if (raw && typeof raw === 'object' && raw.bindings && typeof raw.bindings === 'object') {
      return { version: 1, bindings: { ...raw.bindings } };
    }
    return { version: 1, bindings: {} };
  }

  _persist() {
    atomicWriteJson(this.filePath, this._data, { mode: 0o600 });
  }

  get(chatKey) {
    return this._data.bindings[chatKey] || null;
  }

  set(chatKey, entry) {
    const now = new Date().toISOString();
    const prev = this._data.bindings[chatKey] || {};
    this._data.bindings[chatKey] = {
      chatKey,
      ...prev,
      ...entry,
      updatedAt: entry?.updatedAt || now,
      createdAt: prev.createdAt || entry?.createdAt || now,
    };
    this._persist();
    return this._data.bindings[chatKey];
  }

  update(chatKey, patch) {
    const existing = this.get(chatKey);
    if (!existing) return null;
    return this.set(chatKey, { ...existing, ...patch });
  }

  delete(chatKey) {
    if (!this._data.bindings[chatKey]) return false;
    delete this._data.bindings[chatKey];
    this._persist();
    return true;
  }

  list() {
    return Object.values(this._data.bindings).sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
  }

  findByConversationId(conversationId) {
    const target = String(conversationId || '').trim();
    if (!target) return null;
    return (
      Object.values(this._data.bindings).find((entry) => entry.conversationId === target) || null
    );
  }
}
