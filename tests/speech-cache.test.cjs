const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');

test('concurrent speech requests share completed cache files', async () => {
  const originalDir = process.cwd();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-speech-test-'));
  const originalFetch = global.fetch;
  const originalSetInterval = global.setInterval;
  const originalAppend = fs.appendFileSync;
  let bot;
  try {
    global.setInterval = () => ({ unref() {} });
    fs.appendFileSync = () => {};
    bot = require('../discordBot.ts');
    fs.appendFileSync = originalAppend;
    global.setInterval = originalSetInterval;
    process.chdir(tempDir);

    const source = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'sine=frequency=440:duration=0.4', '-f', 'wav', 'pipe:1'
    ]);
    assert.equal(source.status, 0, source.stderr.toString());
    let requests = 0;
    global.fetch = async () => {
      requests++;
      await new Promise(resolve => setTimeout(resolve, 10));
      return new Response(source.stdout, { status: 200 });
    };

    for (const countdown of [true, false]) {
      requests = 0;
      const results = await Promise.all(Array.from({ length: 10 }, () =>
        bot.getOrCacheSpeechSound(countdown ? '10' : 'Hello team', 'en', true, countdown, { speechEngine: 'google' })));
      assert.equal(requests, 1);
      assert.ok(results[0]);
      assert.ok(results.every(result => result === results[0]));
      const pcm = spawnSync(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-i', results[0],
        '-f', 's16le', '-ar', '48000', '-ac', '1', 'pipe:1'
      ]);
      assert.equal(pcm.status, 0, pcm.stderr.toString());
      const duration = pcm.stdout.length / 2 / 48000;
      if (countdown) assert.ok(duration < 1);
      else assert.ok(duration > 1.4, 'ordinary speech keeps its existing padding');
    }

    requests = 0;
    const filipino = await bot.getOrCacheSpeechSound('Kumusta ka', 'fil', true, false, { speechEngine: 'kokoro' });
    assert.ok(filipino);
    assert.equal(requests, 1, 'Filipino uses Google even when Kokoro is selected');
    const sameFilipino = await bot.getOrCacheSpeechSound('Kumusta ka', 'fil', true, false, { speechEngine: 'google' });
    assert.equal(sameFilipino, filipino);
    assert.equal(requests, 1);
  } finally {
    global.fetch = originalFetch;
    global.setInterval = originalSetInterval;
    fs.appendFileSync = originalAppend;
    process.chdir(originalDir);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
