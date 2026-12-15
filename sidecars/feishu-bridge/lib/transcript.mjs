import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export function resolveTranscriptPaths(
  conversationId,
  hookTranscriptPath = '',
  appDataDir = ''
) {
  const candidates = [];
  const seen = new Set();
  const push = (p) => {
    const clean = String(p || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      candidates.push(clean);
    }
  };

  if (hookTranscriptPath) {
    const base = basename(hookTranscriptPath);
    if (base === 'transcript.jsonl') {
      push(join(dirname(hookTranscriptPath), 'transcript_full.jsonl'));
    }
    push(hookTranscriptPath);
  }

  if (conversationId) {
    const baseAppDir =
      String(appDataDir || '').trim() ||
      String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim() ||
      join(homedir(), '.gemini', 'antigravity');
    const logsDir = join(baseAppDir, 'brain', conversationId, '.system_generated', 'logs');
    push(join(logsDir, 'transcript_full.jsonl'));
    push(join(logsDir, 'transcript.jsonl'));
  }

  return candidates;
}

export function parseJsonlSafe(text) {
  const records = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        records.push(parsed);
      }
    } catch {
      // Ignore partial or malformed lines
    }
  }
  return records;
}

function readRecordsFromCandidates(paths) {
  for (const filePath of paths) {
    try {
      if (!existsSync(filePath)) continue;
      const content = readFileSync(filePath, 'utf8');
      if (!content.trim()) continue;
      return parseJsonlSafe(content);
    } catch {
      // Try next candidate
    }
  }
  return [];
}

export function readLatestStepIndex(paths) {
  const records = readRecordsFromCandidates(paths);
  let maxIdx = -1;
  for (const rec of records) {
    if (typeof rec.step_index === 'number' && rec.step_index > maxIdx) {
      maxIdx = rec.step_index;
    }
  }
  return maxIdx;
}

export function extractRecentToolActivity(paths, afterStepIndex = -1) {
  const records = readRecordsFromCandidates(paths);
  const tools = [];
  for (const rec of records) {
    const idx = typeof rec.step_index === 'number' ? rec.step_index : -1;
    if (idx <= afterStepIndex) continue;
    if (rec.type === 'PLANNER_RESPONSE' && Array.isArray(rec.tool_calls)) {
      for (const tc of rec.tool_calls) {
        if (tc?.name) tools.push(String(tc.name));
      }
    }
  }
  return tools;
}

function tryExtractOnce(paths, afterStepIndex) {
  const records = readRecordsFromCandidates(paths);
  if (records.length === 0) return null;

  let boundaryIndex = afterStepIndex;
  for (const rec of records) {
    const idx = typeof rec.step_index === 'number' ? rec.step_index : -1;
    if (idx > afterStepIndex && rec.type === 'USER_INPUT') {
      boundaryIndex = idx;
    }
  }

  let latest = null;
  for (const rec of records) {
    const idx = typeof rec.step_index === 'number' ? rec.step_index : -1;
    if (idx <= boundaryIndex) continue;
    if (rec.type === 'PLANNER_RESPONSE' && typeof rec.content === 'string' && rec.content.trim()) {
      latest = {
        content: rec.content,
        stepIndex: idx,
        model: rec.model || '',
        createdAt: rec.created_at || '',
        truncated:
          Array.isArray(rec.truncated_fields) && rec.truncated_fields.includes('content'),
      };
    }
  }

  return latest;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function extractLatestAssistantReply(
  paths,
  { afterStepIndex = -1, retryCount = 5, retryDelayMs = 300 } = {}
) {
  const attempts = Math.max(1, retryCount);
  for (let i = 0; i < attempts; i++) {
    const result = tryExtractOnce(paths, afterStepIndex);
    if (result) return result;
    if (i < attempts - 1 && retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
  }
  return null;
}
