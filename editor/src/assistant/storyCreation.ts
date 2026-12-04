import { createRenpyUILayout, resolveRuntimeUILayoutSettings, type RuntimeLayoutType } from "../../../shared/cartridge/uiLayoutProfiles";
import { newStoryControlCatalog, storyControlCommandError, type StoryControlCommand, type StoryControlGroup } from "../../../shared/cartridge/storyControls";
import { normalizeUISkinLayoutForRuntime, validateUISkinLayout, type UILayoutRect, type UISkinLayout } from "../../../shared/cartridge/uiSkin";
import { resolveLayoutPresentations } from "../../../shared/cartridge/controlPresentation";
import type { GameCommand } from "../types/commands";
import type { EditorProjectFile } from "../types/nodes";
import type { AssetRef } from "../types/assets";
import { exportScript } from "../utils/exportScript";
import { stableSerialize } from "../utils/stableSerialize";
import { readProjectCreationAssetAuthorization } from "./projectAssetAuthorization";

export type StoryGroupMode = NonNullable<StoryControlGroup["mode"]>;
export interface StoryProposalEvent {
  anchor: string;
  action: "show" | "hide" | "switch_group" | "initialize" | "branch";
  current_bgm?: boolean;
  hold_ms?: number;
  text_effect?: "instant" | "typewriter" | "fade";
  text_ms?: number;
  image_ms?: number;
  fade_ms?: number;
  target?: string;
  fallback?: string;
}
export interface StoryProposalControl {
  name: string;
  text?: string;
  image?: string;
  background?: string;
  group_mode: StoryGroupMode;
  agentvn: UILayoutRect;
  renpy: UILayoutRect;
  click_value?: string | number | boolean;
  events: StoryProposalEvent[];
}
export interface StoryProposalScope {
  anchors: Record<string, string>;
  destinations: Record<string, string>;
  variable_read: boolean;
  variable_write: boolean;
  variable_initialize: boolean;
  confirmation_anchor?: string;
}
export interface StoryDraftContext {
  project: EditorProjectFile;
  nodeId: string;
  anchors: Record<string, number>;
  destinations: Record<string, string>;
  assets: Record<string, string>;
  imageDigests?: Record<string, string>;
  variable?: string;
  allowRead: boolean;
  allowInitialize: boolean;
  confirmation?: { alias: string; nodeId: string; choiceId: string; commandIndex: number };
}
export interface StoryDraft {
  id: string;
  context: StoryDraftContext;
  controls: StoryProposalControl[];
}
export interface StoryReviewChoice {
  index: number;
  group?: StoryControlGroup;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const own = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
const modes = ["exclusive", "overlay"];
const numberIn = (value: unknown, min: number, max: number) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const only = (item: object, keys: string) => Object.keys(item).every(key => keys.split(" ").includes(key));
const boundedString = (value: unknown, limit: number) => typeof value === "string" && value.length <= limit;

export async function storyImageDigest(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyStoryProposalImages(
  draft: StoryDraft, manifest: AssetRef[], choices: Iterable<number>, signal?: AbortSignal,
) {
  const aliases = new Set([...choices].flatMap(index => {
    const control = draft.controls[index];
    return control ? [control.image, control.background].filter((alias): alias is string => Boolean(alias)) : [];
  }));
  if (!aliases.size) return [];
  const selected = [...aliases];
  const { assets } = await readProjectCreationAssetAuthorization(manifest, selected.map(alias => draft.context.assets[alias]), signal);
  const verified: Array<{ id: string; blob: Blob }> = [];
  for (const [index, asset] of assets.entries()) {
    signal?.throwIfAborted();
    const alias = selected[index];
    if (await storyImageDigest(asset.bytes) !== draft.context.imageDigests?.[alias])
      throw new Error("授权图片的实际内容已变化。恢复原图后可复检。使用新图需重新授权并生成提案。");
    verified.push({ id: draft.context.assets[alias], blob: new Blob([new Uint8Array(asset.bytes)], { type: asset.mimeType }) });
  }
  return verified;
}
function placement(value: unknown) {
  return record(value) && only(value, "x y width height") && numberIn(value.x, -20, 120) && numberIn(value.y, -20, 120)
    && numberIn(value.width, 2, 120) && numberIn(value.height, 2, 120);
}

export function validStoryDraftContext(value: unknown): value is StoryDraftContext {
  return record(value) && record(value.project) && typeof value.project.project_id === "string"
    && Array.isArray(value.project.nodes) && Array.isArray(value.project.edges) && Array.isArray(value.project.asset_manifest)
    && record(value.project.editor_settings) && typeof value.nodeId === "string"
    && record(value.anchors) && Object.keys(value.anchors).length > 0 && Object.keys(value.anchors).length <= 24
    && Object.entries(value.anchors).every(([key, index]) => /^anchor-[1-9]\d?$/.test(key) && Number.isInteger(index) && Number(index) >= 0)
    && record(value.assets) && Object.keys(value.assets).length <= 16
    && Object.entries(value.assets).every(([id, asset]) => /^project-asset-[1-9]\d?$/.test(id) && typeof asset === "string")
    && (value.imageDigests === undefined || (record(value.imageDigests)
      && Object.entries(value.imageDigests).every(([id, digest]) => own(value.assets as object, id)
        && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest))))
    && record(value.destinations) && Object.keys(value.destinations).length <= 16
    && Object.entries(value.destinations).every(([alias, id]) => /^scene-[1-9]\d?$/.test(alias) && typeof id === "string")
    && (value.variable === undefined || (typeof value.variable === "string" && /^[A-Za-z_][\w.]{0,119}$/.test(value.variable)
      && value.variable.split(".").every(part => part && !["__proto__", "prototype", "constructor"].includes(part))))
    && typeof value.allowRead === "boolean" && typeof value.allowInitialize === "boolean"
    && (value.confirmation === undefined || (record(value.confirmation)
      && typeof value.confirmation.alias === "string" && own(value.anchors, value.confirmation.alias)
      && typeof value.confirmation.nodeId === "string" && typeof value.confirmation.choiceId === "string"
      && Number.isInteger(value.confirmation.commandIndex) && Number(value.confirmation.commandIndex) >= 0))
    && (!(value.allowRead || value.allowInitialize) || value.variable !== undefined);
}

export function readStoryProposal(value: unknown, context: StoryDraftContext): StoryProposalControl[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) throw new Error("剧情控件候选数量无效。");
  for (const control of value) {
    if (!record(control) || !only(control, "name text image background group_mode agentvn renpy click_value events")
      || !boundedString(control.name, 120) || !String(control.name).trim()
      || (control.text !== undefined && !boundedString(control.text, 4000))
      || !modes.includes(String(control.group_mode)) || !placement(control.agentvn) || !placement(control.renpy)
      || [control.image, control.background].some(asset => asset !== undefined && (typeof asset !== "string" || !own(context.assets, asset)))
      || (control.click_value !== undefined && (!context.variable || !(boundedString(control.click_value, 4000)
        || typeof control.click_value === "boolean" || numberIn(control.click_value, -Number.MAX_VALUE, Number.MAX_VALUE))))
      || !Array.isArray(control.events) || !control.events.length || control.events.length > 12)
      throw new Error("剧情控件结构或素材、变量授权无效。");
    if (!control.events.some(event => event?.action === "show")) throw new Error("剧情控件至少需要一条显示事件。");
    for (const event of control.events) {
      if (!record(event) || !only(event, "anchor action current_bgm hold_ms text_effect text_ms image_ms fade_ms target fallback")
        || typeof event.anchor !== "string" || !own(context.anchors, event.anchor)
        || (event.anchor === context.confirmation?.alias && event.action !== "branch")
        || !["show", "hide", "switch_group", "initialize", "branch"].includes(String(event.action))
        || (event.action === "switch_group" && control.group_mode === "overlay")
        || (event.action === "initialize" && !context.allowInitialize)
        || (event.action === "branch" && (!context.allowRead || control.click_value === undefined || typeof event.target !== "string"))
        || (event.action !== "branch" && (event.target !== undefined || event.fallback !== undefined))
        || [event.target, event.fallback].some(target => target !== undefined && (typeof target !== "string" || !own(context.destinations, target)))
        || (event.current_bgm !== undefined && typeof event.current_bgm !== "boolean")
        || (event.text_effect !== undefined && !["instant", "typewriter", "fade"].includes(String(event.text_effect)))
        || [[event.hold_ms, 1, 86400000], [event.text_ms, 0, 10000], [event.image_ms, 0, 10000], [event.fade_ms, 0, 10000]]
          .some(([time, min, max]) => time !== undefined && (!Number.isInteger(time) || !numberIn(time, Number(min), Number(max)))))
        throw new Error("剧情事件结构、插入点或分支授权无效。");
    }
  }
  return value as StoryProposalControl[];
}

export function projectStoryCatalog(project: EditorProjectFile) {
  return resolveRuntimeUILayoutSettings(project.editor_settings).runtimeUILayout.storyControls ?? newStoryControlCatalog();
}

function same(a: unknown, b: unknown) {
  return stableSerialize(a) === stableSerialize(b);
}

export function planStoryDraft(draft: StoryDraft, project: EditorProjectFile, choices: StoryReviewChoice[], provisional = false) {
  const { context } = draft;
  if (project.project_id !== context.project.project_id || project.created_at !== context.project.created_at)
    throw new Error("提案属于另一个工程或原工程已重新创建。");
  const controls = readStoryProposal(draft.controls, context);
  if (!choices.length || new Set(choices.map(choice => choice.index)).size !== choices.length) throw new Error("请选择要审核的剧情控件。");
  const source = context.project.nodes.find(node => node.id === context.nodeId)?.data.scene;
  const node = project.nodes.find(item => item.id === context.nodeId);
  const scene = node?.data.scene;
  if (!source || !scene || scene.scene_id !== source.scene_id || !same(scene.commands, source.commands))
    throw new Error("目标场景事件已变化。请重新授权插入点，避免把事件放到错误位置。");
  const resolved = resolveRuntimeUILayoutSettings(project.editor_settings);
  const currentProfiles = resolved.runtimeUILayoutProfiles;
  const catalog = structuredClone(resolved.runtimeUILayout.storyControls ?? newStoryControlCatalog());
  const byOffset = new Map<number, GameCommand[]>();
  const confirmation = context.confirmation;
  const decisionNode = confirmation && project.nodes.find(item => item.id === confirmation.nodeId);
  const decisionScene = decisionNode?.data.scene;
  const decisionBranches: Array<Extract<GameCommand, { type: "conditional_jump" }>> = [];
  const branchTargets: Array<Extract<GameCommand, { type: "conditional_jump" }>> = [];
  const newControls: Array<{ index: number; id: string; input: StoryProposalControl; group: StoryControlGroup; command: Extract<StoryControlCommand, { action: "show" }> }> = [];
  const warnings: string[] = [];
  const append = (offset: number, command: GameCommand) => byOffset.set(offset, [...(byOffset.get(offset) ?? []), command]);
  for (const { index, group: selectedGroup } of choices) {
    const input = controls[index];
    if (!input) throw new Error("找不到所选剧情控件。");
    if (!provisional && !selectedGroup) throw new Error(`请为「${input.name}」选择一个组。`);
    const group: StoryControlGroup = provisional
      ? { id: `draft_${draft.id}_${index}`, name: `${input.name}预览组`, mode: "overlay" }
      : selectedGroup!;
    const existing = catalog.groups.find(item => item.id === group.id);
    if (existing && !same(existing, group)) throw new Error("所选组在审核期间发生变化，请重新选择。");
    if (!existing) catalog.groups.push(group);
    const id = `created_${draft.id}_${index}`;
    if (catalog.controls.some(control => control.id === id)) throw new Error("该剧情控件已应用，请查询应用记录。");
    const value = input.click_value;
    const value_type = typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "text";
    const content = { text: input.text, imageAssetId: input.image ? context.assets[input.image] : undefined,
      backgroundAssetId: input.background ? context.assets[input.background] : undefined };
    for (const assetId of [content.imageAssetId, content.backgroundAssetId]) {
      if (!assetId) continue;
      const current = (project.asset_manifest as AssetRef[]).find(asset => asset.asset_id === assetId);
      const authorized = (context.project.asset_manifest as AssetRef[]).find(asset => asset.asset_id === assetId);
      if (!current || !authorized || !same(current, authorized)) throw new Error("提案的授权图片已被删除或替换，请重新授权。");
    }
    catalog.controls.push({ id, name: input.name.trim(), groupId: group.id, content,
      ...(value !== undefined && context.variable ? { ariaLabel: input.name.trim(), click: { key: context.variable, operation: "set", value, value_type } } : {}) });
    let firstShow: Extract<StoryControlCommand, { action: "show" }> | undefined;
    let firstShowOffset = -1;
    for (const event of input.events) {
      const offset = context.anchors[event.anchor];
      if (!Number.isInteger(offset) || offset < 0 || offset > scene.commands.length) throw new Error("插入点已失效。");
      let command: GameCommand;
      switch (event.action) {
        case "show":
          command = { type: "story_control", action: "show", controlId: id,
            textSource: event.current_bgm ? "current_bgm" : undefined, durationMs: event.hold_ms,
            textEffect: event.text_effect, textDurationMs: event.text_ms, imageEffect: event.image_ms ? "fade" : "instant",
            imageDurationMs: event.image_ms, fadeOutMs: event.fade_ms, interactive: value !== undefined };
          if (!firstShow || offset < firstShowOffset) { firstShow = command; firstShowOffset = offset; }
          break;
        case "hide": command = { type: "story_control", action: "hide", controlId: id, fadeOutMs: event.fade_ms }; break;
        case "switch_group":
          if (group.mode === "overlay") {
            if (!provisional) warnings.push(`「${input.name}」归入同屏组时不写入切组事件。`);
            continue;
          }
          if (!provisional) {
            const affected = catalog.controls.filter(item => item.id !== id && item.groupId !== group.id
              && catalog.groups.find(other => other.id === item.groupId)?.mode !== "overlay");
            if (affected.length) warnings.push(`切换到「${group.name}」时，已显示的其他互斥组控件会收起。涉及 ${affected.length} 个已配置控件。`);
          }
          command = { type: "story_control", action: "switch_group", groupId: group.id }; break;
        case "initialize":
          command = { type: "state_update", key: context.variable!, operation: "set", value: value_type === "boolean" ? false : value_type === "number" ? 0 : "", value_type };
          if (command.value === value) throw new Error("初始化值与点击值相同，无法区分未点击分支。");
          break;
        case "branch":
          command = { type: "conditional_jump", condition: { key: context.variable!, operator: "equals", value },
            target_scene_id: context.destinations[event.target!], else_target_scene_id: event.fallback ? context.destinations[event.fallback] : null };
          if (event.anchor === confirmation?.alias) {
            decisionBranches.push(command);
            continue;
          }
          branchTargets.push(command);
          break;
      }
      if (command.type === "story_control") {
        const issue = storyControlCommandError(command, catalog, true);
        if (issue) throw new Error(issue);
      }
      append(offset, command);
    }
    for (const event of input.events.filter(event => event.action === "branch")) {
      if (event.anchor === confirmation?.alias) {
        if (firstShowOffset > confirmation!.commandIndex
          || scene.commands.slice(firstShowOffset, confirmation!.commandIndex)
            .some(command => ["choice", "jump", "conditional_jump", "dialog", "narration", "wait", "video"].includes(command.type)))
          throw new Error(`「${input.name}」需要在确认选项前紧接显示，以便复检两者同时可操作。`);
        warnings.push(`「${input.name}」通过现有确认选项进入判断场景。请在两套主题中试播选项与地图。`);
        continue;
      }
      const holdCommands = scene.commands.slice(firstShowOffset, context.anchors[event.anchor]);
      if (!holdCommands.some(command => command.type === "dialog" || command.type === "narration")
        || holdCommands.some(command => command.type === "choice" || command.type === "jump" || command.type === "conditional_jump"))
        throw new Error(`「${input.name}」的判断前需要一条供玩家操作的对白或旁白。`);
      warnings.push(`「${input.name}」可跳过点击。自动播放或快进时将按变量当前值走分支。`);
    }
    newControls.push({ index, id, input, group, command: firstShow! });
  }
  const commands: GameCommand[] = [];
  const inserted = [] as Array<{ offset: number; command: GameCommand }>;
  for (let offset = 0; offset <= scene.commands.length; offset++) {
    for (const command of byOffset.get(offset) ?? []) { inserted.push({ offset, command }); commands.push(command); }
    if (offset < scene.commands.length) commands.push(scene.commands[offset]);
  }
  if (decisionBranches.length) {
    const originalDecision = context.project.nodes.find(item => item.id === confirmation?.nodeId)?.data.scene;
    if (!originalDecision || !decisionScene || decisionScene.scene_id !== originalDecision.scene_id
      || !same(decisionScene.commands, originalDecision.commands) || decisionNode === node || decisionBranches.length > 1)
      throw new Error("确认选项的判断场景已变化，或同一判断场景有多条候选跳转。请重新授权。");
  }
  const nextNodes = project.nodes.map(item => {
    if (item === node) return { ...item, data: { ...item.data, scene: { ...scene, commands } } };
    if (item === decisionNode && decisionBranches.length && decisionScene) return {
      ...item, data: { ...item.data, scene: { ...decisionScene, commands: [...decisionBranches, ...decisionScene.commands] } },
    };
    return item;
  });
  const script = exportScript(nextNodes, project.edges);
  const target = script.scenes.find(item => item.scene_id === scene.scene_id);
  if (!target) throw new Error("目标场景当前不在可导出的剧情路径上。");
  if (decisionBranches.length && confirmation && decisionScene) {
    const exportedChoice = target.commands.filter(command => command.type === "choice")
      [scene.commands.slice(0, confirmation.commandIndex).filter(command => command.type === "choice").length];
    if (!exportedChoice?.choices.some(choice => choice.choice_id === confirmation.choiceId && choice.target_scene_id === decisionScene.scene_id))
      throw new Error("实际导出改变了确认选项的目标，请重新授权。");
  }
  const branches = commands.filter(command => command.type === "conditional_jump");
  const exportedBranches = target.commands.filter(command => command.type === "conditional_jump");
  for (const branch of [...branchTargets, ...decisionBranches]) {
    const exported = branchTargets.includes(branch) ? exportedBranches[branches.indexOf(branch)]
      : script.scenes.find(item => item.scene_id === decisionScene?.scene_id)?.commands[0];
    if (exported?.type !== "conditional_jump" || exported.target_scene_id !== branch.target_scene_id || (exported.else_target_scene_id ?? null) !== branch.else_target_scene_id
      || [exported.target_scene_id, exported.else_target_scene_id].some(id => id && !script.scenes.some(scene => scene.scene_id === id)))
      throw new Error("实际导出会覆盖所选跳转目标。请检查场景已有连线与目标授权。");
  }
  let activeGroup: string | undefined = script.entry_scene_id === scene.scene_id ? "default" : undefined;
  for (const command of target.commands) {
    if (command.type !== "story_control") continue;
    if (command.action === "switch_group") { activeGroup = command.groupId; continue; }
    if (command.action !== "show") continue;
    const control = newControls.find(item => item.id === command.controlId);
    if (control && control.group.mode !== "overlay" && activeGroup !== control.group.id) {
      if (activeGroup !== undefined && !provisional) throw new Error(`「${control.input.name}」显示时未激活所选互斥组。`);
      warnings.push(`「${control.input.name}」的活动组取决于进入该场景的路线。`);
    }
  }
  const profiles = {} as Record<RuntimeLayoutType, UISkinLayout>;
  for (const theme of ["agentvn", "renpy"] as const) {
    const layout = currentProfiles.profiles[theme] ?? createRenpyUILayout();
    const priorControls = currentProfiles.profiles[theme] ? [] : (resolved.runtimeUILayout.screens.find(page => page.screen_id === "player")?.components
      .filter(component => component.component_type === "story_control") ?? []);
    profiles[theme] = { ...layout, storyControls: catalog, screens: layout.screens.map(page => page.screen_id !== "player" ? page : {
      ...page, components: [...page.components, ...priorControls, ...newControls.map(({ id, input }) => ({
        component_id: id, label: input.name.trim(), component_type: "story_control" as const, rect: input[theme], zIndex: 32,
        style: {
          color: "#f6f8ff",
          backgroundColor: "#172337",
          borderRadius: 10,
          padding: 12,
          fontSize: 24,
          ...(input.click_value !== undefined ? { borderColor: "#6987ad", borderWidth: 1, fontWeight: 600 } : {}),
        },
      }))],
    }) };
    // Validate the same rendering copy as Runtime without changing the author's profile.
    const runtimeLayout = normalizeUISkinLayoutForRuntime(resolveLayoutPresentations(profiles[theme])).layout;
    const validation = validateUISkinLayout(runtimeLayout);
    if (!validation.ok) throw new Error(`${theme} 布局校验未通过。${validation.errors[0].message}`);
  }
  const updated: EditorProjectFile = { ...project, nodes: nextNodes, editor_settings: { ...project.editor_settings,
    runtimeUILayout: profiles[currentProfiles.activeType], runtimeUILayoutProfiles: { ...currentProfiles, profiles } } };
  return { draft, updated, profiles, script, sceneId: scene.scene_id, inserted, newControls,
    confirmationChoice: decisionBranches.length ? confirmation?.choiceId : undefined,
    confirmationAnchor: decisionBranches.length ? confirmation?.alias : undefined, warnings: [...new Set(warnings)] };
}
