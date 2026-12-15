const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');
const { createAudioResource, StreamType } = require('@discordjs/voice');
const { transcodeSpeech } = require('../src/lib/announcements.ts');
const { splitSpeechSentences, streamSpeechChunks } = require('../src/lib/speechStreaming.ts');

test('splits long speech without splitting common titles or dropping words', () => {
  const text = `Dr. Smith is here. Time is 2.5 seconds! ${'long '.repeat(50)}Done?`;
  const chunks = splitSpeechSentences(text);
  assert.equal(chunks[0], 'Dr. Smith is here.');
  assert.equal(chunks[1], 'Time is 2.5 seconds!');
  assert.ok(chunks.every(chunk => chunk.length <= 180));
  assert.equal(chunks.join(' '), text.replace(/\s+/g, ' ').trim());
});

test('streams the first chunk before the next is generated and reports later failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-stream-test-'));
  try {
    const source = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3',
      '-f', 'wav', 'pipe:1'
    ]);
    assert.equal(source.status, 0, source.stderr.toString());
    const file = path.join(dir, 'part.ogg');
    fs.writeFileSync(file, await transcodeSpeech(ffmpeg, source.stdout));
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    const requested = [];
    const stream = streamSpeechChunks(ffmpeg, file, ['second', 'third'], text => {
      requested.push(text);
      return text === 'second' ? delayed : Promise.resolve(file);
    });
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.ok(first.value.length > 0);
    assert.deepEqual(requested, ['second']);
    release(file);
    const buffers = [first.value];
    for await (const chunk of iterator) buffers.push(chunk);
    assert.deepEqual(requested, ['second', 'third']);
    const duration = Buffer.concat(buffers).length / (48000 * 2 * 2);
    assert.ok(duration > 1.9 && duration < 2.1, `unexpected combined duration ${duration}`);

    const resource = createAudioResource(streamSpeechChunks(ffmpeg, file, ['second'], async () => file), {
      inputType: StreamType.Raw
    });
    let packets = 0;
    for await (const packet of resource.playStream) if (packet.length) packets++;
    assert.ok(packets > 20, 'Discord receives Opus packets from the streamed PCM');

    const slow = streamSpeechChunks(ffmpeg, file, ['second'], () =>
      new Promise(resolve => setTimeout(() => resolve(file), 5200)));
    let slowBytes = 0;
    for await (const chunk of slow) slowBytes += chunk.length;
    assert.ok(slowBytes / (48000 * 2 * 2) > 6, 'long generation gaps include enough silence to keep the player alive');

    const failing = streamSpeechChunks(ffmpeg, file, ['second'], async () => null);
    const failingResource = createAudioResource(failing, { inputType: StreamType.Raw });
    await assert.rejects(async () => { for await (const chunk of failingResource.playStream) void chunk; }, /later part/);

    const originalTimeout = global.setTimeout;
    try {
      global.setTimeout = (callback, delay, ...args) => originalTimeout(callback, delay === 100 ? 1 : delay, ...args);
      const stalled = streamSpeechChunks(ffmpeg, file, ['second'], () => new Promise(() => {}));
      await assert.rejects(async () => { for await (const chunk of stalled) void chunk; }, /Timed out/);
    } finally {
      global.setTimeout = originalTimeout;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
