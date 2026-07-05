import googleTTS from "google-tts-api";
import fs from "fs";
import path from "path";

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

async function main() {
  const outDir = path.join(process.cwd(), "assets", "audio");
  fs.mkdirSync(path.join(outDir, "bot1"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "bot2"), { recursive: true });

  for (const item of cacheList) {
    const targetPath1 = path.join(outDir, "bot1", `${item.key}.wav`);
    const targetPath2 = path.join(outDir, "bot2", `${item.key}.wav`);

    console.log(`Generating Google TTS for: "${item.text}"`);
    const url = googleTTS.getAudioUrl(item.text, {
      lang: "en",
      slow: false,
      host: "https://translate.google.com",
    });

    const response = await fetch(url);
    if (!response.ok) {
      console.error(`Failed to fetch ${item.text}`);
      continue;
    }

    const arrayBuffer = await response.arrayBuffer();
    const buf = Buffer.from(arrayBuffer);
    
    fs.writeFileSync(targetPath1, buf);
    fs.writeFileSync(targetPath2, buf);
    console.log(`Saved ${item.key}.wav`);
    await new Promise(r => setTimeout(r, 1000));
  }
}
main();
