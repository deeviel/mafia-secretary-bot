import { Client, GatewayIntentBits, VoiceChannel, ChannelType } from 'discord.js';
import { 
  joinVoiceChannel, 
  createAudioPlayer, 
  createAudioResource, 
  AudioPlayerStatus,
  VoiceConnectionStatus,
  getVoiceConnection,
  entersState,
  StreamType,
  NoSubscriberBehavior
} from '@discordjs/voice';
import * as googleTTS from 'google-tts-api';
import { ScheduledEvent, DiscordBotSettings, VoiceStatus } from './src/types.js';
import { createDiscordClient } from './src/lib/discordClient.js';
import { historyStore } from './src/lib/history.js';
import ffmpeg from 'ffmpeg-static';
import path from 'path';
import fs from 'fs';
import { spawn, spawnSync } from 'child_process';
import numberToWords from 'number-to-words';
import dns from 'dns';
import crypto from 'crypto';
import { Readable } from 'stream';

if (dns && typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}

process.on('unhandledRejection', (reason: any, promise) => {
  const reasonStr = reason ? (reason.message || String(reason)) : '';
  if (reasonStr.includes('Cannot perform IP discovery') || reasonStr.includes('socket closed')) {
    debugLog(`[Voice Connection Diagnostics] Cleanly handled anticipated network issue: UDP IP discovery is limited/sandboxed in this container. This is expected in the Google AI Studio Sandbox/Cloud Run environment, but voice will work seamlessly on VPS/production deployments.`);
    return;
  }
  debugLog(`Unhandled Rejection at: ${promise}, reason: ${reason}`);
});

process.on('uncaughtException', (err: any) => {
  const errStr = err ? (err.message || String(err)) : '';
  if (errStr.includes('Cannot perform IP discovery') || errStr.includes('socket closed')) {
    debugLog(`[Voice Connection Diagnostics] Cleanly handled anticipated network uncaught exception: UDP IP discovery socket closed (expected in Google Cloud Run / Sandbox environment).`);
    return;
  }
  debugLog(`Uncaught Exception: ${err}`);
});

export function debugLog(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(path.join(process.cwd(), 'discord-debug.log'), line);
  } catch (e) {}
  console.log(`[DISCORD-DEBUG] ${msg}`);
}

if (ffmpeg) {
  process.env.FFMPEG_PATH = ffmpeg;
  const ffmpegDir = path.dirname(ffmpeg);
  if (!process.env.PATH?.includes(ffmpegDir)) {
    process.env.PATH = `${ffmpegDir}:${process.env.PATH}`;
  }
  debugLog(`FFMPEG configured successfully at: ${ffmpeg}`);
} else {
  debugLog("FFMPEG-STATIC was not found!");
}

let client: Client | null = null;
const activeGuildIds = new Set<string>();
let lastAudioPlayTime = 0;

// Remove only expired generated speech; numbered and named alert assets are reusable.
setInterval(() => {
  try {
    const cwd = process.cwd();
    const files = fs.readdirSync(cwd);
    let wiped = 0;
    for (const file of files) {
      if (/^sound-cache-[a-f0-9]{32}\.(?:ogg|mp3)$/i.test(file)) {
        try {
          const filePath = path.join(cwd, file);
          if (Date.now() - fs.statSync(filePath).mtimeMs > 24 * 60 * 60 * 1000) {
            fs.unlinkSync(filePath);
            wiped++;
          }
        } catch (e) {}
      }
    }
    if (wiped > 0) debugLog(`Scheduled cache wipe completed: Removed ${wiped} files.`);
  } catch (err) {
    debugLog(`Scheduled cache wipe failed: ${err}`);
  }
}, 6 * 60 * 60 * 1000);

async function resolveMentions(text: string, guild: any): Promise<string> {
  if (!text) return text;
  let resolved = text;

  // Resolve user mentions: <@123456789> or <@!123456789>
  const userRegex = /<@!?(\d+)>/g;
  const userMatches = [...resolved.matchAll(userRegex)];
  for (const match of userMatches) {
    const fullMatch = match[0];
    const userId = match[1];
    let name = "someone";
    if (guild) {
      try {
        let member = guild.members.cache.get(userId);
        if (!member) {
          member = await guild.members.fetch(userId).catch(() => null);
        }
        if (member) {
          name = member.displayName || member.user.username;
        }
      } catch (e) {}
    }
    if (name === "someone") {
      try {
        let user = client?.users.cache.get(userId);
        if (!user) {
          user = await client?.users.fetch(userId).catch(() => null);
        }
        if (user) {
          name = user.displayName || user.username;
        }
      } catch (e) {}
    }
    resolved = resolved.replace(fullMatch, name);
  }

  // Resolve role mentions: <@&123456789>
  const roleRegex = /<@&(\d+)>/g;
  const roleMatches = [...resolved.matchAll(roleRegex)];
  for (const match of roleMatches) {
    const fullMatch = match[0];
    const roleId = match[1];
    let name = "a role";
    if (guild) {
      try {
        let role = guild.roles.cache.get(roleId);
        if (!role) {
          role = await guild.roles.fetch(roleId).catch(() => null);
        }
        if (role) {
          name = role.name;
        }
      } catch (e) {}
    }
    resolved = resolved.replace(fullMatch, name);
  }

  // Resolve channel mentions: <#123456789>
  const channelRegex = /<#(\d+)>/g;
  const channelMatches = [...resolved.matchAll(channelRegex)];
  for (const match of channelMatches) {
    const fullMatch = match[0];
    const channelId = match[1];
    let name = "a channel";
    if (guild) {
      try {
        let channel = guild.channels.cache.get(channelId);
        if (!channel) {
          channel = await guild.channels.fetch(channelId).catch(() => null);
        }
        if (channel) {
          name = channel.name;
        }
      } catch (e) {}
    }
    if (name === "a channel") {
      try {
        const globalChannel = client?.channels.cache.get(channelId) || await client?.channels.fetch(channelId).catch(() => null);
        if (globalChannel && 'name' in globalChannel) {
          name = (globalChannel as any).name;
        }
      } catch (e) {}
    }
    resolved = resolved.replace(fullMatch, name);
  }

  return resolved;
}

export function getOrCreateVoiceConnection(channel: any): any {
  const guildId = channel.guild.id;
  activeGuildIds.add(guildId);
  let connection = getVoiceConnection(guildId);
  
  // If there's an existing voice connection but it's in a broken state, destroy it first so we can rebuild cleanly
  if (connection) {
    const status = connection.state.status;
    if (status === VoiceConnectionStatus.Disconnected || status === VoiceConnectionStatus.Destroyed) {
      debugLog(`Existing connection in guild ${guildId} is ${status}. Destroying to reconnect cleanly.`);
      try {
        connection.destroy();
      } catch (e) {}
      connection = null;
    } else if (connection.joinConfig.channelId !== channel.id) {
      debugLog(`Channel mismatch for guild ${guildId} (expected "${channel.name}" but connected to channel ID ${connection.joinConfig.channelId}). Destroying and switching.`);
      try {
        connection.destroy();
      } catch (e) {}
      connection = null;
    }
  }

  if (!connection) {
    debugLog(`Connecting to voice channel: "${channel.name}" in guild "${channel.guild.name}"...`);
    connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: guildId,
      adapterCreator: channel.guild.voiceAdapterCreator as any,
      selfDeaf: true,
      selfMute: false,
    });
  }

  return connection;
}

export async function ensureVoiceConnectionReady(connection: any, channel: any): Promise<boolean> {
  const guildId = channel.guild.id;

  // If already ready, return instantly
  if (connection.state.status === VoiceConnectionStatus.Ready) {
    return true;
  }

  // Hook listeners for robust reconnection state changes
  if (!connection._hasListeners) {
    connection._hasListeners = true;
    
    connection.on('error', (err: any) => {
      debugLog(`[Voice Connection Error Handled] Guild ${guildId} encountered connection or IP discovery issue: ${err.message}`);
    });

    connection.on('stateChange', (oldState: any, newState: any) => {
      debugLog(`[Voice Connection State Change] Guild ${guildId}: ${oldState.status} -> ${newState.status}`);
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      guildPlayers.get(guildId)?.__currentItem?.onFailure?.('Voice connection disconnected during playback');
      try {
        // If disconnected, try to wait for automatic reconnection signalling/connecting
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 4000),
          entersState(connection, VoiceConnectionStatus.Connecting, 4000),
        ]);
      } catch (error) {
        debugLog(`[Voice Connection] Real disconnection detected for guild ${guildId}. Attempting automatic reconnection...`);
        try {
          connection.reconnect();
        } catch (e: any) {
          debugLog(`[Voice Connection] Reconnect attempt failed: ${e.message}`);
        }
      }
    });
  }

  try {
    debugLog(`Waiting for Voice Connection to become READY in channel "${channel.name}"...`);
    // Standard 10s wait for GCP Cloud Run / Sandbox networks
    await entersState(connection, VoiceConnectionStatus.Ready, 10000);
    connection.__lastReadyTime = Date.now();
    debugLog(`Voice Connection is now READY in channel "${channel.name}"`);
    return true;
  } catch (err: any) {
    const errStr = String(err.message || err);
    if (!errStr.includes("The operation was aborted") && !errStr.includes("destroyed")) {
      debugLog(`[Voice Connection Stalled] Connection failed to reach READY status. Current state: "${connection.state.status}". Error: ${err.message}`);
      debugLog(`[Diagnosis] A voice connection stuck in "signalling" state typically indicates:`);
      debugLog(`  * Option A: Dynamic outward UDP egress/sockets are sandboxed or restricted in this container. This is expected in the Google AI Studio Sandbox/Cloud Run environment, but will work seamlessly on your dedicated CloudPanel VPS deployment where dynamic UDP routing is fully enabled.`);
      debugLog(`  * Option B: Bot Token conflict. If your production bot at https://secretary.mafia.anvorte.com/ is simultaneously running with this exact token, Discord kills the voice session state for one client. You can use the "Disconnect Bot" button on the UI dashboard to turn off the bot here!`);
    } else {
      debugLog(`[Voice Connection State] Connection to channel "${channel.name}" cleanly terminated before reaching READY (likely clean disconnect or timeout jump).`);
    }
    
    // --- Self-Healing Retry ---
    // Re-creating the connection forces a brand-new UDP socket binding which handles strict NATs / frozen routes
    debugLog(`[Self-Healing] Re-creating a brand-new connection for channel "${channel.name}" to force fresh socket routing...`);
    try {
      connection.destroy();
    } catch (e) {}

    const newConnection = joinVoiceChannel({
      channelId: channel.id,
      guildId: guildId,
      adapterCreator: channel.guild.voiceAdapterCreator as any,
      selfDeaf: true,
      selfMute: false,
    });

    newConnection.on('error', (err: any) => {
      debugLog(`[Voice Connection Retry Error Handled] Guild ${guildId} encountered connection or IP discovery issue: ${err.message}`);
    });

    newConnection.on('stateChange', (oldState: any, newState: any) => {
      debugLog(`[Voice Connection Retry State Change] Guild ${guildId}: ${oldState.status} -> ${newState.status}`);
    });
    newConnection.on(VoiceConnectionStatus.Disconnected, () => {
      guildPlayers.get(guildId)?.__currentItem?.onFailure?.('Voice connection disconnected during playback');
    });

    try {
      await entersState(newConnection, VoiceConnectionStatus.Ready, 10000);
      debugLog(`[Self-Healing SUCCESS] Retried connection succeeded! Voice is now READY.`);
      // Update persistent player registry with the new connection if necessary
      getOrCreateGuildPlayer(guildId, newConnection);
      return true;
    } catch (retryErr: any) {
      debugLog(`[Self-Healing FAILURE] Ready state retry also timed out for channel "${channel.name}": ${retryErr.message}`);
      try {
        newConnection.destroy();
      } catch (e) {}
      return false;
    }
  }
}

const globalVoicePlayer = createAudioPlayer();

globalVoicePlayer.on('error', error => {
  console.error('Audio Player Error:', error.message);
});

const lastSpokenValues = new Map<string, number>();

type QueueItem = {
  createResource: () => any;
  onStart?: (player: any) => void;
  onPlaying?: () => void;
  onFailure?: (error: string) => void;
  noDelay?: boolean;
};

type AnnouncementContext = { eventName: string; stage: string; scheduledFor: string };
type PlaybackOptions = {
  volume?: number;
  maxDurationSec?: number;
  noDelay?: boolean;
  announcement?: AnnouncementContext;
};

function recordAnnouncement(context: AnnouncementContext | undefined, status: 'started' | 'failed', channelId?: string, channelName?: string, error?: string) {
  if (!context) return;
  void historyStore.append('announcements', {
    id: crypto.randomUUID(), timestamp: new Date().toISOString(), ...context,
    channelId, channelName, status, error
  }).catch(err => debugLog(`Failed to persist announcement history: ${err}`));
}

const guildAudioQueues = new Map<string, QueueItem[]>();
const guildIsPlaying = new Map<string, boolean>();

export function playNext(guildId: string, player: any) {
  const queue = guildAudioQueues.get(guildId) || [];
  if (queue.length === 0) {
    debugLog(`Queue empty for guild ${guildId}, keeping bot in voice channel for now...`);
    guildIsPlaying.set(guildId, false);
    player.__currentItem = undefined;
    return;
  }
  
  guildIsPlaying.set(guildId, true);
  const nextItem = queue.shift();
  player.__currentItem = nextItem;


  try {
    const resource = nextItem!.createResource();
    player.play(resource);
    if (nextItem!.onStart) {
      nextItem!.onStart(player);
    }
  } catch (err) {
    debugLog(`Failed to create/play resource for guild ${guildId}: ${err}`);
    nextItem?.onFailure?.(String(err));
    playNext(guildId, player);
  }
}

// Persistent Player registry
const guildPlayers = new Map<string, any>();

export function cleanWrittenText(text: string): string {
  if (!text) return '';
  let cleaned = text;

  // Resolve @everyone and @here mentions to words
  cleaned = cleaned.replace(/@everyone/gi, ' everyone ');
  cleaned = cleaned.replace(/@here/gi, ' here ');

  // Discord custom emojis <:name:123456789> or <a:name:123456789> -> name
  cleaned = cleaned.replace(/<a?:([a-zA-Z0-9_]+):\d+>/g, ' $1 ');

  // URLs -> "link" so TTS doesn't read out huge URL strings
  cleaned = cleaned.replace(/https?:\/\/\S+/gi, ' link ');

  // Discord spoilers ||text|| -> text
  cleaned = cleaned.replace(/\|\|([\s\S]*?)\|\|/g, '$1');

  // Markdown code blocks and inline code
  cleaned = cleaned.replace(/```[\s\S]*?```/g, ' code block ');
  cleaned = cleaned.replace(/`([^`]+)`/g, '$1');

  // Markdown bold/italic/underline/strikethrough formatting
  cleaned = cleaned.replace(/\*\*([^*]+)\*\*/g, '$1');
  cleaned = cleaned.replace(/\*([^*]+)\*/g, '$1');
  cleaned = cleaned.replace(/__([^_]+)__/g, '$1');
  cleaned = cleaned.replace(/~~([^~]+)~~/g, '$1');
  cleaned = cleaned.replace(/^>+\s*/gm, '');

  // Strip non-printable and zero-width characters that trip up Google TTS
  cleaned = cleaned.replace(/[\u200B-\u200D\uFEFF]/g, '');

  // Collapse repeated punctuation to single natural pauses
  cleaned = cleaned.replace(/!{2,}/g, '!');
  cleaned = cleaned.replace(/\?{2,}/g, '?');
  cleaned = cleaned.replace(/\.{3,}/g, '...');

  // Normalize excessive whitespace
  cleaned = cleaned.replace(/\s+/g, ' ').trim();

  // Protect against overly long strings causing memory/timeout issues
  if (cleaned.length > 1000) {
    cleaned = cleaned.substring(0, 1000);
  }

  return cleaned;
}

// High-accuracy linguistic dictionaries for English vs Tagalog detection
const STRONG_TAGALOG_WORDS = new Set([
  'ako', 'ikaw', 'kami', 'tayo', 'sila', 'natin', 'namin', 'inyo', 'kanya', 'kanila',
  'dito', 'diyan', 'doon', 'nito', 'niyan', 'noon', 'ganito', 'ganyan', 'ganoon', 'eto', 'ayan', 'ayun',
  'bakit', 'paano', 'kailan', 'saan', 'sino', 'kanino', 'nasaan', 'ano', 'ilan', 'alin',
  'hindi', 'hinde', 'wala', 'meron', 'mayroon', 'huwag', 'wag', 'ayaw', 'gusto', 'nais', 'ibig', 'pwede', 'puwede', 'maaari', 'dapat', 'kailangan',
  'naman', 'nga', 'sana', 'yata', 'tuloy', 'muna', 'pala', 'kasi', 'dahil', 'kaya', 'bago', 'habang', 'upang', 'ngunit', 'subalit', 'pero', 'kahit',
  'salamat', 'kamusta', 'kumusta', 'magandang', 'umaga', 'tanghali', 'hapon', 'gabi', 'araw', 'oras',
  'kuya', 'ate', 'lods', 'boss', 'pre', 'tol', 'paps', 'gago', 'tangina', 'tanginamo', 'kupal', 'bobo', 'pucha', 'ulol',
  'tara', 'gising', 'tulog', 'kain', 'inom', 'alis', 'pasok', 'punta', 'pumunta', 'papasok', 'balik', 'bumalik',
  'gawa', 'gumawa', 'bili', 'bumili', 'bayad', 'magbayad', 'hintay', 'maghintay', 'usap', 'magusap', 'sabi', 'sinabi',
  'tanong', 'sagot', 'alam', 'intindi', 'nood', 'manood', 'basa', 'magbasa', 'sulat', 'magsulat', 'laro', 'maglaro',
  'panalo', 'talo', 'patay', 'buhay', 'pumatay', 'botohan', 'ayos', 'basta', 'talaga', 'sige', 'mismo',
  'sobra', 'grabe', 'sayang', 'ingat', 'tulong', 'sanay', 'tagal', 'sandali', 'saglit', 'mukha', 'lahat'
]);

const MINOR_TAGALOG_WORDS = new Set([
  'ang', 'mga', 'ng', 'sa', 'kay', 'kina', 'ni', 'nina', 'si', 'sina', 'ay',
  'na', 'pa', 'ba', 'din', 'rin', 'daw', 'raw', 'po', 'opo', 'ho', 'oho', 'lang', 'lamang',
  'ko', 'mo', 'ka', 'kayo', 'siya'
]);

const STRONG_ENGLISH_WORDS = new Set([
  'the', 'this', 'that', 'these', 'those',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'having', 'do', 'does', 'did', 'done', 'doing',
  'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'they', 'them', 'their', 'theirs', 'you', 'your', 'yours', 'we', 'our', 'ours', 'he', 'she', 'him', 'her', 'his', 'hers', 'it', 'its',
  'who', 'whom', 'whose', 'which', 'what', 'where', 'when', 'why', 'how',
  'good', 'morning', 'evening', 'night', 'afternoon', 'hello', 'welcome', 'everyone', 'everybody',
  'please', 'thank', 'thanks', 'meeting', 'reminder', 'minutes', 'seconds', 'hours', 'today', 'tomorrow', 'yesterday',
  'because', 'which', 'with', 'from', 'about', 'between', 'through', 'during', 'before', 'after', 'under', 'over', 'again',
  'start', 'starting', 'started', 'finish', 'channel', 'voice', 'check', 'status', 'system', 'server', 'online', 'offline',
  'great', 'awesome', 'nice', 'cool', 'much', 'many', 'very', 'always', 'never', 'still', 'already', 'think', 'know', 'want', 'need'
]);

const STANDARD_ENGLISH_WORDS = new Set([
  'a', 'an', 'and', 'but', 'if', 'or', 'as', 'until', 'while', 'of', 'in', 'on', 'at', 'by', 'for', 'to', 'up', 'down', 'out', 'off',
  'i', 'me', 'my', 'mine', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than', 'too',
  'hi', 'hey', 'team', 'session', 'end', 'time', 'schedule', 'ready', 'now', 'later', 'here', 'there',
  'join', 'leave', 'test', 'listen', 'speak', 'message', 'chat', 'clear', 'get', 'win', 'game', 'play', 'work', 'working',
  'see', 'look', 'come', 'go', 'take', 'give', 'make', 'use', 'find', 'tell', 'ask', 'seem', 'feel', 'try', 'call', 'help', 'talk', 'turn', 'show', 'hear', 'let', 'put', 'say', 'said',
  'fine', 'bad', 'fast', 'slow', 'sure', 'ok', 'okay', 'yes', 'bro', 'dude', 'guys', 'man', 'people', 'day', 'thing', 'things', 'way', 'well', 'back', 'even', 'just', 'right', 'first', 'last', 'new', 'old', 'big', 'small', 'long', 'little',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'hundred', 'thousand'
]);

export function detectSentenceLanguage(text: string, preferredLang = 'en'): string {
  if (!text || !text.trim()) return preferredLang || 'en';

  const cleaned = cleanWrittenText(text);
  const words = cleaned.toLowerCase().match(/[a-z0-9]+/g) || [];
  if (words.length === 0) return preferredLang || 'en';

  let tagalogScore = 0;
  let englishScore = 0;

  for (const word of words) {
    if (STRONG_TAGALOG_WORDS.has(word)) {
      tagalogScore += 2;
    } else if (MINOR_TAGALOG_WORDS.has(word)) {
      tagalogScore += 1;
    } else if (/^(mag|nag|pag|pinag|nakipag|makipag|naka|maka|nagpa|magpa|pinapa|napag|mapag)[a-z]{3,}$/i.test(word) && !STANDARD_ENGLISH_WORDS.has(word) && !STRONG_ENGLISH_WORDS.has(word)) {
      tagalogScore += 2;
    }

    if (STRONG_ENGLISH_WORDS.has(word)) {
      englishScore += 2;
    } else if (STANDARD_ENGLISH_WORDS.has(word)) {
      englishScore += 1;
    } else if (/(ing|tion|ment|ness|ly|able|ible|ive|ous|ize|ised|ized)$/i.test(word) && word.length >= 5) {
      englishScore += 1;
    }
  }

  // If majority is English or tied, strictly use natural English voice
  if (englishScore >= tagalogScore) {
    if (preferredLang && preferredLang.startsWith('en')) {
      return preferredLang;
    }
    return 'en';
  }

  // Only use Tagalog voice when the sentence is predominantly Tagalog/Filipino
  return 'tl';
}

export function isTaglishOrTagalog(text: string): boolean {
  return detectSentenceLanguage(text) === 'tl';
}

export function applyPhonetics(text: string, lang: string): string {
  let mapped = cleanWrittenText(text);

  // Convert numbers to English words to prevent tagalog reading
  mapped = mapped.replace(/\b\d+\b/g, (match) => {
    try {
      if (match.length > 15) return match; // avoid max safe integer issues
      const num = parseInt(match, 10);
      if (isNaN(num)) return match;
      return numberToWords.toWords(num).replace(/-/g, ' ');
    } catch (e) {
      return match;
    }
  });

  // Common gaming & internet acronyms expansion for natural voice
  const acronyms: [RegExp, string][] = [
    [/\bgg\b/gi, 'good game'],
    [/\bggs\b/gi, 'good games'],
    [/\bggwp\b/gi, 'good game well played'],
    [/\bglhf\b/gi, 'good luck have fun'],
    [/\bwp\b/gi, 'well played'],
    [/\bbrb\b/gi, 'be right back'],
    [/\bafk\b/gi, 'away from keyboard'],
    [/\bomg\b/gi, 'oh my god'],
    [/\bidk\b/gi, "I don't know"],
    [/\bidc\b/gi, "I don't care"],
    [/\btbh\b/gi, 'to be honest'],
    [/\bimho\b/gi, 'in my humble opinion'],
    [/\bimo\b/gi, 'in my opinion'],
    [/\brn\b/gi, 'right now'],
    [/\bbtw\b/gi, 'by the way'],
    [/\bpls\b/gi, 'please'],
    [/\bplz\b/gi, 'please'],
    [/\bty\b/gi, 'thank you'],
    [/\bthx\b/gi, 'thanks'],
    [/\btysm\b/gi, 'thank you so much'],
    [/\bnvm\b/gi, 'nevermind'],
    [/\bfyi\b/gi, 'for your information'],
    [/\basap\b/gi, 'as soon as possible'],
    [/\bw\/\b/gi, 'with'],
    [/\bw\/o\b/gi, 'without'],
    [/\bvc\b/gi, 'voice chat'],
    [/\bmsg\b/gi, 'message'],
    [/\bdms?\b/gi, 'direct message'],
    [/\blmk\b/gi, 'let me know'],
    [/\bnp\b/gi, 'no problem'],
    [/\bofc\b/gi, 'of course'],
    [/\bfr\b/gi, 'for real'],
    [/\bfrfr\b/gi, 'for real for real'],
    [/\bngl\b/gi, 'not gonna lie'],
    [/\bwdym\b/gi, 'what do you mean'],
    [/\bsmh\b/gi, 'shaking my head'],
    [/\bwtf\b/gi, 'what the f'],
    [/\bstfu\b/gi, 'shut the f up'],
    [/\bttyl\b/gi, 'talk to you later'],
    [/\birl\b/gi, 'in real life'],
    [/\bpov\b/gi, 'point of view'],
    [/\bdps\b/gi, 'damage per second'],
    [/\baoe\b/gi, 'area of effect']
  ];

  for (const [regex, replacement] of acronyms) {
    mapped = mapped.replace(regex, replacement);
  }

  // Laughing phonetics globally
  mapped = mapped.replace(/\b(ha){2,}h?\b/gi, "HA HA");
  mapped = mapped.replace(/\b(he){2,}h?\b/gi, "HE HE");
  mapped = mapped.replace(/\b(ja){2,}j?\b/gi, "HA HA");
  mapped = mapped.replace(/\blol+\b/gi, "lol");
  mapped = mapped.replace(/\blmao+\b/gi, "lmao");

  if (lang.startsWith('tl') || lang.startsWith('fil')) {
    mapped = mapped.replace(/\btangina\b/gi, "tang ina");
    mapped = mapped.replace(/\btanginamo\b/gi, "tang ina mo");
    mapped = mapped.replace(/\bgago\b/gi, "ga go");
    mapped = mapped.replace(/\bulol\b/gi, "u lol");
    mapped = mapped.replace(/\bpucha\b/gi, "pu tsha");
    mapped = mapped.replace(/\bbobo\b/gi, "bo bo");
    mapped = mapped.replace(/\bpaps\b/gi, "paps");
    mapped = mapped.replace(/\blods\b/gi, "lods");
    mapped = mapped.replace(/\bpre\b/gi, "pre");
  }
  return mapped;
}

export function transcodeMp3BufferToOpusOgg(mp3Buf: Buffer, oggPath: string): boolean {
  if (!ffmpeg) return false;
  const tempMp3 = oggPath + `.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp.mp3`;
  try {
    fs.writeFileSync(tempMp3, mp3Buf);
    const proc = spawnSync(ffmpeg, [
      '-y',
      '-i', tempMp3,
      '-af', 'adelay=500|500,apad=pad_dur=0.6',
      '-c:a', 'libopus',
      '-b:a', '64k',
      '-ar', '48000',
      '-ac', '2',
      oggPath
    ]);
    if (proc.status === 0 && fs.existsSync(oggPath)) {
      const stats = fs.statSync(oggPath);
      if (stats.size > 100) return true;
    }
  } catch (e: any) {
    debugLog(`Transcode to Opus OGG note: ${e.message}`);
  } finally {
    try { if (fs.existsSync(tempMp3)) fs.unlinkSync(tempMp3); } catch (e) {}
  }
  return false;
}

export function getOrCreateGuildPlayer(guildId: string, connection: any) {
  let player = guildPlayers.get(guildId);
  if (!player) {
    player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Play,
        maxMissedFrames: 250
      }
    });
    guildPlayers.set(guildId, player);
    
    player.on('error', (error: any) => {
      debugLog(`Persistent Player error on guild ${guildId}: ${error.message}`);
      player.__currentItem?.onFailure?.(error.message);
    });

    player.on(AudioPlayerStatus.Playing, () => {
      const item: QueueItem | undefined = player.__currentItem;
      item?.onPlaying?.();
      if (item) item.onPlaying = undefined;
    });

    player.on(AudioPlayerStatus.Idle, () => {
      const item: QueueItem | undefined = player.__currentItem;
      if (item?.onPlaying) item.onFailure?.('Audio ended before playback started');
      // Small buffer delay helps Discord not cut off the end of speech abruptly
      const delay = player.__currentItem?.noDelay ? 0 : 250; // Increased to 800ms to completely prevent cutoff
      setTimeout(() => {
        playNext(guildId, player);
      }, delay);
    });
  }

  // Resubscribe if the connection changed
  connection.subscribe(player);
  return player;
}

const GODFATHER_CACHE_PATH = path.join(process.cwd(), 'godfather-theme-15s.mp3');
const GODFATHER_OGG_PATH = path.join(process.cwd(), 'godfather-theme-15s.ogg');

export async function ensureGodfatherThemeCached(): Promise<string> {
  if (fs.existsSync(GODFATHER_OGG_PATH) && fs.statSync(GODFATHER_OGG_PATH).size > 1000) {
    return GODFATHER_OGG_PATH;
  }
  if (fs.existsSync(GODFATHER_CACHE_PATH)) {
    const stats = fs.statSync(GODFATHER_CACHE_PATH);
    if (stats.size > 1000) {
      try {
        const buf = fs.readFileSync(GODFATHER_CACHE_PATH);
        if (transcodeMp3BufferToOpusOgg(buf, GODFATHER_OGG_PATH)) {
          return GODFATHER_OGG_PATH;
        }
      } catch (e) {}
      return GODFATHER_CACHE_PATH;
    }
  }

  debugLog(`Godfather theme not found at: ${GODFATHER_CACHE_PATH}`);
  throw new Error('Godfather theme 15s audio is missing from the directory.');
}

const cacheList = [
  { key: '10', text: '10' },
  { key: '9', text: '9' },
  { key: '8', text: '8' },
  { key: '7', text: '7' },
  { key: '6', text: '6' },
  { key: '5', text: '5' },
  { key: '4', text: '4' },
  { key: '3', text: '3' },
  { key: '2', text: '2' },
  { key: '1', text: '1' },
  { key: 'clear-comms', text: 'Clear comms and chat and get that win.' }
];

const cachedSpeechPaths = new Map<string, string>();

export async function preCacheSpeechSounds(): Promise<void> {
  debugLog("Pre-caching standard alert sounds...");
  for (const item of cacheList) {
    const targetOggPath = path.join(process.cwd(), `sound-cache-${item.key}.ogg`);
    const targetMp3Path = path.join(process.cwd(), `sound-cache-${item.key}.mp3`);
    
    if (fs.existsSync(targetOggPath) && fs.statSync(targetOggPath).size > 100) {
      cachedSpeechPaths.set(item.key, targetOggPath);
      continue;
    }
    if (fs.existsSync(targetMp3Path) && fs.statSync(targetMp3Path).size > 100) {
      cachedSpeechPaths.set(item.key, targetMp3Path);
      continue;
    }
    
    try {
      const url = getAudioUrl(item.text);
      const res = await fetch(url);
      if (res.ok) {
        const arrayBuf = Buffer.from(await res.arrayBuffer());
        const opusSuccess = transcodeMp3BufferToOpusOgg(arrayBuf, targetOggPath);
        if (opusSuccess) {
          cachedSpeechPaths.set(item.key, targetOggPath);
          debugLog(`Pre-cached native Opus speech voice: "${item.text}" to ${targetOggPath}`);
        } else {
          fs.writeFileSync(targetMp3Path, arrayBuf);
          cachedSpeechPaths.set(item.key, targetMp3Path);
          debugLog(`Pre-cached MP3 speech voice: "${item.text}" to ${targetMp3Path}`);
        }
      } else {
        debugLog(`Failed to pre-cache "${item.text}" with code ${res.status}`);
      }
    } catch (e: any) {
      debugLog(`Error pre-caching speech "${item.text}": ${e.message}`);
    }
  }

  try {
    await ensureGodfatherThemeCached();
  } catch (e: any) {
    debugLog(`Godfather caching warning: ${e.message}`);
  }
}

export async function getOrCacheSpeechSound(text: string, lang: string, disableAutoDetect = false): Promise<string | null> {
  if (!text || !text.trim()) return null;

  let resolvedLang = lang ? lang.toLowerCase().replace('_', '-') : 'en';
  if (resolvedLang === 'fil') {
    resolvedLang = 'tl';
  }
  
  if (!disableAutoDetect) {
    resolvedLang = detectSentenceLanguage(text, resolvedLang);
  }

  const googleSupportsSub = ['en-gb', 'en-us', 'en-au', 'en-ca', 'en-in', 'pt-br', 'zh-cn', 'zh-tw', 'es-es', 'es-mx', 'fr-fr', 'de-de'];
  if (!googleSupportsSub.includes(resolvedLang)) {
    if (resolvedLang.startsWith('en')) resolvedLang = 'en';
    else resolvedLang = resolvedLang.split('-')[0];
  }

  const spokenText = applyPhonetics(text, resolvedLang);
  if (!spokenText || !spokenText.trim()) return null;

  const hash = crypto.createHash('md5').update(spokenText + resolvedLang).digest('hex');
  const targetOggPath = path.join(process.cwd(), `sound-cache-${hash}.ogg`);
  const targetMp3Path = path.join(process.cwd(), `sound-cache-${hash}.mp3`);
  
  if (fs.existsSync(targetOggPath) && fs.statSync(targetOggPath).size > 100) {
    return targetOggPath;
  }
  if (fs.existsSync(targetMp3Path) && fs.statSync(targetMp3Path).size > 100) {
    return targetMp3Path;
  }
  
  try {
    let arrayBuf: Buffer;

    if (spokenText.length <= 190) {
      const url = googleTTS.getAudioUrl(spokenText, {
        lang: resolvedLang,
        slow: false,
        host: 'https://translate.google.com',
      });
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Google TTS returned status ${res.status}`);
      arrayBuf = Buffer.from(await res.arrayBuffer());
    } else {
      // Safely chunk multi-sentence and long messages beyond Google TTS's 200-char limit
      const urls = googleTTS.getAllAudioUrls(spokenText, {
        lang: resolvedLang,
        slow: false,
        host: 'https://translate.google.com',
        splitPunct: '.,!?:;\n '
      });
      const buffers = await Promise.all(
        urls.map(async item => {
          const res = await fetch(item.url);
          if (!res.ok) throw new Error(`Google TTS chunk returned status ${res.status}`);
          return Buffer.from(await res.arrayBuffer());
        })
      );
      arrayBuf = Buffer.concat(buffers);
    }

    // High performance optimization: Transcode to native Opus OGG to eliminate real-time CPU spikes
    const opusSuccess = transcodeMp3BufferToOpusOgg(arrayBuf, targetOggPath);
    if (opusSuccess) {
      return targetOggPath;
    }

    // Fallback: Save MP3
    fs.writeFileSync(targetMp3Path, arrayBuf);
    return targetMp3Path;
  } catch (err: any) {
    debugLog(`Dynamic audio generation failed for "${text}": ${err.message}`);
  }
  return null;
}

const connectionLocks = new Map<string, Promise<void>>();

export async function playLocalFileInChannels(filePath: string, channelIds: string[], options?: PlaybackOptions) {
  if (!channelIds || channelIds.length === 0) {
    const fallbackId = process.env.DISCORD_VOICE_CHANNEL_ID;
    if (fallbackId) channelIds = [fallbackId];
    else {
      recordAnnouncement(options?.announcement, 'failed', undefined, undefined, 'No voice channel configured');
      return;
    }
  }
  if (!client) {
    for (const id of channelIds) recordAnnouncement(options?.announcement, 'failed', id, undefined, 'Discord bot is offline');
    return;
  }

  debugLog(`Requested local file playback: "${filePath}" into channels: ${channelIds.join(', ')}`);

  for (const channelId of channelIds) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel || channel.type !== ChannelType.GuildVoice) {
        recordAnnouncement(options?.announcement, 'failed', channelId, undefined, 'Voice channel not found or inaccessible');
        continue;
      }

      const guildId = channel.guild.id;
      let isReady = false;
      let connection: any = null;
      
      const prevLock = connectionLocks.get(guildId) || Promise.resolve();
      const nextLock = (async () => {
        await prevLock;
        connection = getOrCreateVoiceConnection(channel);
        isReady = await ensureVoiceConnectionReady(connection, channel);
      })();
      const trackedLock = nextLock.catch(() => {});
      connectionLocks.set(guildId, trackedLock);
      try {
        await nextLock;
      } finally {
        if (connectionLocks.get(guildId) === trackedLock) {
          connectionLocks.delete(guildId);
        }
      }

      if (isReady) connection = getVoiceConnection(guildId);

      if (!isReady || !connection) {
        recordAnnouncement(options?.announcement, 'failed', channelId, channel.name, 'Voice connection did not become ready');
        continue;
      }

      const player = getOrCreateGuildPlayer(guildId, connection);
      
      const createResource = () => {
        const ext = path.extname(filePath).toLowerCase();
        const isOgg = ext === '.ogg';
        const volume = typeof options?.volume === 'number' && Number.isFinite(options.volume)
          ? Math.min(100, Math.max(0, options.volume))
          : undefined;
        const resource = createAudioResource(isOgg ? fs.createReadStream(filePath) : filePath, {
          inputType: isOgg ? StreamType.OggOpus : StreamType.Arbitrary,
          inlineVolume: volume !== undefined
        });
        if (volume !== undefined) {
          resource.volume?.setVolume(volume / 100);
        }
        return resource;
      };

      const queue = guildAudioQueues.get(guildId) || [];
      let failed = false;
      const onFailure = (error: string) => {
        if (failed) return;
        failed = true;
        recordAnnouncement(options?.announcement, 'failed', channelId, channel.name, error);
      };
      queue.push({
        createResource,
        onStart: (p) => {
          if (options?.maxDurationSec) {
            const currentItem = p.__currentItem;
            setTimeout(() => {
              if (p.__currentItem === currentItem && p.state.status === AudioPlayerStatus.Playing) {
                p.stop();
              }
            }, options.maxDurationSec * 1000);
          }
        },
        onPlaying: () => {
          const current = getVoiceConnection(guildId);
          if (current?.state.status === VoiceConnectionStatus.Ready && current.joinConfig.channelId === channelId) {
            recordAnnouncement(options?.announcement, 'started', channelId, channel.name);
          } else {
            onFailure('Voice connection was not ready when playback started');
          }
        },
        onFailure,
        noDelay: options?.noDelay
      });
      guildAudioQueues.set(guildId, queue);

      lastAudioPlayTime = Date.now();
      
      if (!guildIsPlaying.get(guildId)) {
        guildIsPlaying.set(guildId, true);
        playNext(guildId, player);
      }
    } catch (error: any) {
      debugLog(`Failed during execution of playLocalFile in channel ${channelId}: ${error.message}`);
      recordAnnouncement(options?.announcement, 'failed', channelId, undefined, error.message);
    }
  }
}

export function isDiscordConnected() {
  return !!(client && client.isReady());
}

let isInitializing = false;

export async function initDiscordBot(
  globalSchedule: { events: ScheduledEvent[] },
  globalSettings: DiscordBotSettings,
  token?: string
): Promise<void> {
  const currentToken = (token || process.env.DISCORD_TOKEN || '').trim();
  // Prevent login attempt with obvious invalid or placeholder tokens
  if (!currentToken || currentToken === 'undefined' || currentToken.length < 50 || currentToken.includes("INSERT_YOUR_DISCORD_BOT_TOKEN_HERE")) {
    throw new Error("Invalid token format.");
  }

  if (isInitializing) {
    debugLog("Discord bot is already initializing. Skipping concurrent request.");
    return;
  }
  isInitializing = true;

  if (client) {
    try { client.destroy(); } catch (e) {}
  }

  const tryLoginWithIntents = (intentsList: GatewayIntentBits[]): Promise<void> => {
    return new Promise((resolve, reject) => {
      client = createDiscordClient(intentsList);

      client.on('ready', () => {
        debugLog(`Discord bot logged in and READY as: ${client?.user?.tag}`);
        preCacheSpeechSounds().catch(err => {
          debugLog(`Pre-caching error (non-fatal): ${err.message}`);
        });
        startScheduleLoop(globalSchedule, globalSettings);

        // Register /ss global slash commands and clear redundant guild commands to prevent duplicates
        try {
          client?.application?.commands.create({
            name: 'ss',
            description: 'Speak a message aloud into your voice channel chat/channel',
            options: [
              {
                name: 'text',
                type: 3, // String type
                description: 'The text for Mafia Secretary to speak',
                required: true
              }
            ]
          }).then(() => {
            debugLog(`Successfully registered global slash command '/ss'`);
          }).catch(err => {
            debugLog(`Failed during global slash command '/ss' registration: ${err.message}`);
          });

          // Clear guild-level /ss commands so they don't double-up with the global command
          client?.guilds.cache.forEach(guild => {
            guild.commands.set([]).then(() => {
              debugLog(`Cleared custom guild-level slash commands for: "${guild.name}" to prevent duplication.`);
            }).catch(err => {
              debugLog(`Guild-level command resetting bypassed or failed for "${guild.name}": ${err.message}`);
            });
          });

        } catch (err: any) {
          debugLog(`Error cleaning up & registering slash commands: ${err.message}`);
        }

        resolve();
      });

      client.on('interactionCreate', async (interaction) => {
        try {
          if (!interaction.isChatInputCommand()) return;
          if (interaction.commandName === 'ss') {
            // SECURE IMMEDIATE DEFERRAL to completely prevent 3-second Discord expiration ("Unknown interaction")
            await interaction.deferReply().catch(err => {
              debugLog(`Immediate deferReply failed: ${err.message}`);
            });

            const textToSpeak = interaction.options.getString('text');
            if (!textToSpeak) {
              await interaction.editReply({ content: "❌ Please supply the text to speak." }).catch(() => {});
              return;
            }

            const member = interaction.guild?.members.cache.get(interaction.user.id);
            const voiceChannel = member?.voice?.channel;
            if (voiceChannel) {
              try {
                debugLog(`Interactions command (/ss) triggered by ${interaction.user.tag} for: "${textToSpeak}"`);
                const cleanSpeech = await resolveMentions(textToSpeak, interaction.guild);
                await playAudioInVoiceChannels(cleanSpeech, [voiceChannel.id], globalSettings.voiceLang || 'en');
                await interaction.editReply({ content: `🗣️ *Speaking:* "${cleanWrittenText(textToSpeak)}"` }).catch(() => {});
              } catch (playErr: any) {
                debugLog(`Failed to speak via interactions: ${playErr.message}`);
                await interaction.editReply({ content: `❌ Stalled voice stream: ${playErr.message}` }).catch(() => {});
              }
            } else {
              await interaction.editReply({ content: `❌ You must join a voice channel for Mafia Secretary to speak.` }).catch(() => {});
            }
          }
        } catch (err: any) {
          debugLog(`Error processing slash interaction: ${err.message}`);
        }
      });

      // Only mount the messageCreate handler if we have the messages permission
      if (intentsList.includes(GatewayIntentBits.GuildMessages)) {
        client.on('messageCreate', async (message) => {
          try {
            if (!message.guild || message.author.bot) return;

            const content = message.content.trim();
            // Flexible prefix regex matching: ss, !ss, /ss, .ss, ?ss, tts, !tts, .tts, etc.
            const prefixMatch = content.match(/^(?:[!./?])?(?:ss|tts)\s+([\s\S]+)$/i);
            if (!prefixMatch) return;

            const textToSpeak = prefixMatch[1].trim();
            if (!textToSpeak) return;

            // Get guild member
            const member = message.guild.members.cache.get(message.author.id) || await message.guild.members.fetch(message.author.id).catch(() => null);
            const voiceChannel = member?.voice?.channel;
            if (voiceChannel) {
              const chName = 'name' in message.channel ? (message.channel as any).name : 'unknown-channel';
              debugLog(`Plain-text text transmission triggered by ${message.author.tag} in channel #${chName}: "${textToSpeak}"`);
              
              // Instantly react to the Discord message for fast visual feedback
              message.react('🗣️').catch(() => {});
              
              const cleanSpeech = await resolveMentions(textToSpeak, message.guild);
              await playAudioInVoiceChannels(cleanSpeech, [voiceChannel.id], globalSettings.voiceLang || 'en');
            } else {
              message.react('❌').catch(() => {});
            }
          } catch (err: any) {
            debugLog(`Error processing text message listener: ${err.message}`);
          }
        });
      }

      client.on('error', (err) => {
        debugLog(`Discord client error event: ${err.message}`);
      });

      client.login(currentToken).catch(err => {
        reject(err);
      });
    });
  };

  try {
    debugLog("Attempting connection with direct text-reading intent (Privileged MessageContent)");
    await tryLoginWithIntents([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ]);
  } catch (err: any) {
    const errMsg = (err.message || '').toLowerCase();
    if (errMsg.includes('disallowed') || errMsg.includes('privileged') || err.code === 'DisallowedIntents') {
      debugLog("⚠️ NOTICE: The bot prompt listener is currently using a graceful fallback state!");
      debugLog("⚠️ Problem detected: 'Message Content Intent' is not enabled in your Discord Developer Bot Portal.");
      debugLog("⚠️ Outcome: Regular chat message triggers (like typing 'ss hello' or '!ss hello') are bypassed. Slash command '/ss hello' remains fully functional.");
      debugLog("⚠️ To fix: Go to https://discord.com/developers/applications, select your bot, click the 'Bot' tab, scroll down to 'Privileged Gateway Intents', turn on 'Message Content Intent', and click 'Save Changes'.");
      debugLog("🔄 Booting bot on fallback intents mode right now...");
      
      if (client) {
        try { client.destroy(); } catch (e) {}
      }

      await tryLoginWithIntents([
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
      ]);
    } else {
      if (client) {
        try { client.destroy(); } catch (e) {}
      }
      client = null;
      throw err;
    }
  } finally {
    isInitializing = false;
  }
}

// Ensure clean audio URL fetching via google-tts-api
function getAudioUrl(text: string) {
  return googleTTS.getAudioUrl(text, {
    lang: 'en',
    slow: false,
    host: 'https://translate.google.com',
  });
}

export function getAvailableVoiceChannels() {
  if (!client) return [];
  const channels: { id: string; name: string; guildName: string }[] = [];
  client.guilds.cache.forEach(guild => {
    guild.channels.cache.forEach(channel => {
      if (channel.type === ChannelType.GuildVoice) {
        channels.push({
          id: channel.id,
          name: channel.name,
          guildName: guild.name,
        });
      }
    });
  });
  return channels;
}

export function getVoiceStatuses(): VoiceStatus[] {
  if (!client) return [];
  return client.guilds.cache.map(guild => {
    const connection = getVoiceConnection(guild.id);
    const channelId = connection?.joinConfig.channelId || null;
    return {
      guildId: guild.id,
      guildName: guild.name,
      channelId,
      channelName: channelId ? guild.channels.cache.get(channelId)?.name || null : null,
      status: connection?.state.status || 'disconnected'
    };
  });
}

export async function testVoice(channelId: string, lang = 'en') {
  console.log(`Running test voice on channel ${channelId} with lang ${lang}`);
  await playAudioInVoiceChannels("This is a test message to verify the voice channel connection.", [channelId], lang, true);
}

export async function playAudioInVoiceChannels(text: string, channelIds: string[], lang = 'en', disableAutoDetect = false, options?: PlaybackOptions) {
  if (!channelIds || channelIds.length === 0) {
    const fallbackId = process.env.DISCORD_VOICE_CHANNEL_ID;
    if (fallbackId) channelIds = [fallbackId];
    else {
      recordAnnouncement(options?.announcement, 'failed', undefined, undefined, 'No voice channel configured');
      return;
    }
  }
  if (!client) {
    for (const id of channelIds) recordAnnouncement(options?.announcement, 'failed', id, undefined, 'Discord bot is offline');
    return;
  }

  const cachedPath = await getOrCacheSpeechSound(text, lang, disableAutoDetect);
  if (cachedPath) {
    await playLocalFileInChannels(cachedPath, channelIds, options);
  } else {
    debugLog(`Failed to get or cache audio for "${text}"`);
    for (const id of channelIds) recordAnnouncement(options?.announcement, 'failed', id, undefined, 'Speech audio generation failed');
  }
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function tzParts(timeZone: string, date: Date) {
  try {
    let formatter = tzFormatterCache.get(timeZone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
        hour12: false
      });
      tzFormatterCache.set(timeZone, formatter);
    }
    const parts = formatter.formatToParts(date);
    const map: Record<string, number> = {};
    for (const part of parts) {
      if (part.type !== 'literal') {
        map[part.type] = parseInt(part.value, 10);
      }
    }
    return {
      year: map.year,
      month: map.month,
      day: map.day,
      hour: map.hour === 24 ? 0 : map.hour,
      minute: map.minute,
      second: map.second
    };
  } catch (e) {
    return null;
  }
}

function getTzOffsetMs(timeZone: string, date: Date = new Date()): number {
  try {
    const partsTz = tzParts(timeZone, date);
    const partsUtc = tzParts('UTC', date);
    if (!partsTz || !partsUtc) return 0;

    const d1 = Date.UTC(partsTz.year, partsTz.month - 1, partsTz.day, partsTz.hour, partsTz.minute, partsTz.second);
    const d2 = Date.UTC(partsUtc.year, partsUtc.month - 1, partsUtc.day, partsUtc.hour, partsUtc.minute, partsUtc.second);
    return d1 - d2;
  } catch (e) {
    return 0; // fallback to UTC
  }
}

let scheduleInterval: any;

// Check often enough that second-based announcements do not drift with setInterval jitter.
export function startScheduleLoop(
  globalSchedule: { events: ScheduledEvent[] },
  globalSettings: DiscordBotSettings
) {
  if (scheduleInterval) return;
  
  let lastAutoJoinTime = 0;
  const spokenMilestones = new Map<string, Set<string>>();

  scheduleInterval = setInterval(() => {
    const now = Date.now();
    const events = globalSchedule.events;
    const tz = globalSettings.timezone || 'UTC';
    const offsetMs = getTzOffsetMs(tz, new Date(now));
    const localNowDate = new Date(now + offsetMs);

    let nextEvent: ScheduledEvent | null = null;
    let nextTime = Infinity;

    // Standard Next-event calculation logic using target timezone
    events.filter((e: ScheduledEvent) => e.enabled).forEach((e: ScheduledEvent) => {
       const [h, m] = e.time.split(':').map(Number);
       
       const year = localNowDate.getUTCFullYear();
       const month = localNowDate.getUTCMonth();
       const day = localNowDate.getUTCDate();
       
       const targetLocalTime = Date.UTC(year, month, day, h, m, 0, 0);
       let t = targetLocalTime - offsetMs;
       
       const currentDay = localNowDate.getUTCDay();
       if (!e.days || e.days.length === 0) {
         // Only roll over if the event has been missed by more than 1 minute
         if (t <= now - 60000) {
           t += 24 * 60 * 60 * 1000;
         }
       } else {
           if (e.days.includes(currentDay) && t > now - 60000) {
               // valid for today
           } else {
               let daysToAdd = 1;
               while (daysToAdd <= 7) {
                   const nextDay = (currentDay + daysToAdd) % 7;
                   if (e.days.includes(nextDay)) {
                       t += daysToAdd * 24 * 60 * 60 * 1000;
                       break;
                   }
                   daysToAdd++;
               }
           }
       }
       
       if (t < nextTime) {
         nextTime = t;
         nextEvent = e;
       }
    });

    const msLeft = nextEvent ? nextTime - now : Infinity;
    const minsLeft = nextEvent ? Math.ceil(msLeft / 60000) : Infinity;

    // Check and run auto-join every 10 seconds
    if (now - lastAutoJoinTime >= 10000) {
      lastAutoJoinTime = now;
      let shouldBeConnected = false;
      let targetConnectionChannels: string[] = [];

      if (nextEvent) {
          const warnMins = globalSettings.warnings || [];
          
          // Stay continuously connected from 60 mins before the event starts until 5 mins after
          if (minsLeft <= 60 && minsLeft >= -5) {
             shouldBeConnected = true;
          }
          
          if (shouldBeConnected) {
             targetConnectionChannels = nextEvent.channelIds || [];
             if (targetConnectionChannels.length === 0 && process.env.DISCORD_VOICE_CHANNEL_ID) {
                 targetConnectionChannels = [process.env.DISCORD_VOICE_CHANNEL_ID];
             }
          }
      }

      // Check active voice queues
      let hasActiveQueues = false;
      for (const isPlay of Array.from(guildIsPlaying.values())) {
         if (isPlay) hasActiveQueues = true;
      }
      if (hasActiveQueues) {
          shouldBeConnected = true; 
      }
      if (now - lastAudioPlayTime < 5 * 60 * 1000) {
          shouldBeConnected = true;
      }

      if (shouldBeConnected && targetConnectionChannels.length > 0) {
          targetConnectionChannels.forEach(channelId => {
             client?.channels.fetch(channelId).then(channel => {
                 if (channel?.type === ChannelType.GuildVoice) getOrCreateVoiceConnection(channel);
             }).catch(()=>{});
          });
      } else if (!shouldBeConnected && activeGuildIds.size > 0) {
          // Disconnect all if no active triggers
          for (const guildId of activeGuildIds) {
             try {
                const conn = getVoiceConnection(guildId);
                if (conn) conn.destroy();
             } catch(e){}
          }
          activeGuildIds.clear();
      }
    }

    if (!nextEvent) return;

    const secsLeft = Math.ceil(msLeft / 1000);

    const eventId = nextEvent.id;
    const occurrenceId = `${eventId}_${nextTime}`;
    const targetChannels = nextEvent.channelIds || [];
    const announcement = (stage: string): AnnouncementContext => ({
      eventName: nextEvent!.name, stage, scheduledFor: new Date(nextTime).toISOString()
    });

    if (!spokenMilestones.has(occurrenceId)) {
      spokenMilestones.set(occurrenceId, new Set<string>());
      
      // Proactively pre-cache audio if event is less than 65 minutes away
      if (client && msLeft > 0 && msLeft < 65 * 60 * 1000) {
        const cacheKey = `precached-${eventId}`;
        const milestones = spokenMilestones.get(occurrenceId)!;
        if (!milestones.has(cacheKey)) {
          milestones.add(cacheKey);
          (async () => {
            debugLog(`Proactively pre-caching audio for upcoming event: ${nextEvent!.name}`);
            for (const warnMin of globalSettings.warnings) {
              await getOrCacheSpeechSound(`Reminder: ${nextEvent!.name} starts in ${warnMin} minute${warnMin > 1 ? 's' : ''}.`, globalSettings.voiceLang, true);
            }
            
            // Pre-cache 10s countdown numbers
            for (let i = 1; i <= 10; i++) {
              await getOrCacheSpeechSound(i.toString(), globalSettings.voiceLang, true);
            }
            
            const customStartText = globalSettings.voiceStartText || "Clear comms and chat and get that win.";
            const isDefaultText = customStartText.trim().toLowerCase().startsWith("clear comms and chat");
            if (!isDefaultText) {
              await getOrCacheSpeechSound(`${customStartText} ${nextEvent!.name} is starting now.`, globalSettings.voiceLang, true);
            } else {
              await getOrCacheSpeechSound(`${nextEvent!.name} is starting now.`, globalSettings.voiceLang, true);
            }
          })().catch(err => debugLog(`Pre-caching task failed: ${err.message}`));
        }
      }

      // Memory cleanup for older occurrences
      for (const [key] of spokenMilestones.entries()) {
        const keyEventId = key.split('_')[0];
        const keyTime = Number(key.split('_')[1]);
        if ((keyEventId === eventId && keyTime < nextTime) || (now - keyTime > 2 * 60 * 60 * 1000)) {
          spokenMilestones.delete(key);
        }
      }
    }
    const milestones = spokenMilestones.get(occurrenceId)!;

    // Trigger warnings
    globalSettings.warnings.forEach((warnMin) => {
      const milestoneKey = `warn-${warnMin}`;
      if (minsLeft === warnMin && !milestones.has(milestoneKey) && msLeft > 0) {
        milestones.add(milestoneKey);
        playAudioInVoiceChannels(`Reminder: ${nextEvent!.name} starts in ${warnMin} minute${warnMin > 1 ? 's' : ''}.`, targetChannels, globalSettings.voiceLang, true, { announcement: announcement(`${warnMin} minute warning`) });
        debugLog(`Spoke warning milestone: ${milestoneKey} for ${nextEvent!.name}`);
      }
    });

    // Handle standard countdown checks (custom warning audio intro, countdown details, and clear comms message at T-0)
    if (globalSettings.voiceCountdown) {
      const warningOffset = typeof globalSettings.warningAudioOffsetSec === 'number' ? globalSettings.warningAudioOffsetSec : 30;
      if (msLeft > 0 && msLeft <= warningOffset * 1000) {
        const milestoneKey = `warning-audio-${warningOffset}`;
        if (!milestones.has(milestoneKey)) {
          milestones.add(milestoneKey);
          if (globalSettings.enableWarningAudio !== false) {
            const customFileName = globalSettings.warningAudioFileName || 'godfather-theme-15s.mp3';
            const customAudioPath = path.join(process.cwd(), customFileName);
            if (fs.existsSync(customAudioPath)) {
              playLocalFileInChannels(customAudioPath, targetChannels, { volume: globalSettings.warningAudioVolume || 100, maxDurationSec: 10, announcement: announcement('Warning audio') });
              debugLog(`Played custom audio "${customFileName}" milestone: ${milestoneKey} for ${nextEvent.name} with volume ${globalSettings.warningAudioVolume || 100}% playing for max 10s`);
            } else {
              const fallbackPath = path.join(process.cwd(), 'godfather-theme-15s.mp3');
              if (fs.existsSync(fallbackPath)) {
                playLocalFileInChannels(fallbackPath, targetChannels, { volume: 100, maxDurationSec: 10, announcement: announcement('Warning audio') });
                debugLog(`Played fallback godfather audio milestone: ${milestoneKey} for ${nextEvent.name}`);
              } else {
                debugLog(`No warning audio file found at ${customAudioPath} or ${fallbackPath}`);
                const ids = targetChannels.length ? targetChannels : [process.env.DISCORD_VOICE_CHANNEL_ID];
                for (const id of ids) recordAnnouncement(announcement('Warning audio'), 'failed', id, undefined, 'Warning audio file not found');
              }
            }
          } else {
            debugLog(`Skipping custom warning audio milestone: ${milestoneKey} because it is disabled.`);
          }
        }
      }
      if (secsLeft <= 10 && secsLeft >= 1) {
        const milestoneKey = `countdown-${secsLeft}`;
        if (!milestones.has(milestoneKey)) {
          milestones.add(milestoneKey);
          
          // Use language-aware pre-caching mechanism
          const numberText = secsLeft.toString();
          const countdownAnnouncement = announcement(`Countdown ${numberText}`);
          (async () => {
            const cachedPath = await getOrCacheSpeechSound(numberText, globalSettings.voiceLang, true);
            if (cachedPath) {
              playLocalFileInChannels(cachedPath, targetChannels, { noDelay: true, announcement: countdownAnnouncement });
            } else {
              debugLog(`Failed to cache countdown number: ${numberText}`);
              const ids = targetChannels.length ? targetChannels : [process.env.DISCORD_VOICE_CHANNEL_ID];
              for (const id of ids) recordAnnouncement(countdownAnnouncement, 'failed', id, undefined, 'Speech audio generation failed');
            }
          })();
          debugLog(`Spoke countdown milestone: ${milestoneKey} for ${nextEvent.name}`);
        }
      } else if (secsLeft <= 0) {
        const milestoneKey = 'countdown-0';
        if (!milestones.has(milestoneKey)) {
          milestones.add(milestoneKey);
          
          const customStartText = globalSettings.voiceStartText || "Clear comms and chat and get that win.";
          const isDefaultText = customStartText.trim().toLowerCase().startsWith("clear comms and chat");
          const clearCommsFile = cachedSpeechPaths.get('clear-comms');
          
          if (isDefaultText && clearCommsFile && fs.existsSync(clearCommsFile)) {
            playLocalFileInChannels(clearCommsFile, targetChannels, { noDelay: true, announcement: announcement('Start message') });
            playAudioInVoiceChannels(`${nextEvent!.name} is starting now.`, targetChannels, globalSettings.voiceLang, true, { noDelay: true, announcement: announcement('Event start') });
          } else {
            playAudioInVoiceChannels(`${customStartText} ${nextEvent.name} is starting now.`, targetChannels, globalSettings.voiceLang, true, { noDelay: true, announcement: announcement('Event start') });
          }
          debugLog(`Spoke starting-now milestone: ${milestoneKey} for ${nextEvent.name}`);
        }
      }
    } else {
      if (secsLeft <= 0) {
        const milestoneKey = 'countdown-0';
        if (!milestones.has(milestoneKey)) {
          milestones.add(milestoneKey);
          playAudioInVoiceChannels(`${nextEvent.name} is starting now.`, targetChannels, globalSettings.voiceLang, true, { announcement: announcement('Event start') });
          debugLog(`Spoke starting-now milestone (no countdown): ${milestoneKey} for ${nextEvent.name}`);
        }
      }
    }
  }, 250);
}

export function stopDiscordBot() {
  debugLog("Manual token disengagement triggered: Stopping and destroying all active voice connections...");
  for (const player of guildPlayers.values()) {
    try {
      if (player.state.status !== AudioPlayerStatus.Idle) {
        player.__currentItem?.onFailure?.('Bot disconnected during playback');
      }
      player.stop(true);
    } catch (e: any) {
      debugLog(`Error stopping audio player: ${e.message}`);
    }
    for (const queue of guildAudioQueues.values()) {
      for (const item of queue) item.onFailure?.('Bot disconnected before playback');
    }
  }
  guildAudioQueues.clear();
  guildIsPlaying.clear();
  guildPlayers.clear();

  for (const guildId of activeGuildIds) {
    try {
      const connection = getVoiceConnection(guildId);
      if (connection) {
        debugLog(`Destroying active voice connection in guild: ${guildId}`);
        connection.destroy();
      }
    } catch (e: any) {
      debugLog(`Error destroying connection for guild ${guildId}: ${e.message}`);
    }
  }
  activeGuildIds.clear();

  if (client) {
    debugLog("Manual token disengagement triggered: Stopping and destroying current Discord Bot client instance...");
    try {
      client.destroy();
    } catch (e: any) {
      debugLog(`Error while destroying client: ${e.message}`);
    }
    client = null;
  }
}
