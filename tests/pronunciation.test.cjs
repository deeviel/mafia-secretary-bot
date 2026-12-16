const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const originalInterval = global.setInterval;
const originalAppend = fs.appendFileSync;
let applyPhonetics, detectSentenceLanguage;
try {
  global.setInterval = () => ({ unref() {} });
  fs.appendFileSync = () => {};
  ({ applyPhonetics, detectSentenceLanguage } = require('../discordBot.ts'));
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

test('Filipino and Taglish sentences route to Google while English stays English', () => {
  for (const text of ['Mahal kita', 'Tara let us play', 'Pre, ready ka na ba', 'Laro tayo mamaya after dinner', 'Good morning guys, ready na ba kayo', 'The meeting starts later, ingat']) assert.equal(detectSentenceLanguage(text, 'en'), 'tl', text);
  for (const text of ['Let us play mafia tonight', 'Good morning everyone, the meeting starts now', 'He ate dinner and went home'])  assert.equal(detectSentenceLanguage(text, 'en'), 'en', text);
});
