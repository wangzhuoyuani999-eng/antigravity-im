import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractLatestAssistantReply,
  extractRecentToolActivity,
  parseJsonlSafe,
  readLatestStepIndex,
  resolveTranscriptPaths,
} from '../sidecars/feishu-bridge/lib/transcript.mjs';

test('parseJsonlSafe skips empty and malformed lines without throwing', () => {
  const records = parseJsonlSafe('{"step_index":0,"type":"USER_INPUT"}\n{broken json\n\n{"step_index":1,"type":"PLANNER_RESPONSE","content":"ok"}\n');
  assert.equal(records.length, 2);
  assert.equal(records[1].content, 'ok');
});

test('resolveTranscriptPaths prioritizes transcript_full.jsonl over transcript.jsonl', () => {
  const paths = resolveTranscriptPaths(
    'conv-123',
    '/tmp/brain/conv-123/.system_generated/logs/transcript.jsonl',
    '/tmp/appdata'
  );
  assert.equal(paths[0].endsWith('transcript_full.jsonl'), true);
  assert.equal(paths[1].endsWith('transcript.jsonl'), true);
});

test('extractLatestAssistantReply prefers transcript_full.jsonl over truncated transcript.jsonl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-transcript-'));
  try {
    const logsDir = join(dir, 'brain', 'conv-1', '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const truncatedPath = join(logsDir, 'transcript.jsonl');
    const fullPath = join(logsDir, 'transcript_full.jsonl');

    writeFileSync(
      truncatedPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: 'short...\n<truncated 1000 bytes>',
          truncated_fields: ['content'],
        }),
      ].join('\n'),
      'utf8'
    );

    writeFileSync(
      fullPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: 'Full untruncated assistant answer!',
          model: 'gemini-4-neon-high',
        }),
      ].join('\n'),
      'utf8'
    );

    const paths = resolveTranscriptPaths('conv-1', truncatedPath, dir);
    const reply = await extractLatestAssistantReply(paths, {
      afterStepIndex: -1,
      retryCount: 1,
      retryDelayMs: 0,
    });

    assert.equal(reply?.content, 'Full untruncated assistant answer!');
    assert.equal(reply?.model, 'gemini-4-neon-high');
    assert.equal(reply?.stepIndex, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractLatestAssistantReply filters by afterStepIndex and skips tool-only steps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-im-turn-'));
  try {
    const fullPath = join(dir, 'transcript_full.jsonl');
    writeFileSync(
      fullPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'turn 1' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'answer 1' }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: 'turn 2' }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: {} }],
        }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'tool stdout' }),
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', content: 'answer 2' }),
      ].join('\n'),
      'utf8'
    );

    assert.equal(readLatestStepIndex([fullPath]), 5);
    assert.deepEqual(extractRecentToolActivity([fullPath], 1), ['run_command']);

    const reply = await extractLatestAssistantReply([fullPath], {
      afterStepIndex: 1,
      retryCount: 1,
      retryDelayMs: 0,
    });
    assert.equal(reply?.content, 'answer 2');
    assert.equal(reply?.stepIndex, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
