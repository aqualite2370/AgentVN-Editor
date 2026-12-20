import { useMemo } from 'react';
import { presentLine, isOmitted, type StoryLine } from '../../../shared/cartridge/storyTranslations';
import { useRuntimeStore } from './runtimeStore';
export { availableLanguages } from './storyLanguageIndex';

export function usePresentedLines<T extends StoryLine>(lines: T[]) {
  const code = useRuntimeStore(store => store.storyLanguage);
  return useMemo(() => code ? lines.filter(line => !isOmitted(line, code) || 'choice_id' in line).map(line => presentLine(line, code)) : lines, [lines, code]);
}

export function usePresentedDialog() {
  const code = useRuntimeStore(store => store.storyLanguage);
  const dialog = useRuntimeStore(store => store.engineState.dialog);
  return useMemo(() => dialog && presentLine(dialog, code), [dialog, code]);
}
