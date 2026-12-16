import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { KokoroVoice } from './ttsOptions.js';

const workerSource = `
const { parentPort, workerData } = require('node:worker_threads');
const { KokoroTTS } = require(workerData.kokoro);
const { env, RawAudio } = require(workerData.transformers);
env.cacheDir = workerData.cacheDir;
let model;
parentPort.on('message', async ({ text, voice }) => {
  try {
    model ||= await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: workerData.dtype, device: 'cpu' });
    const parts = [];
    let part = '';
    const flush = () => { if (part) { parts.push(part); part = ''; } };
    for (const word of text.split(/\\s+/).filter(Boolean)) {
      if (word.length > 70) {
        flush();
        parts.push(...(word.match(/.{1,70}/g) || []));
        continue;
      }
      if (part && part.length + word.length + 1 > 70) flush();
      part += (part ? ' ' : '') + word;
      if (part.length >= 40 && /[,;:.!?]$/.test(word)) flush();
    }
    flush();
    const clips = [];
    let length = 0;
    for (const part of parts) {
      const clip = await model.generate(part, { voice });
      clips.push(clip);
      length += clip.audio.length;
    }
    const gap = Math.round(clips[0].sampling_rate * 0.1);
    length += gap * (clips.length - 1);
    const samples = new Float32Array(length);
    let offset = 0;
    for (const clip of clips) {
      samples.set(clip.audio, offset);
      offset += clip.audio.length + gap;
    }
    const wav = new RawAudio(samples, clips[0].sampling_rate).toWav();
    parentPort.postMessage({ audio: wav }, [wav]);
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
});
`;

type Job = {
  text: string;
  voice: KokoroVoice;
  resolve: (audio: Buffer) => void;
  reject: (error: Error) => void;
};

const queue: Job[] = [];
let worker: Worker | undefined;
let active: Job | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function finish(error?: Error, audio?: ArrayBuffer) {
  if (!active) return;
  if (timer) clearTimeout(timer);
  const job = active;
  active = undefined;
  if (error) job.reject(error);
  else if (audio) job.resolve(Buffer.from(audio));
  else job.reject(new Error('Kokoro returned no audio'));
  if (!queue.length) worker?.unref();
  runNext();
}

function failWorker(instance: Worker, error: Error) {
  if (worker !== instance) return;
  worker = undefined;
  void instance.terminate();
  finish(error);
}

function runNext() {
  if (active || !queue.length) return;
  active = queue.shift();
  try {
    if (!worker) {
      const requireFromEntry = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
      worker = new Worker(workerSource, {
        eval: true,
        workerData: {
          kokoro: requireFromEntry.resolve('kokoro-js'),
          transformers: requireFromEntry.resolve('@huggingface/transformers'),
          cacheDir: path.resolve(process.env.KOKORO_CACHE_DIR || path.join(process.cwd(), '.kokoro-cache')),
          dtype: ['fp32', 'q4', 'q8'].includes(process.env.KOKORO_DTYPE || '') ? process.env.KOKORO_DTYPE : 'fp32'
        }
      });
      const instance = worker;
      instance.on('message', (message: { audio?: ArrayBuffer; error?: string }) => {
        if (worker === instance) finish(message.error ? new Error(message.error) : undefined, message.audio);
      });
      instance.on('error', error => failWorker(instance, error));
      instance.on('exit', code => failWorker(instance, new Error(`Kokoro worker exited (${code})`)));
    }
    worker.ref();
    const instance = worker;
    timer = setTimeout(() => failWorker(instance, new Error('Kokoro generation timed out')), 240_000);
    worker.postMessage({ text: active!.text, voice: active!.voice });
  } catch (error) {
    finish(error instanceof Error ? error : new Error(String(error)));
  }
}

export function generateKokoro(text: string, voice: KokoroVoice): Promise<Buffer> {
  if (!text.trim()) return Promise.reject(new Error('Speech text is empty'));
  if (queue.length + (active ? 1 : 0) >= 32) return Promise.reject(new Error('Kokoro generation queue is full'));
  return new Promise((resolve, reject) => {
    queue.push({ text, voice, resolve, reject });
    runNext();
  });
}
