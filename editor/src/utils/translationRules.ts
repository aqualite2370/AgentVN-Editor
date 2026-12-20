import { storyLanguages, type StoryLanguage } from '../../../shared/cartridge/storyTranslations';

export type TranslationRules = {
  project?: string;
  locales?: Partial<Record<StoryLanguage, string>>;
  voices?: Record<string, string>;
};
export type TranslationHints = { project?: string; locale?: string; voice?: string; task?: string; intent?: string };
export const voiceKey = (language: StoryLanguage, actor: string) => JSON.stringify([language, actor]);

export function cleanRules(raw?: TranslationRules): TranslationRules | undefined {
  if (!raw || typeof raw !== 'object') return;
  const clean = (values: Record<string, string> | undefined, valid: (key: string) => boolean) =>
    Object.fromEntries(Object.entries(values ?? {}).filter(([key, value]) =>
      typeof value === 'string' && value.trim() && valid(key)).map(([key, value]) => [key, value.slice(0, 600)]));
  const known = (key: string) => Object.prototype.hasOwnProperty.call(storyLanguages, key);
  const locales = clean(raw.locales, known);
  const voices = clean(raw.voices, key => {
    try {
      const [lang, actor] = JSON.parse(key);
      return known(lang) && typeof actor === 'string' && !!actor && voiceKey(lang, actor) === key;
    } catch { return false; }
  });
  const project = typeof raw.project === 'string' && raw.project.trim() ? raw.project.slice(0, 600) : undefined;
  if (project || Object.keys(locales).length || Object.keys(voices).length) return { project, locales, voices };
}

export function resolveRules(rules: TranslationRules | undefined, language: StoryLanguage, actor?: string, task?: string, intent?: string): TranslationHints {
  return {
    project: rules?.project?.trim() || undefined,
    locale: rules?.locales?.[language]?.trim() || undefined,
    voice: actor ? rules?.voices?.[voiceKey(language, actor)]?.trim() || undefined : undefined,
    task: task?.trim() || undefined, intent: intent?.trim() || undefined,
  };
}
