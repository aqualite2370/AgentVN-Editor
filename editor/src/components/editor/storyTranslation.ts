import { resolveRules, type TranslationRules } from '../../utils/translationRules';
import { nanoid } from "nanoid";
import { create } from "zustand";
import { languageCodes, storyLanguages, type StoryLanguage, type StoryLine, type StoryTranslations } from "../../../../shared/cartridge/storyTranslations";
import { backendClient } from "../../api/backendClient";
import { getProviderSelectionPayload } from "../../providers/providerRegistry";
import type { ProviderSelectionPayload } from "../../providers/types";
import type { EditorNode } from "../../types/nodes";
import type { ChoiceCommand, GameCommand } from "../../types/commands";
import { choiceRuntimeText } from "../../utils/choiceText";
import { humanizeCharacterId } from "../../utils/exportScript";

export const languageOptions = languageCodes.map(value => ({ value, label: storyLanguages[value] }));
export const writingOptions = [{ value: "" as const, label: "原文" }, ...languageOptions];
// Remounting a scene keeps the writing language; loading a project resets it.
export const useWritingLanguage = create<{ generation: number; code: StoryLanguage | "" }>(() => ({ generation: -1, code: "" }));
export const useLineRequests = create<{ count: number }>(() => ({ count: 0 }));

export type TranslationInput = { id: string; text: string; speaker: string; actor?: string };
export type TranslationRow = TranslationInput & {
  nodeId: string; scene: string; chapter?: number | null; position: string; original: StoryLine;
};

export function collectLines(nodes: EditorNode[], names: Record<string, string>) {
  const rows: TranslationRow[] = [];
  for (const { id: nodeId, data } of nodes) {
    const scene = data.nodeKind === "scene" ? data.scene : undefined;
    const commands = scene?.commands ?? (data.nodeKind === "choice" && data.choice ? [data.choice] : []);
    commands.forEach((command, i) => {
      function add(original: StoryLine, text: string, speaker: string, position: string, actor?: string) {
        if (!text.trim()) return;
        rows.push({ id: `L${rows.length + 1}`, nodeId, original, text, speaker, position, actor,
          scene: scene?.title || data.label, chapter: scene?.chapter });
      }
      if (command.type === "choice") {
        command.choices.forEach((choice, j) => add(choice, choiceRuntimeText(choice, j), "选项", `${i + 1}.${j + 1}`));
      } else if (command.type === "dialog" || command.type === "narration") {
        add(command, command.text, command.type === "narration" ? "旁白"
          : names[command.character_id] || humanizeCharacterId(command.character_id) || "角色", String(i + 1), command.type === "dialog" ? command.character_id : undefined);
      }
    });
  }
  return rows;
}

export function groupLines(rows: TranslationRow[]) {
  const groups: TranslationRow[][] = [];
  let length = 0;
  for (const row of rows) {
    let group = groups[groups.length - 1];
    if (!group || group[0].nodeId !== row.nodeId || group.length >= 12 || length + row.text.length > 1800) {
      group = [];
      groups.push(group);
      length = 0;
    }
    group.push(row);
    length += row.text.length;
  }
  return groups;
}

export function translationProvider() {
  const provider = getProviderSelectionPayload("text_generation");
  if (!provider) throw new Error("请先在模型设置中选择文本模型并填写密钥。");
  return provider;
}

export async function translateLines(provider: ProviderSelectionPayload, target: StoryLanguage, scene: string,
  inputs: TranslationInput[], instructions: string, signal: AbortSignal, rules?: TranslationRules, intents?: ReadonlyMap<string, string>) {
  const common = resolveRules(rules, target, undefined, instructions);
  const response = await fetch(`${backendClient.getBaseUrl()}/api/translation/lines`, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal,
    body: JSON.stringify({ provider_selection: provider, target, instructions: common.task, project: common.project, locale: common.locale, scene: scene.slice(0, 240),
      lines: inputs.map(({ id, text, speaker, actor }) => {
        const { voice, intent } = resolveRules(rules, target, actor, instructions, intents?.get(id));
        return { id, text, speaker: speaker.slice(0, 160), voice, intent };
      }) }),
  }).catch(() => { throw new Error("翻译连接中断，请核对请求状态后再重试。"); });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof data?.detail === "string" ? data.detail
    : response.status === 422 ? "请检查模型参数或原文长度。" : "翻译服务不可用，请检查后端连接。");
  if (!Array.isArray(data?.lines) || data.lines.length !== inputs.length ||
    inputs.some(({ id }, i) => data.lines[i]?.id !== id || typeof data.lines[i]?.text !== "string" || !data.lines[i].text.trim())) {
    throw new Error("未收到完整译文，请核对后重试。");
  }
  return data.lines as { id: string; text: string }[];
}

export function toggleOmission(line: StoryLine, language: StoryLanguage): StoryTranslations {
  const entries = { ...line.translations?.entries };
  const entry = entries[language];
  if (entry?.omitted) {
    const { omitted: _, ...previous } = entry;
    if (previous.text.length) entries[language] = previous;
    else delete entries[language];
  } else if (!entry || entry.source === line.text) {
    entries[language] = { source: line.text, text: '', ...entry, omitted: true };
  }
  return { id: line.translations?.id || nanoid(), entries };
}

// Only write to the same immutable line objects. A duplicate sentence or a recycled
// command index can never receive a late response intended for another line.
export function applyDrafts(nodes: EditorNode[], language: StoryLanguage, rows: TranslationRow[], drafts: Map<string, string>, confirm = false, replaceId?: string, omissionId?: string) {
  const updates = new Map<StoryLine, TranslationRow>();
  for (const row of rows) if (row.id === omissionId || drafts.get(row.id)?.trim()) updates.set(row.original, row);
  let count = 0;
  const next = nodes.map(node => {
    const before = count;
    function patch<T extends StoryLine>(line: T, text: string): T {
      const row = updates.get(line);
      if (!row || row.nodeId !== node.id || row.text !== text) return line;
      const existing = line.translations?.entries[language];
      if (row.id === omissionId) {
        if (existing?.locked || (!existing?.omitted && existing && existing.source !== text)
          || !('type' in line) || (line.type !== 'dialog' && line.type !== 'narration')) return line;
        count++;
        return { ...line, translations: toggleOmission(line, language) };
      }
      if (existing?.locked || existing?.omitted || (existing && row.id !== replaceId)) return line;
      count++;
      return { ...line, translations: { id: line.translations?.id || nanoid(), entries: {
        ...line.translations?.entries, [language]: { source: text, text: drafts.get(row.id)!, ...(confirm ? { confirmed: true } : {}) },
      } } };
    }
    function choices(command: ChoiceCommand) {
      const start = count;
      const next = command.choices.map((choice, i) => patch(choice, choiceRuntimeText(choice, i)));
      return start === count ? command : { ...command, choices: next };
    }
    const { scene, choice } = node.data;
    if (node.data.nodeKind === "choice" && choice) {
      const changed = choices(choice);
      if (changed !== choice) return { ...node, data: { ...node.data, choice: changed } };
    } else if (node.data.nodeKind === "scene" && scene) {
      const commands = scene.commands.map((command): GameCommand => {
        if (command.type === "choice") return choices(command);
        if (command.type === "dialog" || command.type === "narration") return patch(command, command.text);
        return command;
      });
      if (count !== before) return { ...node, data: { ...node.data, scene: { ...scene, commands } } };
    }
    return node;
  });
  return { nodes: next, count };
}

// Keep inline requests and the workbench in one project/language lock domain.
export function translationLockName(projectId: string, language: string) {
  return 'agentvn:translation:' + JSON.stringify([projectId, language]);
}
