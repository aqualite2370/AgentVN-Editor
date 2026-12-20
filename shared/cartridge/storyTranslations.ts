// Translation identity travels with the event. Source text is a revision, never a lookup key.
export const storyLanguages = { en: 'English', ja: '日本語', 'zh-Hans': '简体中文', 'zh-Hant': '繁體中文', ko: '한국어', fr: 'Français', de: 'Deutsch', es: 'Español' } as const;
export type StoryLanguage = keyof typeof storyLanguages;
export const languageCodes = Object.keys(storyLanguages) as StoryLanguage[];
export interface StoryTranslations {
  id: string;
  entries: Partial<Record<StoryLanguage, { source: string; text: string; confirmed?: boolean; locked?: boolean; omitted?: boolean }>>;
}
export interface StoryLine { text: string; translations?: StoryTranslations | null }

// Clearing a translation means missing; only an explicit, current omission skips a line.
export function isOmitted(line: StoryLine, code: StoryLanguage | ''): boolean {
  const entry = code && line.translations?.entries?.[code];
  return !!entry && entry.omitted === true && entry.source === line.text;
}

export function activeEntry(line: StoryLine, code: StoryLanguage) {
  const entry = line.translations?.entries?.[code];
  return entry?.source === line.text && entry.omitted !== true && typeof entry.text === 'string' && entry.text.trim() ? entry : undefined;
}

export function presentLine<T extends StoryLine>(line: T, code: StoryLanguage | ''): T {
  const entry = code && activeEntry(line, code);
  return entry ? { ...line, text: entry.text } : line;
}

// A suppressed draft belongs to the editor. Only publish the skip marker.
export function publishedLine<T extends StoryLine>(line: T, languages: readonly StoryLanguage[] = languageCodes): T {
  if (!line.translations) return line;
  const entries: StoryTranslations['entries'] = {};
  for (const code of languages) {
    const entry = activeEntry(line, code);
    if (isOmitted(line, code) && 'type' in line && (line.type === 'dialog' || line.type === 'narration')) {
      entries[code] = { source: line.text, text: '', omitted: true };
    } else if (entry) entries[code] = { source: line.text, text: entry.text };
  }
  const result = { ...line };
  if (Object.keys(entries).length) result.translations = { id: line.translations.id, entries };
  else delete result.translations;
  return result;
}
