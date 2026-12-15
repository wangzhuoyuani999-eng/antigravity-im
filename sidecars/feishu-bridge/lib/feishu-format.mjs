function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractPostText(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  // Post payloads can be { title, content } directly or wrapped in { zh_cn: { title, content } }
  let body = parsed;
  if (!Array.isArray(parsed.content)) {
    const localeKey = parsed.zh_cn ? 'zh_cn' : parsed.en_us ? 'en_us' : Object.keys(parsed)[0];
    body = localeKey ? parsed[localeKey] : null;
  }
  if (!body || typeof body !== 'object') return '';

  const lines = [];
  if (typeof body.title === 'string' && body.title.trim()) {
    lines.push(body.title.trim());
  }

  if (Array.isArray(body.content)) {
    for (const paragraph of body.content) {
      if (!Array.isArray(paragraph)) continue;
      let line = '';
      for (const node of paragraph) {
        if (!node || typeof node !== 'object') continue;
        if (node.tag === 'text' || node.tag === 'code_block') {
          line += node.text || '';
        } else if (node.tag === 'a') {
          const text = node.text || node.href || '';
          line += node.href && node.text && node.text !== node.href ? `[${node.text}](${node.href})` : text;
        } else if (node.tag === 'at') {
          line += node.user_name ? `@${node.user_name}` : '';
        }
      }
      if (line.trim()) lines.push(line.trim());
    }
  }

  return lines.join('\n').trim();
}

export function extractMessageText(message, botOpenId = '') {
  const msgType = String(
    message?.messageType || message?.message_type || message?.msg_type || ''
  ).trim();
  const rawContent = String(message?.content || '').trim();
  const mentions = Array.isArray(message?.mentions) ? message.mentions : [];

  let text = '';
  let parsed = null;
  if (rawContent) {
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      parsed = null;
    }
  }

  if (msgType === 'text') {
    text = typeof parsed?.text === 'string' ? parsed.text : rawContent;
  } else if (msgType === 'post') {
    text = extractPostText(parsed);
  } else {
    return {
      text: '',
      isMentioned: false,
      unsupportedType: msgType || 'unknown',
    };
  }

  let isMentioned = false;
  for (const mention of mentions) {
    const openId = mention?.id?.open_id || '';
    if (botOpenId) {
      if (openId === botOpenId) isMentioned = true;
    } else if (openId || mention?.key) {
      isMentioned = true;
    }
  }

  // Strip Feishu mention placeholder tokens (@_user_1, etc.)
  for (const mention of mentions) {
    if (mention?.key) {
      text = text.replace(new RegExp(escapeRegExp(String(mention.key)), 'g'), ' ');
    }
  }

  text = text.replace(/\s+/g, ' ').trim();
  // Preserve multi-line formatting when post had newlines: redo clean without collapsing newlines
  if (msgType === 'text' && typeof parsed?.text === 'string') {
    let clean = parsed.text;
    for (const mention of mentions) {
      if (mention?.key) {
        clean = clean.replace(new RegExp(escapeRegExp(String(mention.key)), 'g'), ' ');
      }
    }
    text = clean
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .trim();
  } else if (msgType === 'post') {
    let clean = extractPostText(parsed);
    for (const mention of mentions) {
      if (mention?.key) {
        clean = clean.replace(new RegExp(escapeRegExp(String(mention.key)), 'g'), ' ');
      }
    }
    text = clean
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  return {
    text,
    isMentioned,
    unsupportedType: '',
  };
}

export function chunkMarkdown(text, maxChars = 10000) {
  const input = String(text || '').trim();
  if (!input) return [''];
  if (input.length <= maxChars) return [input];

  const chunks = [];
  let remaining = input;

  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf('\n\n', maxChars);
    if (splitAt < maxChars * 0.4) {
      splitAt = remaining.lastIndexOf('\n', maxChars);
    }
    if (splitAt < maxChars * 0.4) {
      splitAt = maxChars;
    }

    let slice = remaining.slice(0, splitAt).trimEnd();
    remaining = remaining.slice(splitAt).trimStart();

    // Balance any open fenced code block across chunks
    const fenceMatches = slice.match(/^```[^\n]*/gm) || [];
    let currentFence = '';
    for (const marker of fenceMatches) {
      if (currentFence) {
        currentFence = '';
      } else {
        currentFence = marker;
      }
    }
    if (currentFence) {
      slice += '\n```';
      remaining = `${currentFence}\n${remaining}`;
    }

    chunks.push(slice);
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

const STATUS_TEMPLATE = {
  running: 'blue',
  done: 'green',
  error: 'red',
  info: 'grey',
};

export function buildStatusCard({ title = 'Antigravity', status = 'info', body = '', footer = '' } = {}) {
  const template = STATUS_TEMPLATE[status] || 'grey';
  const elements = [
    {
      tag: 'markdown',
      content: String(body || ''),
    },
  ];

  if (footer) {
    elements.push({
      tag: 'markdown',
      content: `<font color="grey">${String(footer)}</font>`,
    });
  }

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
    },
    header: {
      template,
      title: {
        tag: 'plain_text',
        content: String(title),
      },
    },
    body: {
      elements,
    },
  };
}
