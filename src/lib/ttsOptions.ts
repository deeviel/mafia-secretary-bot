export const KOKORO_VOICES = ['af_heart', 'af_bella', 'am_adam', 'bf_emma'] as const;
export type KokoroVoice = typeof KOKORO_VOICES[number];
export type SpeechEngine = 'kokoro' | 'google';

export function isKokoroVoice(value: unknown): value is KokoroVoice {
  return typeof value === 'string' && KOKORO_VOICES.some(voice => voice === value);
}

export function isSpeechEngine(value: unknown): value is SpeechEngine {
  return value === 'kokoro' || value === 'google';
}

export function speechEngineForLanguage(engine: SpeechEngine, language: string): SpeechEngine {
  return language.toLowerCase().split('-')[0] === 'en' ? engine : 'google';
}
