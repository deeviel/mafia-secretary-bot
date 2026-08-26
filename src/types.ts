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
