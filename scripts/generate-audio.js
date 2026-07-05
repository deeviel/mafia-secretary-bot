import { GoogleGenAI } from "@google/genai";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";

dotenv.config();

const cacheList = [
  { key: "10", text: "10" },
  { key: "9", text: "9" },
  { key: "8", text: "8" },
  { key: "7", text: "7" },
  { key: "6", text: "6" },
  { key: "5", text: "5" },
  { key: "4", text: "4" },
  { key: "3", text: "3" },
  { key: "2", text: "2" },
  { key: "1", text: "1" },
  { key: "warn-30", text: "Reminder: Event starts in 30 minutes." },
  { key: "warn-15", text: "Reminder: Event starts in 15 minutes." },
  { key: "warn-5", text: "Reminder: Event starts in 5 minutes." },
  { key: "warn-1", text: "Reminder: Event starts in 1 minute." },
  { key: "clear-comms", text: "Clear comms and chat and get that win." },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pcmToWav(base64Pcm, sampleRate) {
  const pcmData = Buffer.from(base64Pcm, "base64");
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmData.length;
  const headerSize = 44;
  const buffer = Buffer.alloc(headerSize + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(dataSize + 36, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  pcmData.copy(buffer, 44);
  return buffer;
}

async function main() {
  const outDir = path.join(process.cwd(), "assets", "audio");
  fs.mkdirSync(path.join(outDir, "bot1"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "bot2"), { recursive: true });

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  for (const item of cacheList) {
    const targetPath1 = path.join(outDir, "bot1", `${item.key}.wav`);
    const targetPath2 = path.join(outDir, "bot2", `${item.key}.wav`);
    
    // Check if already generated and valid
    let exists = false;
    if (fs.existsSync(targetPath1)) {
        if (fs.statSync(targetPath1).size > 1000) exists = true;
    }
    if (exists) {
        console.log(`Already exists: ${item.key}`);
        continue;
    }

    let success = false;
    while (!success) {
      try {
        console.log(`Generating TTS for: "${item.text}"`);
        const response = await ai.models.generateContent({
          model: "gemini-3.1-flash-tts-preview",
          contents: [{ parts: [{ text: item.text }] }],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Kore" },
              },
            },
          },
        });

        let base64Audio;
        if (response.candidates?.[0]?.content?.parts) {
          for (const part of response.candidates[0].content.parts) {
            if (part.inlineData?.data) {
              base64Audio = part.inlineData.data;
              break;
            }
          }
        }
        
        if (!base64Audio) throw new Error("No audio content");

        const wavBuffer = pcmToWav(base64Audio, 24000);
        fs.writeFileSync(targetPath1, wavBuffer);
        fs.writeFileSync(targetPath2, wavBuffer);
        console.log(`Saved ${item.key}.wav`);
        success = true;
        console.log("Sleeping 21 seconds for rate limit...");
        await sleep(21000);
      } catch (err) {
        console.error(`Error for ${item.key}:`, err.message);
        if (err.message.includes("429") || err.message.includes("quota")) {
           console.log("Hit rate limit, sleeping 60 seconds...");
           await sleep(60000);
        } else {
           console.log("Other error, sleeping 10 seconds...");
           await sleep(10000);
        }
      }
    }
  }
}
main();
