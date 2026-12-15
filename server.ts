import express from "express";
import path from "path";
import fs from "fs";
import dotenv from "dotenv";
import os from "os";
import { WebSocketServer } from "ws";

import { initDiscordBot, getAvailableVoiceChannels, getVoiceStatuses, isDiscordConnected, playAudioInVoiceChannels, startScheduleLoop } from "./discordBot.js";
import { ScheduledEvent, DiscordBotSettings } from "./src/types.js";
import { historyStore } from "./src/lib/history.js";
import { APP_VERSION } from "./src/version.js";

dotenv.config();

process.on('uncaughtException', (err: any) => {
  const errStr = err ? (err.message || String(err)) : '';
  if (errStr.includes('Cannot perform IP discovery') || errStr.includes('socket closed')) {
    console.log(`[Voice Connection Diagnostics] Handled anticipated Voice Connection uncaught exception cleanly (UDP IP discovery restricted inside Google Cloud Run/Sandbox environment).`);
    return;
  }
  console.error('UNCAUGHT EXCEPTION:', err);
});
process.on('unhandledRejection', (reason: any, promise) => {
  const reasonStr = reason ? (reason.message || String(reason)) : '';
  if (reasonStr.includes('Cannot perform IP discovery') || reasonStr.includes('socket closed')) {
    console.log(`[Voice Connection Diagnostics] Handled anticipated Voice Connection unhandled rejection cleanly (UDP IP discovery restricted inside Google Cloud Run/Sandbox environment).`);
    return;
  }
  console.error('UNHANDLED REJECTION at:', promise, 'reason:', reason);
});

// Global in-memory schedule for simplicity across the Applet.
export const globalSchedule: { events: ScheduledEvent[] } = {
  events: [
    { id: '1', name: 'Morning Standup', time: '10:00', enabled: true },
    { id: '2', name: 'Lunch Break', time: '12:00', enabled: true },
    { id: '3', name: 'Focus Session End', time: '16:00', enabled: true },
  ]
};

export const globalSettings: DiscordBotSettings = {
  warnings: [30, 15, 5, 1], // Notification minutes
  voiceCountdown: true,      // 10s countdown
  timezone: "Asia/Manila",
  voiceLang: "en",
  voiceStartText: "Clear comms and chat and get that win.",
  warningAudioOffsetSec: 30,
  warningAudioFileName: "godfather-theme-15s.mp3",
  warningAudioVolume: 100,
  enableWarningAudio: true
};

function isScheduledEvent(value: unknown): value is ScheduledEvent {
  if (typeof value !== 'object' || value === null) return false;
  const event = value as Record<string, unknown>;
  return typeof event.id === 'string' && event.id.trim().length > 0
    && typeof event.name === 'string' && event.name.trim().length > 0
    && typeof event.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(event.time)
    && typeof event.enabled === 'boolean'
    && (event.channelIds === undefined || (Array.isArray(event.channelIds) && event.channelIds.every(id => typeof id === 'string' && id.length > 0)))
    && (event.days === undefined || (Array.isArray(event.days) && event.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6)));
}

function isValidSchedule(value: unknown): value is ScheduledEvent[] {
  return Array.isArray(value)
    && value.every(isScheduledEvent)
    && new Set(value.map(event => event.id)).size === value.length;
}

const PREFS_FILE = path.join(process.cwd(), '.discord-prefs.json');
try {
  if (fs.existsSync(PREFS_FILE)) {
    const prefs = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf-8'));
    if (prefs.token) {
      process.env.DISCORD_TOKEN = prefs.token;
    }
    if (isValidSchedule(prefs.schedule)) {
      globalSchedule.events = prefs.schedule;
    } else if (prefs.schedule !== undefined) {
      console.error("Ignoring invalid saved schedule.");
    }
    if (prefs.settings) {
      Object.assign(globalSettings, prefs.settings);
    }
  }
} catch (e) {}

// Periodically clean up dynamic TTS audio cache to prevent storage bloat
setInterval(() => {
  try {
    const files = fs.readdirSync(process.cwd());
    const now = Date.now();
    for (const file of files) {
      if (file.startsWith('sound-cache-') && (file.endsWith('.ogg') || file.endsWith('.mp3'))) {
        // MD5 hashes are 32 chars, so dynamic files have long names (length > 30)
        // Static alert sounds (e.g., sound-cache-10.ogg) have short names and are kept
        if (file.length > 30) {
          const filePath = path.join(process.cwd(), file);
          const stats = fs.statSync(filePath);
          // Delete dynamic TTS files older than 24 hours
          if (now - stats.mtimeMs > 24 * 60 * 60 * 1000) {
            fs.unlinkSync(filePath);
            console.log(`[Storage Cleanup] Deleted old TTS cache file: ${file}`);
          }
        }
      }
    }
  } catch (e) {}
}, 12 * 60 * 60 * 1000); // Check every 12 hours

function savePrefs() {
  try {
    const data = {
      token: process.env.DISCORD_TOKEN,
      schedule: globalSchedule.events,
      settings: globalSettings
    };
    fs.writeFileSync(PREFS_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error("Failed to write prefs:", e);
  }
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  let previousCpuSample: { total: number; idle: number } | null = null;
  let previousCpuSampleAt = 0;
  let cachedCpuPercent = 0;
  const sampleMemory = () => {
    const memory = process.memoryUsage();
    const hostTotalBytes = os.totalmem();
    void historyStore.append('memory', {
      timestamp: new Date().toISOString(),
      hostTotalBytes,
      hostUsedBytes: hostTotalBytes - os.freemem(),
      processRssBytes: memory.rss,
      processHeapUsedBytes: memory.heapUsed
    }).then(() => historyStore.cleanup()).catch(error => {
      console.error('Failed to record diagnostics:', error);
    });
  };
  sampleMemory();
  setInterval(sampleMemory, 5 * 60 * 1000).unref();
  
  app.use(express.json({ limit: '50mb' }));

  // Security Middleware removed as basic auth is handled by CloudPanel.

  app.get("/api/version", (req, res) => {
    res.set('Cache-Control', 'no-store').json({ version: APP_VERSION });
  });

  // API to get events
  app.get("/api/schedule", (req, res) => {
    res.json(globalSchedule.events);
  });

  // API to update events
  app.post("/api/schedule", (req, res) => {
    const events = req.body?.events;
    if (!isValidSchedule(events)) {
      return res.status(400).json({ error: "Schedule must contain valid, uniquely identified events." });
    }
    globalSchedule.events = events;
    savePrefs();
    res.json({ success: true, events: globalSchedule.events });
  });

  // API to get settings
  app.get("/api/settings", (req, res) => {
    res.json(globalSettings);
  });

  // API to update settings
  app.post("/api/settings", (req, res) => {
    if (req.body.warnings && Array.isArray(req.body.warnings)) {
      globalSettings.warnings = req.body.warnings;
    }
    if (typeof req.body.voiceCountdown === 'boolean') {
      globalSettings.voiceCountdown = req.body.voiceCountdown;
    }
    if (typeof req.body.voiceLang === 'string') {
      globalSettings.voiceLang = req.body.voiceLang;
    }
    if (typeof req.body.voiceStartText === 'string') {
      globalSettings.voiceStartText = req.body.voiceStartText;
    }
    if (typeof req.body.warningAudioOffsetSec === 'number') {
      globalSettings.warningAudioOffsetSec = req.body.warningAudioOffsetSec;
    }
    if (typeof req.body.warningAudioFileName === 'string') {
      globalSettings.warningAudioFileName = req.body.warningAudioFileName;
    }
    if (typeof req.body.warningAudioVolume === 'number') {
      globalSettings.warningAudioVolume = req.body.warningAudioVolume;
    }
    if (typeof req.body.enableWarningAudio === 'boolean') {
      globalSettings.enableWarningAudio = req.body.enableWarningAudio;
    }
    globalSettings.timezone = "Asia/Manila";
    savePrefs();
    res.json({ success: true, settings: globalSettings });
  });

  // API to list customized/uploaded warning audio files
  app.get("/api/audio-files", (req, res) => {
    try {
      const files = fs.readdirSync(process.cwd());
      const mp3Files = files.filter(f => f.endsWith('.mp3') && !f.startsWith('sound-cache-') && !f.startsWith('tts-temp-'));
      res.json({ files: mp3Files });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // API to upload custom audio files
  app.post("/api/upload-audio", (req, res) => {
    const { name, data } = req.body;
    if (!name || !data) {
      return res.status(400).json({ error: "Missing name or data" });
    }
    
    // Prevent directory traversal or malicious filenames
    const cleanName = path.basename(name).replace(/[^a-zA-Z0-9.\-_]/g, "");
    if (!cleanName.endsWith('.mp3')) {
      return res.status(400).json({ error: "Only .mp3 files are allowed for security." });
    }
    
    try {
      // Decode base64
      const buffer = Buffer.from(data, 'base64');
      const targetPath = path.join(process.cwd(), cleanName);
      
      fs.writeFileSync(targetPath, buffer);
      console.log(`Successfully uploaded custom audio file: ${cleanName} (${buffer.byteLength} bytes)`);
      
      // Auto upgrade settings to use this uploaded file
      globalSettings.warningAudioFileName = cleanName;
      savePrefs();
      
      res.json({ success: true, fileName: cleanName, message: "Audio uploaded successfully!" });
    } catch (err: any) {
      console.error("Audio upload error:", err);
      res.status(500).json({ error: "Failed to save file: " + err.message });
    }
  });

  // API to get discord voice channels
  app.get("/api/discord/channels", (req, res) => {
    res.json(getAvailableVoiceChannels());
  });

  // API to query connection status
  app.get("/api/discord/status", (req, res) => {
    res.json({ connected: isDiscordConnected() });
  });

  app.get("/api/discord/voice-status", (req, res) => {
    res.json({ connected: isDiscordConnected(), guilds: getVoiceStatuses() });
  });

  app.get("/api/diagnostics/announcements", async (req, res) => {
    try {
      const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
        return res.status(400).json({ error: 'Invalid history offset' });
      }
      const records = await historyStore.read('announcements', 101, Date.now(), offset);
      res.json({ records: records.slice(0, 100), hasMore: records.length > 100 });
    } catch (error) {
      console.error('Failed to read announcement history:', error);
      res.status(500).json({ error: 'Failed to read announcement history' });
    }
  });

  app.get("/api/diagnostics/memory", async (req, res) => {
    try {
      res.json({ samples: (await historyStore.read('memory', 9000)).reverse() });
    } catch (error) {
      console.error('Failed to read memory history:', error);
      res.status(500).json({ error: 'Failed to read memory history' });
    }
  });

  // API to fetch system stats
  app.get("/api/system/stats", (req, res) => {
    try {
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const usedMem = totalMem - freeMem;
      const memPercent = Math.round((usedMem / totalMem) * 100);
      const processMemory = process.memoryUsage();
      
      const cpus = os.cpus();
      const cpuSample = cpus.reduce((sample, cpu) => {
        const times = cpu.times;
        const total = Object.values(times).reduce((sum, value) => sum + value, 0);
        return { total: sample.total + total, idle: sample.idle + times.idle };
      }, { total: 0, idle: 0 });
      const sampleAt = Date.now();
      if (!previousCpuSample) {
        previousCpuSample = cpuSample;
        previousCpuSampleAt = sampleAt;
      } else if (sampleAt - previousCpuSampleAt >= 1000) {
        const elapsedTotal = cpuSample.total - previousCpuSample.total;
        const elapsedIdle = cpuSample.idle - previousCpuSample.idle;
        if (elapsedTotal > 0) {
          cachedCpuPercent = Math.round(Math.max(0, Math.min(1, 1 - elapsedIdle / elapsedTotal)) * 100);
        }
        previousCpuSample = cpuSample;
        previousCpuSampleAt = sampleAt;
      }

      res.json({
        cpuPercent: cachedCpuPercent,
        memPercent,
        totalMem: Math.round(totalMem / (1024 * 1024 * 1024) * 10) / 10,
        usedMem: Math.round(usedMem / (1024 * 1024 * 1024) * 10) / 10,
        processRssMb: Math.round(processMemory.rss / (1024 * 1024)),
        processHeapUsedMb: Math.round(processMemory.heapUsed / (1024 * 1024))
      });
    } catch (e) {
      res.status(500).json({ error: "Failed to get stats" });
    }
  });

  // API to test voice connection latency
  app.post("/api/discord/test-latency", async (req, res) => {
    try {
      const { channelId, lang } = req.body;
      if (!channelId) {
        return res.status(400).json({ error: "channelId is required" });
      }
      
      const startTime = Date.now();
      await playAudioInVoiceChannels("Testing network latency now.", [channelId], lang || 'en', true);
      const latency = Date.now() - startTime;
      
      res.json({ success: true, latency });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // API to connect externally
  app.post("/api/discord/connect", async (req, res) => {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: "Token is required" });
    
    try {
      await initDiscordBot(globalSchedule, globalSettings, token);
      
      process.env.DISCORD_TOKEN = token;
      savePrefs();

      res.json({ success: true, message: "Connected to Discord successfully!" });
    } catch (err: any) {
      res.status(400).json({ error: "Failed to connect: " + err.message });
    }
  });

  // API to disconnect and disengage of token conflict
  app.post("/api/discord/disconnect", async (req, res) => {
    try {
      const { stopDiscordBot } = await import("./discordBot.js");
      stopDiscordBot();
      process.env.DISCORD_TOKEN = "";
      savePrefs();
      res.json({ success: true, message: "Discord bot stopped successfully and session disengaged." });
    } catch (err: any) {
      res.status(500).json({ error: "Failed to disengage bot: " + err.message });
    }
  });

  app.post("/api/discord/test", async (req, res) => {
    try {
      const { testVoice } = await import("./discordBot.js");
      const { channelId, lang } = req.body;
      if (!channelId) return res.status(400).json({ error: "Missing channelId" });
      
      await testVoice(channelId, lang || 'en');
      res.json({ success: true, message: "Test voice requested." });
    } catch (err: any) {
      console.error(err);
      res.status(500).json({ error: err.message, stack: err.stack });
    }
  });

  // Catch-all for API routes to prevent Vite SPA fallback from returning HTML
  app.use("/api", (req, res) => {
    res.status(404).json({ error: "API endpoint not found: " + req.method + " " + req.url });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });

  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws: any) => {
    ws.on('message', (msg: any) => {
      if (msg.toString() === 'ping') ws.send('pong');
    });
  });

  startScheduleLoop(globalSchedule, globalSettings);

  // Initialize Discord Bot
  if (process.env.DISCORD_TOKEN) {
    initDiscordBot(globalSchedule, globalSettings)
      .then(() => console.log("Discord bot initialized."))
      .catch(e => console.error("Failed to initialize discord bot:", e));
  } else {
    console.log("DISCORD_TOKEN environment variable is not set. Discord features are disabled.");
  }
}

startServer();
