import { NumberInput } from "../common/NumberInput";
import { tgContentFrames } from "../../animation/tgSurfaceMotion";
import { createEditorContainerMorph } from "../../utils/editorContainerMorph";
import {
  ArrowUpRight,
  BookOpenText,
  Clapperboard,
  EyeOff,
  GitBranch,
  Hourglass,
  Image,
  Maximize2,
  MessageSquareText,
  Minus,
  Repeat2,
  RotateCcw,
  MonitorPlay,
  Move3d,
  Music2,
  ScanSearch,
  Sparkles,
  Volume2,
  WandSparkles,
  Images,
  ListPlus,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { BgmAction, GameCommand, GameCommandType } from "../../types/commands";
import type { CharacterSpriteAnimationConfig } from "../../../../shared/animation/characterAnimation";
import { compileCharacterAnimation, defaultCharacterAnimationConfig } from "../../../../shared/animation/characterAnimation";
import { DEFAULT_BGM_FADE_MS } from "../../../../shared/cartridge/bgmTransition";
import { storyControlCommandError, type StoryControlCommand } from "../../../../shared/cartridge/storyControls";
import { sanitizeSpriteOffsetX, sanitizeSpriteOffsetY } from "../../../../shared/cartridge/spritePlacement";
import { DEFAULT_SPRITE_SCALE, sanitizeSpritePlacementScale, spritePlacementScalePercent } from "../../../../shared/cartridge/spriteScale";
import { commandLabels, defaultCommand } from "../../utils/commandTools";
import { CharacterPicker } from "./CharacterPicker";
import { playbackDefaults, type MediaPlayback, type VideoUse } from "../../../../shared/cartridge/mediaPlayback";
import { PlaybackFields } from "./PlaybackFields";
import { MediaAreaControl } from "./MediaAreaControl";
import type { MediaArea } from "../../../../shared/cartridge/mediaArea";
import { humanizeCharacterId } from "../../utils/exportScript";
import { characterIdFromSpriteTarget, collectCharacterIdsFromNodes, spriteTargetForCharacter } from "../../utils/characterReferences";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { applySpritePlacementToNodes, type SpritePlacementScope } from "../../utils/spritePlacementApply";
import { CharacterAnimationControls } from "./CharacterAnimationControls";
import { SpritePlacementStudioDialog } from "./SpritePlacementStudioDialog";
import { resolveCharacterSpriteLayout } from "../../utils/spritePlacementApply";
import { AssetPicker } from "../common/AssetPicker";
import { reportFrontendError } from "../../../../shared/logging/frontendErrorLogger";
import { RichSelect } from "../common/RichSelect";
import { StoryControlCommandEditor } from "./StoryControlCommandEditor";
import { inspectEditorAnimationAsset } from "../../animation/animationAsset";
import { ChoiceCommandEditor } from "./ChoiceCommandEditor";
import { ConditionalJumpCommandEditor } from "./ConditionalJumpCommandEditor";
import { StateUpdateCommandEditor } from "./StateUpdateCommandEditor";
import { WaitCommandEditor } from "./WaitCommandEditor";
import type { AssetRef } from "../../types/assets";
import "./command-workbench.css";

interface WorkbenchRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface WorkbenchGroup {
  id: string;
  title: string;
  types: GameCommandType[];
}

interface InsertPopoverPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  placement: "top" | "bottom";
}

const storageKey = "agentvn.commandWorkbenchRect.layoutV4";
const obsoleteStorageKeys = [
  "agentvn.commandWorkbenchRect",
  "agentvn.commandWorkbenchRect.layoutV2",
  "agentvn.commandWorkbenchRect.v2",
  "agentvn.commandWorkbenchRect.v3",
  "agentvn.commandWorkbenchRect.v4",
];
const workbenchTopOffset = 176;
const canvasInsetX = 16;
const canvasInsetY = 16;
const preferredWidth = 880;
const preferredHeight = 620;
const minWorkbenchWidth = 600;
const minWorkbenchHeight = 360;
const workbenchGroups: WorkbenchGroup[] = [
  {
    id: "narrative",
    title: "文本叙事",
    types: ["dialog", "narration", "hide_dialog"],
  },
  {
    id: "visuals",
    title: "画面角色",
    types: ["background", "show_image", "story_control", "video", "sprite"],
  },
  {
    id: "branching",
    title: "分支状态",
    types: ["choice", "state_update", "conditional_jump", "jump"],
  },
  {
    id: "audio",
    title: "音频节奏",
    types: ["bgm", "sfx", "wait"],
  },
  {
    id: "gallery",
    title: "画廊",
    types: ["gallery_anchor"],
  },
  {
    id: "performance",
    title: "演出镜头",
    types: ["animation", "camera"],
  },
];

function Segments({ label, choices, second, onChange }: {
  label: string;
  choices: [string, string];
  second: boolean;
  onChange: (second: boolean) => void;
}) {
  return <div className="workbench-option">
    <span>{label}</span>
    <div role="group" className="workbench-segments" aria-label={label}>
      {choices.map((text, index) => <button key={text} type="button" aria-pressed={second === (index === 1)}
        onClick={() => onChange(index === 1)}>{text}</button>)}
    </div>
  </div>;
}

function commandIcon(type: GameCommandType) {
  switch (type) {
    case "dialog":
      return MessageSquareText;
    case "narration":
      return BookOpenText;
    case "hide_dialog":
      return EyeOff;
    case "background":
      return Image;
    case "show_image":
    case "story_control":
      return ScanSearch;
    case "video":
      return Clapperboard;
    case "sprite":
      return MonitorPlay;
    case "choice":
      return GitBranch;
    case "state_update":
      return WandSparkles;
    case "conditional_jump":
      return GitBranch;
    case "jump":
      return Repeat2;
    case "animation":
      return Maximize2;
    case "bgm":
      return Music2;
    case "sfx":
      return Volume2;
    case "camera":
      return Clapperboard;
    case "wait":
      return Hourglass;
    case "gallery_anchor":
      return Images;
    case "rollback":
      return RotateCcw;
  }
}

function loadRect(): WorkbenchRect {
  const defaultRect = defaultWorkbenchRect();
  try {
    obsoleteStorageKeys.forEach((key) => window.localStorage.removeItem(key));
    const saved = window.localStorage.getItem(storageKey);
    if (!saved) return defaultRect;
    const parsed = { ...defaultRect, ...JSON.parse(saved) } as WorkbenchRect;
    return clampRect(parsed);
  } catch (error) {
    reportFrontendError("editor.command-workbench", error, {
      operation: "restore-layout",
      key: storageKey,
    });
    return defaultRect;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function getCanvasBounds(): DOMRect {
  const workspace = document.querySelector<HTMLElement>(".editor-workspace");
  const flowSurface = document.querySelector<HTMLElement>(".flow-surface");
  const rect = (workspace?.classList.contains("is-scene-desk") ? workspace : flowSurface ?? workspace)?.getBoundingClientRect();
  if (rect && rect.width > 0 && rect.height > 0) {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    if (right > left && bottom > top) return new DOMRect(left, top, right - left, bottom - top);
  }
  return new DOMRect(12, workbenchTopOffset, Math.max(460, window.innerWidth - 24), Math.max(420, window.innerHeight - workbenchTopOffset - 12));
}

function getWorkbenchBounds(): { left: number; top: number; width: number; height: number } {
  const canvas = getCanvasBounds();
  const width = Math.max(280, canvas.width - canvasInsetX * 2);
  const height = Math.max(260, canvas.height - canvasInsetY * 2);
  return {
    left: canvas.left + canvasInsetX,
    top: canvas.top + canvasInsetY,
    width,
    height,
  };
}

function defaultWorkbenchRect(): WorkbenchRect {
  const bounds = getWorkbenchBounds();
  const minWidth = Math.min(minWorkbenchWidth, bounds.width);
  const minHeight = Math.min(minWorkbenchHeight, bounds.height);
  const width = clamp(preferredWidth, minWidth, bounds.width);
  const height = clamp(preferredHeight, minHeight, bounds.height);
  const launcher = document.querySelector(".desk-script .command-workbench-launcher")?.getBoundingClientRect();
  const centered = bounds.left + (bounds.width - width) / 2;
  return clampRect({
    x: launcher ? Math.min(centered, launcher.left - width - 16) : centered,
    y: bounds.top + (bounds.height - height) / 2,
    width,
    height,
  });
}

function clampRect(rect: WorkbenchRect): WorkbenchRect {
  const bounds = getWorkbenchBounds();
  const minWidth = Math.min(minWorkbenchWidth, bounds.width);
  const minHeight = Math.min(minWorkbenchHeight, bounds.height);
  const width = clamp(rect.width, minWidth, bounds.width);
  const height = clamp(rect.height, minHeight, bounds.height);
  const maxX = bounds.left + bounds.width - width;
  const maxY = bounds.top + bounds.height - height;
  return {
    width,
    height,
    x: clamp(rect.x, bounds.left, maxX),
    y: clamp(rect.y, bounds.top, maxY),
  };
}

export function FloatingCommandWorkbench({
  onAdd,
  onInsert,
  sceneId = "",
  commands = [],
  onOpenCameraStudio,
  onClose,
  onMinimize,
  isClosing = false,
  suspended = false,
  variableKeys = [],
  sceneIds = [],
  getTrigger,
  onCloseMotionEnd,
  requestedCommand,
}: {
  onAdd: (command: GameCommand) => void;
  onInsert?: (command: GameCommand, afterIndex: number) => void;
  sceneId?: string;
  commands?: GameCommand[];
  onOpenCameraStudio?: () => void;
  onClose?: () => void;
  onMinimize?: () => void;
  isClosing?: boolean;
  suspended?: boolean;
  variableKeys?: string[];
  sceneIds?: string[];
  getTrigger?: () => HTMLButtonElement | null;
  onCloseMotionEnd?: () => void;
  requestedCommand?: { sceneId: string; type: GameCommandType; characterId?: string; nonce: number };
}) {
  const nodes = useEditorStore((state) => state.nodes);
  const setNodes = useEditorStore((state) => state.setNodes);
  const setNotice = useEditorStore((state) => state.setNotice);
  const characterSpriteLayouts = useProjectStore((state) => state.settings.characterSpriteLayouts);
  const characterDisplayNames = useProjectStore((state) => state.settings.characterDisplayNames);
  const characterIds = useMemo(() => collectCharacterIdsFromNodes(nodes), [nodes]);
  const [rect, setRect] = useState(loadRect);
  const initialType = requestedCommand?.sceneId === sceneId ? requestedCommand.type : "bgm";
  const [commandType, setCommandType] = useState<GameCommandType>(initialType);
  const [drafts, setDrafts] = useState<Partial<Record<GameCommandType, GameCommand>>>({});
  const draft = useMemo(() => drafts[commandType] ?? defaultCommand(commandType), [commandType, drafts]);
  function editDraft(command: GameCommand) {
    setDrafts(previous => ({ ...previous, [command.type]: command }));
  }
  function resetSubmittedDraft() {
    // Branch handles and gallery anchors need fresh IDs for the next submission.
    if (commandType === "choice" || commandType === "gallery_anchor" || commandType === "narration" || commandType === "dialog") {
      setDrafts(previous => ({ ...previous, [commandType]: undefined }));
    }
  }
  const [storyControlDraft, setStoryControlDraft] = useState<StoryControlCommand>({
    type: "story_control", action: "show", controlId: "",
  });
  const storyControlCatalog = useProjectStore(state => state.settings.runtimeUILayout?.storyControls);
  const storyControlBlocked = commandType === "story_control"
    && Boolean(storyControlCommandError(storyControlDraft, storyControlCatalog, true));
  const [bgmId, setBgmId] = useState("");
  const [bgmAction, setBgmAction] = useState<BgmAction>("play");
  const [bgmFadeMs, setBgmFadeMs] = useState(DEFAULT_BGM_FADE_MS);
  const [showImageId, setShowImageId] = useState("");
  const [backgroundId, setBackgroundId] = useState("");
  const [videoId, setVideoId] = useState("");
  const [playbackByUse, setPlaybackByUse] = useState<Partial<Record<VideoUse, MediaPlayback>>>({});
  function updatePlayback(use: VideoUse, playback?: MediaPlayback) {
    setPlaybackByUse(prev => ({...prev, [use]: playback}));
  }
  function chooseMedia(use: VideoUse, id: string) {
    const isVideo = useProjectStore.getState().assetManifest.some(a => a.asset_id === id && a.asset_type === "video");
    updatePlayback(use, isVideo ? playbackDefaults(use) : undefined);
    if (use === "background") setBackgroundId(id);
    else if (use === "cutscene") setVideoId(id);
    else setShowImageId(id);
  }
  function playbackFields(use: VideoUse) {
    const value = playbackByUse[use];
    return value && <PlaybackFields use={use} value={value} onChange={next => updatePlayback(use,next)}/>;
  }
  const [showImageFit, setShowImageFit] = useState<"contain" | "cover" | "stretch">("cover");
  const [showImageArea, setShowImageArea] = useState<MediaArea>("fullscreen");
  const [spriteCharacterId, setSpriteCharacterId] = useState(
    () => (requestedCommand?.sceneId === sceneId && requestedCommand.characterId)
      || characterIds[0] || Object.keys(characterDisplayNames)[0] || "",
  );
  const characterMissing = (commandType === "dialog" || commandType === "sprite") && !spriteCharacterId.trim();
  const spriteCharacterName = characterDisplayNames[spriteCharacterId]?.trim() || humanizeCharacterId(spriteCharacterId);
  const [spriteAssetId, setSpriteAssetId] = useState("");
  const [spritePosition, setSpritePosition] = useState("center");
  const [spriteOffsetX, setSpriteOffsetX] = useState(0);
  const [spriteOffsetY, setSpriteOffsetY] = useState(0);
  const [spriteVisible, setSpriteVisible] = useState(true);
  const [alignVisibleHeight, setAlignVisibleHeight] = useState(false);
  const [spriteScale, setSpriteScale] = useState<number | null>(null);
  const [spritePlacementOpen, setSpritePlacementOpen] = useState(false);
  const [spriteAnimationConfig, setSpriteAnimationConfig] = useState<CharacterSpriteAnimationConfig>(() => defaultCharacterAnimationConfig(true));
  const [spriteInheritsAnimation, setSpriteInheritsAnimation] = useState(true);
  const spriteAnimationDefaults = useProjectStore(state => state.settings.spriteAnimationDefaults);
  const [animationId, setAnimationId] = useState("");
  const [animationAssetPending, setAnimationAssetPending] = useState(false);
  const [animationAssetError, setAnimationAssetError] = useState<string>();
  const animationSelectionGeneration = useRef(0);
  useEffect(() => () => { ++animationSelectionGeneration.current; }, []);
  async function selectAnimationAsset(id: string, asset?: AssetRef) {
    const owner = ++animationSelectionGeneration.current;
    setAnimationAssetError(undefined);
    setAnimationAssetPending(false);
    if (!id) { setAnimationId(""); return; }
    if (!asset) { setAnimationAssetError("找不到所选动画素材。"); return; }
    setAnimationAssetPending(true);
    try {
      await inspectEditorAnimationAsset(asset);
      if (owner === animationSelectionGeneration.current) setAnimationId(id);
    } catch (error) {
      if (owner === animationSelectionGeneration.current)
        setAnimationAssetError(error instanceof Error ? error.message : String(error));
    } finally {
      if (owner === animationSelectionGeneration.current) setAnimationAssetPending(false);
    }
  }
  const [animationTarget, setAnimationTarget] = useState("sprite:selected");
  const [animationConfig, setAnimationConfig] = useState<CharacterSpriteAnimationConfig>(() => ({ ...defaultCharacterAnimationConfig(true), kind: "tween" }));
  const [insertPopoverOpen, setInsertPopoverOpen] = useState(false);
  const [insertAfterInput, setInsertAfterInput] = useState("");
  const [insertError, setInsertError] = useState("");
  const [insertPopoverPosition, setInsertPopoverPosition] = useState<InsertPopoverPosition>({
    top: 0,
    left: 0,
    width: 280,
    placement: "bottom",
  });
  const windowRef = useRef<HTMLElement>(null);
  const windowMotionRef = useRef<ReturnType<typeof createEditorContainerMorph> | null>(null);
  const windowContentMotionRef = useRef<Animation | null>(null);
  const windowTitleMotionRef = useRef<Animation | null>(null);
  const closeMotionEndRef = useRef(onCloseMotionEnd);
  closeMotionEndRef.current = onCloseMotionEnd;
  const insertTriggerRef = useRef<HTMLButtonElement | null>(null);
  const insertPopoverRef = useRef<HTMLElement | null>(null);
  const insertInputRef = useRef<HTMLInputElement | null>(null);
  const prefersReducedMotion = useMemo(
    () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
    []
  );

  useLayoutEffect(() => {
    const panel = windowRef.current;
    const body = panel?.querySelector<HTMLElement>(".floating-command-workbench-body");
    const heading = panel?.querySelector<HTMLElement>(":scope > header");
    if (!panel || !body) return;
    const previous = windowMotionRef.current;
    const panelRect = panel.getBoundingClientRect();
    const from = previous?.shell.getBoundingClientRect();
    const previousStyle = previous ? getComputedStyle(previous.shell) : undefined;
    const fromRadius = previousStyle?.borderTopLeftRadius;
    const fromOpacity = previousStyle ? Number(previousStyle.opacity) : undefined;
    const opacity = previous ? Number(getComputedStyle(body).opacity) : isClosing ? 1 : 0;
    const labelOpacity = previous && heading ? Number(getComputedStyle(heading).opacity) : opacity;
    previous?.animation.cancel();
    previous?.cleanup();
    windowContentMotionRef.current?.cancel();
    windowTitleMotionRef.current?.cancel();
    if (prefersReducedMotion) {
      windowMotionRef.current = null;
      if (isClosing) closeMotionEndRef.current?.();
      return;
    }

    const trigger = getTrigger?.();
    const bounds = trigger?.getBoundingClientRect();
    const anchored = trigger && bounds && bounds.width > 0 && bounds.height > 0
      && Boolean(trigger.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)));
    const originX = anchored ? bounds.x + bounds.width / 2 : panelRect.right - 24;
    const originY = anchored ? bounds.y + bounds.height / 2 : panelRect.top + 18;
    // The launcher stays visible independently. Do not leave a second chip over it.
    const origin = new DOMRect(originX, originY, 0, 0);
    const start = anchored && !isClosing ? bounds : origin;
    const duration = isClosing ? 240 : 700;
    const motion = createEditorContainerMorph(panel, from ?? (isClosing ? panelRect : start),
      isClosing ? origin : panelRect, duration, {
        liveRect: panelRect,
        fromRadius,
        direction: isClosing ? "exit" : "enter",
        triggerRadius: anchored && trigger ? getComputedStyle(trigger).borderRadius : "10px",
        vanish: true,
        fromOpacity: fromOpacity ?? (isClosing || anchored ? 1 : 0),
      });
    const content = body.animate(tgContentFrames(isClosing, opacity, true), { duration, fill: "both" });
    const title = heading?.animate(tgContentFrames(isClosing, labelOpacity, true), { duration, fill: "both" });
    const startTime = motion.animation.startTime;
    if (startTime !== null) {
      content.startTime = startTime;
      if (title) title.startTime = startTime;
    }
    windowMotionRef.current = motion;
    windowContentMotionRef.current = content;
    windowTitleMotionRef.current = title ?? null;
    motion.animation.onfinish = () => {
      if (windowMotionRef.current !== motion) return;
      if (isClosing) {
        // Keep the final invisible pose through the React unmount. A reversal
        // can still sample this pose if the launcher is activated first.
        content.finish();
        title?.finish();
        closeMotionEndRef.current?.();
        return;
      }
      windowMotionRef.current = null;
      windowContentMotionRef.current = null;
      windowTitleMotionRef.current = null;
      motion.cleanup();
      motion.animation.cancel();
      content.cancel();
      title?.cancel();
    };
    // Retain the current presentation until the next layout effect samples it.
    return () => { motion.animation.onfinish = null; };
  }, [isClosing, suspended]);

  useLayoutEffect(() => () => {
    windowMotionRef.current?.animation.cancel();
    windowMotionRef.current?.cleanup();
    windowContentMotionRef.current?.cancel();
    windowTitleMotionRef.current?.cancel();
    windowMotionRef.current = null;
    windowContentMotionRef.current = null;
    windowTitleMotionRef.current = null;
  }, [suspended]);

  useEffect(() => {
    const save = window.setTimeout(() => {
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(rect));
      } catch (error) {
        reportFrontendError("editor.command-workbench", error, { operation: "save-layout", key: storageKey });
      }
    }, 100);
    return () => window.clearTimeout(save);
  }, [rect]);

  useEffect(() => {
    const layout = resolveCharacterSpriteLayout(spriteCharacterId, {
      characterDisplayNames,
      characterSpriteLayouts,
    });
    if (layout) {
      setSpritePosition(layout.position || "center");
      setSpriteOffsetX(layout.offset_x);
      setSpriteOffsetY(layout.offset_y);
      setAlignVisibleHeight(layout.align_visible_height === true);
      setSpriteScale(layout.scale);
      return;
    }
    setSpritePosition("center");
    setSpriteOffsetX(0);
    setSpriteOffsetY(0);
    setAlignVisibleHeight(false);
    setSpriteScale(null);
  }, [characterDisplayNames, characterSpriteLayouts, spriteCharacterId]);

  function updateInsertPopoverPosition() {
    const trigger = insertTriggerRef.current;
    if (!trigger) return;
    const triggerRect = trigger.getBoundingClientRect();
    const viewportGap = 12;
    const gap = 8;
    const width = Math.min(320, Math.max(260, window.innerWidth - viewportGap * 2));
    const belowSpace = window.innerHeight - triggerRect.bottom - viewportGap;
    const aboveSpace = triggerRect.top - viewportGap;
    const placement: InsertPopoverPosition["placement"] = belowSpace < 220 && aboveSpace > belowSpace ? "top" : "bottom";
    const top = placement === "bottom" ? Math.min(window.innerHeight - viewportGap - 1, triggerRect.bottom + gap) : undefined;
    const bottom = placement === "top" ? Math.max(viewportGap, window.innerHeight - triggerRect.top + gap) : undefined;
    const left = Math.min(
      Math.max(viewportGap, triggerRect.right - width),
      Math.max(viewportGap, window.innerWidth - width - viewportGap),
    );
    setInsertPopoverPosition({ top, bottom, left, width, placement });
  }

  function closeInsertPopover() {
    setInsertPopoverOpen(false);
    setInsertAfterInput("");
    setInsertError("");
  }

  function dismissInsertPopover() {
    insertTriggerRef.current?.focus({ preventScroll: true });
    closeInsertPopover();
  }

  useEffect(() => {
    const handleResize = () => setRect((current) => clampRect(current));
    handleResize();
    window.addEventListener("resize", handleResize);
    const workspace = document.querySelector<HTMLElement>(".editor-workspace");
    const flowSurface = document.querySelector<HTMLElement>(".flow-surface");
    const boundsTarget = workspace?.classList.contains("is-scene-desk") ? workspace : flowSurface ?? workspace;
    const observer = boundsTarget ? new ResizeObserver(handleResize) : undefined;
    if (boundsTarget) observer?.observe(boundsTarget);
    return () => {
      window.removeEventListener("resize", handleResize);
      observer?.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    if (!insertPopoverOpen) return;
    updateInsertPopoverPosition();
  }, [insertPopoverOpen, commands.length]);

  useEffect(() => {
    if (!insertPopoverOpen) return;
    const focusTimer = window.requestAnimationFrame(() => insertInputRef.current?.focus());
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (insertTriggerRef.current?.contains(target) || insertPopoverRef.current?.contains(target)) return;
      closeInsertPopover();
    };
    const handleViewportChange = () => updateInsertPopoverPosition();
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [insertPopoverOpen]);

  useEffect(() => {
    if (commands.length === 0 || isClosing || suspended) closeInsertPopover();
  }, [commands.length, isClosing, suspended]);

  useLayoutEffect(() => {
    const list = windowRef.current?.querySelector<HTMLElement>(".workbench-category-grid");
    const selected = list?.querySelector<HTMLElement>(".workbench-type-button.is-active");
    if (!list || !selected) return;
    const viewport = list.getBoundingClientRect();
    const item = selected.getBoundingClientRect();
    if (item.top < viewport.top || item.bottom > viewport.bottom) {
      list.scrollTop += item.top - viewport.top - (viewport.height - item.height) / 2;
    }
  }, [commandType, suspended]);

  function startDrag(event: ReactPointerEvent<HTMLElement>, resize = false) {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== event.pointerId) return;
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      setRect(clampRect(resize
        ? { ...rect, width: rect.width + dx, height: rect.height + dy }
        : { ...rect, x: rect.x + dx, y: rect.y + dy }));
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("lostpointercapture", () => target.removeEventListener("pointermove", onMove), { once: true });
  }

  function buildCommand(): GameCommand {
    if (commandType === "background") return {
      type: "background", background_id: backgroundId, background_fit: "cover",
      transition: "fade", transition_display_name: "淡入过场", playback: playbackByUse.background,
    };
    if (commandType === "video") return {
      type: "video", video_id: videoId, video_fit: "contain", fade_in_ms: 500, fade_out_ms: 500,
      playback: playbackByUse.cutscene,
    };
    if (commandType === "story_control") return storyControlDraft;
    if (commandType === "bgm") {
      return { type: "bgm", bgm_id: bgmAction === "stop" ? null : bgmId || null, action: bgmAction, volume: 0.8, fade_ms: bgmFadeMs };
    }
    if (commandType === "show_image") {
      return {
        type: "show_image",
        image_id: showImageId.trim(),
        playback: playbackByUse.focus,
        image_fit: showImageFit,
        display_area: showImageArea,
        backdrop_opacity: 0.62,
        backdrop_blur_px: 12,
      };
    }
    if (commandType === "sprite") {
      return {
        type: "sprite",
        character_id: spriteCharacterId.trim(),
        sprite_id: spriteAssetId.trim(),
        position: spritePosition.trim() || "center",
        offset_x: spriteOffsetX,
        offset_y: spriteOffsetY,
        align_visible_height: alignVisibleHeight || undefined,
        animation: "",
        animation_display_name: spriteAnimationConfig.display_name ?? "",
        animation_config: { ...spriteAnimationConfig, phase: spriteVisible ? spriteAnimationConfig.phase : "exit" },
        animation_source: spriteInheritsAnimation ? "project" : "manual",
        scale: spriteScale,
        visible: spriteVisible,
      };
    }
    if (commandType === "animation") {
      const compiled = animationId ? null : compileCharacterAnimation(animationConfig, null, null, true);
      return {
        type: "animation",
        animation_id: animationId.trim() || "custom",
        ...(animationId ? { animation_asset_id: animationId } : {}),
        animation_display_name: animationConfig.display_name ?? "",
        target: animationTarget.trim() || spriteTargetForCharacter("selected"),
        params: animationId ? {} : compiled?.params ?? { duration: 500 },
        blocking: compiled?.blocking ?? true,
      };
    }
    if (draft.type === "dialog") return { ...draft, character_id: spriteCharacterId };
    return draft;
  }

  function handleTypeSelect(type: GameCommandType) {
    if (isClosing) return;
    closeInsertPopover();
    if (type === "camera" && onOpenCameraStudio) {
      onOpenCameraStudio();
      return;
    }
    setCommandType(type);
  }

  useEffect(() => {
    if (!requestedCommand || requestedCommand.sceneId !== sceneId) return;
    handleTypeSelect(requestedCommand.type);
    if (requestedCommand.characterId && requestedCommand.type === "sprite")
      setSpriteCharacterId(requestedCommand.characterId);
  }, [requestedCommand, sceneId]);

  function requestMinimize() {
    if (isClosing) return;
    (onMinimize ?? onClose)?.();
  }

  function requestClose() {
    if (!onClose || isClosing) return;
    onClose();
  }

  function submitCommand() {
    if (storyControlBlocked || characterMissing) return;
    if (commandType === "animation" && (animationAssetPending || animationAssetError)) return;
    if (commandType === "camera" && onOpenCameraStudio) {
      onOpenCameraStudio();
      return;
    }
    onAdd(buildCommand());
    resetSubmittedDraft();
  }

  function openInsertPopover() {
    if (!onInsert || commands.length === 0 || commandType === "camera" || storyControlBlocked || characterMissing) return;
    setInsertAfterInput("");
    setInsertError("");
    setInsertPopoverOpen(true);
  }

  function submitInsert(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!onInsert || storyControlBlocked || characterMissing) return;
    if (commandType === "animation" && (animationAssetPending || animationAssetError)) return;
    const afterIndex = Number(insertAfterInput);
    if (!Number.isInteger(afterIndex) || afterIndex < 1 || afterIndex > commands.length) {
      setInsertError(`请输入 1 到 ${commands.length} 之间的整数序号`);
      insertInputRef.current?.focus();
      return;
    }
    onInsert(buildCommand(), afterIndex);
    resetSubmittedDraft();
    dismissInsertPopover();
  }

  function renderQuickFields() {
    if (commandType === "story_control") {
      return <StoryControlCommandEditor command={storyControlDraft} onChange={setStoryControlDraft} />;
    }
    const characterOptions = Array.from(new Set([...characterIds, ...Object.keys(characterDisplayNames), spriteCharacterId].filter((id) => id && id !== "selected" && id !== "all")));
    if (draft.type === "dialog" || draft.type === "narration") {
      return <div className="workbench-quick-fields">
        {draft.type === "dialog" && <CharacterPicker value={spriteCharacterId} onChange={setSpriteCharacterId}/>}
        <textarea aria-label={draft.type === "dialog" ? "对白正文" : "旁白正文"} value={draft.text}
          onChange={event => editDraft({ ...draft, text: event.target.value })} />
      </div>;
    }
    if (draft.type === "hide_dialog") return <p className="workbench-note">下一段对白或旁白出现时恢复显示。</p>;
    if (draft.type === "wait") return <WaitCommandEditor command={draft} onChange={editDraft} />;
    if (draft.type === "state_update") return <StateUpdateCommandEditor command={draft} onChange={editDraft} />;
    if (draft.type === "conditional_jump") return <ConditionalJumpCommandEditor command={draft}
      variableKeys={variableKeys} sceneIds={sceneIds} onChange={editDraft} />;
    if (draft.type === "choice") return <ChoiceCommandEditor command={draft} variableKeys={variableKeys} onChange={editDraft} />;
    if (draft.type === "jump") {
      return <label>目标场景
        <RichSelect value={draft.target_scene_id} ariaLabel="目标场景" searchLabel="搜索场景"
          options={nodes.flatMap(node => node.data.scene ? [{ value: node.data.scene.scene_id,
            label: node.data.scene.title || node.data.label || "未命名场景" }] : [])}
          onChange={target_scene_id => editDraft({ ...draft, target_scene_id })} />
      </label>;
    }
    if (draft.type === "gallery_anchor") {
      return <div className="workbench-quick-fields">
        <label>锚点名称<input value={draft.title} onChange={e => editDraft({ ...draft, title: e.target.value })}/></label>
        <AssetPicker label="画廊展示素材" field="asset_id" value={draft.asset_id} variant="popover"
          allowedTypes={["background", "sprite", "portrait", "ui"]} helpKey="command.galleryAnchor.assetId"
          onChange={asset_id => editDraft({ ...draft, asset_id })}/>
        <label>画廊描述<textarea value={draft.description ?? ""}
          onChange={e => editDraft({ ...draft, description: e.target.value })}/></label>
      </div>;
    }
    if (draft.type === "sfx") {
      const stopping = draft.action === "stop";
      return <div className="workbench-quick-fields">
        <AssetPicker label={stopping ? "停止目标" : "音效素材"} field="sfx_id" value={draft.sfx_id} variant="popover"
          placeholder={stopping ? "全部音效" : undefined} allowedTypes={["sfx"]} helpKey="command.sfx.sfxId"
          onChange={sfx_id => editDraft({ ...draft, sfx_id })}/>
        <div className="workbench-pair">
          <Segments label="播放动作" choices={["播放", "停止"]} second={stopping}
            onChange={stop => editDraft({ ...draft, action: stop ? "stop" : "play" })}/>
          {stopping ? <label>淡出时长（毫秒）<NumberInput min={0} max={60000} type="number" step={100}
            value={draft.fade_ms ?? 0} onChange={e => editDraft({ ...draft, fade_ms: Math.max(0, Math.min(60000, Math.round(Number(e.target.value)))) })}/></label>
            : <label>音量<NumberInput type="number" min={0} max={1} step={0.1} value={draft.volume ?? 1}
              onChange={e => editDraft({ ...draft, volume: Math.max(0, Math.min(1, Number(e.target.value))) })}/></label>}
        </div>
      </div>;
    }
    if (commandType === "bgm") {
      return (
        <div className="workbench-quick-fields">
          {bgmAction === "play" && (
            <AssetPicker
              label="背景音乐素材"
              field="bgm_id"
              value={bgmId}
              allowedTypes={["bgm"]}
              helpKey="command.bgm.bgmId"
              emptyLabel="暂无可用背景音乐素材"
              variant="popover"
              onChange={setBgmId}
            />
          )}
          <div className="workbench-pair">
            <Segments label="播放动作" choices={["播放", "停止"]} second={bgmAction === "stop"}
              onChange={stop => setBgmAction(stop ? "stop" : "play")} />
            <Segments label={bgmAction === "play" ? "播放效果" : "停止效果"}
              choices={bgmAction === "play" ? ["淡入", "立即播放"] : ["淡出", "立即停止"]}
              second={bgmFadeMs === 0} onChange={instant => setBgmFadeMs(instant ? 0 : bgmFadeMs || DEFAULT_BGM_FADE_MS)} />
          </div>
          {bgmFadeMs > 0 && (
            <label>
              {bgmAction === "play" ? "淡入时长（毫秒）" : "淡出时长（毫秒）"}
              <NumberInput
                aria-label={bgmAction === "play" ? "淡入时长（毫秒）" : "淡出时长（毫秒）"}
                type="number"
                min="0"
                step="100"
                value={bgmFadeMs}
                data-help-key="command.bgm.fadeMs"
                onChange={(event) => setBgmFadeMs(Math.max(0, Number(event.target.value)))}
              />
            </label>
          )}
        </div>
      );
    }
    if (commandType === "background" || commandType === "video") {
      const bg = commandType === "background";
      const use = bg ? "background" : "cutscene";
      return <div className="workbench-quick-fields">
        <AssetPicker label={bg ? "背景素材" : "过场视频素材"} field={bg ? "background_id" : "video_id"}
          value={bg ? backgroundId : videoId} variant="popover" allowedTypes={bg ? ["background","video"] : ["video"]}
          helpKey={bg ? "command.background.backgroundId" : "command.video.videoId"}
          onChange={id => chooseMedia(use,id)}/>
        {playbackFields(use)}
      </div>;
    }
    if (commandType === "show_image") {
      return (
        <div className="workbench-quick-fields">
          <AssetPicker
            label="展示素材"
            field="image_id"
            value={showImageId}
            allowedTypes={["background", "sprite", "portrait", "ui", "video"]}
            helpKey="command.showImage.imageId"
            emptyLabel="此分类暂无素材"
            variant="popover"
            onChange={id => chooseMedia("focus",id)}
          />
          <MediaAreaControl assetId={showImageId} area={showImageArea} fit={showImageFit}
            onChange={(area,fit)=>{setShowImageArea(area);setShowImageFit(fit)}}/>
          {playbackFields("focus")}
          <label>
            画面适配
            <RichSelect
              value={showImageFit}
              options={[
                { value: "contain", label: "完整显示" },
                { value: "cover", label: "覆盖裁切" },
                { value: "stretch", label: "拉伸填满" },
              ]}
              helpKey="command.showImage.imageFit"
              onChange={(value) => setShowImageFit(value as typeof showImageFit)}
            />
          </label>
        </div>
      );
    }
    if (commandType === "sprite") {
      if (!spriteCharacterId) return <CharacterPicker label="立绘角色" value="" onChange={setSpriteCharacterId}/>;
      return (
        <div className="workbench-quick-fields character-workbench-fields">
          <CharacterPicker label="立绘角色" value={spriteCharacterId} onChange={setSpriteCharacterId}/>
          <AssetPicker
            label="立绘素材"
            field="sprite_id"
            value={spriteAssetId}
            allowedTypes={["sprite"]}
            helpKey="command.sprite.spriteId"
            emptyLabel="暂无可用立绘素材"
            variant="popover"
            onChange={setSpriteAssetId}
          />
          <div className="character-target-panel">
            <label>
              位置
              <RichSelect
                value={spritePosition}
                options={[
                  { value: "left", label: "左侧" },
                  { value: "center", label: "居中" },
                  { value: "right", label: "右侧" },
                  { value: "foreground", label: "前景" },
                  { value: "background", label: "后景" },
                ]}
                helpKey="command.sprite.position"
                onChange={setSpritePosition}
              />
            </label>
            <label className="check-row">
              <input type="checkbox" checked={spriteVisible} data-help-key="command.sprite.visible" onChange={(event) => setSpriteVisible(event.target.checked)} />
              显示立绘
            </label>
          </div>
          <section className="sprite-placement-summary" aria-label="立绘位置与缩放">
            <div>
              <strong>立绘位置与缩放</strong>
              <span>
                {alignVisibleHeight && "等高 · "}{spritePosition || "center"} · X {sanitizeSpriteOffsetX(spriteOffsetX).toFixed(1)}%
                {" · "}Y {sanitizeSpriteOffsetY(spriteOffsetY).toFixed(1)}%
                {" · "}{spritePlacementScalePercent(sanitizeSpritePlacementScale(spriteScale, DEFAULT_SPRITE_SCALE))}
              </span>
            </div>
            <button type="button" data-help-key="command.sprite.placementStudio" onClick={() => setSpritePlacementOpen(true)}>
              <Move3d size={16} />
              调整立绘
            </button>
          </section>
          <label className="check-row"><input data-help-key="command.sprite.inheritAnimation" type="checkbox" checked={spriteInheritsAnimation}
            aria-label="继承全局立绘动画" onChange={event => setSpriteInheritsAnimation(event.target.checked)} />
            继承全局{spriteVisible ? "入场" : "退场"}动画
          </label>
          <CharacterAnimationControls
            value={(spriteInheritsAnimation ? spriteAnimationDefaults?.[spriteVisible ? "enter" : "exit"] : undefined) ?? spriteAnimationConfig}
            visible={spriteVisible}
            compact
            studioTitle="立绘动效工作室"
            targetLabel={`${spriteCharacterName} 立绘`}
            onChange={(next) => { setSpriteInheritsAnimation(false); setSpriteAnimationConfig(next ?? { ...defaultCharacterAnimationConfig(spriteVisible), kind: "none" }); }}
          />
        </div>
      );
    }
    if (commandType === "animation") {
      const spriteTargetId = characterIdFromSpriteTarget(animationTarget) || "selected";
      const targetOptions = Array.from(new Set(["selected", "all", ...characterOptions, spriteTargetId].filter(Boolean)));
      return (
        <div className="workbench-quick-fields">
          <AssetPicker
            label="演出动画素材"
            field="animation_asset_id"
            value={animationId}
            allowedTypes={["animation"]}
            helpKey="command.animation.animationId"
            emptyLabel="暂无可用动画素材"
            variant="popover"
            onChange={(id, asset) => void selectAnimationAsset(id, asset)}
          />
          {animationAssetPending && <span role="status">正在检查动画素材…</span>}
          {animationAssetError && <span role="alert">{animationAssetError}</span>}
          <label>
            动画目标
            <input value={animationTarget} data-help-key="command.animation.target" onChange={(event) => setAnimationTarget(event.target.value)} />
          </label>
          <div className="character-target-panel">
            <label>
              角色目标
              <RichSelect
                value={spriteTargetId}
                options={targetOptions.map((id) => ({ value: id, label: id === "selected" ? "当前立绘" : id === "all" ? "全部立绘" : id }))}
                helpKey="command.animation.spriteTarget"
                onChange={(nextTargetId) => setAnimationTarget(spriteTargetForCharacter(nextTargetId))}
              />
            </label>
            <label>
              自定义角色 ID
              <input data-help-key="command.animation.spriteTargetCustom" value={spriteTargetId} onChange={(event) => setAnimationTarget(spriteTargetForCharacter(event.target.value))} />
            </label>
          </div>
          {!animationId && <CharacterAnimationControls
            value={animationConfig}
            compact
            studioTitle="演出动效工作室"
            targetLabel={animationTarget || "动画目标"}
            onChange={(next) => setAnimationConfig(next ?? { ...defaultCharacterAnimationConfig(true), kind: "none" })}
          />}
        </div>
      );
    }
    return null;
  }

  if (suspended) return null;
  const submitBlocked = isClosing || characterMissing || storyControlBlocked
    || (commandType === "animation" && (animationAssetPending || Boolean(animationAssetError)));
  const workbench = (
    <aside
      ref={windowRef}
      className={`floating-command-workbench${isClosing ? " is-closing" : ""}`}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
      aria-label="事件工作台"
      inert={isClosing}
    >
      <header onPointerDown={event => startDrag(event)}>
        <span className="floating-command-title">
          <Sparkles size={15} /> 事件工作台
        </span>
        {(onMinimize || onClose) && (
          <span className="floating-command-window-actions" role="group" aria-label="事件工作台窗口操作">
            {(onMinimize || onClose) && (
              <button
                type="button"
                className="floating-command-minimize"
                data-help-key="workbench.minimize"
                aria-label="最小化事件工作台"
                title="最小化事件工作台"
                data-tooltip="最小化事件工作台"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  requestMinimize();
                }}
              >
                <Minus size={15} aria-hidden="true" />
              </button>
            )}
            {onClose && (
              <button
                type="button"
                className="floating-command-close"
                data-help-key="workbench.close"
                aria-label="关闭事件工作台"
                title="关闭事件工作台"
                data-tooltip="关闭事件工作台"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  requestClose();
                }}
              >
                <X size={15} aria-hidden="true" />
              </button>
            )}
          </span>
        )}
      </header>
      <div className="floating-command-workbench-body workbench-split">
        <nav className="workbench-category-grid" aria-label="事件类型">
          {workbenchGroups.map((group) => {
            const active = group.types.includes(commandType);
            return (
              <section
                key={group.id}
                className={`workbench-category-card${active ? " is-active" : ""}`}
                data-group-id={group.id}
              >
                <div className="workbench-category-head">
                  <strong>{group.title}</strong>
                </div>
                <div className="workbench-type-grid">
                  {group.types.map((type) => {
                    const Icon = commandIcon(type);
                    return (
                      <button
                        key={type}
                        type="button"
                        className={`workbench-type-button${commandType === type ? " is-active" : ""}`}
                        aria-haspopup={type === "camera" ? "dialog" : undefined}
                        data-command-type={type}
                        aria-pressed={type === "camera" ? undefined : commandType === type}
                        onClick={() => handleTypeSelect(type)}
                      >
                        <Icon size={15} aria-hidden="true" />
                        <span>{commandLabels[type]}</span>
                        {type === "camera" && <ArrowUpRight size={14} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </nav>
        <section key={commandType} className="workbench-detail-card has-settings is-idle" data-detail-type={commandType}>
          <header>
            <strong>{commandLabels[commandType]}</strong>
          </header>
          <div className="workbench-detail-content">{renderQuickFields()}</div>
        </section>
        <div className="workbench-submit-actions">
          <button
            ref={insertTriggerRef}
            type="button"
            className="workbench-submit workbench-insert-trigger"
            data-testid="workbench-insert-command"
            data-help-key="workbench.insertCommand"
            aria-haspopup="dialog"
            aria-expanded={insertPopoverOpen}
            disabled={!onInsert || commands.length === 0 || commandType === "camera" || submitBlocked}
            onClick={insertPopoverOpen ? closeInsertPopover : openInsertPopover}
          >
            <ListPlus size={16} aria-hidden="true" />
            插入到…
          </button>
          <button type="button" className="workbench-submit workbench-append" data-testid="workbench-add-command"
            data-help-key="workbench.addCommand" disabled={submitBlocked} onClick={submitCommand}>
            添加到末尾
          </button>
        </div>
      </div>
      <span className="floating-command-resize" data-help-key="workbench.resize" onPointerDown={event => startDrag(event, true)} />
    </aside>
  );

  return createPortal(
    <>
      {workbench}
      {insertPopoverOpen && !isClosing && createPortal(
        <section
          ref={insertPopoverRef}
          className="workbench-insert-popover"
          role="dialog"
          aria-labelledby="workbench-insert-title"
          aria-describedby="workbench-insert-description"
          data-placement={insertPopoverPosition.placement}
          style={{
            top: insertPopoverPosition.top,
            bottom: insertPopoverPosition.bottom,
            left: insertPopoverPosition.left,
            width: insertPopoverPosition.width,
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDownCapture={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              dismissInsertPopover();
            }
          }}
        >
          <div className="workbench-insert-popover-copy">
            <strong id="workbench-insert-title">
              <ListPlus size={16} aria-hidden="true" /> 插入到指定事件之后
            </strong>
            <span id="workbench-insert-description">输入 1～{commands.length}，插入到对应事件后面。</span>
          </div>
          <form className="workbench-insert-form" noValidate onSubmit={submitInsert}>
            <label htmlFor="workbench-insert-index">事件序号</label>
            <NumberInput data-help-key="command.list.insertIndex"
              ref={insertInputRef}
              id="workbench-insert-index"
              type="number"
              inputMode="numeric"
              min={1}
              max={commands.length}
              step={1}
              value={insertAfterInput}
              aria-label="插入到第几个事件之后"
              aria-invalid={insertError ? "true" : "false"}
              aria-describedby={insertError ? "workbench-insert-error" : "workbench-insert-description"}
              onChange={(event) => {
                setInsertAfterInput(event.target.value);
                if (insertError) setInsertError("");
              }}
            />
            <div className="workbench-insert-actions">
              <button type="button" onClick={dismissInsertPopover}>取消</button>
              <button data-help-key="workbench.confirmInsert" type="submit" className="workbench-insert-confirm">确认插入</button>
            </div>
          </form>
          {insertError && <p id="workbench-insert-error" className="workbench-insert-error" role="alert">{insertError}</p>}
        </section>,
        document.body,
      )}
      {spritePlacementOpen && (
        <SpritePlacementStudioDialog
          command={{
            type: "sprite",
            character_id: spriteCharacterId.trim(),
            sprite_id: spriteAssetId.trim(),
            position: spritePosition.trim() || "center",
            offset_x: spriteOffsetX,
            offset_y: spriteOffsetY,
            scale: spriteScale,
            align_visible_height: alignVisibleHeight || undefined,
            visible: spriteVisible,
          }}
          commands={commands}
          commandIndex={commands.length}
          sceneId={sceneId}
          onClose={() => setSpritePlacementOpen(false)}
          onApply={(layout, scope: SpritePlacementScope) => {
            const result = sceneId
              ? applySpritePlacementToNodes(nodes, sceneId, spriteCharacterId, layout, scope, useProjectStore.getState().settings)
              : undefined;
            if (result && result.changedCommands > 0) {
              setNodes(result.nodes);
            }
            setSpritePosition(layout.position || "center");
            setSpriteOffsetX(layout.offset_x);
            setSpriteOffsetY(layout.offset_y);
            setAlignVisibleHeight(layout.align_visible_height === true);
            setSpriteScale(layout.scale);
            if (scope !== "scene") {
              const ids = result?.matchingCharacterIds.length ? result.matchingCharacterIds : [spriteCharacterId];
              ids.filter(Boolean).forEach((characterId) => useProjectStore.getState().setCharacterSpriteLayout(characterId, layout));
            }
            const targetLabel = result?.targetDisplayName || spriteCharacterName || "当前角色";
            setNotice({
              message: scope === "namesakes" ? `已同步「${targetLabel}」及同名角色。` : scope === "character"
                ? `已应用到全部「${targetLabel}」立绘。`
                : `已应用到当前场景的「${targetLabel}」立绘。`,
              tone: "success",
              source: "立绘位置与缩放",
              detail: scope !== "scene"
                ? `更新 ${Math.max(1, result?.changedCommands ?? 1)} 条命令，并保存为角色默认布局。`
                : `更新 ${Math.max(1, result?.changedCommands ?? 1)} 条命令。`,
            });
            setSpritePlacementOpen(false);
          }}
        />
      )}
    </>,
    document.body,
  );
}
