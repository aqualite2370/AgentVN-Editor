import { publishedLine } from "../../../shared/cartridge/storyTranslations";
import type { GameCommand } from "../types/commands";
import type { LoadingAnimationConfig } from "../../../shared/cartridge/types";
import type { EditorEdge, EditorNode, RuntimeScene, RuntimeScript } from "../types/nodes";
import type { ProjectSettings } from "../types/project";
import { DEFAULT_SPRITE_SCALE, nullableSpritePlacementScale, sanitizeSpriteScale } from "../../../shared/cartridge/spriteScale";
import { sanitizeSpeakerFocus } from "../../../shared/cartridge/speakerFocus";
import { runtimeScriptSchemaVersion } from "../../../shared/cartridge/runtimeCapabilities";
import { normalizeBgmCommandFields } from "../../../shared/cartridge/bgmTransition";
import { normalizeCameraCommandFields } from "../../../shared/camera/cameraMotion";
import { choiceRuntimeText } from "./choiceText";
import { conditionToRuntimeCondition, isBuilderCondition } from "./conditions";
import { validateDefaultHandleFanOut, validateScript, type ValidationIssue, type ValidationRuntimeScript } from "./validation";
import { normalizeOpeningAudioTracks } from "./openingAudio";
import { isDialogPresentationMode } from "../../../shared/cartridge/dialogPresentation";
import { openingPresentationErrors } from "../../../shared/cartridge/openingPresentation";
import { resolveSpriteAnimation, validateSpriteAnimationDefaults } from "./spriteAnimationDefaults";

// Older projects can omit anchor IDs. Keep their fallback independent of story
// text, command offsets and release version. New anchors already have saved IDs.
function legacyGalleryKey(sceneId: string, assetId: string): string {
  const value = JSON.stringify([sceneId, assetId]);
  let a = 2166136261;
  let b = 5381;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    a = Math.imul(a ^ unit, 16777619);
    b = Math.imul(b, 33) ^ unit;
  }
  return 'gallery_legacy_' + (a >>> 0).toString(36) + '_' + (b >>> 0).toString(36);
}

function normalizeRuntimeCommands(sceneId: string, commands: GameCommand[]): GameCommand[] {
  const occurrences = new Map<string, number>();
  const reserved = new Set<string>();
  for (const command of commands) {
    if (command.type === 'gallery_anchor' && command.anchor_id?.trim()) reserved.add(command.anchor_id.trim());
  }
  function legacyId(assetId: string) {
    const key = legacyGalleryKey(sceneId, assetId);
    let ordinal = occurrences.get(key) ?? 0;
    while (reserved.has(key + '_' + ordinal)) ordinal++;
    occurrences.set(key, ordinal + 1);
    return key + '_' + ordinal;
  }
  return commands.map((command) => {
    if (command.type === "gallery_anchor") {
      return {
        ...command,
        anchor_id: command.anchor_id?.trim() || legacyId(command.asset_id?.trim() ?? ""),
        title: command.title?.trim() ?? "",
        asset_id: command.asset_id?.trim() ?? "",
        description: command.description?.trim() || undefined,
      };
    }
    if (command.type === "bgm") {
      return { ...command, ...normalizeBgmCommandFields(command as unknown as { action?: unknown; fade_ms?: unknown }) };
    }
    if (command.type === "camera") {
      return normalizeCameraCommandFields(command);
    }
    if (command.type !== "sprite") return command;
    const scale = nullableSpritePlacementScale(command.scale);
    if (scale === null) {
      const next = { ...command };
      delete next.scale;
      return next;
    }
    return { ...command, scale };
  });
}

function syntheticSceneId(node: EditorNode): string {
  return `${node.data.nodeKind}_${node.id}`;
}

function loopCommands(node: EditorNode): GameCommand[] {
  const loop = node.data.loop;
  if (!loop) return [];
  return [
    { type: "state_update", key: loop.variableKey, operation: "set_if_unset", value: loop.initialValue, value_type: "number" },
    { type: "state_update", key: loop.variableKey, operation: "add", value: loop.step, value_type: "number" },
    { type: "conditional_jump", condition: loop.continueCondition, target_scene_id: "", else_target_scene_id: "" },
  ];
}

function nodeToRuntimeScene(node: EditorNode): RuntimeScene | null {
  if (node.data.nodeKind === "scene" && node.data.scene) {
    const scene = node.data.scene;
    return {
      scene_id: scene.scene_id,
      scene_display_name: scene.scene_display_name,
      title: scene.title,
      summary: scene.summary,
      commands: normalizeRuntimeCommands(scene.scene_id, scene.commands),
      tags: scene.tags,
      chapter: scene.chapter,
      is_ending: scene.is_ending,
      ending_id: scene.ending_id,
      ending_title: scene.ending_title,
    };
  }
  if (node.data.nodeKind === "modifier" && node.data.stateUpdate) {
    return {
      scene_id: syntheticSceneId(node),
      scene_display_name: node.data.label,
      title: node.data.label,
      summary: node.data.description,
      commands: [node.data.stateUpdate],
      tags: ["modifier"],
      chapter: 0,
    };
  }
  if (node.data.nodeKind === "choice" && node.data.choice) {
    return {
      scene_id: syntheticSceneId(node),
      scene_display_name: node.data.label,
      title: node.data.label,
      summary: node.data.description,
      commands: [node.data.choice],
      tags: ["choice"],
      chapter: 0,
    };
  }
  if (node.data.nodeKind === "loop" && node.data.loop) {
    return {
      scene_id: syntheticSceneId(node),
      scene_display_name: node.data.label,
      title: node.data.label,
      summary: node.data.description,
      commands: loopCommands(node),
      tags: ["loop"],
      chapter: 0,
    };
  }
  if (node.data.nodeKind === "animation" && node.data.animation) {
    return {
      scene_id: syntheticSceneId(node),
      scene_display_name: node.data.label,
      title: node.data.label,
      summary: node.data.description,
      commands: [node.data.animation],
      tags: ["animation"],
      chapter: 0,
    };
  }
  if (node.data.nodeKind === "condition" && node.data.condition) {
    const runtimeCondition = isBuilderCondition(node.data.condition) ? conditionToRuntimeCondition(node.data.condition) : node.data.condition.expression;
    const commands: GameCommand[] = [
      {
        type: "conditional_jump",
        condition: runtimeCondition,
        target_scene_id: "",
        else_target_scene_id: "",
      },
    ];
    return {
      scene_id: syntheticSceneId(node),
      scene_display_name: node.data.label,
      title: node.data.label,
      summary: node.data.description,
      commands,
      tags: ["condition"],
      chapter: 0,
    };
  }
  if (node.data.nodeKind === "end") {
    return {
      scene_id: syntheticSceneId(node),
      scene_display_name: node.data.ending?.ending_title ?? node.data.label,
      title: node.data.ending?.ending_title ?? node.data.label,
      summary: node.data.description,
      commands: [{ type: "narration", text: node.data.ending?.ending_title ?? "剧情结束。" }],
      tags: ["ending"],
      chapter: 0,
      is_ending: true,
      ending_id: node.data.ending?.ending_id,
      ending_title: node.data.ending?.ending_title,
    };
  }
  return null;
}

function sceneIdForNode(node: EditorNode): string | null {
  return node.data.scene?.scene_id ?? syntheticSceneId(node);
}

export function humanizeCharacterId(characterId: string): string {
  const trimmed = characterId.trim();
  if (!trimmed) return characterId;
  if (/[\u3400-\u9fff]/.test(trimmed)) return trimmed;
  if (/^char_[a-z0-9_-]{12}$/i.test(trimmed)) return "未命名角色";
  if (/^(char|character)[_-][a-z0-9]{3,}$/i.test(trimmed)) return "未知角色";
  const stripped = trimmed.replace(/^(char|character)[_-]/i, "");
  return stripped
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || trimmed;
}

function collectCharacterProfiles(scenes: RuntimeScene[]): RuntimeScript["characters"] {
  const ids = new Set<string>();
  for (const scene of scenes) {
    for (const command of scene.commands) {
      if (command.type === "dialog" || command.type === "sprite") ids.add(command.character_id);
    }
  }
  return [...ids].sort().map((character_id) => ({
    character_id,
    name: humanizeCharacterId(character_id),
    aliases: [],
  }));
}

function normalizeLoadingAnimation(config: LoadingAnimationConfig | undefined): LoadingAnimationConfig | undefined {
  if (!config || config.kind === "default") return undefined;
  const errors = openingPresentationErrors(config.presentation);
  if (errors.length) throw new Error(errors.join("\n"));
  const presentation = config.presentation ? { ...config.presentation } : undefined;
  if (config.kind === "video") {
    const videoAssetId = config.video_asset_id.trim();
    return videoAssetId ? { kind: "video", video_asset_id: videoAssetId, ...(presentation ? { presentation } : {}) } : undefined;
  }
  const imageAssetIds = Array.from(new Set(config.image_asset_ids.map((assetId) => assetId.trim()).filter(Boolean)));
  if (imageAssetIds.length === 0) return undefined;
  const frameDurationMs = Math.max(100, Math.round(config.frame_duration_ms ?? 1000));
  return { kind: "image_sequence", image_asset_ids: imageAssetIds, frame_duration_ms: frameDurationMs,
    ...(presentation ? { presentation } : {}) };
}

type ExportGraph = {
  nodesById: Map<string, EditorNode>;
  nodeIdsBySceneId: Map<string, string>;
  firstById: Map<string, EditorNode>;
  edgesBySource: Map<string, EditorEdge[]>;
};

function indexExportGraph(nodes: EditorNode[], edges: EditorEdge[]): ExportGraph {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const nodeIdsBySceneId = new Map<string, string>();
  // Reachability historically uses the last duplicate, edge resolution the first.
  const firstById = nodesById.size === nodes.length ? nodesById : new Map<string, EditorNode>();
  for (const node of nodes) {
    if (!firstById.has(node.id)) firstById.set(node.id, node);
    const id = sceneIdForNode(node);
    if (id) nodeIdsBySceneId.set(id, node.id);
  }
  const edgesBySource = new Map<string, EditorEdge[]>();
  for (const edge of edges) {
    const outgoing = edgesBySource.get(edge.source);
    if (outgoing) outgoing.push(edge);
    else edgesBySource.set(edge.source, [edge]);
  }
  return { nodesById, nodeIdsBySceneId, firstById, edgesBySource };
}

function edgeForHandle(graph: ExportGraph, nodeId: string, handle?: string): EditorEdge | undefined {
  return graph.edgesBySource.get(nodeId)?.find((edge) => handle === undefined
    ? (!edge.sourceHandle || edge.sourceHandle === "default")
    : edge.sourceHandle === handle);
}

function defaultTargetSceneId(node: EditorNode, graph: ExportGraph): string | undefined {
  const edge = edgeForHandle(graph, node.id);
  const target = edge ? graph.firstById.get(edge.target) : undefined;
  return target ? sceneIdForNode(target) ?? undefined : undefined;
}

function explicitCommandTargetSceneIds(node: EditorNode): string[] {
  const scene = nodeToRuntimeScene(node);
  if (!scene) return [];
  return scene.commands.flatMap((command) => {
    if (command.type === "choice") {
      return command.choices.map((choice) => choice.target_scene_id).filter((id): id is string => Boolean(id));
    }
    if (command.type === "conditional_jump") {
      return [command.target_scene_id, command.else_target_scene_id ?? ""].filter((id): id is string => Boolean(id));
    }
    if (command.type === "jump") return [command.target_scene_id].filter(Boolean);
    return [];
  });
}

function reachableNodeIdsForExport(startId: string, graph: ExportGraph): Set<string> {
  const reachable = new Set<string>();
  const queue = [startId];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const nodeId = queue[cursor];
    if (!nodeId || reachable.has(nodeId)) continue;
    reachable.add(nodeId);

    for (const edge of graph.edgesBySource.get(nodeId) ?? []) {
      if (!reachable.has(edge.target)) queue.push(edge.target);
    }

    const node = graph.nodesById.get(nodeId);
    if (!node) continue;
    for (const targetSceneId of explicitCommandTargetSceneIds(node)) {
      const targetNodeId = graph.nodeIdsBySceneId.get(targetSceneId);
      if (targetNodeId && !reachable.has(targetNodeId)) queue.push(targetNodeId);
    }
  }

  return reachable;
}

function patchTargets(scene: RuntimeScene, node: EditorNode, graph: ExportGraph): RuntimeScene {
  const allSceneIds = graph.nodeIdsBySceneId;
  const nextSceneId = scene.is_ending ? undefined : defaultTargetSceneId(node, graph);
  const commands = structuredClone(scene.commands).flatMap((command): GameCommand[] => {
    if (command.type === "jump") {
      const jumpEdge = edgeForHandle(graph, node.id);
      const jumpTarget = jumpEdge ? graph.firstById.get(jumpEdge.target) : undefined;
      const edgeSceneId = jumpTarget ? sceneIdForNode(jumpTarget) ?? "" : "";
      const existingTargetSceneId = command.target_scene_id && allSceneIds.has(command.target_scene_id) ? command.target_scene_id : "";
      return [{ ...command, target_scene_id: edgeSceneId || existingTargetSceneId || nextSceneId || "" }];
    }
    if (command.type === "conditional_jump") {
      const trueHandle = node.data.nodeKind === "loop" ? "loop" : "true";
      const falseHandle = node.data.nodeKind === "loop" ? "exit" : "false";
      const trueEdge = edgeForHandle(graph, node.id, trueHandle);
      const falseEdge = edgeForHandle(graph, node.id, falseHandle);
      const trueTarget = trueEdge ? graph.firstById.get(trueEdge.target) : undefined;
      const falseTarget = falseEdge ? graph.firstById.get(falseEdge.target) : undefined;
      const trueEdgeSceneId = trueTarget ? sceneIdForNode(trueTarget) ?? "" : "";
      const falseEdgeSceneId = falseTarget ? sceneIdForNode(falseTarget) ?? "" : "";
      const existingTargetSceneId = command.target_scene_id && allSceneIds.has(command.target_scene_id) ? command.target_scene_id : "";
      const existingElseSceneId = command.else_target_scene_id && allSceneIds.has(command.else_target_scene_id) ? command.else_target_scene_id : "";
      return [{
        ...command,
        target_scene_id: trueEdgeSceneId || existingTargetSceneId || "",
        else_target_scene_id: falseEdgeSceneId || existingElseSceneId || null,
      }];
    }
    if (command.type === "dialog" || command.type === "narration") return [publishedLine(command)];
    if (command.type !== "choice") return [command];
    const choices = command.choices
      .map((choice, index) => {
        const edge = graph.edgesBySource.get(node.id)?.find(item => item.sourceHandle === choice.choice_id);
        const target = edge ? graph.firstById.get(edge.target) : undefined;
        const edgeTargetSceneId = target ? sceneIdForNode(target) ?? "" : "";
        const existingTargetSceneId = choice.target_scene_id && allSceneIds.has(choice.target_scene_id) ? choice.target_scene_id : "";
        return publishedLine({
          ...choice,
          text: choiceRuntimeText(choice, index),
          target_scene_id: edgeTargetSceneId || existingTargetSceneId || nextSceneId || "",
        });
      })
      .filter((choice) => choice.target_scene_id && allSceneIds.has(choice.target_scene_id));
    return choices.length > 0 ? [{ ...command, choices }] : [];
  });
  return { ...scene, commands, next_scene_id: nextSceneId };
}

function* buildScript(nodes: EditorNode[], edges: EditorEdge[]): Generator<void, RuntimeScript> {
  const graph = indexExportGraph(nodes, edges);
  const start = nodes.find((node) => node.data.nodeKind === "start");
  const reachable = start ? reachableNodeIdsForExport(start.id, graph) : new Set<string>();
  const entrySceneId = resolveEntrySceneId(nodes, edges);
  const scenes: RuntimeScene[] = [];
  for (const node of nodes) {
    if (!reachable.has(node.id) || node.data.nodeKind === "start") continue;
    const scene = nodeToRuntimeScene(node);
    if (scene) scenes.push(patchTargets(scene, node, graph));
    yield;
  }

  const openingAudio = normalizeOpeningAudioTracks(start?.data.openingAudio);
  const script: RuntimeScript = {
    schema_version: "1.1.0",
    entry_scene_id: entrySceneId,
    loading_animation: normalizeLoadingAnimation(start?.data.loadingAnimation),
    opening_audio: openingAudio.length > 0 ? openingAudio : undefined,
    characters: collectCharacterProfiles(scenes),
    scenes,
  };
  return {
    ...script,
    schema_version: runtimeScriptSchemaVersion(script),
  };
}

export function exportScript(nodes: EditorNode[], edges: EditorEdge[]): RuntimeScript {
  const steps = buildScript(nodes, edges);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// Same scene order, reachability, cloning and target patching as synchronous export.
export async function exportPreviewScript(nodes: EditorNode[], edges: EditorEdge[], pause: () => Promise<void>) {
  const steps = buildScript(nodes, edges);
  let deadline = performance.now() + 12;
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() >= deadline) {
      await pause();
      deadline = performance.now() + 12;
    }
  }
}

function resolveEntryNode(nodes: EditorNode[], edges: EditorEdge[]): EditorNode | undefined {
  const start = nodes.find((node) => node.data.nodeKind === "start");
  if (!start) return;
  const startEdges = edges.filter((edge) => (
    edge.source === start.id
    && (!edge.sourceHandle || edge.sourceHandle === "default")
  ));
  if (startEdges.length !== 1) return;
  return nodes.find((node) => node.id === startEdges[0].target);
}

export function resolveEntrySceneId(nodes: EditorNode[], edges: EditorEdge[]): string {
  const entryNode = resolveEntryNode(nodes, edges);
  return entryNode ? sceneIdForNode(entryNode) ?? "" : "";
}

// The launch panel only needs the entry, even for a book with thousands of commands.
export function entrySceneLabel(nodes: EditorNode[], edges: EditorEdge[]): string {
  const node = resolveEntryNode(nodes, edges);
  if (!node) return "未设置";
  const data = node.data;
  const title = data.nodeKind === "scene" ? data.scene?.title
    : data.nodeKind === "end" ? data.ending?.ending_title ?? data.label : data.label;
  return title || sceneIdForNode(node) || "未设置";
}

export function applyProjectRuntimeSettingsToScript<T extends RuntimeScript>(script: T, settings: ProjectSettings): T {
  const spriteDefaults = validateSpriteAnimationDefaults(settings.spriteAnimationDefaults);
  const displayNames = settings.characterDisplayNames ?? {};
  const rollback = settings.rollback;
  const usesDefaultRollback = rollback.enabled
    && rollback.hard_limit === 100
    && rollback.log_length === 128
    && !rollback.pause_as_checkpoint
    && rollback.fixed_choice_mode === "selected_marked";
  return {
    ...script,
    scenes: script.scenes.map(scene => ({...scene, commands: scene.commands.map(command =>
      command.type === "sprite" ? resolveSpriteAnimation(command, spriteDefaults) : command)})),
    default_sprite_scale: sanitizeSpriteScale(settings.defaultSpriteScale, DEFAULT_SPRITE_SCALE),
    default_dialog_presentation: isDialogPresentationMode(settings.defaultDialogPresentation)
      ? settings.defaultDialogPresentation : undefined,
    speaker_focus: sanitizeSpeakerFocus(settings.speakerFocus),
    rollback: usesDefaultRollback ? undefined : rollback,
    characters: script.characters?.map((character) => ({
      ...character,
      name: displayNames[character.character_id]?.trim() || character.name,
      dialog_presentation: settings.characterDialogPresentations?.[character.character_id],
    })),
  } as T;
}

export function validateExportScript(script: ValidationRuntimeScript, graph?: { nodes: EditorNode[]; edges: EditorEdge[] }): ValidationIssue[] {
  return [
    ...(graph ? validateDefaultHandleFanOut(graph.nodes, graph.edges) : []),
    ...validateScript(script),
  ];
}
