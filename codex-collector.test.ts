import { sampleModelUsage } from './model-collector';
import { test, expect } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sampleCodexUsage } from './codex-collector';
import { openDb } from './db';

test('Codex usage resumes on a complete line and survives archive, rename and retry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ct-rollout-'));
  const config = join(root, 'config.json'), dbPath = join(root, 'usage.db');
  const id = crypto.randomUUID();
  const file = join(root, 'sessions', 'rollout-date-' + id + '.jsonl');
  const archived = join(root, 'archived_sessions', 'renamed.jsonl');
  const count = (n: number) => JSON.stringify({ type: 'event_msg', timestamp: '2026-01-01T10:00:00Z',
    payload: { type: 'token_count', info: { total_token_usage: { output_tokens: n } } } });
  try {
    mkdirSync(join(root, 'sessions'));
    mkdirSync(join(root, 'archived_sessions'));
    writeFileSync(config, JSON.stringify({ owner: 'test', db: dbPath, codexHome: root, dataDir: join(root, 'empty') }));
    await sampleModelUsage(config);
    writeFileSync(file, JSON.stringify({type: 'session_meta', payload: { id, data: 'x'.repeat(9000) }}) +
      '\n' + count(4) + '\n' + count(8));
    const check = async (total: number) => {
      await sampleCodexUsage(config);
      const db = openDb(dbPath);
      try { expect(db.query('SELECT total FROM cumulative').all()).toEqual([{total}]); }
      finally { db.close(); }
    };
    await check(4);
    appendFileSync(file, '\n');
    await check(8);
    await check(8);
    renameSync(file, archived);
    appendFileSync(archived, count(8) + '\n' + count(11) + '\n');
    await check(11);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
