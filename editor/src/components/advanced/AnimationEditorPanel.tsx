import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSceneAnchor } from "../../animation/sceneAnchor";
import { readSpeakerAnimation } from "../../../../shared/cartridge/speakerFocus";
import type { SpeakerFocusConfig } from "../../../../shared/cartridge/types";
import "../../styles/motion-studio.css";
import { Play, Save, Square, Wand2 } from "lucide-react";
import {
  animationPresetCategories,
  animationPresetTemplates,
  buildAnimationPresetFromTemplate,
  getAnimationTemplate,
  type AnimationPresetControlDefinition,
  type AnimationPresetCategoryId,
  type AnimationPresetDirection,
  type AnimationPresetTemplate,
  type AnimationPresetTweakValues,
} from "../../animation/presetLibrary";
import { compileAnimationPreset } from "../../animation/keyframeCompiler";
import { exportAnimationCommand } from "../../animation/exportAnimationCommand";
import type { AnimationPreset } from "../../animation/types";
import { projectAnimationSchema, type ProjectAnimation } from "../../animation/projectAnimations";
import { stableSerialize } from "../../utils/stableSerialize";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { characterIdFromSpriteTarget, collectCharacterIdsFromNodes, spriteTargetForCharacter } from "../../utils/characterReferences";
import { assetTypeMatchesExpected } from "../../../../shared/cartridge/assetTaxonomy";
import {
  SPRITE_FOCUS_BACKDROP_OPACITY,
  SPRITE_FOCUS_COMPANION_BRIGHTNESS,
  SPRITE_FOCUS_KEYFRAME_OFFSETS,
  SPRITE_FOCUS_PRESET_ID,
  keyframesForCharacterAnimation,
  type CharacterSpriteAnimationConfig,
} from "../../../../shared/animation/characterAnimation";
import type { AssetRef } from "../../types/assets";
import { AnimationTimeline } from "./AnimationTimeline";
import { AssetPicker } from "../common/AssetPicker";

import { RichSelect } from "../common/RichSelect";
import { RangeControl } from "../common/RangeControl";
import { OperationResultDialog } from "../common/OperationResultDialog";
import { editorProjectOwner, ownsEditorProject, persistEditorProject } from "../../utils/editorProjectPersistence";
import { spriteDefaultFromPreset, useGlobalSpriteAnimation, type SpriteDefaultPhase } from "../../utils/spriteAnimationDefaults";

type PreviewAssetTarget = Extract<AnimationPreset["target_type"], "sprite" | "background">;

function createDefaultTarget(targetType: AnimationPreset["target_type"]): string {
  if (targetType === "sprite") return "sprite:selected";
  return targetType;
}

function createDefaultTweakValues(template: AnimationPresetTemplate): AnimationPresetTweakValues {
  return { ...template.defaults };
}

function createDraft(templateId: string, values: AnimationPresetTweakValues): AnimationPreset {
  return buildAnimationPresetFromTemplate(templateId, values);
}

function savedDraft(template: AnimationPresetTemplate, config?: CharacterSpriteAnimationConfig): AnimationPreset {
  const preset = createDraft(template.template_id, template.defaults);
  return config ? {...preset, name: config.display_name || preset.name, preset_id: config.preset_id || preset.preset_id,
    duration_ms: config.duration_ms ?? preset.duration_ms, easing: config.easing || preset.easing,
    keyframes: keyframesForCharacterAnimation(config), loop: false, direction: "normal"} : preset;
}

function savedTemplate(phase: SpriteDefaultPhase): AnimationPresetTemplate {
  const config = useProjectStore.getState().settings.spriteAnimationDefaults?.[phase];
  return animationPresetTemplates.find(template => template.category_id === `sprite_${phase}` && template.preset_id === config?.preset_id)
    ?? animationPresetTemplates.find(template => template.category_id === `sprite_${phase}`)!;
}

// Session-only: switching workspaces must not silently discard a template edit.
type StudioWorkspace = {
  once: boolean;
  applyExisting: boolean;
  atEndNode?: string;
  advanced: boolean;
  expert: boolean;
  swapSides: boolean;
  previewAssets: Partial<Record<PreviewAssetTarget, string>>;
};

type StudioSession = {
  project: string;
  generation: number;
  drafts: Map<string, ProjectAnimation>;
  last?: string;
  workspace?: StudioWorkspace;
};
let session: StudioSession | undefined;

function SampleFigure({ secondary = false }: { secondary?: boolean }) {
  return <svg viewBox="0 0 360 600" aria-hidden="true" className="motion-sample" fill={secondary ? "#777b94" : "#844052"}>
    <path d="M35 600l21-219q2-60 62-83l62-24 62 24q60 23 62 83l21 219Z"/>
    <path d="M132 218v85l48 67 48-67v-85" fill="#dfab94"/>
    <path d="M90 142q0-99 90-99t90 99l-7 61q-10 68-83 76-73-8-83-76Z" fill="#f5c8ac"/>
    <path d={secondary ? "M94 195Q55 93 101 55q90-76 165 9 28 42 4 116l-36-62q-55 43-116 22Z" : "M80 303Q48 136 92 78q44-76 139-43 88 23 44 270l-29-80q16-65-19-112-30 54-119 68Z"} fill="#30293c"/>
    <path d="M128 180h20m64 0h20m-66 55q14 9 28 0" stroke="#473039" strokeWidth="7" strokeLinecap="round" fill="none"/>
    <path d="M128 294l52 74-38 31-43-91m133-14-52 74 38 31 43-91" fill="#fff0de"/>
    <path d="M181 370v230" stroke="#ffeedb" opacity=".5" strokeWidth="3"/>
  </svg>;
}

function assetSource(asset: AssetRef | undefined): string | undefined {
  if (!asset) return undefined;
  return asset.metadata.data_url ?? asset.metadata.blob_url ?? asset.metadata.url ?? asset.metadata.path ?? asset.metadata.filePath;
}

function scheduleIdleTask(callback: () => void, timeout = 180): () => void {
  if ("requestIdleCallback" in window) {
    const id = window.requestIdleCallback(callback, { timeout });
    return () => window.cancelIdleCallback(id);
  }
  const id = globalThis.setTimeout(callback, timeout);
  return () => globalThis.clearTimeout(id);
}

export function AnimationEditorPanel({ active, openSpeaker, onSpeakerOpened }: {
  active: boolean;
  openSpeaker?: boolean;
  onSpeakerOpened?: () => void;
}) {
  const selectedNodeId = useEditorStore((state) => state.selectedNodeId);
  const updateNodeData = useEditorStore((state) => state.updateNodeData);
  const node = useEditorStore((state) => state.nodes.find((item) => item.id === state.selectedNodeId));
  const assetManifest = useProjectStore((state) => state.assetManifest);
  const projectId = useProjectStore(state => state.projectId);
  const loadGeneration = useEditorStore(state => state.projectLoadGeneration);
  const speaker = useProjectStore(state => state.settings.speakerFocus);
  const names = useProjectStore(state => state.settings.characterDisplayNames);
  const anchor = useSceneAnchor(state => state.current);
  const line = anchor && anchor.generation === loadGeneration && anchor.nodeId === selectedNodeId
    && anchor.scene === node?.data.scene ? anchor.index : undefined;
  const audition = useRef<string | null>(null);
  const scopeButton = useRef<HTMLButtonElement>(null);
  const focusSpeaker = useRef(false);
  const [restored, setRestored] = useState<StudioSession>();
  const [atEnd, setAtEnd] = useState(false);
  const [swapSides, setSwapSides] = useState(false);
  const [once, setOnce] = useState(false);
  const scrub = useRef<HTMLInputElement>(null);
  const [paused, setPaused] = useState(false);
  const [progress, setProgress] = useState(0);
  const spriteDefaults = useProjectStore(state => state.settings.spriteAnimationDefaults);
  const savedAnimations = useProjectStore(state => state.settings.projectAnimations);
  const savedOptions = useMemo(() => (savedAnimations ?? []).map(({ preset, templateId }) => ({
    value: preset.name, label: preset.name,
    description: `${getAnimationTemplate(templateId)?.title ?? "原模板不可用"} · ${preset.duration_ms} ms`,
  })), [savedAnimations]);

  const [categoryId, setCategoryId] = useState(animationPresetCategories[0].id);
  const [playing, setPlaying] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const categoryTemplates = useMemo(
    () => animationPresetTemplates.filter((template) => template.category_id === categoryId),
    [categoryId],
  );
  const [templateId, setTemplateId] = useState(() => savedTemplate("enter").template_id);
  const currentTemplate = useMemo(() => getAnimationTemplate(templateId) ?? animationPresetTemplates[0], [templateId]);
  const [tweaks, setTweaks] = useState<AnimationPresetTweakValues>(() => createDefaultTweakValues(currentTemplate));
  const [draft, setDraft] = useState<AnimationPreset>(() => savedDraft(currentTemplate, useProjectStore.getState().settings.spriteAnimationDefaults?.enter));
  const [target, setTarget] = useState(() => createDefaultTarget(currentTemplate.target_type));
  const [blocking, setBlocking] = useState(true);
  const [applyExisting, setApplyExisting] = useState(true);
  const [saveStatus, setSaveStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const draftRevision = useRef(0);
  const [overwrite, setOverwrite] = useState<{
    entry: ProjectAnimation; owner: ReturnType<typeof editorProjectOwner>; previous: ProjectAnimation;
  }>();
  const [pendingSave, setPendingSave] = useState<{
    owner: ReturnType<typeof editorProjectOwner>; nodes: ReturnType<typeof useEditorStore.getState>["nodes"];
    settings: ReturnType<typeof useProjectStore.getState>["settings"];
    phase: SpriteDefaultPhase; config: CharacterSpriteAnimationConfig; count: number;
  }>();
  const [isAdvancedOpen, setAdvancedOpen] = useState(false);
  const [isExpertOpen, setExpertOpen] = useState(false);
  // A stale animation reference is not evidence that its actor still exists.
  const targetNodes = useEditorStore(state => active ? state.nodes : undefined);
  const [roster, setRoster] = useState<{ nodes: NonNullable<typeof targetNodes>; ids: string[] }>();
  const rosterReady = !!roster && roster.nodes === targetNodes;
  const characterIds = useMemo(() => {
    const ids = new Set(rosterReady ? roster.ids : []);
    for (const id of Object.keys(names)) if (id && names[id]?.trim()) ids.add(id);
    ids.delete("all");
    ids.delete("selected");
    return [...ids];
  }, [names, roster, rosterReady]);
  const [previewAssetOverrides, setPreviewAssetOverrides] = useState<Partial<Record<PreviewAssetTarget, string>>>({});
  const previewStageRef = useRef<HTMLDivElement | null>(null);
  const previewSceneRef = useRef<HTMLDivElement | null>(null);
  const playbackRef = useRef<Animation[]>([]);
  const previewTargetRef = useRef<HTMLDivElement | null>(null);
  const previewFocusBackdropRef = useRef<HTMLDivElement | null>(null);
  const previewFocusCompanionRef = useRef<HTMLDivElement | null>(null);
  const spriteTargetId = characterIdFromSpriteTarget(target);
  const explicitActor = draft.target_type === "sprite" && !!spriteTargetId && spriteTargetId !== "selected" && spriteTargetId !== "all";
  const missingActor = explicitActor && rosterReady && !characterIds.includes(spriteTargetId);
  const needsActor = explicitActor && (!rosterReady || missingActor);
  const spriteTargetOptions = ["selected", "all", ...characterIds];
  if (spriteTargetId && !spriteTargetOptions.includes(spriteTargetId)) spriteTargetOptions.push(spriteTargetId);
  const sceneSpriteCommands = useMemo(
    () => node?.data.scene?.commands.filter((command) => command.type === "sprite") ?? [],
    [node?.data.scene?.commands],
  );
  const sceneBackgroundCommands = useMemo(
    () => node?.data.scene?.commands.filter((command) => command.type === "background") ?? [],
    [node?.data.scene?.commands],
  );
  const suggestedSpriteAsset = useMemo(() => {
    const targetCharacter = spriteTargetId && spriteTargetId !== "selected" && spriteTargetId !== "all" ? spriteTargetId : undefined;
    const matchingCommand = [...sceneSpriteCommands]
      .reverse()
      .find((command) => !targetCharacter || command.character_id === targetCharacter);
    const commandAsset = matchingCommand?.sprite_id
      ? assetManifest.find((asset) => asset.asset_id === matchingCommand.sprite_id)
      : undefined;
    return commandAsset ?? assetManifest.find((asset) => assetTypeMatchesExpected(asset.asset_type, "sprite"));
  }, [assetManifest, sceneSpriteCommands, spriteTargetId]);
  const suggestedBackgroundAsset = useMemo(() => {
    const matchingCommand = sceneBackgroundCommands[sceneBackgroundCommands.length - 1];
    const commandAsset = matchingCommand?.background_id
      ? assetManifest.find((asset) => asset.asset_id === matchingCommand.background_id)
      : undefined;
    return commandAsset ?? assetManifest.find((asset) => assetTypeMatchesExpected(asset.asset_type, "background"));
  }, [assetManifest, sceneBackgroundCommands]);
  const previewAssetType: PreviewAssetTarget | undefined =
    draft.target_type === "sprite" || draft.target_type === "background" ? draft.target_type : undefined;
  const hasPreviewAssetOverride = previewAssetType
    ? Object.prototype.hasOwnProperty.call(previewAssetOverrides, previewAssetType)
    : false;
  const previewAssetId = previewAssetType
    ? hasPreviewAssetOverride
      ? previewAssetOverrides[previewAssetType] ?? ""
      : (previewAssetType === "sprite" ? suggestedSpriteAsset : suggestedBackgroundAsset)?.asset_id ?? ""
    : "";
  const previewAsset = useMemo(
    () => assetManifest.find((asset) => asset.asset_id === previewAssetId),
    [assetManifest, previewAssetId],
  );
  const previewAssetSource = assetSource(previewAsset);

  function prefersReducedMotion() {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  }

  const cancelPreview = useCallback(() => {
    for (const animation of playbackRef.current) animation.cancel();
    playbackRef.current = [];
  }, []);

  const stopPreview = useCallback(() => {
    cancelPreview();
    setPlaying(false);
    setPaused(false);
    setProgress(0);
    if (scrub.current) scrub.current.value = "0";
  }, [cancelPreview]);

  function applyTemplate(nextTemplate: AnimationPresetTemplate, nextCategoryId = nextTemplate.category_id, restoreSaved = false) {
    const phase = nextCategoryId === "sprite_enter" ? "enter" : nextCategoryId === "sprite_exit" ? "exit" : undefined;
    const config = restoreSaved && phase ? useProjectStore.getState().settings.spriteAnimationDefaults?.[phase] : undefined;
    stopPreview();
    setPreviewError("");
    setCategoryId(nextCategoryId);
    setTemplateId(nextTemplate.template_id);
    const cached = session?.drafts.get(nextTemplate.template_id);
    if (cached) {
      setDraft(cached.preset); setTweaks(cached.tweaks); setTarget(cached.target); setBlocking(cached.blocking);
      return;
    }
    const applied = speaker.animation;
    if (nextCategoryId === "sprite_emphasis" && applied?.template === nextTemplate.template_id) {
      const { template, intensity, ...preset } = applied;
      setDraft({ ...createDraft(template, nextTemplate.defaults), ...preset });
      setTweaks({ ...nextTemplate.defaults, intensity, duration_ms: preset.duration_ms, loop: preset.loop });
      setBlocking(false); setTarget("sprite:selected"); return;
    }
    setTweaks({...createDefaultTweakValues(nextTemplate), ...(config?.duration_ms ? {duration_ms:config.duration_ms} : {})});
    setDraft(savedDraft(nextTemplate, config));
    setSaveStatus("");
    setBlocking(config ? Boolean(config.blocking) : nextTemplate.template_id !== SPRITE_FOCUS_PRESET_ID);
    setTarget(createDefaultTarget(nextTemplate.target_type));
  }

  function selectCategory(nextCategoryId: AnimationPresetCategoryId) {
    if (nextCategoryId === categoryId && !openSpeaker) return;
    const next = nextCategoryId === "sprite_enter" ? savedTemplate("enter") : nextCategoryId === "sprite_exit" ? savedTemplate("exit")
      : animationPresetTemplates.find((template) => template.category_id === nextCategoryId) ?? animationPresetTemplates[0];
    const applied = nextCategoryId === "sprite_emphasis" && speaker.animation
      ? getAnimationTemplate(speaker.animation.template) : undefined;
    applyTemplate(applied?.category_id === nextCategoryId ? applied : next, nextCategoryId, true);
    setOnce(false);

  }

  useLayoutEffect(() => {
    if (!active) {
      stopPreview();

    }
    return cancelPreview;
  }, [active, cancelPreview, stopPreview]);

  useLayoutEffect(() => {
    const stage = previewStageRef.current;
    const scene = previewSceneRef.current;
    if (!active || !stage || !scene) return;
    const fit = () => {
      scene.style.transform = `scale(${Math.min(stage.clientWidth / 1280, stage.clientHeight / 720)})`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [active]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useLayoutEffect(() => {
    if (session?.project !== projectId || session?.generation !== loadGeneration) {
      session = { project: projectId, generation: loadGeneration, drafts: new Map() };
    }
    audition.current = null;
    const workspace = session.workspace;
    setOnce(workspace?.once ?? false);
    setAtEnd(Boolean(selectedNodeId && workspace?.atEndNode === selectedNodeId));
    setSaveStatus("");
    setSwapSides(workspace?.swapSides ?? false);
    setApplyExisting(workspace?.applyExisting ?? true);
    setPendingSave(undefined);
    setOverwrite(undefined);
    setPreviewAssetOverrides(workspace?.previewAssets ?? {});
    setAdvancedOpen(workspace?.advanced ?? false);
    setExpertOpen(workspace?.expert ?? false);
    const next = (session.last && getAnimationTemplate(session.last)) || savedTemplate("enter");
    applyTemplate(next, next.category_id, true);
    setRestored(session);
  }, [projectId, loadGeneration]);

  // Commit only after hydration. The initial render still contains defaults
  // (or the outgoing project's draft) and must not replace a cached template.
  useLayoutEffect(() => {
    if (!active || !restored || restored !== session || session.generation !== loadGeneration || session.project !== projectId) return;
    session.drafts.set(templateId, { templateId, preset: draft, target, tweaks, blocking });
    session.last = templateId;
    session.workspace = {
      once, applyExisting, atEndNode: atEnd ? selectedNodeId ?? undefined : undefined,
      advanced: isAdvancedOpen, expert: isExpertOpen, swapSides, previewAssets: previewAssetOverrides,
    };
  }, [active, restored, projectId, loadGeneration, templateId, draft, target, tweaks, blocking,
    once, applyExisting, atEnd, selectedNodeId, isAdvancedOpen, isExpertOpen, swapSides, previewAssetOverrides]);

  const defaultPhase: SpriteDefaultPhase | undefined = categoryId === "sprite_enter" ? "enter" : categoryId === "sprite_exit" ? "exit" : undefined;

  useLayoutEffect(() => {
    draftRevision.current += 1;
    if (!savingRef.current) setSaveStatus("");
  }, [draft, tweaks, target, blocking]);

  // A settings shortcut is a one-shot navigation, not a permanent override of
  // the author's last tab. Wait for the animation panel to be interactive.
  useLayoutEffect(() => {
    if (!active || !openSpeaker) return;
    focusSpeaker.current = true;
    selectCategory("sprite_emphasis");
    setOnce(false);
    setAdvancedOpen(false);
    setSaveStatus("");
    onSpeakerOpened?.();
  }, [active, openSpeaker]);

  useLayoutEffect(() => {
    if (!active) { focusSpeaker.current = false; return; }
    if (focusSpeaker.current && categoryId === "sprite_emphasis" && !once) {
      scopeButton.current?.focus({ preventScroll: true });
      focusSpeaker.current = false;
    }
  }, [active, categoryId, once, openSpeaker]);

  function openAnimation(name: string) {
    const entry = savedAnimations?.find(item => item.preset.name === name);
    if (!entry || savingRef.current) return;
    const template = getAnimationTemplate(entry.templateId);
    if (!template || template.target_type !== entry.preset.target_type) {
      setSaveStatus("找不到匹配的动画模板，当前编辑已保留。");
      return;
    }
    stopPreview();
    setOnce(false);
    setPreviewError("");
    setSaveStatus("");
    setCategoryId(template.category_id);
    setTemplateId(template.template_id);
    setDraft(entry.preset);
    setTweaks(entry.tweaks);
    setTarget(entry.target);
    setBlocking(entry.blocking);
  }

  async function commitAnimation(entry: ProjectAnimation, previous?: ProjectAnimation) {
    if (savingRef.current) return;
    const owner = editorProjectOwner();
    const project = useProjectStore.getState();
    const original = project.settings.projectAnimations;
    const name = entry.preset.name;
    if (original?.find(item => item.preset.name === name) !== previous) {
      setSaveStatus("同名动画已变更，请重新确认保存。");
      return;
    }
    const entries = [entry, ...(original ?? []).filter(item => item !== previous)];
    const revision = draftRevision.current;
    savingRef.current = true;
    setSaving(true);
    setSaveStatus("正在保存动画…");
    try {
      project.setProjectAnimations(entries);
      const { state } = await persistEditorProject();
      const stored = state.project_metadata.settings?.projectAnimations;
      if (!Array.isArray(stored) || stableSerialize(stored) !== stableSerialize(entries)) {
        throw new Error("工程未返回匹配的动画记录。");
      }
      if (mountedRef.current && ownsEditorProject(owner)) {
        setSaveStatus(revision === draftRevision.current
          ? `已保存「${name}」。` : `已保存「${name}」，后续修改尚未保存。`);
      }
    } catch (error) {
      if (!ownsEditorProject(owner)) return;
      // Only undo our own optimistic list update, never another edit or project.
      const current = useProjectStore.getState();
      if (current.settings.projectAnimations === entries) current.setProjectAnimations(original);
      if (mountedRef.current) setSaveStatus(`保存失败，草稿仍保留：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  function saveAnimation() {
    if (savingRef.current) return;
    if (!CSS.supports("animation-timing-function", draft.easing)) {
      setSaveStatus("缓动函数无效，请在高级定制中修改后保存。");
      return;
    }
    const result = projectAnimationSchema.safeParse({ templateId, preset: draft, target, blocking, tweaks });
    if (!result.success) {
      setSaveStatus(result.error.issues[0].message);
      return;
    }
    // Template tweaks may leave optional axes explicitly undefined. Use the
    // same JSON representation as the project writer for the saved copy.
    const entry: ProjectAnimation = JSON.parse(JSON.stringify(result.data));
    const previous = savedAnimations?.find(item => item.preset.name === entry.preset.name);
    if (previous) setOverwrite({ entry, previous, owner: editorProjectOwner() });
    else void commitAnimation(entry);
  }

  async function commitGlobal(request: NonNullable<typeof pendingSave>, replaceExisting: boolean) {
    if (savingRef.current) return;
    if (!ownsEditorProject(request.owner)) return;
    if (useEditorStore.getState().nodes !== request.nodes
      || useProjectStore.getState().settings !== request.settings) {
      setSaveStatus("工程内容已变化，请重新确认保存。"); return;
    }
    savingRef.current = true; setSaving(true); setSaveStatus("正在保存…");
    try {
      const project = useProjectStore.getState();
      project.setSpriteAnimationDefaults({...project.settings.spriteAnimationDefaults, [request.phase]:request.config});
      if (replaceExisting) {
        const result = useGlobalSpriteAnimation(request.nodes, request.phase);
        if (result.nodes.some((item, index) => item !== request.nodes[index])) useEditorStore.getState().setNodes(result.nodes);
      }
      await persistEditorProject();
      if (mountedRef.current && ownsEditorProject(request.owner)) setSaveStatus(`全局${request.phase === "enter" ? "入场" : "退场"}已保存${replaceExisting ? `，已应用到 ${request.count} 个事件` : ""}。`);
    } catch (error) {
      if (mountedRef.current && ownsEditorProject(request.owner)) setSaveStatus(`保存失败，设置仍保留，可重试：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  function saveGlobal() {
    if (!defaultPhase || savingRef.current) return;
    try {
      const config = spriteDefaultFromPreset(draft, defaultPhase, blocking);
      if (!CSS.supports("animation-timing-function", config.easing || "ease-out")) throw new Error("缓动函数无效，请检查后保存。");
      const nodes = useEditorStore.getState().nodes;
      const request = {owner:editorProjectOwner(), nodes, settings:useProjectStore.getState().settings,
        phase:defaultPhase, config, count:useGlobalSpriteAnimation(nodes, defaultPhase).count};
      if (applyExisting && request.count) setPendingSave(request);
      else void commitGlobal(request, false);
    } catch (error) { setSaveStatus(error instanceof Error ? error.message : String(error)); }
  }

  useEffect(() => {
    setPreviewAssetOverrides({});
  }, [selectedNodeId]);

  useEffect(() => {
    if (!targetNodes) return;
    return scheduleIdleTask(() => {
      const ids = collectCharacterIdsFromNodes(targetNodes, { includeAnimationTargets: false });
      setRoster({ nodes: targetNodes, ids });
    });
  }, [targetNodes]);

  function updateTweak<K extends keyof AnimationPresetTweakValues>(key: K, value: AnimationPresetTweakValues[K]) {
    const nextValues = { ...tweaks, [key]: value };
    setTweaks(nextValues);
    const next = createDraft(currentTemplate.template_id, nextValues);
    if (key === "duration_ms") setDraft(current => ({ ...current, duration_ms: next.duration_ms }));
    else if (key === "loop") setDraft(current => ({ ...current, loop: next.loop, direction: next.direction }));
    else {
      // Change only the generated properties affected by this template control.
      // Keep custom metadata, frame offsets, extra frames and unrelated fields.
      const previous = createDraft(currentTemplate.template_id, tweaks);
      const fields = ["opacity", "x", "y", "scale", "rotate", "blur", "brightness"] as const;
      setDraft(current => ({ ...current, keyframes: current.keyframes.map((frame, index) => {
        const before = previous.keyframes[index];
        const after = next.keyframes[index];
        if (!before || !after || frame.offset !== before.offset) return frame;
        const updated = { ...frame };
        for (const field of fields) {
          if (before[field] !== after[field]) updated[field] = after[field];
        }
        return updated;
      }) }));
    }
  }

  function selectPreviewAsset(targetType: PreviewAssetTarget, assetId: string) {
    stopPreview();
    setPreviewAssetOverrides((current) => ({ ...current, [targetType]: assetId }));
  }

  const emphasis = categoryId === "sprite_emphasis";
  const insertMode = once || (!defaultPhase && !emphasis);
  const canInsert = Boolean(node?.data.scene || node?.data.nodeKind === "animation");
  const changeScope = (single: boolean) => {
    if (savingRef.current || single === once) return;
    setSaveStatus("");
    setOnce(single);
  };
  const speakerLabel = !speaker.enabled ? "已关闭" : speaker.animation?.name ?? `默认放大 ${speaker.scale.toFixed(2)}×`;

  const companionSrc = assetSource(assetManifest.find(asset => asset.asset_id !== previewAssetId && assetTypeMatchesExpected(asset.asset_type, "sprite")));

  async function saveSpeaker(mode: "apply" | "default" | "off") {
    if (savingRef.current) return;
    const owner = editorProjectOwner();
    const project = useProjectStore.getState();
    const previous = project.settings.speakerFocus;
    const next: SpeakerFocusConfig = { ...previous, enabled: mode !== "off" };
    if (mode === "apply") {
      const { keyframes, duration_ms, loop, direction, easing, name, preset_id } = draft;
      next.animation = readSpeakerAnimation({ template: templateId, intensity: tweaks.intensity,
        keyframes, duration_ms, loop, direction, easing, name: name.trim(), preset_id: preset_id.trim() });
      if (!next.animation || !CSS.supports("animation-timing-function", easing)) {
        setSaveStatus("请检查名称、时长、缓动与关键帧。全局发言只使用结构化参数。"); return;
      }
    } else if (mode === "default") delete next.animation;
    const revision = draftRevision.current;
    savingRef.current = true; setSaving(true); setSaveStatus("正在保存…");
    project.setSpeakerFocus(next);
    const applied = useProjectStore.getState().settings.speakerFocus;
    try {
      const { state } = await persistEditorProject();
      if (stableSerialize(state.project_metadata.settings?.speakerFocus) !== stableSerialize(applied)) throw new Error("工程未返回匹配的发言动效。");
      if (mountedRef.current && ownsEditorProject(owner)) setSaveStatus(mode === "off" ? "已关闭全局发言动效" : mode === "default" ? "已恢复默认放大" :
        `全局发言已应用「${next.animation?.name}」${revision !== draftRevision.current ? "，后续修改未应用" : ""}`);
    } catch (error) {
      if (!ownsEditorProject(owner)) return;
      const current = useProjectStore.getState();
      if (current.settings.speakerFocus === applied) current.setSpeakerFocus(previous);
      if (mountedRef.current) setSaveStatus(`保存失败，草稿已保留：${error instanceof Error ? error.message : String(error)}`);
    } finally { savingRef.current = false; if (mountedRef.current) setSaving(false); }
  }

  function applyToNode() {
    const editor = useEditorStore.getState();
    if (needsActor || (explicitActor && targetNodes !== editor.nodes)) return;
    if (!selectedNodeId || !node || !canInsert || editor.selectedNodeId !== selectedNodeId
      || editor.projectLoadGeneration !== loadGeneration || editor.nodes.find(n => n.id === selectedNodeId) !== node
      || useSceneAnchor.getState().current !== anchor) {
      setSaveStatus("场景已变化，请重新选择插入位置。"); return;
    }
    const result = projectAnimationSchema.safeParse({ templateId, preset: draft, target, blocking, tweaks });
    if (!result.success || !target.trim() || !CSS.supports("animation-timing-function", draft.easing)) {
      setSaveStatus(!result.success ? result.error.issues[0].message : "请检查演出目标和缓动函数。"); return;
    }
    // A single scene event has a finite lifetime. Do not export a blocking infinite loop.
    const command = exportAnimationCommand({ preset: { ...draft, loop: false }, target, blocking });
    if (node.data.scene) {
      const commands = [...node.data.scene.commands];
      const last = commands[commands.length - 1];
      const end = commands.length - Number(last?.type === "choice" || last?.type === "jump");
      const position = atEnd || line === undefined ? end : line;
      commands.splice(position, 0, command);
      updateNodeData(selectedNodeId, { scene: { ...node.data.scene, commands } });
      setSaveStatus(`已插入「${draft.name}」 · ${node.data.scene.title} 第 ${position + 1} 条`);
    } else {
      updateNodeData(selectedNodeId, { animation: command });
      setSaveStatus(`已更新动画节点「${draft.name}」`);
    }
  }

  const previewTiming = useMemo(() => ({
    duration_ms: draft.duration_ms,
    easing: draft.easing,
    loop: draft.loop && !insertMode,
    direction: draft.direction,
    keyframes: draft.keyframes,
  }), [insertMode, draft.duration_ms, draft.easing, draft.loop, draft.direction, draft.keyframes]);

  useLayoutEffect(() => {
    const animations = playbackRef.current;
    if (!animations.length) return;
    if (!CSS.supports("animation-timing-function", previewTiming.easing)) {
      setPreviewError("缓动函数无效，请在高级定制中修改后播放。");
      return;
    }
    const compiled = compileAnimationPreset(previewTiming);
    // Keep the current cycle and phase if the duration changes during playback.
    const lead = animations[0];
    const oldDuration = Number(lead.effect?.getTiming().duration) || 1;
    const progress = Number(lead.currentTime ?? 0) / oldDuration;
    try {
      for (const animation of animations) {
        const effect = animation.effect as KeyframeEffect;
        if (effect.target === previewTargetRef.current) effect.setKeyframes(compiled.keyframes);
        effect.updateTiming({ ...compiled.options, duration: previewTiming.duration_ms });
        if (oldDuration !== previewTiming.duration_ms) animation.currentTime = progress * previewTiming.duration_ms;
      }
      setPreviewError("");
    } catch {
      setPreviewError("无法更新预览，请检查关键帧的进度顺序。");
    }
  }, [previewTiming]);

  function previewCurrentPreset() {
    const element = previewTargetRef.current;
    if (!element) return;
    if (!CSS.supports("animation-timing-function", draft.easing)) {
      setPreviewError("缓动函数无效，请在高级定制中修改后播放。");
      return;
    }
    stopPreview();
    setPreviewError("");
    const { keyframes, options } = compileAnimationPreset(previewTiming);
    const animations = playbackRef.current;
    try {
      const focusPreset = draft.preset_id === SPRITE_FOCUS_PRESET_ID;
      if (!(focusPreset && prefersReducedMotion())) animations.push(element.animate(keyframes, options));
      const backdrop = previewFocusBackdropRef.current;
      const companion = previewFocusCompanionRef.current;
      if (focusPreset && backdrop && companion) {
        animations.push(backdrop.animate(SPRITE_FOCUS_KEYFRAME_OFFSETS.map((offset, index) => ({
          offset, opacity: index === 1 || index === 2 ? SPRITE_FOCUS_BACKDROP_OPACITY : 0,
        })), options));
        animations.push(companion.animate(SPRITE_FOCUS_KEYFRAME_OFFSETS.map((offset, index) => ({
          offset, filter: `brightness(${index === 1 || index === 2 ? SPRITE_FOCUS_COMPANION_BRIGHTNESS : 1})`,
        })), options));
      }
      if (!animations.length) return;
      setPlaying(true);
      void Promise.all(animations.map(animation => animation.finished)).then(() => {
        if (playbackRef.current === animations) stopPreview();
      }, () => { /* A replay, stop or workspace change cancelled this run. */ });
    } catch {
      stopPreview();
      setPreviewError("无法播放，请检查关键帧参数。");
    }
  }

  // Explicit choices audition once, after React replaces the preview target.
  // Restoring a draft or entering from settings must remain silent.
  function auditionTemplate(item: AnimationPresetTemplate) {
    if (item.template_id === templateId) {
      previewCurrentPreset();
      return;
    }
    audition.current = item.template_id;
    applyTemplate(item);
  }

  useLayoutEffect(() => {
    const requested = audition.current;
    audition.current = null;
    if (active && requested === templateId) previewCurrentPreset();
  }, [active, templateId]);

  function seek(percent: number) {
    if (!playing) previewCurrentPreset();
    for (const animation of playbackRef.current) {
      animation.pause(); animation.currentTime = Math.min(.99999, percent / 100) * draft.duration_ms;
    }
    if (playbackRef.current.length) { setPaused(true); setProgress(percent); }
  }
  function togglePause() {
    if (!playing) { previewCurrentPreset(); return; }
    for (const animation of playbackRef.current) paused ? animation.play() : animation.pause();
    setPaused(!paused);
  }

  useEffect(() => {
    if (!playing || paused) return;
    let frame = 0;
    const tick = () => {
      const lead = playbackRef.current[0];
      if (!lead || !scrub.current) return;
      scrub.current.value = String(100 * (Number(lead.currentTime) % draft.duration_ms) / draft.duration_ms);
      frame = requestAnimationFrame(tick);
    };
    tick(); return () => cancelAnimationFrame(frame);
  }, [draft.duration_ms, playing, paused]);

  function renderControl(control: AnimationPresetControlDefinition) {
    if (control.type === "toggle") {
      return (
        <label className="check-row animation-control-card" key={control.key}>
          <input
            type="checkbox"
            checked={control.key === "loop" ? draft.loop : Boolean(tweaks[control.key])}
            data-help-key={control.key === "loop" ? "animation.loop" : undefined}
            onChange={(event) => updateTweak(control.key, event.target.checked)}
          />
          <span>{control.label}</span>
        </label>
      );
    }

    if (control.type === "select") {
      return (
        <label className="animation-control-card" key={control.key}>
          <span>{control.label}</span>
          <RichSelect
            value={tweaks[control.key] as AnimationPresetDirection}
            options={control.options ?? []}
            helpKey="animation.direction"
            onChange={(nextDirection) => updateTweak(control.key, nextDirection as AnimationPresetDirection)}
          />
        </label>
      );
    }

    const value = tweaks[control.key] as number;
    return (
      <label className="animation-control-card" key={control.key}>
        <span>
          {control.label}
          <strong>{control.key === "duration_ms" ? `${Math.round(value)} ms` : value.toFixed(2)}</strong>
        </span>
        <RangeControl
          min={control.min ?? 0}
          max={control.max ?? 1}
          step={control.step ?? 1}
          value={value}
          helpKey={control.key === "duration_ms" ? "animation.duration" : undefined}
          ariaLabel={`动画参数 ${control.key}`}
          onChange={(nextValue) => updateTweak(control.key, nextValue)}
        />
      </label>
    );
  }



  return (
    <section className="advanced-card animation-editor-shell">
      <header className="animation-editor-header">
        <h3>动效工作台</h3>
        <div className="animation-project-actions">
          <RichSelect value="" options={savedOptions} ariaLabel="打开已存动画"
            disabled={saving || !savedOptions.length} placeholder={`已存动画 (${savedOptions.length})`}
            searchLabel={savedOptions.length > 8 ? "搜索动画" : undefined}
            menuMinWidth={280} onChange={openAnimation} />
          <input aria-label="动画名称" placeholder="动画名称" value={draft.name} data-help-key="animation.name"
            onChange={event => setDraft({ ...draft, name: event.target.value })} />
          <button type="button" className="motion-save" data-help-key="animation.saveProject"
            disabled={saving} onClick={saveAnimation}>
            <Save size={16} />保存为预设
          </button>
        </div>

      </header>

      <OperationResultDialog open={Boolean(overwrite)} tone="warning" label="已存动画"
        title={`覆盖「${overwrite?.entry.preset.name ?? ""}」？`}
        message="已插入剧情的动画不会改变。要保留两个版本，请取消并修改动画名称。"
        icon={<Save size={20} />} testId="project-animation-overwrite" confirmLabel="取消" inertBackground suppressHoverHelp
        contextAction={{ label: "确认覆盖", dismissOnClick: true, onClick: () => {
          if (overwrite && ownsEditorProject(overwrite.owner)) void commitAnimation(overwrite.entry, overwrite.previous);
        } }} onDismiss={() => setOverwrite(undefined)} />

      <OperationResultDialog open={Boolean(pendingSave)} tone="warning" label="全局立绘动画"
        title={`统一应用${pendingSave?.phase === "exit" ? "退场" : "入场"}动画？`}
        message={`将 ${pendingSave?.count ?? 0} 个现有事件改为继承全局设置；另一阶段与强调动画保持原样。`}
        icon={<Save size={20} />} testId="sprite-animation-default-confirmation" confirmLabel="取消" inertBackground suppressHoverHelp
        contextAction={{label:"确认应用", dismissOnClick:true, onClick:() => {
          if (pendingSave) void commitGlobal(pendingSave, true);
        }}} onDismiss={() => setPendingSave(undefined)} />

      <div className="animation-editor-grid">
        <aside className="motion-library">
          <div role="group" aria-label="演出类别" className="motion-categories">
            {animationPresetCategories.map(({id, icon: Icon, title}) =>
              <button key={id} type="button" aria-pressed={id === categoryId} onClick={() => selectCategory(id)}>
                <Icon size={16}/>{id === "sprite_emphasis" ? "角色发言" : title}
              </button>)}
          </div>
          <section aria-label="效果模板" key={categoryId} className="motion-presets">
            <h4>效果</h4>
            {categoryTemplates.map(item => <button key={item.template_id} type="button" data-template-id={item.template_id}
              aria-pressed={item.template_id === templateId} onClick={() => auditionTemplate(item)}>
              {item.title}</button>)}
          </section>
        </aside>
        <section className="animation-preview-panel" data-duet={emphasis} data-reversed={swapSides}>
          <header className="animation-section-header">
            <h4>{currentTemplate.title}</h4>
            {emphasis && <button type="button" onClick={() => { setSwapSides(!swapSides); previewCurrentPreset(); }}>切换发言人</button>}
          </header>
          <div className="animation-preview-fit">
            <div className={`animation-preview-stage is-${draft.target_type}`} ref={previewStageRef}>
              <div className="animation-preview-scene" ref={previewSceneRef}>
                  {draft.preset_id === SPRITE_FOCUS_PRESET_ID && <div className="animation-preview-focus-backdrop" ref={previewFocusBackdropRef} aria-hidden="true" />}
                  {emphasis && <div className="animation-preview-focus-companion" ref={previewFocusCompanionRef} aria-hidden="true">
                    {(swapSides ? previewAssetSource : companionSrc) ? <img src={swapSides ? previewAssetSource : companionSrc} alt=""/> : <SampleFigure secondary={!swapSides}/>}
                  </div>}
                  <div className={`animation-preview-target is-${draft.target_type}`} ref={previewTargetRef}>
                    {draft.target_type === "sprite" ? (
                      (emphasis && swapSides ? companionSrc : previewAssetSource)
                        ? <img src={emphasis && swapSides ? companionSrc : previewAssetSource} alt="发言人立绘"/>
                        : <SampleFigure secondary={emphasis && swapSides}/>
                    ) : draft.target_type === "background" && previewAssetSource ? (
                      <img src={previewAssetSource} alt={previewAsset?.metadata.filename ?? "背景图预览"} />
                    ) : draft.target_type === "background" ? (
                      <span>背景图</span>
                    ) : draft.target_type === "camera" ? (
                      "镜头"
                    ) : (
                      "场景"
                    )}
                  </div>
              </div>
            </div>
          </div>
          {emphasis && <div className="motion-speakers"><span data-speaking={!swapSides}>角色 A</span><span data-speaking={swapSides}>角色 B</span></div>}
          <div className="row-actions animation-preview-actions">
            <button type="button" data-help-key="animation.preview" onClick={togglePause}>
              <Play size={15}/>{!playing ? "播放" : paused ? "继续" : "暂停"}
            </button>
            <input ref={scrub} aria-label="预览进度" type="range" min={0} max={100} step={0.1} defaultValue={0}
              onChange={event => seek(Number(event.target.value))}/>
            <small>{paused ? `${Math.round(progress * draft.duration_ms / 100)} / ` : ""}{draft.duration_ms} ms</small>
            <button type="button" onClick={previewCurrentPreset}>重播</button>
            <button type="button" data-help-key="animation.stopPreview" onClick={stopPreview} disabled={!playing}><Square size={13}/>停止</button>
          </div>
          {previewError && <p role="alert" className="animation-panel-note">{previewError}</p>}
        </section>
        <div className="animation-property-panel">
          {(emphasis || defaultPhase) && <div className="motion-scope" data-single={once} role="group" aria-label="应用范围">
            <button ref={scopeButton} type="button" disabled={saving} aria-pressed={!once} onClick={() => changeScope(false)}>{emphasis ? "全局发言" : defaultPhase === "enter" ? "全局入场" : "全局退场"}</button>
            <button type="button" disabled={saving} aria-pressed={once} onClick={() => changeScope(true)}>单次演出</button>
          </div>}
          <div className="motion-scroll" key={`${templateId}:${insertMode}`}>
          {emphasis && !once && <section className="motion-applied">
            <span>当前：{speakerLabel}</span>
            <p>已有和新增对白生效，无需插入事件。</p>
            <div>{speaker.animation && <button type="button" disabled={saving} onClick={() => void saveSpeaker("default")}>恢复默认放大</button>}
            {speaker.enabled && <button type="button" disabled={saving} onClick={() => void saveSpeaker("off")}>关闭发言动效</button>}</div>
          </section>}
          {insertMode && <section className="motion-placement">
            {node?.data.scene && <strong className="motion-destination">仅此场景 · {node.data.scene.title}</strong>}
            {node?.data.scene && <label>插入位置<RichSelect ariaLabel="插入位置" value={atEnd || line === undefined ? "end" : "before"}
              options={[...(line !== undefined ? [{value:"before",label:`第 ${line + 1} 条事件前`}] : []), {value:"end",label:"场景末尾"}]}
              onChange={next => setAtEnd(next === "end")} /></label>}
            {draft.target_type === "sprite" && <label>演出对象<RichSelect ariaLabel="演出对象" value={spriteTargetId || "selected"}
              options={spriteTargetOptions.map(id => ({ value:id, label:id === "selected" ? "当前立绘" : id === "all" ? "场上全部立绘" : names[id] || id }))}
              onChange={id => setTarget(spriteTargetForCharacter(id))} /></label>}
            {missingActor && <small role="alert">未找到该角色，请重新选择演出对象。</small>}
            <label className="check-row"><input type="checkbox" checked={blocking} data-help-key="animation.blocking" onChange={e => setBlocking(e.target.checked)}/>播放完再继续剧情</label>
            {draft.loop && <small>单次演出只播放一轮。</small>}
          </section>}
          {defaultPhase && !once && <section className="motion-applied">
            <span>当前：{spriteDefaults?.[defaultPhase]?.display_name || "默认"}</span>
            <label className="check-row"><input data-help-key="animation.syncEvents" type="checkbox" checked={applyExisting} disabled={saving}
              onChange={event => setApplyExisting(event.target.checked)} />同步已有{defaultPhase === "enter" ? "入场" : "退场"}事件</label>
          </section>}
          <div className="animation-inspector-modes" role="group" aria-label="动画参数面板">
            <button type="button" aria-pressed={!isAdvancedOpen} onClick={() => setAdvancedOpen(false)}>微调</button>
            <button type="button" aria-pressed={isAdvancedOpen} onClick={() => setAdvancedOpen(true)}>关键帧</button>
          </div>
          {isAdvancedOpen ? (
          <section className="animation-advanced-panel">
            {insertMode && <label>自定义目标<input value={target} data-help-key="animation.target" aria-label="动画目标" onChange={event => setTarget(event.target.value)} /></label>}
            <div className="advanced-grid-2 animation-advanced-fields">
              <label>
                动画编号
                <input value={draft.preset_id} data-help-key="animation.id" onChange={(event) => setDraft({ ...draft, preset_id: event.target.value })} />
              </label>
              <label>
                缓动函数
                <input
                  value={draft.easing}
                  data-help-key="animation.easing"
                  onChange={(event) => setDraft({ ...draft, easing: event.target.value })}
                />
              </label>
              {emphasis && !once && <label className="check-row">
                <input
                  type="checkbox"
                  checked={draft.loop}
                  data-help-key="animation.loop"
                  onChange={(event) => setDraft({ ...draft, loop: event.target.checked })}
                />
                本句内循环
              </label>}
            </div>
            <AnimationTimeline
              key={templateId}
              keyframes={draft.keyframes}
              showExpertCss={isExpertOpen}
              onToggleExpertCss={() => setExpertOpen(current => !current)}
              onChange={keyframes => setDraft(current => ({ ...current, keyframes }))}
            />
          </section>
          ) : (
          <section className="animation-quick-controls">
            <div className="animation-control-grid">{currentTemplate.controls.filter(control => control.key !== "loop" || !insertMode).map(renderControl)}</div>
            <button type="button" className="motion-reset" onClick={() => {
              stopPreview(); setTweaks(createDefaultTweakValues(currentTemplate));
              setDraft({ ...createDraft(templateId, currentTemplate.defaults), name: draft.name });
            }}>重置参数</button>
          </section>
          )}
            {previewAssetType && <details className="motion-preview-assets"><summary>预览素材</summary>
            {draft.target_type === "sprite" && (
              <AssetPicker
                label="预览立绘素材"
                field="animation_preview_sprite_id"
                value={previewAssetId}
                allowedTypes={["sprite"]}
                helpKey="animation.previewSpriteAsset"
                emptyLabel="暂无可用角色图像素材"
                placeholder="选择要用于动效预览的角色图像"
                onChange={(assetId) => selectPreviewAsset("sprite", assetId)}
              />
            )}
            {draft.target_type === "background" && (
              <AssetPicker
                label="预览背景素材"
                field="animation_preview_background_id"
                value={previewAssetId}
                allowedTypes={["background"]}
                helpKey="animation.previewBackgroundAsset"
                emptyLabel="暂无可用背景素材"
                placeholder="选择要用于切换动效预览的背景图"
                onChange={(assetId) => selectPreviewAsset("background", assetId)}
              />
            )}
            </details>}
          </div>
          <footer className="motion-apply">
            {saveStatus && <p role="status" className="animation-global-status">{saveStatus}</p>}
            {insertMode ? <button className="primary-action" type="button" onClick={applyToNode} disabled={!canInsert || needsActor || saving}>
              <Wand2 size={16}/>{!canInsert ? "先选择场景" : missingActor ? "请重新选择角色" : node?.data.nodeKind === "animation" ? "替换节点动画" : "插入一次演出"}
            </button> : <button className="primary-action" type="button" disabled={saving} onClick={() => emphasis ? void saveSpeaker("apply") : saveGlobal()}>
              <Wand2 size={16}/>{emphasis ? "设为全局发言动效" : defaultPhase === "enter" ? "保存全局入场" : "保存全局退场"}
            </button>}
          </footer>
        </div>
      </div>
    </section>
  );
}
