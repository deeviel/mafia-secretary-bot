const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');
const { currentMafiaChannel, discardExpiredCountdowns, isExpectedVoiceChannel, transcodeCountdown } = require('../src/lib/announcements.ts');
const { eventStartText } = require('../src/lib/eventText.ts');
const { expandSpeechSlang } = require('../src/lib/speechPronunciation.ts');

test('only uses a unique connected Mafia channel', () => {
  assert.equal(currentMafiaChannel([
    { name: 'Other', channelId: 'other' },
    { name: 'Mafia', channelId: 'mafia' }
  ]), 'mafia');
  assert.equal(currentMafiaChannel([{ name: 'Mafia', channelId: null }]), undefined);
  assert.equal(currentMafiaChannel([
    { name: 'Mafia', channelId: 'one' },
    { name: 'Mafia', channelId: 'two' }
  ]), undefined);
});

test('expired countdowns fail instead of playing late; other speech remains queued', () => {
  const errors = [];
  const queue = [
    { expiresAt: 1000, onFailure: error => errors.push(error) },
    { expiresAt: 2000, onFailure: error => errors.push(error) },
    { name: 'ordinary speech' }
  ];
  discardExpiredCountdowns(queue, 2000);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /missed its scheduled time/);
  assert.deepEqual(queue, [{ name: 'ordinary speech' }]);
});

test('audio is not played when the voice connection changes channels', () => {
  const connection = { state: { status: 'ready' }, joinConfig: { channelId: 'original' } };
  assert.equal(isExpectedVoiceChannel(connection, 'original'), true);
  assert.equal(isExpectedVoiceChannel(connection, 'other'), false);
  connection.state.status = 'disconnected';
  assert.equal(isExpectedVoiceChannel(connection, 'original'), false);
  assert.equal(isExpectedVoiceChannel(undefined, 'original'), false);
});

test('event start is announced before the configured message', () => {
  assert.equal(eventStartText('  Boss Meeting ', ' Clear comms. '), 'Boss Meeting is starting now. Clear comms.');
  assert.equal(eventStartText('Meeting', ''), 'Meeting is starting now.');
});

test('expands common Filipino chat spellings only for Filipino speech', () => {
  assert.equal(expandSpeechSlang('Musta, ndi pwede sakin dba?', 'tl'), 'kumusta, hindi puwede sa akin di ba?');
  assert.equal(expandSpeechSlang('wag lng diko alam', 'fil'), 'huwag lang hindi ko alam');
  assert.equal(expandSpeechSlang('Musta, ndi pwede sakin dba?', 'en'), 'Musta, ndi pwede sakin dba?');
});

test('countdown conversion removes leading silence and fits within one second', async () => {
  const source = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=1.5', '-af', 'volume=0:enable=lt(t\\,0.5)',
    '-f', 'wav', 'pipe:1'
  ]);
  assert.equal(source.status, 0, source.stderr.toString());
  const ogg = await transcodeCountdown(ffmpeg, source.stdout);
  const pcm = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 's16le', '-ar', '48000', '-ac', '1', 'pipe:1'
  ], { input: ogg });
  assert.equal(pcm.status, 0, pcm.stderr.toString());
  assert.ok(pcm.stdout.length / 2 / 48000 <= 0.9, 'countdown clip must fit in one second');
  const firstAudibleSample = Array.from({ length: Math.min(4800, pcm.stdout.length / 2) }, (_, i) =>
    Math.abs(pcm.stdout.readInt16LE(i * 2))).findIndex(sample => sample > 200);
  assert.ok(firstAudibleSample >= 0 && firstAudibleSample < 2400, 'leading silence must be under 50ms');
});
