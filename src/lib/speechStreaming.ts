import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';

const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

export function splitSpeechSentences(text: string): string[] {
  const sentences: string[] = [];
  for (const { segment } of sentenceSegmenter.segment(text)) {
    const sentence = segment.trim();
    if (!sentence) continue;
    if (sentences.length && /\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc)\.$/i.test(sentences[sentences.length - 1])) {
      sentences[sentences.length - 1] += ` ${sentence}`;
    } else {
      sentences.push(sentence);
    }
  }
  const chunks: string[] = [];
  for (const sentence of sentences) {
    let part = '';
    for (const word of sentence.split(/\s+/)) {
      if (part && part.length + word.length + 1 > 180) {
        chunks.push(part);
        part = '';
      }
      if (word.length > 180) {
        const segments = word.match(/.{1,180}/g) || [];
        chunks.push(...segments.slice(0, -1));
        part = segments[segments.length - 1] || '';
      } else {
        part += (part ? ' ' : '') + word;
      }
    }
    if (part) chunks.push(part);
  }
  return chunks;
}

async function* decodeChunk(ffmpegPath: string, file: string, first: boolean): AsyncGenerator<Buffer> {
  const filter = `${first ? '' : 'atrim=start=0.5,asetpts=PTS-STARTPTS,'}areverse,atrim=start=0.4,asetpts=PTS-STARTPTS,areverse`;
  const child = spawn(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-i', file, '-af', filter,
    '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'
  ]);
  const errors: Buffer[] = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  const completed = new Promise<{ code: number | null; error?: Error }>(resolve => {
    child.once('error', error => resolve({ code: null, error }));
    child.once('close', code => resolve({ code }));
  });
  try {
    for await (const chunk of child.stdout) yield chunk as Buffer;
    const result = await completed;
    if (result.error) throw result.error;
    if (result.code !== 0) throw new Error(`Speech chunk decoding failed: ${Buffer.concat(errors).toString().trim()}`);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
    await completed;
  }
}

export function streamSpeechChunks(
  ffmpegPath: string,
  firstFile: string,
  remaining: string[],
  generate: (text: string) => Promise<string | null>
): Readable {
  async function* chunks() {
    let file = firstFile;
    for (let i = 0; i <= remaining.length; i++) {
      const next = i < remaining.length
        ? generate(remaining[i]).then(path => ({ path }), error => ({ error }))
        : undefined;
      yield* decodeChunk(ffmpegPath, file, i === 0);
      if (next) {
        let result: Awaited<typeof next> | undefined;
        let waits = 0;
        while (!result) {
          let timer: number;
          const ready = await Promise.race([
            next.then(value => ({ value })),
            new Promise<undefined>(resolve => { timer = setTimeout(resolve, 100); })
          ]);
          clearTimeout(timer!);
          if (ready) result = ready.value;
          else {
            if (++waits >= 150) throw new Error('Timed out waiting for the next speech sentence');
            // Keep the Discord player alive while the next sentence is generated.
            yield Buffer.alloc(48000 * 2 * 2 / 10);
          }
        }
        if ('error' in result) throw result.error;
        if (!result.path) throw new Error('Speech generation failed for a later part of the message');
        file = result.path;
      }
    }
  }
  return Readable.from(chunks(), { objectMode: false });
}
