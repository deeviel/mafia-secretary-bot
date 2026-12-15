const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('a just-started event does not block another event warning', async () => {
  const originalInterval = global.setInterval;
  const originalAppend = fs.appendFileSync;
  const originalNow = Date.now;
  const originalFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  let tick;
  try {
    global.setInterval = () => ({ unref() {} });
    fs.appendFileSync = () => {};
    const bot = require('../discordBot.ts');
    const { historyStore } = require('../src/lib/history.ts');
    const originalHistoryAppend = historyStore.append;
    const records = [];
    try {
      historyStore.append = async (kind, record) => { records.push(record); };
      global.setInterval = callback => { tick = callback; return 1; };
      let now = Date.parse('2026-12-15T04:00:00Z');
      let offsetReads = 0;
      Date.now = () => now;
      Intl.DateTimeFormat.prototype.formatToParts = function (...args) {
        offsetReads++;
        return originalFormatToParts.apply(this, args);
      };
      const settings = { warnings: [1], voiceCountdown: false, timezone: 'Asia/Manila', voiceLang: 'en' };
      bot.startScheduleLoop({
        events: [
          { id: 'first_event', name: 'First', time: '12:00', enabled: true, channelIds: ['1'] },
          { id: 'second', name: 'Second', time: '12:01', enabled: true, channelIds: ['1'] }
        ]
      }, settings);
      tick();
      assert.deepEqual(records.map(record => [record.eventName, record.stage]), [
        ['First', 'Event start'],
        ['Second', '1 minute warning']
      ]);
      tick();
      tick();
      assert.equal(offsetReads, 2, 'timezone offset is reused within the same second');
      now += 1000;
      tick();
      assert.equal(offsetReads, 4, 'timezone offset is recalculated on the next second');
      settings.timezone = 'UTC';
      tick();
      assert.equal(offsetReads, 6, 'timezone changes invalidate the cached offset');
    } finally {
      historyStore.append = originalHistoryAppend;
    }
  } finally {
    global.setInterval = originalInterval;
    fs.appendFileSync = originalAppend;
    Date.now = originalNow;
    Intl.DateTimeFormat.prototype.formatToParts = originalFormatToParts;
  }
});

test('voice tests report that the Discord bot is offline', async () => {
  const bot = require('../discordBot.ts');
  const failures = [];
  const queued = await bot.testVoice('channel-id', 'en', { onFailure: reason => failures.push(reason) });
  assert.equal(queued, false);
  assert.deepEqual(failures, ['Discord bot is offline']);
});
