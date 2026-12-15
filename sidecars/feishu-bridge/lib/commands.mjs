import { buildStatusCard } from './feishu-format.mjs';

export function parseSlashCommand(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return null;
  const match = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    args: (match[2] || '').trim(),
  };
}

export async function handleCommand({
  text,
  chatKey,
  store,
  agyClient,
  config,
  feishuStatus,
  sessionCache,
}) {
  const cmd = parseSlashCommand(text);
  if (!cmd) return { handled: false };

  const binding = store.get(chatKey);
  const effectiveModel = binding?.model || config?.feishu?.defaultModel || 'flash';

  switch (cmd.name) {
    case 'help': {
      return {
        handled: true,
        card: buildStatusCard({
          title: 'Antigravity IM 命令帮助',
          status: 'info',
          body: [
            '- `/help` — 显示帮助信息',
            '- `/new [标题]` — 开启并绑定新的 Antigravity 会话',
            '- `/status` — 查看飞书连接与当前绑定会话状态',
            '- `/sessions` — 列出最近 Antigravity 会话（按序号）',
            '- `/session <序号或ID>` — 切换当前聊天绑定的会话',
            '- `/model [模型名]` — 查看或切换当前聊天模型（如 `flash` / `pro` / `flash_lite`）',
            '- `/reset` — 解除当前聊天与会话的绑定',
          ].join('\n'),
          footer: `当前模型: ${effectiveModel}`,
        }),
      };
    }

    case 'status': {
      const lsOk = agyClient.isLsAvailable();
      const lines = [
        `**飞书通道**: ${feishuStatus?.state || 'stopped'}${feishuStatus?.botName ? ` (${feishuStatus.botName})` : ''}`,
        `**Language Server**: ${lsOk ? '已连接' : 'CLI 回退模式 (未检测到 LS 环境变量)'}`,
        `**当前聊天键**: \`${chatKey}\``,
        `**默认模型**: \`${effectiveModel}\``,
      ];
      if (binding?.conversationId) {
        lines.push(`**绑定会话**: \`${binding.conversationId}\``);
        if (binding.title) lines.push(`**会话标题**: ${binding.title}`);
        lines.push(`**累计消息**: ${binding.messageCount || 0}`);
        if (lsOk) {
          try {
            const conv = await agyClient.getConversation(binding.conversationId);
            if (conv?.state?.runState) {
              lines.push(`**运行状态**: \`${conv.state.runState}\``);
            }
          } catch {
            // Best-effort status lookup
          }
        }
      } else {
        lines.push('**绑定会话**: 暂未绑定（发送普通消息将自动创建新会话）');
      }
      return {
        handled: true,
        card: buildStatusCard({
          title: 'Antigravity IM 状态',
          status: feishuStatus?.state === 'connected' ? 'done' : 'info',
          body: lines.join('\n'),
        }),
      };
    }

    case 'reset': {
      const removed = store.delete(chatKey);
      return {
        handled: true,
        card: buildStatusCard({
          title: '已重置会话绑定',
          status: 'info',
          body: removed
            ? '已解除当前聊天与原 Antigravity 会话的绑定。下一条普通消息将自动开启全新会话。'
            : '当前聊天尚未绑定任何会话。',
        }),
      };
    }

    case 'new': {
      const title = cmd.args || '';
      if (agyClient.isLsAvailable()) {
        try {
          const created = await agyClient.createConversation({
            prompt: '',
            title,
            model: effectiveModel,
            projectId: config?.feishu?.defaultProjectId || '',
          });
          if (created?.conversationId) {
            store.set(chatKey, {
              conversationId: created.conversationId,
              title: title || 'Feishu Chat',
              model: effectiveModel,
              messageCount: 0,
            });
            return {
              handled: true,
              card: buildStatusCard({
                title: '已开启新会话',
                status: 'done',
                body: `会话 ID: \`${created.conversationId}\`${title ? `\n标题: ${title}` : ''}\n模型: \`${effectiveModel}\``,
              }),
            };
          }
        } catch (err) {
          return {
            handled: true,
            card: buildStatusCard({
              title: '开启新会话失败',
              status: 'error',
              body: err instanceof Error ? err.message : String(err),
            }),
          };
        }
      }

      store.delete(chatKey);
      return {
        handled: true,
        card: buildStatusCard({
          title: '已准备新会话',
          status: 'done',
          body: '已清空旧绑定，发送下一条普通消息将自动创建新会话。',
        }),
      };
    }

    case 'sessions': {
      if (!agyClient.isLsAvailable()) {
        return {
          handled: true,
          card: buildStatusCard({
            title: '无法列出会话',
            status: 'error',
            body: '当前未连接到 Antigravity Language Server (`ANTIGRAVITY_LS_ADDRESS`)，暂无法查询会话列表。',
          }),
        };
      }
      try {
        const list = await agyClient.listConversations({ pageSize: 10 });
        if (!list.length) {
          return {
            handled: true,
            card: buildStatusCard({
              title: '会话列表',
              status: 'info',
              body: '当前项目暂无可用会话。',
            }),
          };
        }
        const ids = [];
        const lines = list.map((conv, idx) => {
          const id = String(conv.id || '');
          ids.push(id);
          const title = conv?.annotations?.title || conv?.state?.summary || '(无标题)';
          const marker = id === binding?.conversationId ? ' **(当前绑定)**' : '';
          return `${idx + 1}. \`${id.slice(0, 8)}\` — ${title}${marker}`;
        });
        sessionCache?.set(chatKey, ids);
        return {
          handled: true,
          card: buildStatusCard({
            title: '最近 Antigravity 会话',
            status: 'info',
            body: `${lines.join('\n')}\n\n使用 \`/session <序号或完整ID>\` 切换绑定。`,
          }),
        };
      } catch (err) {
        return {
          handled: true,
          card: buildStatusCard({
            title: '获取会话列表失败',
            status: 'error',
            body: err instanceof Error ? err.message : String(err),
          }),
        };
      }
    }

    case 'session': {
      if (!cmd.args) {
        return {
          handled: true,
          card: buildStatusCard({
            title: '用法提示',
            status: 'info',
            body: '请提供序号或会话 ID，例如 `/session 1` 或 `/session <conversation-id>`。',
          }),
        };
      }

      let targetId = cmd.args;
      if (/^\d+$/.test(cmd.args)) {
        const idx = Number(cmd.args) - 1;
        const cached = sessionCache?.get(chatKey) || [];
        if (idx < 0 || idx >= cached.length) {
          return {
            handled: true,
            card: buildStatusCard({
              title: '无效序号',
              status: 'error',
              body: '请先发送 `/sessions` 获取最新序号列表，或直接传入完整会话 ID。',
            }),
          };
        }
        targetId = cached[idx];
      }

      let title = '';
      if (agyClient.isLsAvailable()) {
        try {
          const conv = await agyClient.getConversation(targetId);
          title = conv?.annotations?.title || conv?.state?.summary || '';
        } catch (err) {
          return {
            handled: true,
            card: buildStatusCard({
              title: '切换会话失败',
              status: 'error',
              body: `找不到会话 \`${targetId}\`: ${err instanceof Error ? err.message : String(err)}`,
            }),
          };
        }
      }

      store.set(chatKey, {
        conversationId: targetId,
        title,
        model: effectiveModel,
      });
      return {
        handled: true,
        card: buildStatusCard({
          title: '已切换绑定会话',
          status: 'done',
          body: `会话 ID: \`${targetId}\`${title ? `\n标题: ${title}` : ''}`,
        }),
      };
    }

    case 'model': {
      if (!cmd.args) {
        return {
          handled: true,
          card: buildStatusCard({
            title: '当前模型',
            status: 'info',
            body: `当前聊天模型: \`${effectiveModel}\`\n用法: \`/model <flash_lite|flash|pro|模型ID>\``,
          }),
        };
      }

      const nextModel = cmd.args.split(/\s+/)[0];
      if (binding) {
        store.update(chatKey, { model: nextModel });
      } else {
        store.set(chatKey, { conversationId: '', model: nextModel, messageCount: 0 });
      }
      return {
        handled: true,
        card: buildStatusCard({
          title: '模型已更新',
          status: 'done',
          body: `当前聊天后续消息将使用模型: \`${nextModel}\``,
        }),
      };
    }

    default: {
      return {
        handled: true,
        card: buildStatusCard({
          title: '未知命令',
          status: 'info',
          body: `暂不支持命令 \`/${cmd.name}\`，发送 \`/help\` 查看可用命令。`,
        }),
      };
    }
  }
}
