import type { DialogState } from '../types/settings';
import type { StoryLanguage } from '../../../shared/cartridge/storyTranslations';

// A page number is meaningful only in the text that was measured. Keep other
// languages for this command in memory; persist only the active one in saves.
type Locale = StoryLanguage | '';
type Reading = { language: Locale; positions: Map<Locale, number> };
const readings = new WeakMap<DialogState, Reading>();

export function readingLanguage(dialog?: DialogState): Locale {
  return dialog && readings.get(dialog)?.language || '';
}

export function restoreReadingLanguage(dialog: DialogState | undefined, language: Locale = '') {
  if (dialog) readings.set(dialog, { language, positions: new Map() });
}

export function pageForLanguage(dialog: DialogState, language: Locale, current: number): number {
  const previous = readings.get(dialog) ?? { language: '' as const, positions: new Map<Locale, number>() };
  if (previous.language === language) return current;
  previous.positions.set(previous.language, current);
  readings.set(dialog, { language, positions: previous.positions });
  return previous.positions.get(language) ?? 0;
}
