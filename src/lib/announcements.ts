import { spawn } from 'child_process';

export function currentMafiaChannel(
  guilds: Iterable<{ name: string; channelId: string | null }>
): string | undefined {
  const channels = Array.from(guilds)
    .filter(guild => guild.name === 'Mafia' && guild.channelId)
    .map(guild => guild.channelId!);
  return channels.length === 1 ? channels[0] : undefined;
}

export function discardExpiredCountdowns<T extends { expiresAt?: number; onFailure?: (error: string) => void }>(
  queue: T[], now: number
): void {
  while (queue.length && queue[0].expiresAt !== undefined && now >= queue[0].expiresAt!) {
    queue.shift()?.onFailure?.('Countdown missed its scheduled time while waiting for audio');
  }
}

export function isExpectedVoiceChannel(
  connection: { state: { status: string }; joinConfig: { channelId?: string | null } } | undefined,
  channelId: string
): boolean {
  return connection?.state.status === 'ready' && connection.joinConfig.channelId === channelId;
}

export function transcodeSpeech(ffmpegPath: string, audio: Buffer, countdown = false, kokoro = false): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
      '-af', countdown
        ? kokoro
          ? 'silenceremove=start_periods=1:start_duration=0.01:start_threshold=-40dB:stop_periods=-1:stop_duration=0.12:stop_threshold=-40dB,atempo=1.35,atrim=duration=0.85'
          : 'silenceremove=start_periods=1:start_duration=0.01:start_threshold=-45dB,atempo=1.35,atrim=duration=0.85'
        : 'adelay=500|500,apad=pad_dur=0.6',
      '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '2',
      '-f', 'ogg', 'pipe:1'
    ]);
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    process.stdout.on('data', chunk => output.push(chunk));
    process.stderr.on('data', chunk => errors.push(chunk));
    process.on('error', reject);
    process.stdin.on('error', error => reject(error));
    process.on('close', code => {
      if (code !== 0) {
        reject(new Error(`Speech audio conversion failed: ${Buffer.concat(errors).toString().trim()}`));
      } else {
        const result = Buffer.concat(output);
        if (result.length <= 100) reject(new Error('Speech audio conversion produced no audio'));
        else resolve(result);
      }
    });
    process.stdin.end(audio);
  });
}

export function transcodeCountdown(ffmpegPath: string, audio: Buffer, kokoro = false): Promise<Buffer> {
  return transcodeSpeech(ffmpegPath, audio, true, kokoro);
}

export function transcodeBrowserSample(ffmpegPath: string, audio: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
      '-c:a', 'pcm_s16le', '-ar', '24000', '-ac', '1', '-f', 'wav', 'pipe:1'
    ]);
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    process.stdout.on('data', chunk => output.push(chunk));
    process.stderr.on('data', chunk => errors.push(chunk));
    process.on('error', reject);
    process.stdin.on('error', reject);
    process.on('close', code => {
      if (code !== 0) reject(new Error(`Sample conversion failed: ${Buffer.concat(errors).toString().trim()}`));
      else resolve(Buffer.concat(output));
    });
    process.stdin.end(audio);
  });
}
