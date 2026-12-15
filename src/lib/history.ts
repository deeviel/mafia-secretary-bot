import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { AnnouncementRecord, MemorySample } from '../types.js';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
type HistoryKind = 'announcements' | 'memory';

export class HistoryStore {
  private pending: Promise<void> = Promise.resolve();
  private lastCleanupDay = '';

  constructor(private readonly directory: string) {}

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.pending.then(operation);
    this.pending = result.catch(error => {
      console.error('Diagnostics history write failed:', error);
    });
    return result;
  }

  append(kind: 'announcements', record: AnnouncementRecord): Promise<void>;
  append(kind: 'memory', record: MemorySample): Promise<void>;
  append(kind: HistoryKind, record: AnnouncementRecord | MemorySample): Promise<void> {
    return this.enqueue(async () => {
      await fs.promises.mkdir(this.directory, { recursive: true });
      const day = new Date(record.timestamp).toISOString().slice(0, 10);
      await fs.promises.appendFile(path.join(this.directory, `${kind}-${day}.jsonl`), JSON.stringify(record) + '\n', 'utf8');
    });
  }

  cleanup(now = Date.now()): Promise<void> {
    const today = new Date(now).toISOString().slice(0, 10);
    if (this.lastCleanupDay === today) return Promise.resolve();
    return this.enqueue(async () => {
      await fs.promises.mkdir(this.directory, { recursive: true });
      const cutoffDay = new Date(now - RETENTION_MS).toISOString().slice(0, 10);
      for (const file of await fs.promises.readdir(this.directory)) {
        const match = /^(?:announcements|memory)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file);
        if (match && match[1] < cutoffDay) {
          await fs.promises.unlink(path.join(this.directory, file));
        }
      }
      this.lastCleanupDay = today;
    });
  }

  async read(kind: 'announcements', limit: number, now?: number, offset?: number): Promise<AnnouncementRecord[]>;
  async read(kind: 'memory', limit: number, now?: number, offset?: number): Promise<MemorySample[]>;
  async read(kind: HistoryKind, limit: number, now = Date.now(), offset = 0): Promise<(AnnouncementRecord | MemorySample)[]> {
    await this.pending;
    let files: string[];
    try {
      files = await fs.promises.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const cutoff = now - RETENTION_MS;
    const cutoffDay = new Date(cutoff).toISOString().slice(0, 10);
    const pattern = new RegExp(`^${kind}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`);
    const matching = files.filter(file => {
      const match = pattern.exec(file);
      return match && match[1] >= cutoffDay;
    }).sort().reverse();
    const records: (AnnouncementRecord | MemorySample)[] = [];
    for (const file of matching) {
      const dayRecords: (AnnouncementRecord | MemorySample)[] = [];
      const lines = readline.createInterface({
        input: fs.createReadStream(path.join(this.directory, file), { encoding: 'utf8' }),
        crlfDelay: Infinity
      });
      for await (const line of lines) {
        if (!line.trim()) continue;
        const record = JSON.parse(line) as AnnouncementRecord | MemorySample;
        const time = Date.parse(record.timestamp);
        if (Number.isFinite(time) && time >= cutoff && time <= now) {
          dayRecords.push(record);
          if (dayRecords.length > limit + offset) dayRecords.shift();
        }
      }
      records.push(...dayRecords.reverse());
      if (records.length >= limit + offset) break;
    }
    return records.slice(offset, offset + limit);
  }
}

export const historyStore = new HistoryStore(path.join(process.cwd(), '.diagnostics'));
