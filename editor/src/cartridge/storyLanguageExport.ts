import { activeEntry, isOmitted, languageCodes, publishedLine, type StoryLanguage, type StoryLine } from '../../../shared/cartridge/storyTranslations';
import type { RuntimeScript } from '../../../shared/cartridge/types';

// Count only strings that will actually be available to the player.
export function releaseLanguageCounts(script: RuntimeScript) {
  const counts = new Map<StoryLanguage, number>();
  let total = 0;
  function count(line: StoryLine, canSkip: boolean) {
    total++;
    if (!line.translations) return;
    for (const code of languageCodes) {
      if (activeEntry(line, code) || (canSkip && isOmitted(line, code))) counts.set(code, (counts.get(code) ?? 0) + 1);
    }
  }
  for (const scene of script.scenes) for (const command of scene.commands) {
    if (command.type === 'dialog' || command.type === 'narration') count(command, true);
    if (command.type === 'choice') for (const option of command.choices) count(option, false);
  }
  return { total, counts, available: languageCodes.filter(code => counts.has(code)) };
}

// Both packaging routes also accept scripts from outside the graph exporter.
export function releaseStoryScript(script: RuntimeScript, selected?: readonly StoryLanguage[]): RuntimeScript {
  const languages = selected === undefined ? languageCodes : languageCodes.filter(code => selected.includes(code));
  return { ...script, scenes: script.scenes.map(scene => ({ ...scene, commands: scene.commands.map(command => {
    if (command.type === 'dialog' || command.type === 'narration') return publishedLine(command, languages);
    if (command.type === 'choice') return { ...command, choices: command.choices.map(option => publishedLine(option, languages)) };
    return command;
  }) })) };
}
