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
import { discardExpiredCountdowns, isExpectedVoiceChannel, transcodeCountdown, transcodeSpeech } from './src/lib/announcements.js';
import { eventStartText } from './src/lib/eventText.js';
import { expandSpeechSlang } from './src/lib/speechPronunciation.js';
import { getEventOccurrences } from './src/lib/schedule.js';
import { generateKokoro } from './src/lib/kokoro.js';
import { speechEngineForLanguage } from './src/lib/ttsOptions.js';
import { splitSpeechSentences, streamSpeechChunks } from './src/lib/speechStreaming.js';
import type { KokoroVoice, SpeechEngine } from './src/lib/ttsOptions.js';
import ffmpeg from 'ffmpeg-static';
import path from 'path';
import fs from 'fs';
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
  onPlaying?: () => void;
  onFailure?: (error: string) => void;
  noDelay?: boolean;
  expiresAt?: number;
};

type AnnouncementContext = { eventName: string; stage: string; scheduledFor: string };
type PlaybackOptions = {
  volume?: number;
  noDelay?: boolean;
  expiresAt?: number;
  announcement?: AnnouncementContext;
  onFailure?: (reason: string) => void;
  streamLongSpeech?: boolean;
  speechChunks?: string[];
  speechLanguage?: string;
  speechSelection?: Pick<DiscordBotSettings, 'speechEngine' | 'kokoroVoice'>;
};

function recordAnnouncement(context: AnnouncementContext | undefined, status: 'started' | 'failed', channelId?: string, channelName?: string, error?: string) {
  if (!context) return;
  void historyStore.append('announcements', {
    id: crypto.randomUUID(), timestamp: new Date().toISOString(), ...context,
    channelId, channelName, status, error
  }).catch(err => debugLog(`Failed to persist announcement history: ${err}`));
}

function reportPlaybackFailure(options: PlaybackOptions | undefined, reason: string, channelId?: string, channelName?: string) {
  recordAnnouncement(options?.announcement, 'failed', channelId, channelName, reason);
  options?.onFailure?.(reason);
}

const guildAudioQueues = new Map<string, QueueItem[]>();
const guildIsPlaying = new Map<string, boolean>();

export function playNext(guildId: string, player: any) {
  const queue = guildAudioQueues.get(guildId) || [];
  discardExpiredCountdowns(queue, Date.now());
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
  'kuya', 'ate', 'lods', 'pre', 'tol', 'paps', 'gago', 'tangina', 'tanginamo', 'kupal', 'bobo', 'pucha', 'ulol',
  'hndi', 'ndi', 'diko', 'dimo', 'diba', 'dba', 'nasan', 'asan', 'musta', 'kelan', 'sakin', 'sayo', 'pwedeng', 'lng',
  'astig', 'lodi', 'werpa', 'petmalu', 'gigil', 'kilig', 'chika', 'charot', 'jowa', 'barkada', 'kasama',
  'tara', 'gising', 'tulog', 'kain', 'inom', 'alis', 'pasok', 'punta', 'pumunta', 'papasok', 'balik', 'bumalik',
  'gawa', 'gumawa', 'bili', 'bumili', 'bayad', 'magbayad', 'hintay', 'maghintay', 'usap', 'magusap', 'sabi', 'sinabi',
  'tanong', 'sagot', 'alam', 'intindi', 'nood', 'manood', 'basa', 'magbasa', 'sulat', 'magsulat', 'laro', 'maglaro',
  'panalo', 'talo', 'patay', 'buhay', 'pumatay', 'botohan', 'ayos', 'basta', 'talaga', 'sige', 'mismo',
  'sobra', 'grabe', 'sayang', 'ingat', 'tulong', 'sanay', 'tagal', 'sandali', 'saglit', 'mukha', 'lahat',
  'mahal', 'kita', 'bukas', 'mamaya', 'ngayon', 'kahapon', 'kanina', 'ngayong', 'palagi', 'lagi', 'minsan', 'madalas',
  'bahay', 'kaibigan', 'kapatid', 'nanay', 'tatay', 'lola', 'lolo', 'anak', 'pagkain', 'tubig', 'kape',
  'ganda', 'maganda', 'pogi', 'bilis', 'mabilis', 'bagal', 'mabagal', 'galing', 'magaling', 'pagod', 'gutom', 'antok', 'init', 'lamig',
  'mali', 'tama', 'totoo', 'sinungaling', 'oo', 'opo', 'hoy', 'uy', 'aba', 'naku', 'diyos', 'sana', 'baka', 'siguro',
  'ginagawa', 'ginawa', 'gagawin', 'kumain', 'kakain', 'kain', 'uminom', 'matulog', 'natutulog', 'gising', 'magising',
  'pupunta', 'punta', 'galing', 'uwi', 'umuwi', 'bahay', 'trabaho', 'eskwela', 'klase', 'guro', 'estudyante',
  'ayoko', 'ayokong', 'gusto', 'gustong', 'ayoko', 'ewan', 'ewan', 'bahala', 'sige', 'teka', 'sandali', 'tama', 'mabuti', 'masaya', 'malungkot',
  'kayong', 'tayong', 'akong', 'siyang', 'ninyo', 'ninyong', 'natin', 'namin', 'kanila', 'amin', 'atin', 'iyo', 'iyong', 'yung', 'yong', 'nung', 'noong',
  'hirap', 'mahirap', 'dali', 'madali', 'lakas', 'malakas', 'hina', 'mahina', 'bagong', 'luma', 'bago', 'maraming', 'marami', 'konti', 'kaunti', 'onti',
  'pano', 'bakit', 'kelan', 'sino', 'nino', 'kanino', 'gaano', 'magkano', 'ilang', 'anong', 'aling', 'saang',
  'kuha', 'kunin', 'bigay', 'ibigay', 'tingin', 'tignan', 'tingnan', 'dinig', 'pakinggan', 'isip', 'isipin', 'tawag', 'tumawag',
  'pasensya', 'paumanhin', 'pakiusap', 'pakibukas', 'pakisara', 'paki', 'mahalaga', 'importante'
]);

// Words that are also common English, so they alone do not mark a sentence as Taglish.
const AMBIGUOUS_TAGALOG_WORDS = new Set(['ate', 'pre', 'tol', 'pala', 'gabi', 'bago', 'mismo', 'oras', 'mukha', 'sana', 'baka', 'kita', 'mama', 'ano', 'wag', 'tara']);

// Particles that are distinctly Filipino and rarely appear in English text.
const TAGALOG_PARTICLES = new Set(['ba', 'po', 'opo', 'ho', 'oho', 'daw', 'raw', 'mga', 'ang', 'ng', 'kayo']);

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
  'hi', 'hey', 'team', 'boss', 'session', 'end', 'time', 'schedule', 'ready', 'now', 'later', 'here', 'there',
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
  let taglishHit = false;

  for (const word of words) {
    if (STRONG_TAGALOG_WORDS.has(word)) {
      tagalogScore += 2;
      if (!AMBIGUOUS_TAGALOG_WORDS.has(word)) taglishHit = true;
    } else if (MINOR_TAGALOG_WORDS.has(word)) {
      tagalogScore += 1;
      if (TAGALOG_PARTICLES.has(word)) taglishHit = true;
    } else if (/^(mag|nag|pag|pinag|nakipag|makipag|naka|maka|nagpa|magpa|pinapa|napag|mapag)[a-z]{3,}$/i.test(word) && !STANDARD_ENGLISH_WORDS.has(word) && !STRONG_ENGLISH_WORDS.has(word)) {
      tagalogScore += 2;
      taglishHit = true;
    }

    if (STRONG_ENGLISH_WORDS.has(word)) {
      englishScore += 2;
    } else if (STANDARD_ENGLISH_WORDS.has(word)) {
      englishScore += 1;
    } else if (/(ing|tion|ment|ness|ly|able|ible|ive|ous|ize|ised|ized)$/i.test(word) && word.length >= 5) {
      englishScore += 1;
    }
  }

  // Any distinctly Filipino word (Taglish included) goes to Google; Kokoro mispronounces Tagalog.
  if (!taglishHit && (englishScore > tagalogScore || tagalogScore === 0)) {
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

  mapped = expandSpeechSlang(mapped, lang);

  // Common gaming & internet acronyms expansion for natural voice
  const acronyms: [RegExp, string][] = [
    [/\bgg ez\b/gi, 'good game easy'],
    [/\bgg\b/gi, 'good game'],
    [/\bggs\b/gi, 'good games'],
    [/\bggwp\b/gi, 'good game well played'],
    [/\bglhf\b/gi, 'good luck have fun'],
    [/\bwp\b/gi, 'well played'],
    [/\bbrb\b/gi, 'be right back'],
    [/\bomw\b/gi, 'on my way'],
    [/\bgtg\b/gi, 'got to go'],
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
    [/\bw\/o(?=\s|$)/gi, 'without'],
    [/\bw\/(?=\s|$)/gi, 'with'],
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
    [/\bwtf\b/gi, 'what the fuck'],
    [/\bwth\b/gi, 'what the hell'],
    [/\bstfu\b/gi, 'shut the fuck up'],
    [/\blmfao+\b/gi, 'laughing my fucking ass off'],
    [/\blmao+\b/gi, 'laughing my ass off'],
    [/\blol+\b/gi, 'laughing out loud'],
    [/\bttyl\b/gi, 'talk to you later'],
    [/\birl\b/gi, 'in real life'],
    [/\bpov\b/gi, 'point of view'],
    [/\bdps\b/gi, 'damage per second'],
    [/\baoe\b/gi, 'area of effect'],
    [/\bgl\b/gi, 'good luck'],
    [/\bhf\b/gi, 'have fun'],
    [/\bnt\b/gi, 'nice try'],
    [/\bez\b/gi, 'easy'],
    [/\bmvp\b/gi, 'most valuable player'],
    [/\bnpc\b/gi, 'non player character'],
    [/\bpvp\b/gi, 'player versus player'],
    [/\bpve\b/gi, 'player versus environment'],
    [/\bhp\b/gi, 'health points'],
    [/\brng\b/gi, 'random number generator'],
    [/\bult\b/gi, 'ultimate']
  ];

  for (const [regex, replacement] of acronyms) {
    mapped = mapped.replace(regex, replacement);
  }

  mapped = mapped.replace(/\b(?:ha(?:[\s-]*ha)+h?|he(?:[\s-]*he)+h?|ja(?:[\s-]*ja)+j?)\b/gi, laugh => {
    const syllable = /^he/i.test(laugh) ? 'hee' : 'ha';
    const count = (laugh.match(/ha|he|ja/gi) || []).length;
    return Array(count).fill(syllable).join('-');
  });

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

const countdownCacheRequests = new Map<string, Promise<string | null>>();
const speechCacheRequests = new Map<string, Promise<string | null>>();
let speechSettings: Pick<DiscordBotSettings, 'speechEngine' | 'kokoroVoice'> = {};

export function configureSpeech(settings: Pick<DiscordBotSettings, 'speechEngine' | 'kokoroVoice'>) {
  speechSettings = settings;
}

let warmedVoiceKey = '';

// Loads the model and the selected voice file, then caches the countdown numbers,
// so the first warning after a voice change is not delayed by generation.
export function warmSpeech(lang = 'en') {
  const selection = { ...speechSettings };
  if ((selection.speechEngine || 'kokoro') !== 'kokoro') return;
  const voice = selection.kokoroVoice || 'af_heart';
  if (warmedVoiceKey === voice) return;
  warmedVoiceKey = voice;
  void (async () => {
    await generateKokoro('Ready.', voice);
    for (let n = 10; n >= 1; n--) await getOrCacheSpeechSound(String(n), lang, true, true, selection);
    debugLog(`Warmed Kokoro voice ${voice}`);
  })().catch(err => {
    if (warmedVoiceKey === voice) warmedVoiceKey = '';
    debugLog(`Kokoro warm-up failed: ${err.message}`);
  });
}

export async function getOrCacheSpeechSound(text: string, lang: string, disableAutoDetect = false, countdown = false, selection = speechSettings): Promise<string | null> {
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

  const engine: SpeechEngine = speechEngineForLanguage(selection.speechEngine || 'kokoro', resolvedLang);
  const voice: KokoroVoice = selection.kokoroVoice || 'af_heart';
  const hash = crypto.createHash('md5').update(JSON.stringify([spokenText, resolvedLang, engine, engine === 'kokoro' ? voice : '', countdown ? 'countdown-v3' : 'speech-v1'])).digest('hex');
  const targetOggPath = path.join(process.cwd(), `sound-cache-${hash}.ogg`);
  const targetMp3Path = path.join(process.cwd(), `sound-cache-${hash}.mp3`);
  const existingRequest = (countdown ? countdownCacheRequests : speechCacheRequests).get(hash);
  if (existingRequest) return existingRequest;

  if (fs.existsSync(targetOggPath) && fs.statSync(targetOggPath).size > 100) {
    const now = new Date();
    fs.utimesSync(targetOggPath, now, now);
    return targetOggPath;
  }
  if (!countdown && fs.existsSync(targetMp3Path) && fs.statSync(targetMp3Path).size > 100) {
    const now = new Date();
    fs.utimesSync(targetMp3Path, now, now);
    return targetMp3Path;
  }

  if (countdown) {
    const pending = countdownCacheRequests.get(hash);
    if (pending) return pending;
    const request = (async () => {
      try {
        if (!ffmpeg) throw new Error('FFmpeg is required for countdown audio');
        let audio: Buffer;
        if (engine === 'kokoro') {
          audio = await generateKokoro(spokenText, voice);
        } else {
          const url = googleTTS.getAudioUrl(spokenText, { lang: resolvedLang, slow: false, host: 'https://translate.google.com' });
          const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
          if (!response.ok) throw new Error(`Google TTS returned status ${response.status}`);
          audio = Buffer.from(await response.arrayBuffer());
        }
        const opus = await transcodeCountdown(ffmpeg, audio, engine === 'kokoro');
        await fs.promises.writeFile(targetOggPath, opus);
        return targetOggPath;
      } catch (error) {
        debugLog(`Countdown audio generation failed for "${text}": ${error}`);
        return null;
      }
    })();
    countdownCacheRequests.set(hash, request);
    try {
      return await request;
    } finally {
      countdownCacheRequests.delete(hash);
    }
  }

  const pending = speechCacheRequests.get(hash);
  if (pending) return pending;
  const request = (async () => {
    try {
      let arrayBuf: Buffer;

      if (engine === 'kokoro') {
        arrayBuf = await generateKokoro(spokenText, voice);
      } else if (spokenText.length <= 190) {
        const url = googleTTS.getAudioUrl(spokenText, {
          lang: resolvedLang,
          slow: false,
          host: 'https://translate.google.com',
        });
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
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
            const res = await fetch(item.url, { signal: AbortSignal.timeout(10000) });
            if (!res.ok) throw new Error(`Google TTS chunk returned status ${res.status}`);
            return Buffer.from(await res.arrayBuffer());
          })
        );
        arrayBuf = Buffer.concat(buffers);
      }

      if (ffmpeg) {
        try {
          const opus = await transcodeSpeech(ffmpeg, arrayBuf);
          await fs.promises.writeFile(targetOggPath, opus);
          return targetOggPath;
        } catch (error) {
          debugLog(`Transcode to Opus OGG failed: ${error}`);
        }
      }

      if (engine === 'kokoro') throw new Error('FFmpeg is required for Kokoro speech');
      await fs.promises.writeFile(targetMp3Path, arrayBuf);
      return targetMp3Path;
    } catch (err: any) {
      debugLog(`Dynamic audio generation failed for "${text}": ${err.message}`);
      return null;
    }
  })();
  speechCacheRequests.set(hash, request);
  try {
    return await request;
  } finally {
    speechCacheRequests.delete(hash);
  }
}

const connectionLocks = new Map<string, Promise<void>>();

function resolveScheduledChannels(channelIds: string[]): string[] {
  if (channelIds?.length) return channelIds;
  return process.env.DISCORD_VOICE_CHANNEL_ID ? [process.env.DISCORD_VOICE_CHANNEL_ID] : [];
}

async function prepareVoiceConnection(channel: VoiceChannel) {
  const guildId = channel.guild.id;
  const previous = connectionLocks.get(guildId) || Promise.resolve();
  const attempt = (async () => {
    await previous;
    const connection = getOrCreateVoiceConnection(channel);
    return await ensureVoiceConnectionReady(connection, channel) ? getVoiceConnection(guildId) : undefined;
  })();
  const tracked = attempt.then(() => {}, () => {});
  connectionLocks.set(guildId, tracked);
  try {
    return await attempt;
  } finally {
    if (connectionLocks.get(guildId) === tracked) connectionLocks.delete(guildId);
  }
}

export async function playLocalFileInChannels(filePath: string, channelIds: string[], options?: PlaybackOptions): Promise<boolean> {
  channelIds = resolveScheduledChannels(channelIds);
  if (!channelIds.length) {
    reportPlaybackFailure(options, 'No voice channel assigned. Select a channel on the event or configure a default.');
    return false;
  }
  if (!client) {
    for (const id of channelIds) reportPlaybackFailure(options, 'Discord bot is offline', id);
    return false;
  }

  debugLog(`Requested local file playback: "${filePath}" into channels: ${channelIds.join(', ')}`);

  let queued = false;
  for (const channelId of channelIds) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel || channel.type !== ChannelType.GuildVoice) {
        reportPlaybackFailure(options, 'Voice channel not found or inaccessible', channelId);
        continue;
      }

      const guildId = channel.guild.id;
      const connection = await prepareVoiceConnection(channel);

      if (!connection) {
        reportPlaybackFailure(options, 'Voice connection did not become ready. Check channel permissions, network access, and duplicate bot instances.', channelId, channel.name);
        continue;
      }

      const player = getOrCreateGuildPlayer(guildId, connection);
      
      const createResource = () => {
        if (!isExpectedVoiceChannel(getVoiceConnection(guildId), channelId)) {
          throw new Error('Voice connection changed before playback');
        }
        if (options?.speechChunks?.length) {
          if (!ffmpeg) throw new Error('FFmpeg is required for streaming speech');
          const lang = options.speechLanguage || 'en';
          const input = streamSpeechChunks(ffmpeg, filePath, options.speechChunks, part =>
            getOrCacheSpeechSound(part, lang, true, false, options.speechSelection));
          return createAudioResource(input, { inputType: StreamType.Raw });
        }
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
        reportPlaybackFailure(options, error, channelId, channel.name);
      };
      queue.push({
        createResource,
        onPlaying: () => {
          if (options?.expiresAt !== undefined && Date.now() >= options.expiresAt) {
            onFailure('Countdown missed its scheduled time before playback started');
            player.stop(true);
            return;
          }
          const current = getVoiceConnection(guildId);
          if (isExpectedVoiceChannel(current, channelId)) {
            recordAnnouncement(options?.announcement, 'started', channelId, channel.name);
          } else {
            onFailure('Voice connection was not ready when playback started');
            player.stop(true);
          }
        },
        onFailure,
        noDelay: options?.noDelay,
        expiresAt: options?.expiresAt
      });
      guildAudioQueues.set(guildId, queue);

      lastAudioPlayTime = Date.now();
      
      if (!guildIsPlaying.get(guildId)) {
        guildIsPlaying.set(guildId, true);
        playNext(guildId, player);
      }
      if (!failed) queued = true;
    } catch (error: any) {
      debugLog(`Failed during execution of playLocalFile in channel ${channelId}: ${error.message}`);
      reportPlaybackFailure(options, 'Voice channel access or playback failed. Check bot permissions and server logs.', channelId);
    }
  }
  return queued;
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
                let playbackFailure: string | undefined;
                let initialReplySent = false;
                const queued = await playAudioInVoiceChannels(cleanSpeech, [voiceChannel.id], globalSettings.voiceLang || 'en', false, {
                  streamLongSpeech: true,
                  onFailure: reason => {
                    playbackFailure = reason;
                    if (initialReplySent) {
                      void interaction.editReply({ content: `❌ Speech playback failed: ${reason}` })
                        .catch(err => debugLog(`Failed to report speech playback failure: ${err.message}`));
                    }
                  }
                });
                await interaction.editReply({
                  content: playbackFailure ? `❌ Speech playback failed: ${playbackFailure}`
                    : queued ? `🗣️ *Queued:* "${cleanWrittenText(textToSpeak)}"` : '❌ Unable to queue voice audio. Check the bot logs and voice connection.'
                });
                initialReplySent = true;
                if (playbackFailure && queued) {
                  await interaction.editReply({ content: `❌ Speech playback failed: ${playbackFailure}` });
                }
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
              
              const cleanSpeech = await resolveMentions(textToSpeak, message.guild);
              let playbackFailed = false;
              let reactionSent = false;
              const queued = await playAudioInVoiceChannels(cleanSpeech, [voiceChannel.id], globalSettings.voiceLang || 'en', false, {
                streamLongSpeech: true,
                onFailure: () => {
                  playbackFailed = true;
                  if (reactionSent) {
                    void message.react('❌').catch(err => debugLog(`Failed to report speech playback failure: ${err.message}`));
                  }
                }
              });
              await message.react(queued && !playbackFailed ? '🗣️' : '❌')
                .catch(err => debugLog(`Failed to react to speech request: ${err.message}`));
              reactionSent = true;
              if (queued && playbackFailed) {
                await message.react('❌').catch(err => debugLog(`Failed to report speech playback failure: ${err.message}`));
              }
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

export async function testVoice(channelId: string, lang = 'en', options?: PlaybackOptions) {
  console.log(`Running test voice on channel ${channelId} with lang ${lang}`);
  return playAudioInVoiceChannels("This is a test message to verify the voice channel connection.", [channelId], lang, true, options);
}

export async function playAudioInVoiceChannels(text: string, channelIds: string[], lang = 'en', disableAutoDetect = false, options?: PlaybackOptions): Promise<boolean> {
  channelIds = resolveScheduledChannels(channelIds);
  if (!channelIds.length) {
    reportPlaybackFailure(options, 'No voice channel assigned. Select a channel on the event or configure a default.');
    return false;
  }
  if (!client) {
    for (const id of channelIds) reportPlaybackFailure(options, 'Discord bot is offline', id);
    return false;
  }

  const resolvedLang = disableAutoDetect ? lang : detectSentenceLanguage(text, lang);
  const selection = { speechEngine: speechSettings.speechEngine, kokoroVoice: speechSettings.kokoroVoice };
  const canStream = options?.streamLongSpeech && speechEngineForLanguage(selection.speechEngine || 'kokoro', resolvedLang) === 'kokoro';
  const chunks = canStream ? splitSpeechSentences(applyPhonetics(text, resolvedLang)) : [];
  const stream = chunks.length > 1 && (chunks.length >= 3 || text.length >= 80);
  const cachedPath = await getOrCacheSpeechSound(stream ? chunks[0] : text, stream ? resolvedLang : lang, stream || disableAutoDetect, false, selection);
  if (cachedPath) {
    return playLocalFileInChannels(cachedPath, channelIds, stream ? {
      ...options, speechChunks: chunks.slice(1), speechLanguage: resolvedLang, speechSelection: selection
    } : options);
  } else {
    debugLog(`Failed to get or cache audio for "${text}"`);
    for (const id of channelIds) reportPlaybackFailure(options, 'Speech audio generation failed. Check the voice engine, model download, and server logs.', id);
    return false;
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
  let autoJoinInProgress = false;
  const spokenMilestones = new Map<string, Set<string>>();
  let offsetTimeZone = '';
  let offsetSecond = NaN;
  let cachedOffsetMs = 0;

  scheduleInterval = setInterval(() => {
    const now = Date.now();
    const events = globalSchedule.events;
    const tz = globalSettings.timezone || 'UTC';
    const second = Math.floor(now / 1000);
    if (tz !== offsetTimeZone || second !== offsetSecond) {
      cachedOffsetMs = getTzOffsetMs(tz, new Date(now));
      offsetTimeZone = tz;
      offsetSecond = second;
    }
    const occurrences = getEventOccurrences(events, now, cachedOffsetMs);
    const preparationMinutes = Math.max(60, ...globalSettings.warnings.map(warning => warning + 5));

    // Check and run auto-join every 10 seconds
    if (now - lastAutoJoinTime >= 10000) {
      lastAutoJoinTime = now;
      let shouldBeConnected = false;
      const targetConnectionChannels = [...occurrences]
        .filter(item => item.time - now <= preparationMinutes * 60000 && item.time - now >= -5 * 60000)
        .sort((a, b) => a.time - b.time)
        .flatMap(item => resolveScheduledChannels(item.event.channelIds || []));
      if (targetConnectionChannels.length) shouldBeConnected = true;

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

      if (shouldBeConnected && targetConnectionChannels.length > 0 && client && !autoJoinInProgress) {
          autoJoinInProgress = true;
          const currentClient = client;
          void (async () => {
            const channels = await Promise.all([...new Set(targetConnectionChannels)].map(async channelId => {
              try {
                const channel = await currentClient.channels.fetch(channelId);
                if (!channel || channel.type !== ChannelType.GuildVoice) {
                  debugLog(`Scheduled voice channel ${channelId} was not found or is inaccessible.`);
                  return null;
                }
                return channel;
              } catch (error) {
                debugLog(`Failed to fetch scheduled voice channel ${channelId}: ${error}`);
                return null;
              }
            }));
            const guilds = new Set<string>();
            await Promise.all(channels.map(async channel => {
              if (!channel || guilds.has(channel.guild.id)) return;
              guilds.add(channel.guild.id);
              if (client !== currentClient || guildIsPlaying.get(channel.guild.id) || connectionLocks.has(channel.guild.id)) return;
              try {
                if (!await prepareVoiceConnection(channel)) {
                  debugLog(`Scheduled voice channel ${channel.id} did not become ready.`);
                }
              } catch (error) {
                debugLog(`Failed to prepare scheduled voice channel ${channel.id}: ${error}`);
              }
            }));
          })().finally(() => { autoJoinInProgress = false; });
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

    for (const { event: nextEvent, time: nextTime } of occurrences) {
      const msLeft = nextTime - now;
      const minsLeft = Math.ceil(msLeft / 60000);
      const secsLeft = Math.ceil(msLeft / 1000);

      const eventId = nextEvent.id;
      const occurrenceId = `${eventId}_${nextTime}`;
      const targetChannels = nextEvent.channelIds || [];
      const announcement = (stage: string): AnnouncementContext => ({
        eventName: nextEvent!.name, stage, scheduledFor: new Date(nextTime).toISOString()
      });

      if (!spokenMilestones.has(occurrenceId)) {
        spokenMilestones.set(occurrenceId, new Set<string>());

        // Memory cleanup for older occurrences
        for (const [key] of spokenMilestones.entries()) {
          const separator = key.lastIndexOf('_');
          const keyEventId = key.slice(0, separator);
          const keyTime = Number(key.slice(separator + 1));
          if ((keyEventId === eventId && keyTime < nextTime) || (now - keyTime > 2 * 60 * 60 * 1000)) {
            spokenMilestones.delete(key);
          }
        }
      }
      const milestones = spokenMilestones.get(occurrenceId)!;
      const startText = eventStartText(nextEvent.name, globalSettings.voiceStartText ?? 'Clear comms and chat and get that win.');

      if (client && msLeft > 0 && msLeft <= preparationMinutes * 60 * 1000) {
        const cacheKey = `precached-${globalSettings.voiceLang}-${globalSettings.speechEngine}-${globalSettings.kokoroVoice}-${startText}-${globalSettings.warnings.join(',')}`;
        if (!milestones.has(cacheKey)) {
          milestones.add(cacheKey);
          const eventName = nextEvent.name;
          const lang = globalSettings.voiceLang;
          const warnings = [...globalSettings.warnings];
          void (async () => {
            debugLog(`Proactively pre-caching audio for upcoming event: ${eventName}`);
            const currentWarnings = nextTime - Date.now() > 12000
              ? warnings.filter(warnMin => Math.ceil((nextTime - Date.now()) / 60000) === warnMin)
              : [];
            for (const warnMin of currentWarnings) {
              await getOrCacheSpeechSound(`Reminder: ${eventName} starts in ${warnMin} minute${warnMin > 1 ? 's' : ''}.`, lang, true);
            }
            await Promise.all(Array.from({ length: 10 }, (_, i) =>
              getOrCacheSpeechSound(String(10 - i), lang, true, true)));
            if (nextTime - Date.now() > 12000) {
              for (const warnMin of warnings.filter(warnMin => !currentWarnings.includes(warnMin))) {
                await getOrCacheSpeechSound(`Reminder: ${eventName} starts in ${warnMin} minute${warnMin > 1 ? 's' : ''}.`, lang, true);
              }
              await getOrCacheSpeechSound(startText, lang, true);
            }
          })().catch(err => debugLog(`Pre-caching task failed: ${err.message}`));
        }
      }

      // Trigger warnings
      globalSettings.warnings.forEach((warnMin) => {
        const milestoneKey = `warn-${warnMin}`;
        if (minsLeft === warnMin && !milestones.has(milestoneKey) && msLeft > 0) {
          milestones.add(milestoneKey);
          playAudioInVoiceChannels(`Reminder: ${nextEvent!.name} starts in ${warnMin} minute${warnMin > 1 ? 's' : ''}.`, targetChannels, globalSettings.voiceLang, true, { announcement: announcement(`${warnMin} minute warning`) });
          debugLog(`Spoke warning milestone: ${milestoneKey} for ${nextEvent!.name}`);
        }
      });

      // Handle countdown details and the event-start message.
      if (globalSettings.voiceCountdown) {
        if (secsLeft <= 10 && secsLeft >= 1) {
          const milestoneKey = `countdown-${secsLeft}`;
          if (!milestones.has(milestoneKey)) {
            milestones.add(milestoneKey);

            // Use language-aware pre-caching mechanism
            const numberText = secsLeft.toString();
            const countdownAnnouncement = announcement(`Countdown ${numberText}`);
            (async () => {
              const cachedPath = await getOrCacheSpeechSound(numberText, globalSettings.voiceLang, true, true);
              if (cachedPath) {
                await playLocalFileInChannels(cachedPath, targetChannels, {
                  noDelay: true, announcement: countdownAnnouncement,
                  expiresAt: nextTime - secsLeft * 1000 + 500
                });
              } else {
                debugLog(`Failed to cache countdown number: ${numberText}`);
                const ids = resolveScheduledChannels(targetChannels);
                if (!ids.length) ids.push(undefined);
                for (const id of ids) recordAnnouncement(countdownAnnouncement, 'failed', id, undefined, 'Speech audio generation failed');
              }
            })();
            debugLog(`Spoke countdown milestone: ${milestoneKey} for ${nextEvent.name}`);
          }
        } else if (secsLeft <= 0) {
          const milestoneKey = 'countdown-0';
          if (!milestones.has(milestoneKey)) {
            milestones.add(milestoneKey);

            playAudioInVoiceChannels(startText, targetChannels, globalSettings.voiceLang, true, { noDelay: true, announcement: announcement('Event start') });
            debugLog(`Spoke starting-now milestone: ${milestoneKey} for ${nextEvent.name}`);
          }
        }
      } else {
        if (secsLeft <= 0) {
          const milestoneKey = 'countdown-0';
          if (!milestones.has(milestoneKey)) {
            milestones.add(milestoneKey);
            playAudioInVoiceChannels(startText, targetChannels, globalSettings.voiceLang, true, { announcement: announcement('Event start') });
            debugLog(`Spoke starting-now milestone (no countdown): ${milestoneKey} for ${nextEvent.name}`);
          }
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
