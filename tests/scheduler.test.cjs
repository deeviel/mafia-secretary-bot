const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('a just-started event does not block another event warning', async () => {
  const originalInterval = global.setInterval;
  const originalAppend = fs.appendFileSync;
  const originalNow = Date.now;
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
      Date.now = () => Date.parse('2026-12-15T04:00:00Z');
      bot.startScheduleLoop({
        events: [
          { id: 'first_event', name: 'First', time: '12:00', enabled: true, channelIds: ['1'] },
          { id: 'second', name: 'Second', time: '12:01', enabled: true, channelIds: ['1'] }
        ]
      }, { warnings: [1], voiceCountdown: false, timezone: 'Asia/Manila', voiceLang: 'en' });
      tick();
      assert.deepEqual(records.map(record => [record.eventName, record.stage]), [
        ['First', 'Event start'],
        ['Second', '1 minute warning']
      ]);
    } finally {
      historyStore.append = originalHistoryAppend;
    }
  } finally {
    global.setInterval = originalInterval;
    fs.appendFileSync = originalAppend;
    Date.now = originalNow;
  }
});

test('voice tests report that the Discord bot is offline', async () => {
  const bot = require('../discordBot.ts');
  const failures = [];
  const queued = await bot.testVoice('channel-id', 'en', { onFailure: reason => failures.push(reason) });
  assert.equal(queued, false);
  assert.deepEqual(failures, ['Discord bot is offline']);
});
