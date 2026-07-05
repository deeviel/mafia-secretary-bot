import fs from "fs";
import path from "path";

const outDir = path.join(process.cwd(), "assets", "audio");
const items = [ "10", "9", "8", "7", "6", "5", "4", "3", "2", "1", "warn-30", "warn-15", "warn-5", "warn-1", "clear-comms" ];

for (const key of items) {
  const oldPath1 = path.join(process.cwd(), `sound-cache-bot1-${key}.wav`);
  const oldPath2 = path.join(process.cwd(), `sound-cache-bot2-${key}.wav`);
  const newPath1 = path.join(outDir, "bot1", `${key}.wav`);
  const newPath2 = path.join(outDir, "bot2", `${key}.wav`);

  if (fs.existsSync(oldPath1)) {
    if (fs.statSync(oldPath1).size > 1000) {
      console.log(`Copying good cached file for ${key}`);
      fs.copyFileSync(oldPath1, newPath1);
      fs.copyFileSync(oldPath1, newPath2);
    }
  }
}
