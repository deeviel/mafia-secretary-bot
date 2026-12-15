export interface ScheduledEvent {
  id: string;
  name: string;
  time: string; // "HH:mm" in 24h format
  enabled: boolean;
  channelIds?: string[];
  days?: number[];
}

export interface DiscordBotSettings {
  warnings: number[];
  voiceCountdown: boolean;
  timezone?: string;
  voiceLang?: string;
  voiceStartText?: string;
  warningAudioOffsetSec?: number;
  warningAudioFileName?: string;
  warningAudioVolume?: number;
  enableWarningAudio?: boolean;
}

export interface AnnouncementRecord {
  id: string;
  timestamp: string;
  scheduledFor: string;
  eventName: string;
  stage: string;
  channelId?: string;
  channelName?: string;
  status: 'started' | 'failed';
  error?: string;
}

export interface MemorySample {
  timestamp: string;
  hostUsedBytes: number;
  hostTotalBytes: number;
  processRssBytes: number;
  processHeapUsedBytes: number;
}

export interface VoiceStatus {
  guildId: string;
  guildName: string;
  channelId: string | null;
  channelName: string | null;
  status: string;
}
