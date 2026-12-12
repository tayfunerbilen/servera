/**
 * How the palettes match what is typed (cmdk's filter). Every word typed must appear in the item's
 * text or keywords; a word found at the start of a word ranks above one found inside a word. cmdk's
 * default also matches letters scattered through a name, so "cron" listed Grafana and Directus.
 */
export function paletteFilter(value: string, search: string, keywords?: string[]): number {
  const words = search.toLowerCase().trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return 1
  const hay = `${value} ${(keywords ?? []).join(' ')}`.toLowerCase()
  let score = 1
  for (const w of words) {
    let i = hay.indexOf(w)
    if (i < 0) return 0
    // Prefer an occurrence at a word's start, if there is one.
    let atStart = false
    while (i >= 0 && !atStart) {
      atStart = i === 0 || /[\s\-_/.:@(]/.test(hay[i - 1])
      if (!atStart) i = hay.indexOf(w, i + 1)
    }
    score *= atStart ? 1 : 0.5
  }
  return hay.startsWith(words[0]) ? score : score * 0.9
}
