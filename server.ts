import express from "express";
import path from "path";
import fs from "fs";
import dotenv from "dotenv";
import os from "os";
import { WebSocketServer } from "ws";

import { configureSpeech, warmSpeech, getOrCacheSpeechSound, initDiscordBot, getAvailableVoiceChannels, getVoiceStatuses, isDiscordConnected, playAudioInVoiceChannels, startScheduleLoop } from "./discordBot.js";
import { ScheduledEvent, DiscordBotSettings } from "./src/types.js";
import { isKokoroVoice, isSpeechEngine } from "./src/lib/ttsOptions.js";
import { transcodeBrowserSample } from "./src/lib/announcements.js";
import ffmpeg from "ffmpeg-static";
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
  speechEngine: "kokoro",
  kokoroVoice: "af_heart"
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

function isValidWarnings(value: unknown): value is number[] {
  return Array.isArray(value)
    && value.every(warning => Number.isSafeInteger(warning) && warning > 0)
    && new Set(value).size === value.length;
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
      const { warningAudioOffsetSec, warningAudioFileName, warningAudioVolume, enableWarningAudio, ...settings } = prefs.settings;
      Object.assign(globalSettings, settings);
    }
  }
} catch (e) {}

if (!isSpeechEngine(globalSettings.speechEngine)) {
  console.error("Invalid saved speech engine; using Kokoro.");
  globalSettings.speechEngine = 'kokoro';
}
if (!isValidWarnings(globalSettings.warnings)) {
  console.error("Invalid saved warning settings; using defaults.");
  globalSettings.warnings = [30, 15, 5, 1];
}
if (!isKokoroVoice(globalSettings.kokoroVoice)) {
  console.error("Invalid saved Kokoro voice; using af_heart.");
  globalSettings.kokoroVoice = 'af_heart';
}
configureSpeech(globalSettings);
warmSpeech(globalSettings.voiceLang);

function savePrefs() {
  try {
    const data = {
      token: process.env.DISCORD_TOKEN,
      schedule: globalSchedule.events,
      settings: globalSettings
    };
    fs.writeFileSync(PREFS_FILE, JSON.stringify(data, null, 2));
    return true;
  } catch (e) {
    console.error("Failed to write prefs:", e);
    return false;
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
    if (!process.env.DISCORD_VOICE_CHANNEL_ID) {
      const missingChannel = events.find(event => {
        if (!event.enabled || event.channelIds?.length) return false;
        const previous = globalSchedule.events.find(item => item.id === event.id);
        return !previous || !previous.enabled || previous.name !== event.name || previous.time !== event.time
          || JSON.stringify(previous.days || []) !== JSON.stringify(event.days || [])
          || !!previous.channelIds?.length;
      });
      if (missingChannel) {
        return res.status(400).json({ error: `Assign a voice channel to "${missingChannel.name}" or configure a default channel.` });
      }
    }
    const previousEvents = globalSchedule.events;
    globalSchedule.events = events;
    if (!savePrefs()) {
      globalSchedule.events = previousEvents;
      return res.status(500).json({ error: "Could not save schedule." });
    }
    res.json({ success: true, events: globalSchedule.events });
  });

  // API to get settings
  app.get("/api/settings", (req, res) => {
    res.json(globalSettings);
  });

  // API to update settings
  app.post("/api/settings", (req, res) => {
    if (req.body.warnings !== undefined && !isValidWarnings(req.body.warnings)) {
      return res.status(400).json({ error: "Warnings must be unique positive whole numbers." });
    }
    if (req.body.speechEngine !== undefined && !isSpeechEngine(req.body.speechEngine)) {
      return res.status(400).json({ error: "Invalid speech engine." });
    }
    if (req.body.kokoroVoice !== undefined && !isKokoroVoice(req.body.kokoroVoice)) {
      return res.status(400).json({ error: "Invalid Kokoro voice." });
    }
    const previousSettings = { ...globalSettings };
    if (isValidWarnings(req.body.warnings)) {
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
    if (isSpeechEngine(req.body.speechEngine)) globalSettings.speechEngine = req.body.speechEngine;
    if (isKokoroVoice(req.body.kokoroVoice)) globalSettings.kokoroVoice = req.body.kokoroVoice;
    globalSettings.timezone = "Asia/Manila";
    if (!savePrefs()) {
      Object.assign(globalSettings, previousSettings);
      return res.status(500).json({ error: "Could not save settings." });
    }
    warmSpeech(globalSettings.voiceLang);
    res.json({ success: true, settings: globalSettings });
  });

  app.post("/api/speech/sample", async (req, res) => {
    const { speechEngine, kokoroVoice } = req.body || {};
    if (!isSpeechEngine(speechEngine) || !isKokoroVoice(kokoroVoice)) {
      return res.status(400).json({ error: "Invalid speech engine or Kokoro voice." });
    }
    try {
      const file = await getOrCacheSpeechSound(
        "Hello team. Your event is starting soon. Clear comms and get that win.",
        'en', true, false, { speechEngine, kokoroVoice }
      );
      if (!file || !ffmpeg) throw new Error('Speech generation or FFmpeg unavailable');
      const wav = await transcodeBrowserSample(ffmpeg, await fs.promises.readFile(file));
      res.type('audio/wav').send(wav);
    } catch (error) {
      console.error("Voice sample failed:", error);
      res.status(503).json({ error: "Voice generation failed. Check the server logs and model download." });
    }
  });

  // API to get discord voice channels
  app.get("/api/discord/channels", (req, res) => {
    res.json(getAvailableVoiceChannels());
  });

  // API to query connection status
  app.get("/api/discord/status", (req, res) => {
    res.json({ connected: isDiscordConnected(), defaultVoiceChannelConfigured: !!process.env.DISCORD_VOICE_CHANNEL_ID });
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
      let failure = "Unable to queue voice audio. Check the bot connection and channel.";
      const queued = await playAudioInVoiceChannels("Testing network latency now.", [channelId], lang || 'en', true, { onFailure: reason => { failure = reason; } });
      if (!queued) return res.status(503).json({ error: failure });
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
      
      let failure = "Unable to queue voice audio. Check the bot connection and channel.";
      const queued = await testVoice(channelId, lang || 'en', { onFailure: reason => { failure = reason; } });
      if (!queued) return res.status(503).json({ error: failure });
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

  const server = app.listen(PORT, process.env.HOST || "0.0.0.0", () => {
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
