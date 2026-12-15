const filipinoExpansions: Array<[RegExp, string]> = [
  [/\b(?:hndi|ndi)\b/gi, 'hindi'],
  [/\b(?:diko|di\s+ko)\b/gi, 'hindi ko'],
  [/\b(?:dimo|di\s+mo)\b/gi, 'hindi mo'],
  [/\b(?:diba|dba)\b/gi, 'di ba'],
  [/\bnasan\b/gi, 'nasaan'],
  [/\basan\b/gi, 'nasaan'],
  [/\b(?:musta|kamusta)\b/gi, 'kumusta'],
  [/\bkelan\b/gi, 'kailan'],
  [/\bsakin\b/gi, 'sa akin'],
  [/\bsayo\b/gi, 'sa iyo'],
  [/\bpwede\b/gi, 'puwede'],
  [/\bpwedeng\b/gi, 'puwedeng'],
  [/\bwag\b/gi, 'huwag'],
  [/\blng\b/gi, 'lang']
];

export function expandSpeechSlang(text: string, lang: string): string {
  if (!lang.startsWith('tl') && !lang.startsWith('fil')) return text;
  for (const [pattern, replacement] of filipinoExpansions) {
    text = text.replace(pattern, replacement);
  }
  return text;
}
