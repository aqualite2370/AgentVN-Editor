import { activeEntry, isOmitted, languageCodes, type StoryLanguage, type StoryLine } from '../../../shared/cartridge/storyTranslations';
import type { LibraryGame } from '../types/cartridge';

const index = new WeakMap<LibraryGame['script'], StoryLanguage[]>();
export function availableLanguages(script: LibraryGame['script']) {
  const cached = index.get(script);
  if (cached) return cached;
  const found = new Set<StoryLanguage>();
  function collect(line: StoryLine, skippable = false) {
    if (!line.translations) return;
    for (const code of languageCodes) if (!found.has(code) && (activeEntry(line, code) || (skippable && isOmitted(line, code)))) found.add(code);
  }
  for (const scene of script.scenes) for (const command of scene.commands) {
    if (command.type === 'dialog' || command.type === 'narration') collect(command, true);
    if (command.type === 'choice') command.choices.forEach(choice => collect(choice));
  }
  const result = languageCodes.filter(code => found.has(code));
  index.set(script, result);
  return result;
}

// The empty selection keeps the authored lines and follows the manifest for system UI.
export function originalLanguage(tag?: string): StoryLanguage | undefined {
  if (!tag?.trim()) return;
  try {
    const locale = new Intl.Locale(tag.trim().replace(/_/g, '-'));
    if (locale.language === 'zh') return locale.maximize().script === 'Hant' ? 'zh-Hant' : 'zh-Hans';
    return languageCodes.find(code => code === locale.language);
  } catch { return; }
}

export function gameLanguages(game: LibraryGame) {
  const source = originalLanguage(game.manifest.language);
  return availableLanguages(game.script).filter(code => code !== source);
}

export function languageKey(game: LibraryGame) {
  // Standalone launchers reuse the same install IDs for unrelated titles.
  // The old shared preference has no owner; don't adopt it for another game.
  if (game.install_id === 'fixed_embedded_game' || game.install_id === 'preview_gamecli') {
    return 'agentvn.story-language.standalone:' + game.game_id;
  }
  return 'agentvn.story-language:' + (game.install_id || game.game_id);
}
export function savedLanguage(game: LibraryGame, preview: boolean): StoryLanguage | '' {
  if (preview) return '';
  try {
    const value = localStorage.getItem(languageKey(game));
    return value && gameLanguages(game).find(code => code === value) || '';
  } catch { return ''; }
}
