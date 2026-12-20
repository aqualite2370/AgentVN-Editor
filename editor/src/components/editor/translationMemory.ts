import type { StoryLanguage } from "../../../../shared/cartridge/storyTranslations";
import type { TranslationRow } from "./storyTranslation";

export function indexConfirmed(rows: TranslationRow[], language: StoryLanguage) {
  const index = new Map<string, TranslationRow[]>();
  for (const row of rows) {
    const value = row.original.translations?.entries[language];
    if (value?.omitted || value?.confirmed !== true || value.source !== row.text || !value.text.trim()) continue;
    const matches = index.get(row.text);
    if (matches) matches.push(row);
    else index.set(row.text, [row]);
  }
  return index;
}

export function memoryFor(index: Map<string, TranslationRow[]>, focus: TranslationRow) {
  const score = (r: TranslationRow) => Number(r.speaker === focus.speaker) * 2 + Number(r.nodeId === focus.nodeId);
  return (index.get(focus.text) ?? []).filter(r => r.original !== focus.original)
    .sort((a, b) => score(b) - score(a));
}

export interface MemoryIndex {
  byLine: Map<TranslationRow["original"], TranslationRow>;
  confirmed: ReturnType<typeof indexConfirmed>;
}
