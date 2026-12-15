const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { HistoryStore } = require('../src/lib/history.ts');

test('history survives reopening, honors the 30-day cutoff, and cleans only its own files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mafia-history-test-'));
  try {
    const now = Date.parse('2026-12-15T12:00:00Z');
    const store = new HistoryStore(dir);
    const event = (id, ageDays) => ({
      id, timestamp: new Date(now - ageDays * 86400000).toISOString(),
      scheduledFor: new Date(now).toISOString(), eventName: 'Briefing',
      stage: 'Event start', status: 'failed', error: 'Offline'
    });
    await store.append('announcements', event('old', 31));
    await store.append('announcements', event('recent', 1));
    await store.append('announcements', event('newest', 0));
    await store.append('memory', {
      timestamp: new Date(now).toISOString(), hostUsedBytes: 10,
      hostTotalBytes: 20, processRssBytes: 3, processHeapUsedBytes: 1
    });
    await fs.writeFile(path.join(dir, 'unrelated.txt'), 'keep');
    const reopened = new HistoryStore(dir);
    assert.deepEqual((await reopened.read('announcements', 100, now)).map(record => record.id), ['newest', 'recent']);
    assert.deepEqual((await reopened.read('announcements', 1, now, 1)).map(record => record.id), ['recent']);
    assert.equal((await reopened.read('memory', 100, now))[0].processRssBytes, 3);
    await reopened.cleanup(now);
    assert.equal(await fs.readFile(path.join(dir, 'unrelated.txt'), 'utf8'), 'keep');
    assert.ok(!(await fs.readdir(dir)).includes('announcements-2026-11-14.jsonl'));
    assert.ok((await fs.readdir(dir)).includes('announcements-2026-12-14.jsonl'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
