import type { GameCommand, RuntimeScript } from "./types";

export const DEFAULT_STORY_GROUP = "default";
export const STORY_CONTROL_MAX_TIME = 86_400_000;
export const STORY_CONTROL_MAX_EFFECT = 10_000;
export type StoryVariableAction = Omit<Extract<GameCommand, { type: "state_update" }>, "type">;

export interface StoryControlContent {
  text?: string | null;
  imageAssetId?: string | null;
  backgroundAssetId?: string | null;
}

export interface StoryControlCue {
  content: StoryControlContent;
  sceneId: string;
  startedAt: number;
  interactive: boolean;
  textEffect: "instant" | "typewriter" | "fade";
  textMs: number;
  imageMs: number;
  holdMs?: number;
  exitAt?: number;
  fadeOutMs: number;
  exitOpacity?: number;
}

export interface StoryControlDefinition {
  id: string;
  name: string;
  groupId: string;
  content?: StoryControlContent;
  click?: StoryVariableAction;
  ariaLabel?: string;
}

export interface StoryControlGroup {
  id: string;
  name: string;
  mode?: "exclusive" | "overlay";
}

export interface StoryControlCatalog {
  groups: StoryControlGroup[];
  controls: StoryControlDefinition[];
}

export type StoryControlCommand = { type: "story_control" } & (
  | { action: "switch_group"; groupId: string }
  | { action: "hide"; controlId: string; fadeOutMs?: number }
  | {
      action: "show";
      controlId: string;
      content?: StoryControlContent;
      textSource?: "current_bgm";
      interactive?: boolean;
      durationMs?: number;
      textEffect?: "instant" | "typewriter" | "fade";
      imageEffect?: "instant" | "fade";
      textDurationMs?: number;
      imageDurationMs?: number;
      fadeOutMs?: number;
    }
);

export function newStoryControlCatalog(): StoryControlCatalog {
  return { groups: [{ id: DEFAULT_STORY_GROUP, name: "默认组" }], controls: [] };
}

export function storyControlGroupVisible(group: StoryControlGroup | undefined, activeGroupId: string): boolean {
  return group !== undefined && (group.id === activeGroupId || group.mode === "overlay");
}

export function storyControlGroupLabel(group: StoryControlGroup): string {
  return `${group.name}（${group.mode === "overlay" ? "同屏组" : "互斥组"}）`;
}

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const id = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
const name = (value: unknown) => typeof value === "string" && value.trim().length > 0 && value.length <= 120;
const optionalTime = (value: unknown, min: number, max: number) =>
  value === undefined || (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max);
const assetId = (value: unknown) => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256;

function validContent(value: unknown): boolean {
  if (value === undefined) return true;
  if (!record(value)) return false;
  return Object.entries(value).every(([key, item]) => {
    if (key === "text") return item === undefined || item === null || (typeof item === "string" && item.length <= 4000);
    return (key === "imageAssetId" || key === "backgroundAssetId") && (item === undefined || item === null || assetId(item));
  });
}

const variableOperations = new Set(["set", "set_if_unset", "add", "subtract", "toggle", "append", "remove"]);
export function isStoryVariableAction(value: unknown): value is StoryVariableAction {
  if (!record(value) || typeof value.key !== "string" || !value.key.trim() || value.key.length > 120
    || value.key.split(".").some(part => ["__proto__", "constructor", "prototype"].includes(part.trim()))
    || typeof value.operation !== "string" || !variableOperations.has(value.operation)) return false;
  if (value.value_type !== undefined && !["text", "number", "boolean", "list"].includes(String(value.value_type))) return false;
  const scalar = (v: unknown) => v === null || typeof v === "boolean"
    || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 4000);
  return scalar(value.value) || (Array.isArray(value.value) && value.value.length <= 256 && value.value.every(scalar));
}

export function storyControlCatalogErrors(value: unknown): string[] {
  if (value === undefined) return [];
  if (!record(value) || !Array.isArray(value.groups) || !Array.isArray(value.controls)
    || value.groups.length > 128 || value.controls.length > 256) return ["自定义控件或分组结构无效。"];
  const errors: string[] = [];
  const groups = new Set<string>();
  for (const group of value.groups) {
    if (!record(group) || typeof group.id !== "string" || !id(group.id) || !name(group.name) || groups.has(group.id)
      || (group.mode !== undefined && group.mode !== "exclusive" && group.mode !== "overlay")
      || (group.id === DEFAULT_STORY_GROUP && group.mode === "overlay")) {
      errors.push("分组标识或名称无效，或者分组标识重复。");
    } else groups.add(group.id);
  }
  if (!groups.has(DEFAULT_STORY_GROUP)) errors.push("缺少默认控件组。");
  const controls = new Set<string>();
  for (const control of value.controls) {
    if (!record(control) || typeof control.id !== "string" || !id(control.id) || !name(control.name)
      || typeof control.groupId !== "string" || !groups.has(control.groupId) || controls.has(control.id)
      || !validContent(control.content) || (control.ariaLabel !== undefined && !name(control.ariaLabel))
      || (control.click !== undefined && (!isStoryVariableAction(control.click) || !name(control.ariaLabel)))) {
      errors.push(`控件 ${String(record(control) ? control.name ?? control.id : "")} 的名称、分组、内容或点击设置无效。`);
    } else controls.add(control.id);
  }
  return errors;
}

export function storyControlCommandError(command: StoryControlCommand, catalog?: StoryControlCatalog, checkTarget = false): string | undefined {
  if (command.action === "switch_group") {
    if (!id(command.groupId) || (checkTarget && !catalog?.groups.some(group => group.id === command.groupId && group.mode !== "overlay")))
      return "请选择存在的互斥控件组。同屏组中的控件可直接显示。";
    return;
  }
  if ((command.action !== "show" && command.action !== "hide") || !id(command.controlId)
    || (checkTarget && !catalog?.controls.some(control => control.id === command.controlId)))
    return "请选择存在的剧情控件。";
  if (!optionalTime(command.fadeOutMs, 0, STORY_CONTROL_MAX_EFFECT)) return "控件淡出时长无效。";
  if (command.action === "hide") return;
  if (!validContent(command.content) || (command.textSource !== undefined && command.textSource !== "current_bgm")
    || (command.interactive !== undefined && typeof command.interactive !== "boolean")
    || ![undefined, "instant", "typewriter", "fade"].includes(command.textEffect)
    || ![undefined, "instant", "fade"].includes(command.imageEffect)
    || !optionalTime(command.durationMs, 1, STORY_CONTROL_MAX_TIME)
    || !optionalTime(command.textDurationMs, 0, STORY_CONTROL_MAX_EFFECT)
    || !optionalTime(command.imageDurationMs, 0, STORY_CONTROL_MAX_EFFECT)) return "剧情控件的内容、效果或显示时长无效。";
  if (checkTarget && command.interactive && !catalog?.controls.find(control => control.id === command.controlId)?.click)
    return "请先在布局中为控件设置点击变量。";
}

export function storyControlAssetIds(content: StoryControlContent | undefined): string[] {
  return [content?.imageAssetId, content?.backgroundAssetId].filter((value): value is string => typeof value === "string" && Boolean(value));
}

export function resolveStoryControlContent(base?: StoryControlContent, override?: StoryControlContent): StoryControlContent {
  const content = { ...base };
  for (const field of ["text", "imageAssetId", "backgroundAssetId"] as const) {
    if (override?.[field] !== undefined) content[field] = override[field];
  }
  return content;
}

export function storyControlEffects(
  command: Extract<StoryControlCommand, { action: "show" }>,
  content: StoryControlContent,
  reducedMotion: boolean,
) {
  const textEffect = reducedMotion ? "instant" : command.textEffect ?? "instant";
  return {
    textEffect,
    textMs: content.text && textEffect !== "instant" ? command.textDurationMs ?? 220 : 0,
    imageMs: (content.imageAssetId || content.backgroundAssetId) && !reducedMotion && command.imageEffect === "fade"
      ? command.imageDurationMs ?? 220 : 0,
    holdMs: command.durationMs,
    fadeOutMs: reducedMotion ? 0 : command.fadeOutMs ?? 0,
  };
}

export function sampleStoryControl(cue: Pick<StoryControlCue, "startedAt" | "textMs" | "imageMs" | "holdMs" | "exitAt" | "fadeOutMs" | "exitOpacity">, now: number) {
  const elapsed = Math.max(0, now - cue.startedAt);
  const entryMs = Math.max(cue.textMs, cue.imageMs);
  const exitAt = cue.exitAt ?? (cue.holdMs === undefined ? Infinity : entryMs + cue.holdMs);
  const progress = (ms: number) => ms ? Math.min(1, elapsed / ms) : 1;
  const exiting = elapsed >= exitAt;
  const opacity = exiting ? (cue.exitOpacity ?? 1) * Math.max(0, 1 - (elapsed - exitAt) / Math.max(1, cue.fadeOutMs)) : 1;
  return {
    exiting,
    visible: !exiting || (cue.fadeOutMs > 0 && opacity > 0),
    animating: elapsed < entryMs || (exiting && opacity > 0 && cue.fadeOutMs > 0),
    opacity,
    textProgress: progress(cue.textMs),
    imageOpacity: progress(cue.imageMs),
  };
}

export function storyTextGlyphs(text: string): string[] {
  const { Segmenter } = Intl as typeof Intl & {
    Segmenter?: new (locale: undefined, options: { granularity: "grapheme" }) => {
      segment(value: string): Iterable<{ segment: string }>;
    };
  };
  return Segmenter
    ? Array.from(new Segmenter(undefined, { granularity: "grapheme" }).segment(text), item => item.segment)
    : Array.from(text);
}

export function storyControlReferenceErrors(scenes: RuntimeScript["scenes"], catalog?: StoryControlCatalog) {
  return scenes.flatMap(scene => (Array.isArray(scene?.commands) ? scene.commands : []).flatMap((command, index) => {
    if (command?.type !== "story_control") return [];
    const error = storyControlCommandError(command, catalog, true);
    return error ? [{ sceneId: scene.scene_id, index, message: `${scene.title} · 事件 ${index + 1}：${error}` }] : [];
  }));
}
