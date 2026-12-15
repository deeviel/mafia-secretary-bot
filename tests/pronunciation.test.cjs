const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const originalInterval = global.setInterval;
const originalAppend = fs.appendFileSync;
let applyPhonetics;
try {
  global.setInterval = () => ({ unref() {} });
  fs.appendFileSync = () => {};
  ({ applyPhonetics } = require('../discordBot.ts'));
} finally {
  global.setInterval = originalInterval;
  fs.appendFileSync = originalAppend;
}

test('normalizes laughter into continuous syllables without spelling out letters', () => {
  assert.equal(applyPhonetics('Haha-ha-ha-ha-ha-ha-ha! Wait, stop laughing!', 'en'),
    'ha-ha-ha-ha-ha-ha-ha-ha! Wait, stop laughing!');
  assert.equal(applyPhonetics('hahaha hehehe jajaja', 'en'), 'ha-ha-ha hee-hee-hee ha-ha-ha');
  assert.equal(applyPhonetics('ha-hat hat hello', 'en'), 'ha-hat hat hello');
});

test('expands swearing and common gaming abbreviations without changing whole words', () => {
  assert.equal(applyPhonetics('WTF, STFU. LMFAO, GGWP, gg ez, GLHF, MVP, PvP, AOE!', 'en'),
    'what the fuck, shut the fuck up. laughing my fucking ass off, good game well played, good game easy, good luck have fun, most valuable player, player versus player, area of effect!');
  assert.equal(applyPhonetics('ggs gg ggwp wtfish', 'en'), 'good games good game good game well played wtfish');
});
