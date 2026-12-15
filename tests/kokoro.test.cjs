const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const threads = require('node:worker_threads');
const ffmpeg = require('ffmpeg-static');

test('Kokoro cache separates engines and voices and recovers after worker failure', async () => {
  const source = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=0.4', '-f', 'wav', 'pipe:1'
  ]);
  assert.equal(source.status, 0, source.stderr.toString());
  const originalWorker = threads.Worker;
  const originalInterval = global.setInterval;
  const originalAppend = fs.appendFileSync;
  const originalFetch = global.fetch;
  const originalDir = process.cwd();
  const originalEntry = process.argv[1];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-kokoro-test-'));
  let requests = 0;
  let workerCount = 0;
  let failNext = false;
  class FakeWorker extends EventEmitter {
    constructor() { super(); workerCount++; }
    ref() {}
    unref() {}
    terminate() { return Promise.resolve(0); }
    postMessage() {
      requests++;
      queueMicrotask(() => {
        if (failNext) {
          failNext = false;
          this.emit('error', new Error('inference failed'));
        } else {
          const bytes = source.stdout;
          this.emit('message', { audio: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
        }
      });
    }
  }
  try {
    global.setInterval = (callback, delay, ...args) =>
      delay === 6 * 60 * 60 * 1000 ? { unref() {} } : originalInterval(callback, delay, ...args);
    const bot = require('../discordBot.ts');
    threads.Worker = FakeWorker;
    fs.appendFileSync = originalAppend;
    global.setInterval = originalInterval;
    process.chdir(tempDir);
    process.argv[1] = path.join(tempDir, 'process-manager.js');
    global.fetch = async () => new Response(source.stdout, { status: 200 });

    const heart = { speechEngine: 'kokoro', kokoroVoice: 'af_heart' };
    const bella = { speechEngine: 'kokoro', kokoroVoice: 'af_bella' };
    const google = { speechEngine: 'google', kokoroVoice: 'af_heart' };
    const concurrent = await Promise.all(Array.from({ length: 5 }, () =>
      bot.getOrCacheSpeechSound('Hello team', 'en', true, false, heart)));
    assert.ok(concurrent[0]);
    assert.ok(concurrent.every(file => file === concurrent[0]));
    assert.equal(requests, 1);
    const otherVoice = await bot.getOrCacheSpeechSound('Hello team', 'en', true, false, bella);
    const otherEngine = await bot.getOrCacheSpeechSound('Hello team', 'en', true, false, google);
    assert.notEqual(otherVoice, concurrent[0]);
    assert.notEqual(otherEngine, concurrent[0]);
    assert.equal(requests, 2);

    failNext = true;
    assert.equal(await bot.getOrCacheSpeechSound('Different message', 'en', true, false, heart), null);
    assert.ok(await bot.getOrCacheSpeechSound('Different message', 'en', true, false, heart));
    assert.equal(workerCount, 2);
  } finally {
    threads.Worker = originalWorker;
    global.setInterval = originalInterval;
    fs.appendFileSync = originalAppend;
    global.fetch = originalFetch;
    process.chdir(originalDir);
    process.argv[1] = originalEntry;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
