const test = require('node:test');
const assert = require('node:assert/strict');
const { GatewayIntentBits, ChannelType } = require('discord.js');
const { createDiscordClient } = require('../src/lib/discordClient.ts');

test('message commands across four guilds are delivered without retaining message history', () => {
  const client = createDiscordClient([
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates
  ]);
  try {
    const received = [];
    client.on('messageCreate', message => received.push(message.content));

    for (let server = 0; server < 4; server++) {
      const guild = client.guilds._add({
        id: String(100000000000000000n + BigInt(server)), name: 'test', roles: []
      });
      const channel = client.channels._add({
        id: String(200000000000000000n + BigInt(server)),
        guild_id: guild.id, type: ChannelType.GuildText, name: 'test'
      }, guild);

      for (let i = 0; i < 250; i++) {
        client.actions.MessageCreate.handle({
          id: String(300000000000000000n + BigInt(server * 250 + i)),
          channel_id: channel.id,
          guild_id: guild.id,
          author: { id: '400000000000000000', username: 'tester', discriminator: '0' },
          content: i === 249 ? '!ss hello' : 'ordinary message',
          timestamp: new Date().toISOString(),
          attachments: [], embeds: [], mentions: [], mention_roles: [],
          pinned: false, type: 0, tts: false, mention_everyone: false
        });
      }

      assert.equal(channel.messages.cache.size, 0);
      assert.equal(client.guilds.cache.get(guild.id), guild);
      assert.equal(client.channels.cache.get(channel.id), channel);
    }

    assert.equal(received.length, 1000);
    assert.equal(received.filter(content => content === '!ss hello').length, 4);
  } finally {
    client.destroy();
  }
});
