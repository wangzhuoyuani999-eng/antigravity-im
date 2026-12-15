import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStatusCard,
  chunkMarkdown,
  extractMessageText,
} from '../sidecars/feishu-bridge/lib/feishu-format.mjs';

test('extractMessageText parses plain text and strips bot @mention placeholder', () => {
  const res = extractMessageText(
    {
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1  帮我看看   test.mjs  ' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_123' }, name: 'Antigravity' }],
    },
    'ou_bot_123'
  );
  assert.equal(res.isMentioned, true);
  assert.equal(res.text, '帮我看看 test.mjs');
  assert.equal(res.unsupportedType, '');
});

test('extractMessageText distinguishes mention of another user vs bot', () => {
  const res = extractMessageText(
    {
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 你好' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_someone_else' }, name: 'Alice' }],
    },
    'ou_bot_123'
  );
  assert.equal(res.isMentioned, false);
});

test('extractMessageText parses Feishu post rich-text messages', () => {
  const res = extractMessageText(
    {
      message_type: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '问题排查',
          content: [
            [
              { tag: 'at', user_id: 'ou_bot_123', user_name: 'Bot' },
              { tag: 'text', text: ' @_user_1 请检查 ' },
              { tag: 'a', text: '文档', href: 'https://example.com' },
            ],
          ],
        },
      }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_123' } }],
    },
    'ou_bot_123'
  );
  assert.equal(res.isMentioned, true);
  assert.match(res.text, /问题排查/);
  assert.match(res.text, /\[文档\]\(https:\/\/example\.com\)/);
});

test('extractMessageText supports camelCase messageType from feishuChannel events', () => {
  const res = extractMessageText(
    {
      messageType: 'text',
      content: JSON.stringify({ text: 'hello camelCase' }),
      mentions: [],
    },
    'ou_bot_123'
  );
  assert.equal(res.text, 'hello camelCase');
  assert.equal(res.unsupportedType, '');
});

test('extractMessageText flags unsupported message types', () => {
  const res = extractMessageText({ message_type: 'image', content: '{"image_key":"img_1"}' });
  assert.equal(res.unsupportedType, 'image');
});

test('chunkMarkdown splits long replies and balances fenced code blocks', () => {
  const codeBlock = '```js\n' + 'const x = 1;\n'.repeat(40) + '```';
  const chunks = chunkMarkdown(codeBlock, 180);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    const fences = (chunk.match(/```/g) || []).length;
    assert.equal(fences % 2, 0, `Unbalanced code fence in chunk:\n${chunk}`);
  }
});

test('buildStatusCard constructs Schema 2.0 card with expected template', () => {
  const card = buildStatusCard({
    title: '完成',
    status: 'done',
    body: '**OK**',
    footer: 'footer note',
  });
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'green');
  assert.equal(card.body.elements.length, 2);
});
