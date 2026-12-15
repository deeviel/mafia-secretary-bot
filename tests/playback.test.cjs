const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelType } = require('discord.js');

test('playback reaches each guild and countdowns are cached in playback order', async () => {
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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-playback-test-'));
  const fetched = [];
  const played = [];
  const generated = [];
  let tick;
  const connections = new Map();
  const channels = new Map();
  const guilds = new Map();

  for (const id of ['one', 'two']) {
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
      createAudioPlayer: () => {
        const player = new EventEmitter();
        player.play = () => { if (player.guildId) played.push(player.guildId); };
        return player;
      },
      createAudioResource: () => ({})
    };
    discordModule.exports = { ...originalDiscord, createDiscordClient: () => new FakeClient() };
    kokoroModule.exports = {
      ...originalKokoro,
      generateKokoro: text => { generated.push(text); return new Promise(() => {}); }
    };
    global.setInterval = (callback, delay, ...args) =>
      delay === 250 ? (tick = callback, { unref() {} })
        : delay === 6 * 60 * 60 * 1000 ? { unref() {} } : originalInterval(callback, delay, ...args);
    const bot = require('../discordBot.ts');
    process.chdir(tempDir);
    const schedule = { events: [] };
    await bot.initDiscordBot(schedule, { warnings: [], voiceCountdown: true, timezone: 'UTC', voiceLang: 'en' }, 'x'.repeat(60));

    const failures = [];
    const queued = await bot.playLocalFileInChannels('test.mp3', [
      'channel-one', 'missing', 'channel-two'
    ], { onFailure: reason => failures.push(reason) });
    assert.equal(queued, true);
    assert.deepEqual(fetched, ['channel-one', 'missing', 'channel-two']);
    assert.deepEqual(played, ['one', 'two']);
    assert.deepEqual(failures, ['Voice channel not found or inaccessible']);

    Date.now = () => Date.parse('2026-12-15T04:00:30Z');
    schedule.events = [{ id: 'event', name: 'Meeting', time: '04:01', enabled: true, channelIds: ['channel-one'] }];
    tick();
    assert.deepEqual(generated, ['ten', 'nine', 'eight', 'seven', 'six', 'five', 'four', 'three', 'two', 'one']);
  } finally {
    voiceModule.exports = originalVoice;
    discordModule.exports = originalDiscord;
    kokoroModule.exports = originalKokoro;
    global.setInterval = originalInterval;
    Date.now = originalNow;
    process.chdir(originalDir);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
