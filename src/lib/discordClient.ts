import { Client, GatewayIntentBits, Options } from 'discord.js';

export function createDiscordClient(intents: GatewayIntentBits[]): Client {
  return new Client({
    intents,
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0
    })
  });
}
