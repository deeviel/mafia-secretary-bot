const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelType } = require('discord.js');

test('scheduled channels join early, playback reaches each guild, and countdowns cache in order', async () => {
  const voicePath = require.resolve('@discordjs/voice');
  const voice = require(voicePath);
  const voiceModule = require.cache[voicePath];
  const discordModulePath = require.resolve('../src/lib/discordClient.ts');
  require(discordModulePath);
  const discordModule = require.cache[discordModulePath];
  const kokoroModulePath = require.resolve('../src/lib/kokoro.ts');
  require(kokoroModulePath);
  const kokoroModule = require.cache[kokoroModulePath];
  const originalVoice = voiceModule.exports;
  const originalDiscord = discordModule.exports;
  const originalKokoro = kokoroModule.exports;
  const originalInterval = global.setInterval;
  const originalNow = Date.now;
  const originalDir = process.cwd();
  const originalDefault = process.env.DISCORD_VOICE_CHANNEL_ID;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-playback-test-'));
  const fetched = [];
  const played = [];
  const generated = [];
  const joined = [];
  const timeline = [];
  let releaseSecond;
  const secondReady = new Promise(resolve => { releaseSecond = resolve; });
  let resolveFirstData;
  let resolveStreamDone;
  const firstData = new Promise(resolve => { resolveFirstData = resolve; });
  const streamDone = new Promise(resolve => { resolveStreamDone = resolve; });
  const sample = spawnSync(require('ffmpeg-static'), [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3',
    '-f', 'wav', 'pipe:1'
  ]);
  assert.equal(sample.status, 0, sample.stderr.toString());
  let tick;
  const connections = new Map();
  const channels = new Map();
  const guilds = new Map();

  for (const id of ['one', 'two', 'three']) {
    const guild = { id, name: id, commands: { set: async () => {} } };
    const channel = { id: `channel-${id}`, name: id, type: ChannelType.GuildVoice, guild };
    guilds.set(id, guild);
    channels.set(channel.id, channel);
    connections.set(id, {
      state: { status: voice.VoiceConnectionStatus.Ready },
      joinConfig: { channelId: channel.id },
      subscribe(player) { player.guildId = id; }
    });
  }

  class FakeClient extends EventEmitter {
    constructor() {
      super();
      this.user = { tag: 'test-bot' };
      this.guilds = { cache: guilds };
      this.channels = { fetch: async id => { fetched.push(id); return channels.get(id); } };
      this.application = { commands: { create: async () => {} } };
    }
    login() { queueMicrotask(() => this.emit('ready')); return Promise.resolve('ok'); }
    destroy() {}
  }

  try {
    voiceModule.exports = {
      ...voice,
      getVoiceConnection: guildId => connections.get(guildId),
      joinVoiceChannel: ({ guildId, channelId }) => {
        joined.push(channelId);
        const connection = new EventEmitter();
        connection.state = { status: voice.VoiceConnectionStatus.Connecting };
        connection.joinConfig = { channelId };
        connection.subscribe = player => { player.guildId = guildId; };
        connections.set(guildId, connection);
        return connection;
      },
      entersState: async connection => {
        connection.state.status = voice.VoiceConnectionStatus.Ready;
        return connection;
      },
      createAudioPlayer: () => {
        const player = new EventEmitter();
        player.play = resource => {
          if (player.guildId) {
            played.push(player.guildId);
            timeline.push([Date.now(), resource.path]);
            player.emit(voice.AudioPlayerStatus.Playing);
            if (resource.stream) {
              resource.stream.once('data', () => resolveFirstData());
              resource.stream.once('end', () => {
                player.emit(voice.AudioPlayerStatus.Idle);
                resolveStreamDone();
              });
              resource.stream.once('error', error => player.emit('error', error));
              resource.stream.resume();
            } else {
              setImmediate(() => player.emit(voice.AudioPlayerStatus.Idle));
            }
          }
        };
        return player;
      },
      createAudioResource: (input, options) => {
        if (options.inputType === voice.StreamType.Raw) return { stream: input };
        const resource = { path: typeof input === 'string' ? input : input.path };
        if (typeof input !== 'string') input.destroy();
        return resource;
      }
    };
    discordModule.exports = { ...originalDiscord, createDiscordClient: () => new FakeClient() };
    kokoroModule.exports = {
      ...originalKokoro,
      generateKokoro: async text => {
        generated.push(text);
        if (text === 'Second sentence.') await secondReady;
        return sample.stdout;
      }
    };
    global.setInterval = (callback, delay, ...args) =>
      delay === 250 ? (tick = callback, { unref() {} })
        : delay === 6 * 60 * 60 * 1000 ? { unref() {} } : originalInterval(callback, delay, ...args);
    const bot = require('../discordBot.ts');
    process.chdir(tempDir);
    const schedule = { events: [] };
    await bot.initDiscordBot(schedule, { warnings: [90], voiceCountdown: true, timezone: 'UTC', voiceLang: 'en' }, 'x'.repeat(60));

    Date.now = () => Date.parse('2026-12-15T04:00:30Z');
    connections.delete('two');
    connections.delete('three');
    schedule.events = [
      { id: 'event', name: 'Meeting', time: '04:01', enabled: true, channelIds: ['channel-one'] },
      { id: 'later', name: 'Later', time: '04:55', enabled: true, channelIds: ['channel-two'] },
      { id: 'long', name: 'Long', time: '05:34', enabled: true, channelIds: ['channel-three'] }
    ];
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(joined, ['channel-two', 'channel-three'], 'later events join before their warnings, including warnings over one hour');
    assert.equal(connections.get('two').state.status, voice.VoiceConnectionStatus.Ready);
    assert.equal(connections.get('three').state.status, voice.VoiceConnectionStatus.Ready);
    assert.deepEqual(generated.slice(0, 10), ['ten', 'nine', 'eight', 'seven', 'six', 'five', 'four', 'three', 'two', 'one']);
    const clips = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      bot.getOrCacheSpeechSound(String(10 - i), 'en', true, true)));
    await Promise.all(['Meeting', 'Later', 'Long'].flatMap(name => [
      bot.getOrCacheSpeechSound(`Reminder: ${name} starts in 90 minutes.`, 'en', true),
      bot.getOrCacheSpeechSound(`${name} is starting now. Clear comms and chat and get that win.`, 'en', true)
    ]));
    let now = Date.parse('2026-12-15T04:00:50Z');
    Date.now = () => now;
    for (let i = 0; i < 10; i++) {
      tick();
      await new Promise(resolve => setTimeout(resolve, 20));
      now += 1000;
    }
    assert.deepEqual(timeline.map(([time, file]) => [time, file]), clips.map((file, i) =>
      [Date.parse('2026-12-15T04:00:50Z') + i * 1000, file]));

    played.length = 0;
    timeline.length = 0;
    bot.configureSpeech({ speechEngine: 'kokoro', kokoroVoice: 'af_heart' });
    const streamed = await bot.playAudioInVoiceChannels(
      'First sentence. Second sentence. Third sentence.', ['channel-one'], 'en', false, { streamLongSpeech: true }
    );
    assert.equal(streamed, true);
    await firstData;
    assert.ok(generated.includes('Second sentence.'), 'the next sentence is generated while the first plays');
    assert.ok(!generated.includes('Third sentence.'), 'later sentences have not finished before playback starts');
    assert.equal(await bot.playLocalFileInChannels('test.mp3', ['channel-one']), true);
    assert.deepEqual(played, ['one'], 'other speech waits until the entire streamed message finishes');
    releaseSecond();
    await streamDone;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(generated.includes('Third sentence.'));
    assert.deepEqual(played, ['one', 'one']);
    await new Promise(resolve => setTimeout(resolve, 300));
    played.length = 0;
    timeline.length = 0;
    fetched.length = 0;

    const failures = [];
    const queued = await bot.playLocalFileInChannels('test.mp3', [
      'channel-one', 'missing', 'channel-two'
    ], { onFailure: reason => failures.push(reason) });
    assert.equal(queued, true);
    assert.deepEqual(fetched, ['channel-one', 'missing', 'channel-two']);
    assert.deepEqual(played, ['one', 'two']);
    assert.deepEqual(failures, ['Voice channel not found or inaccessible']);

    delete process.env.DISCORD_VOICE_CHANNEL_ID;
    const unassignedFailures = [];
    assert.equal(await bot.playLocalFileInChannels('test.mp3', [], { onFailure: reason => unassignedFailures.push(reason) }), false);
    assert.match(unassignedFailures[0], /No voice channel assigned/);
    process.env.DISCORD_VOICE_CHANNEL_ID = 'channel-one';
    assert.equal(await bot.playLocalFileInChannels('test.mp3', []), true);

  } finally {
    voiceModule.exports = originalVoice;
    discordModule.exports = originalDiscord;
    kokoroModule.exports = originalKokoro;
    global.setInterval = originalInterval;
    Date.now = originalNow;
    if (originalDefault === undefined) delete process.env.DISCORD_VOICE_CHANNEL_ID;
    else process.env.DISCORD_VOICE_CHANNEL_ID = originalDefault;
    process.chdir(originalDir);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
