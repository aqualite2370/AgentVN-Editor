import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { reportFrontendError } from "../../../../shared/logging/frontendErrorLogger";
import {
  applyCharacterDialogStylesToScript,
  createEditorLivePreviewData,
} from "../../cartridge/exportCartridge";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import type { RuntimeScript, Scene } from "../../../../shared/cartridge/types";
import {
  LIVE_PREVIEW_PROTOCOL_VERSION,
  type LivePreviewEditorMessage,
  type LivePreviewStatusQuery,
  type LivePreviewRuntimeMessage,
  type PreviewStartSpec,
} from "../../../../shared/preview/livePreviewProtocol";
import { resolveLivePreviewPatchSceneId } from "../../../../shared/preview/livePreviewPatch";
import { applyProjectRuntimeSettingsToScript } from "../../utils/exportScript";
import { manifestAssetsFromProjectAssets } from "../../utils/projectAssets";
import {
  findPreviewEntryPaths,
  type PreviewEntryPathCandidate,
} from "../../utils/previewEntryPaths";
import type { AssetRef } from "../../types/assets";
import { RuntimePreviewMask } from "../common/RuntimePreviewMask";
import { GlassSelectionGroup } from "../common/GlassSelectionGroup";
import { useRuntimePreviewTransition } from "../../hooks/useRuntimePreviewTransition";

type RuntimePreviewScreen = "title_menu" | "playing" | "settings" | "save_load" | "history" | "gallery" | "about";
type PreviewStatus = "idle" | "exporting" | "replaying" | "ready" | "error";
type RoutePickerPosition = { top?: number; bottom?: number; left: number; width: number; maxHeight: number };

const runtimePreviewUrl = new URL("./gamecli-preview/?preview=1&embedded=1", window.location.href).toString();
const runtimePreviewOrigin = new URL(runtimePreviewUrl).origin;
const livePreviewDebounceMs = 150;
const livePreviewHandshakeTimeoutMs = 2500;
const livePreviewHandshakeRetryLimit = 8;
const compactPreviewReferenceHeight = 280;

const previewScreens: Array<{ id: RuntimePreviewScreen; label: string }> = [
  { id: "title_menu", label: "标题" },
  { id: "playing", label: "播放" },
  { id: "settings", label: "设置" },
  { id: "save_load", label: "存读档" },
  { id: "history", label: "历史" },
  { id: "gallery", label: "画廊" },
  { id: "about", label: "关于" },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function liveAssetUrls(assets: AssetRef[]): Record<string, string> {
  return Object.fromEntries(assets.flatMap((asset) => {
    const source = asset.metadata.data_url ?? asset.metadata.blob_url ?? asset.metadata.url;
    return source ? [[asset.asset_id, source]] : [];
  }));
}

function runtimeGraphChanges(
  current: ReturnType<typeof useEditorStore.getState>,
  previous: ReturnType<typeof useEditorStore.getState>,
): { fullScript: boolean; sceneIds: string[] } {
  if (current.edges !== previous.edges || current.nodes.length !== previous.nodes.length) {
    return { fullScript: true, sceneIds: [] };
  }
  const sceneIds = new Set<string>();
  for (let index = 0; index < current.nodes.length; index += 1) {
    const currentNode = current.nodes[index];
    const previousNode = previous.nodes[index];
    if (currentNode.id !== previousNode?.id) return { fullScript: true, sceneIds: [] };
    if (currentNode.data === previousNode.data) continue;
    if (currentNode.data.nodeKind !== "scene" || previousNode.data.nodeKind !== "scene" || !currentNode.data.scene) {
      return { fullScript: true, sceneIds: [] };
    }
    sceneIds.add(currentNode.data.scene.scene_id);
  }
  return { fullScript: false, sceneIds: [...sceneIds] };
}

function liveScene(scene: NonNullable<ReturnType<typeof useEditorStore.getState>["nodes"][number]["data"]["scene"]>): Scene {
  return {
    scene_id: scene.scene_id,
    title: scene.title,
    summary: scene.summary,
    chapter: scene.chapter,
    tags: scene.tags,
    commands: scene.commands,
    is_ending: scene.is_ending,
    ending_id: scene.ending_id,
  };
}

export interface LinePreview {
  play: (index: number, anchor: HTMLButtonElement) => void;
}

export function PreviewPanel({
  linePreview,
  collapsed,
  workspaceActive = true,
  resizing,
  deferRuntimeMount = false,
  onCollapsedChange,
}: {
  linePreview?: Ref<LinePreview>;
  collapsed: boolean;
  workspaceActive?: boolean;
  resizing: boolean;
  deferRuntimeMount?: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
}) {
  const [phase, setPhase] = useState<"idle" | "opening" | "closing">("idle");
  const [activeScreen, setActiveScreen] = useState<RuntimePreviewScreen>("playing");
  const [status, setStatus] = useState<PreviewStatus>("idle");
  const [unlockAllGallery, setUnlockAllGallery] = useState(false);
  const unlockAllGalleryRef = useRef(false);
  const [frameFit, setFrameFit] = useState({ width: 0, height: 0, scale: 1 });
  const [message, setMessage] = useState("展开后会连接内嵌 GameCLI 实时预览。");
  const [uiSkinCompatibilityWarnings, setUISkinCompatibilityWarnings] = useState<string[]>([]);
  const phaseTimerRef = useRef<number | null>(null);
  const handshakeTimerRef = useRef<number | null>(null);
  const handshakeRetryRef = useRef(0);
  const initializationAttemptRef = useRef(0);
  const initOwner = useRef<{ document: Document; boot: boolean; started: boolean; selectionAtMount?: string;
    identity?: LivePreviewStatusQuery["init"]; scene?: string; screen?: RuntimePreviewScreen } | undefined>(undefined);
  const desiredScreen = useRef<RuntimePreviewScreen>("playing");
  const pendingScene = useRef<string | undefined>(undefined);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const previewFrameRef = useRef<HTMLDivElement>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const collapseButtonRef = useRef<HTMLButtonElement>(null);
  const pendingToggleFocusRef = useRef<"expand" | "collapse" | undefined>(undefined);
  const reloadButtonRef = useRef<HTMLButtonElement>(null);
  const routePickerRef = useRef<HTMLDivElement>(null);
  const liveRevisionRef = useRef(0);
  const liveSessionRef = useRef(
    globalThis.crypto?.randomUUID?.() ?? `preview-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const liveRequestCounterRef = useRef(0);
  const liveRunCounterRef = useRef(0);
  const activeRunIdRef = useRef("");
  const liveInitializedRef = useRef(false);
  const workspaceActiveRef = useRef(workspaceActive);
  const workspacePausedRef = useRef(false);
  workspaceActiveRef.current = workspaceActive;
  const liveRefreshTimerRef = useRef<number | null>(null);
  const pendingFullScriptRef = useRef(false);
  const pendingPresentationRef = useRef(false);
  const pendingSceneIdsRef = useRef(new Set<string>());
  const wasResizingRef = useRef(false);
  const activeSceneIdRef = useRef<string | undefined>(undefined);
  const replaySourceLabelRef = useRef<string | undefined>(undefined);
  const [activeSceneId, setActiveSceneId] = useState<string>();
  const [routePickerOpen, setRoutePickerOpen] = useState(false);
  const routeLine = useRef<{
    sceneId: string; index: number; commands: Scene["commands"]; anchor?: HTMLButtonElement;
  } | undefined>(undefined);
  const [textPending, setTextPending] = useState(false);
  const pendingText = useRef(false);
  const patchEpoch = useRef(0);
  const [routePickerCandidates, setRoutePickerCandidates] = useState<PreviewEntryPathCandidate[]>([]);
  const [routePickerPosition, setRoutePickerPosition] = useState<RoutePickerPosition>({
    top: 0,
    left: 0,
    width: 300,
    maxHeight: 360,
  });
  const nodes = useEditorStore((state) => state.nodes);
  const selectedNode = useEditorStore((state) => state.nodes.find((node) => node.id === state.selectedNodeId));
  const project = useProjectStore();
  const commandCount = nodes.reduce((total, node) => total + (node.data.scene?.commands.length ?? 0), 0);

  useEffect(() => {
    unlockAllGalleryRef.current = false;
    setUnlockAllGallery(false);
  }, [project.projectId]);

  useEffect(() => {
    unlockAllGalleryRef.current = false;
    setUnlockAllGallery(false);
  }, [project.projectId]);

  useEffect(() => () => {
    if (phaseTimerRef.current !== null) window.clearTimeout(phaseTimerRef.current);
    if (handshakeTimerRef.current !== null) window.clearTimeout(handshakeTimerRef.current);
    if (liveRefreshTimerRef.current !== null) window.clearTimeout(liveRefreshTimerRef.current);
  }, []);

  function clearPhaseTimer() {
    if (phaseTimerRef.current === null) return;
    window.clearTimeout(phaseTimerRef.current);
    phaseTimerRef.current = null;
  }

  function nextLiveRevision(): number {
    liveRevisionRef.current += 1;
    return liveRevisionRef.current;
  }

  function nextRequestId(prefix: string): string {
    liveRequestCounterRef.current += 1;
    return `${prefix}-${liveRequestCounterRef.current}`;
  }

  function nextRunId(): string {
    liveRunCounterRef.current += 1;
    const runId = `run-${liveRunCounterRef.current}`;
    activeRunIdRef.current = runId;
    workspacePausedRef.current = false;
    return runId;
  }

  function stableSceneStart(sceneId: string, requestId: string): PreviewStartSpec {
    return {
      requestId,
      target: { sceneId },
      entryPath: [],
      mode: "stable_frame",
      playbackRate: 1,
    };
  }

  function runtimeSceneIdForNode(node: ReturnType<typeof useEditorStore.getState>["nodes"][number]): string | undefined {
    if (node.data.nodeKind === "start") return undefined;
    return node.data.scene?.scene_id ?? `${node.data.nodeKind}_${node.id}`;
  }

  function previousSceneLabel(candidate: PreviewEntryPathCandidate): string {
    const editor = useEditorStore.getState();
    const predecessorId = candidate.nodeIds[candidate.nodeIds.length - 2];
    const predecessor = editor.nodes.find((node) => node.id === predecessorId);
    return predecessor?.data.nodeKind === "start"
      ? "初始画面"
      : predecessor?.data.label || "上一个场景";
  }

  function clearHandshakeTimer() {
    if (handshakeTimerRef.current === null) return;
    window.clearTimeout(handshakeTimerRef.current);
    handshakeTimerRef.current = null;
  }

  function handshakeOwner() {
    const document = iframeRef.current?.contentDocument;
    if (!document) return;
    if (initOwner.current?.document !== document) {
      initOwner.current = { document, boot: false, started: false, selectionAtMount: selectedSceneId() };
      liveInitializedRef.current = false;
      liveSessionRef.current = globalThis.crypto?.randomUUID?.() ?? `preview-${Date.now()}-${Math.random()}`;
      handshakeRetryRef.current = 0;
      clearHandshakeTimer();
    }
    return initOwner.current;
  }

  function queryHandshake(owner: NonNullable<typeof initOwner.current>) {
    if (owner.document !== iframeRef.current?.contentDocument) return;
    iframeRef.current?.contentWindow?.postMessage({
      type: "agentvn.live-preview.status", protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION, init: owner.identity,
    } satisfies LivePreviewStatusQuery, runtimePreviewOrigin);
  }

  function armHandshakeWatchdog(owner: NonNullable<typeof initOwner.current>) {
    clearHandshakeTimer();
    handshakeTimerRef.current = window.setTimeout(() => {
      if (owner.document !== iframeRef.current?.contentDocument || liveInitializedRef.current) return;
      if (++handshakeRetryRef.current > livePreviewHandshakeRetryLimit) {
        setStatus("error");
        setMessage("预览响应超时，请收起后重新展开。");
        return;
      }
      queryHandshake(owner);
      armHandshakeWatchdog(owner);
    }, livePreviewHandshakeTimeoutMs);
  }

  const postLiveMessage = useCallback((payload: LivePreviewEditorMessage) => {
    iframeRef.current?.contentWindow?.postMessage(payload, runtimePreviewOrigin);
  }, []);

  const updateRoutePickerPosition = useCallback(() => {
    const rect = (routeLine.current?.anchor ?? reloadButtonRef.current)?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(320, Math.max(220, window.innerWidth - 24));
    const left = Math.min(
      Math.max(12, rect.right - width),
      Math.max(12, window.innerWidth - width - 12),
    );
    const estimatedHeight = Math.min(360, 72 + routePickerCandidates.length * 54);
    const availableBelow = window.innerHeight - rect.bottom - 18;
    const availableAbove = rect.top - 18;
    const openBelow = availableBelow >= Math.min(estimatedHeight, 220) || availableBelow >= availableAbove;
    const maxHeight = Math.max(120, Math.min(360, openBelow ? availableBelow : availableAbove));
    setRoutePickerPosition({
      ...(openBelow ? { top: rect.bottom + 6 } : { bottom: window.innerHeight - rect.top + 6 }),
      left,
      width,
      maxHeight,
    });
  }, [routePickerCandidates.length]);

  function requestFreezeFrame(): string | undefined {
    if (!iframeRef.current?.contentWindow || !activeRunIdRef.current) return undefined;
    const requestId = nextRequestId("freeze");
    postLiveMessage({
      type: "agentvn.live-preview.freeze-frame.request",
      protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION,
      sessionId: liveSessionRef.current,
      revision: nextLiveRevision(),
      requestId,
      runId: activeRunIdRef.current,
      width: 480,
      height: 270,
    });
    return requestId;
  }

  function pauseForGeometryChange() {
    if (!activeRunIdRef.current) return;
    const requestId = nextRequestId("pause");
    postLiveMessage({
      type: "agentvn.live-preview.control",
      protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION,
      sessionId: liveSessionRef.current,
      revision: nextLiveRevision(),
      requestId,
      runId: activeRunIdRef.current,
      action: "pause",
    });
  }

  function resumeForGeometryChange() {
    if (!activeRunIdRef.current || !workspaceActiveRef.current) return;
    workspacePausedRef.current = false;
    const requestId = nextRequestId("resume");
    postLiveMessage({
      type: "agentvn.live-preview.control",
      protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION,
      sessionId: liveSessionRef.current,
      revision: nextLiveRevision(),
      requestId,
      runId: activeRunIdRef.current,
      action: "resume",
    });
  }

  function pauseForWorkspace() {
    if (!liveInitializedRef.current || workspacePausedRef.current) return;
    workspacePausedRef.current = true;
    pauseForGeometryChange();
  }

  function postRuntimeMessage(payload: Record<string, unknown>, transfer?: Transferable[]) {
    iframeRef.current?.contentWindow?.postMessage(payload, runtimePreviewOrigin, transfer ?? []);
  }

  function sendScreen(screen: RuntimePreviewScreen) {
    postRuntimeMessage({ type: "agentvn.runtime.screen", screen });
  }

  function selectedSceneId(): string | undefined {
    const editor = useEditorStore.getState();
    return editor.nodes.find((node) => node.id === editor.selectedNodeId)?.data.scene?.scene_id;
  }

  function currentLiveScript(): RuntimeScript {
    const editor = useEditorStore.getState();
    const currentProject = useProjectStore.getState();
    const exported = applyCharacterDialogStylesToScript(
      applyProjectRuntimeSettingsToScript(editor.exportScript() as RuntimeScript, currentProject.settings),
      currentProject.settings.characterDialogStyles,
    );
    const exportedSceneIds = new Set(exported.scenes.map((scene) => scene.scene_id));
    const draftScenes = editor.nodes.flatMap((node) => {
      const scene = node.data.scene;
      if (!scene || exportedSceneIds.has(scene.scene_id)) return [];
      return [{
        scene_id: scene.scene_id,
        title: scene.title,
        summary: scene.summary,
        chapter: scene.chapter,
        tags: scene.tags,
        commands: scene.commands,
        is_ending: scene.is_ending,
        ending_id: scene.ending_id,
      }];
    });
    return draftScenes.length > 0 ? { ...exported, scenes: [...exported.scenes, ...draftScenes] } : exported;
  }

  function liveExportInput(script: RuntimeScript) {
    const currentProject = useProjectStore.getState();
    return {
      script,
      gameId: currentProject.projectId,
      title: currentProject.title,
      author: currentProject.author,
      version: "0.1.0-live-preview",
      language: "zh-CN",
      description: currentProject.settings.packageAppearance.about?.description ?? `${currentProject.title} GameCLI 实时预览`,
      includeGallery: true,
      includeMetadata: false,
      projectAssets: manifestAssetsFromProjectAssets(currentProject.assetManifest),
      projectAssetRefs: currentProject.assetManifest,
      uiSkin: currentProject.settings.runtimeUILayout,
      uiLayoutProfiles: currentProject.settings.runtimeUILayoutProfiles,
      packageAppearance: currentProject.settings.packageAppearance,
      characterDialogStyles: currentProject.settings.characterDialogStyles,
    };
  }

  const initializeLivePreview = useCallback(async () => {
    const owner = handshakeOwner();
    if (!owner || owner.started) return;
    if (!owner.boot) {
      queryHandshake(owner);
      armHandshakeWatchdog(owner);
      return;
    }
    owner.started = true;
    const attempt = ++initializationAttemptRef.current;
    clearHandshakeTimer();
    setStatus("exporting");
    setMessage("正在初始化实时场景预览...");
    try {
      const script = currentLiveScript();
      const currentProject = useProjectStore.getState();
      const data = await createEditorLivePreviewData(liveExportInput(script));
      if (attempt !== initializationAttemptRef.current || owner.document !== iframeRef.current?.contentDocument) return;
      setUISkinCompatibilityWarnings(data.uiSkinCompatibilityWarnings);
      const requestId = nextRequestId("init");
      const runId = nextRunId();
      const sceneId = data.script.entry_scene_id;
      owner.scene = sceneId;
      owner.screen = desiredScreen.current;
      owner.identity = { protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION, sessionId: liveSessionRef.current,
        revision: nextLiveRevision(), requestId, runId };
      postLiveMessage({
        type: "agentvn.live-preview.init", ...owner.identity,
        previewOptions: { unlockAllGallery: unlockAllGalleryRef.current },
        manifest: data.manifest,
        script: data.script,
        uiSkin: data.uiSkin,
        assetUrls: liveAssetUrls(currentProject.assetManifest),
        start: stableSceneStart(sceneId, requestId),
        screen: owner.screen,
      });
      setMessage("实时预览数据已发送，正在等待 GameCLI 确认...");
      armHandshakeWatchdog(owner);
    } catch (error) {
      reportFrontendError("editor.preview", error, { operation: "initialize-live-preview" });
      if (attempt !== initializationAttemptRef.current) return;
      liveInitializedRef.current = false;
      setStatus("error");
      setMessage(errorMessage(error));
    }
  }, [postLiveMessage]);

  const previewTransition = useRuntimePreviewTransition({
    containerRef: previewFrameRef,
    initialize: () => {
      const owner = handshakeOwner();
      if (owner && liveInitializedRef.current) previewTransition.markReady();
      else void initializeLivePreview();
    },
    requestFreezeFrame,
    pause: pauseForGeometryChange,
    resume: resumeForGeometryChange,
    active: !collapsed,
    reducedMotion: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
  });

  // Share the toolbar's input lease without collapsing or remounting the
  // background frame. Late ready events must respect the same lease.
  useLayoutEffect(() => {
    if (collapsed) return;
    if (!workspaceActive) {
      setRoutePickerOpen(false);
      pauseForWorkspace();
    } else if (workspacePausedRef.current && previewTransition.phase === "ready") {
      resumeForGeometryChange();
    }
  }, [collapsed, workspaceActive, previewTransition.phase]);

  useEffect(() => {
    if (status === "error" && previewTransition.phase !== "ready") {
      previewTransition.failTransition();
    }
  }, [previewTransition.failTransition, previewTransition.phase, status]);

  useEffect(() => {
    if (collapsed) {
      wasResizingRef.current = false;
      setRoutePickerOpen(false);
      return;
    }
    if (resizing && !wasResizingRef.current) {
      wasResizingRef.current = true;
      previewTransition.beginTransition();
    } else if (!resizing && wasResizingRef.current) {
      wasResizingRef.current = false;
      previewTransition.finishTransition();
    }
  }, [collapsed, resizing]);

  useLayoutEffect(() => {
    if (!routePickerOpen) return;
    updateRoutePickerPosition();
    const focusTimer = window.setTimeout(() => {
      routePickerRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    }, 0);
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (reloadButtonRef.current?.contains(target) || routePickerRef.current?.contains(target)) return;
      setRoutePickerOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setRoutePickerOpen(false);
      (routeLine.current?.anchor ?? reloadButtonRef.current)?.focus({ preventScroll: true });
    };
    window.addEventListener("resize", updateRoutePickerPosition);
    window.addEventListener("scroll", updateRoutePickerPosition, true);
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("resize", updateRoutePickerPosition);
      window.removeEventListener("scroll", updateRoutePickerPosition, true);
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [routePickerOpen, updateRoutePickerPosition]);

  useEffect(() => {
    // A previous replay can acknowledge its scene after the author has
    // already opened the entry paths for the next line.
    if (!routeLine.current) setRoutePickerOpen(false);
  }, [activeSceneId]);

  const scheduleLivePatch = useCallback((options: {
    includePresentation?: boolean;
    fullScript?: boolean;
    sceneIds?: string[];
  }) => {
    if (collapsed || !liveInitializedRef.current) return;
    pendingPresentationRef.current ||= options.includePresentation === true;
    pendingFullScriptRef.current ||= options.fullScript === true || options.includePresentation === true;
    options.sceneIds?.forEach((sceneId) => pendingSceneIdsRef.current.add(sceneId));
    if (liveRefreshTimerRef.current !== null) window.clearTimeout(liveRefreshTimerRef.current);
    const epoch = patchEpoch.current;
    liveRefreshTimerRef.current = window.setTimeout(() => {
      liveRefreshTimerRef.current = null;
      void (async () => {
        try {
          const includePresentation = pendingPresentationRef.current;
          const fullScript = pendingFullScriptRef.current;
          const sceneIds = [...pendingSceneIdsRef.current];
          pendingPresentationRef.current = false;
          pendingFullScriptRef.current = false;
          pendingSceneIdsRef.current.clear();
          const currentProject = useProjectStore.getState();
          const latestScript = currentLiveScript();
          const script = fullScript ? latestScript : undefined;
          const presentation = includePresentation && script
            ? await createEditorLivePreviewData(liveExportInput(script))
            : undefined;
          if (epoch !== patchEpoch.current) return;
          if (presentation) setUISkinCompatibilityWarnings(presentation.uiSkinCompatibilityWarnings);
          const editor = useEditorStore.getState();
          const scenes = !fullScript
            ? editor.nodes
              .map((node) => node.data.scene)
              .filter((scene): scene is NonNullable<typeof scene> => Boolean(scene && sceneIds.includes(scene.scene_id)))
              .map(liveScene)
            : undefined;
          const requestId = nextRequestId("patch");
          const runId = nextRunId();
          const sceneId = resolveLivePreviewPatchSceneId(latestScript, activeSceneIdRef.current);
          if (fullScript) {
            pendingText.current = false;
            setTextPending(false);
          }
          postLiveMessage({
            type: "agentvn.live-preview.patch",
            protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION,
            sessionId: liveSessionRef.current,
            revision: nextLiveRevision(),
            requestId,
            runId,
            script: presentation?.script ?? script,
            scenes,
            ...(includePresentation ? {
              manifest: presentation?.manifest,
              uiSkin: presentation?.uiSkin,
              assetUrls: liveAssetUrls(currentProject.assetManifest),
            } : {}),
            start: sceneId ? stableSceneStart(sceneId, requestId) : undefined,
          });
        } catch (error) {
          if (epoch !== patchEpoch.current) return;
          reportFrontendError("editor.preview", error, { operation: "patch-live-preview" });
          setStatus("error");
          setMessage(errorMessage(error));
        }
      })();
    }, livePreviewDebounceMs);
  }, [collapsed, postLiveMessage]);

  async function replaySceneFromPath(sceneId: string, candidate?: PreviewEntryPathCandidate, index = 0) {
    let script: RuntimeScript;
    try {
      script = currentLiveScript();
    } catch (error) {
      setStatus("error");
      setMessage(errorMessage(error));
      return;
    }
    const scene = script.scenes.find((item) => item.scene_id === sceneId);
    if (!scene) {
      setStatus("error");
      setMessage(`找不到当前预览场景：${sceneId}`);
      return;
    }
    if (scene.commands.length === 0) {
      setStatus("error");
      setMessage(`当前场景“${scene.title || sceneId}”没有可重放事件。`);
      return;
    }

    if (linePreview) {
      // An incomplete choice can be omitted at export. Resolve by ordinal within the event type.
      const editor = useEditorStore.getState();
      const source = editor.nodes.find(node => node.id === editor.selectedNodeId)?.data.scene;
      if (!source || source.scene_id !== sceneId) return;
      const target = source.commands[index];
      if (target?.type === "dialog" || target?.type === "narration" || target?.type === "show_image") {
        const ordinal = source.commands.slice(0, index).filter(item => item.type === target.type).length;
        let seen = 0;
        const runtimeIndex = scene.commands.findIndex(item => item.type === target.type && seen++ === ordinal);
        const resolved = scene.commands[runtimeIndex];
        if (resolved?.type !== target.type || (target.type === "show_image"
          ? resolved.type !== "show_image" || resolved.image_id !== target.image_id
          : resolved.type === "show_image" || resolved.text !== target.text)) {
          setStatus("error");
          setMessage("找不到这个事件，请检查当前场景。");
          return;
        }
        index = runtimeIndex;
      }
    }
    const requestId = nextRequestId("reload-scene");
    const sourceLabel = candidate ? previousSceneLabel(candidate) : "初始画面";
    replaySourceLabelRef.current = sourceLabel;
    setRoutePickerOpen(false);
    pendingScene.current = undefined;
    desiredScreen.current = "playing";
    setActiveScreen("playing");
    setStatus("replaying");
    setMessage(`正在从“${sourceLabel}”重载 ${sceneId}...`);
    const start: PreviewStartSpec = {
      requestId, target: { sceneId, commandIndex: index },
      entryPath: candidate?.steps ?? [], mode: "play_target_event", playbackRate: 1,
    };
    if (linePreview) {
      // Commit the current script and its start position together. A debounced
      // scene-start patch must not replace the line just requested by the author.
      if (liveRefreshTimerRef.current !== null) window.clearTimeout(liveRefreshTimerRef.current);
      liveRefreshTimerRef.current = null;
      pendingFullScriptRef.current = pendingPresentationRef.current = pendingText.current = false;
      setTextPending(false);
      pendingSceneIdsRef.current.clear();
      const epoch = ++patchEpoch.current;
      const editor = useEditorStore.getState();
      const currentProject = useProjectStore.getState();
      const frame = iframeRef.current?.contentDocument;
      try {
        const data = await createEditorLivePreviewData(liveExportInput(script));
        const latest = useEditorStore.getState();
        if (epoch !== patchEpoch.current || frame !== iframeRef.current?.contentDocument) return;
        if (editor.projectLoadGeneration !== latest.projectLoadGeneration
          || editor.selectedNodeId !== latest.selectedNodeId || !workspaceActiveRef.current) {
          setStatus("ready");
          replaySourceLabelRef.current = undefined;
          return;
        }
        postLiveMessage({
          type: "agentvn.live-preview.init", protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION,
          sessionId: liveSessionRef.current, revision: nextLiveRevision(), requestId, runId: nextRunId(),
          previewOptions: { unlockAllGallery: unlockAllGalleryRef.current },
          manifest: data.manifest, script: data.script, uiSkin: data.uiSkin,
          assetUrls: liveAssetUrls(currentProject.assetManifest), start, screen: "playing",
        });
      } catch (error) {
        if (epoch !== patchEpoch.current) return;
        setStatus("error");
        setMessage(errorMessage(error));
      }
      return;
    }
    postLiveMessage({
      type: "agentvn.live-preview.start",
      protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION,
      sessionId: liveSessionRef.current,
      revision: nextLiveRevision(),
      requestId,
      runId: nextRunId(),
      start: {
        ...start,
        reducedMotion: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
      },
    });
  }

  function reloadCurrentScene(index?: number, anchor?: HTMLButtonElement) {
    if (!liveInitializedRef.current || status === "exporting" || (status === "replaying" && index === undefined)) {
      if (index !== undefined) useEditorStore.getState().setNotice("请等待预览就绪后再试。", "warning");
      return;
    }
    const editor = useEditorStore.getState();
    const sceneId = linePreview ? selectedSceneId() : pendingScene.current ?? activeSceneIdRef.current ?? selectedSceneId();
    if (!sceneId) {
      setStatus("error");
      setMessage("当前没有可重载的预览场景。");
      return;
    }
    const targetNode = editor.nodes.find((node) => runtimeSceneIdForNode(node) === sceneId);
    if (!targetNode) {
      setStatus("error");
      setMessage(`无法在画布中定位当前场景：${sceneId}`);
      return;
    }
    const candidates = findPreviewEntryPaths(editor.nodes, editor.edges, targetNode.id);
    if (candidates.length <= 1) {
      void replaySceneFromPath(sceneId, candidates[0], index);
      return;
    }
    routeLine.current = linePreview && targetNode.data.scene
      ? { sceneId, index: index ?? 0, commands: targetNode.data.scene.commands, anchor } : undefined;
    setRoutePickerCandidates(candidates);
    setRoutePickerOpen(true);
  }
  useImperativeHandle(linePreview, () => ({ play: reloadCurrentScene }));

  const openPanel = () => {
    clearPhaseTimer();
    if (document.activeElement === expandButtonRef.current) pendingToggleFocusRef.current = "collapse";
    previewTransition.beginTransition();
    onCollapsedChange(false);
    setPhase("opening");
    phaseTimerRef.current = window.setTimeout(() => {
      setPhase("idle");
      phaseTimerRef.current = null;
      previewTransition.finishTransition();
    }, 260);
  };

  const closePanel = () => {
    clearPhaseTimer();
    previewTransition.beginTransition();
    setPhase("closing");
    phaseTimerRef.current = window.setTimeout(() => {
      if (document.activeElement === collapseButtonRef.current) pendingToggleFocusRef.current = "expand";
      onCollapsedChange(true);
      setPhase("idle");
      phaseTimerRef.current = null;
      previewTransition.completeWithoutReload();
    }, 260);
  };

  function selectScreen(screen: RuntimePreviewScreen) {
    desiredScreen.current = screen;
    setActiveScreen(screen);
    if (liveInitializedRef.current && screen === "playing" && pendingScene.current) {
      startSelectedScene(pendingScene.current);
    } else if (liveInitializedRef.current || initOwner.current?.identity) sendScreen(screen);
  }

  useEffect(() => {
    if (collapsed || !liveInitializedRef.current) return;
    const sceneId = selectedNode?.data.scene?.scene_id;
    if (!sceneId) return;
    if (desiredScreen.current === "playing") startSelectedScene(sceneId);
    else {
      pendingScene.current = sceneId;
      activeSceneIdRef.current = sceneId;
      setActiveSceneId(sceneId);
    }
  }, [collapsed, postLiveMessage, selectedNode?.data.scene?.scene_id]);

  function startSelectedScene(sceneId: string) {
    pendingScene.current = undefined;
    if (!currentLiveScript().scenes.some(scene => scene.scene_id === sceneId)) return;
    const requestId = nextRequestId("scene");
    postLiveMessage({ type: "agentvn.live-preview.start", protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION,
      sessionId: liveSessionRef.current, revision: nextLiveRevision(), requestId, runId: nextRunId(),
      start: stableSceneStart(sceneId, requestId) });
  }

  useEffect(() => useEditorStore.subscribe((current, previous) => {
    if (linePreview && current.nodes !== previous.nodes && current.selectedNodeId === previous.selectedNodeId
      && current.projectLoadGeneration === previous.projectLoadGeneration
      && document.activeElement?.matches(".desk-line textarea")) {
      const before = previous.nodes.find(node => node.id === previous.selectedNodeId)?.data.scene?.commands;
      const after = current.nodes.find(node => node.id === current.selectedNodeId)?.data.scene?.commands;
      if (before && after && before.length === after.length && after.some((item, i) => {
        const old = before[i];
        return (item.type === "dialog" || item.type === "narration") && old.type === item.type && item.text !== old.text;
      })) {
        pendingText.current = true;
        setTextPending(true);
        return;
      }
    }
    const changes = runtimeGraphChanges(current, previous);
    if (changes.fullScript) {
      scheduleLivePatch({ fullScript: true });
    } else if (changes.sceneIds.length > 0) {
      scheduleLivePatch({ sceneIds: changes.sceneIds });
    }
  }), [scheduleLivePatch, linePreview]);

  useEffect(() => {
    setRoutePickerOpen(false);
    routeLine.current = undefined;
    replaySourceLabelRef.current = undefined;
    if (pendingText.current) {
      pendingText.current = false;
      scheduleLivePatch({ fullScript: true });
    }
  }, [linePreview, selectedNode?.id, scheduleLivePatch]);

  useEffect(() => {
    scheduleLivePatch({ fullScript: true });
  }, [
    project.settings.characterDialogStyles,
    project.settings.defaultDialogPresentation,
    project.settings.characterDialogPresentations,
    scheduleLivePatch,
  ]);

  useEffect(() => {
    scheduleLivePatch({ includePresentation: true });
  }, [
    project.assetManifest,
    project.settings.packageAppearance,
    project.settings.runtimeUILayout,
    scheduleLivePatch,
  ]);

  useEffect(() => {
    function handleLivePreviewResponse(event: MessageEvent<LivePreviewRuntimeMessage>) {
      if (event.origin !== runtimePreviewOrigin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.data?.protocolVersion !== LIVE_PREVIEW_PROTOCOL_VERSION) return;
      if (
        event.data.type === "agentvn.live-preview.ready"
        && event.data.revision === 0
        && event.data.sessionId === "runtime-boot"
      ) {
        const owner = handshakeOwner();
        if (owner) owner.boot = true;
        if (previewTransition.phase === "ready" || previewTransition.phase === "reloading") void initializeLivePreview();
        return;
      }
      if (event.data.sessionId !== liveSessionRef.current) return;
      if (event.data.type === "agentvn.live-preview.freeze-frame.result") {
        previewTransition.acceptFreezeFrame(event.data.requestId, event.data.image);
        return;
      }
      if (event.data.revision < liveRevisionRef.current) return;
      if (event.data.type === "agentvn.live-preview.error") {
        clearHandshakeTimer();
        if (event.data.requestId === initOwner.current?.identity?.requestId) liveInitializedRef.current = false;
        replaySourceLabelRef.current = undefined;
        const failedSceneId = event.data.sceneId;
        if (failedSceneId && failedSceneId === activeSceneIdRef.current) {
          try {
            const latestScript = currentLiveScript();
            if (resolveLivePreviewPatchSceneId(latestScript, failedSceneId) !== failedSceneId) {
              activeSceneIdRef.current = undefined;
              setActiveSceneId(undefined);
            }
          } catch {
            // Keep the original preview error when the current editor graph cannot be exported.
          }
        }
        setStatus("error");
        setMessage(event.data.message);
      } else if (event.data.type === "agentvn.live-preview.ready") {
        const firstReady = !liveInitializedRef.current && event.data.requestId === initOwner.current?.identity?.requestId;
        const isInitReceipt = event.data.requestId === initOwner.current?.identity?.requestId;
        if (isInitReceipt ? !firstReady : !liveInitializedRef.current) return;
        clearHandshakeTimer();
        handshakeRetryRef.current = 0;
        liveInitializedRef.current = true;
        const scene = pendingScene.current ?? event.data.sceneId ?? initOwner.current?.scene;
        activeSceneIdRef.current = scene;
        setActiveSceneId(scene);
        setStatus("ready");
        const replaySourceLabel = replaySourceLabelRef.current;
        replaySourceLabelRef.current = undefined;
        setMessage(replaySourceLabel
          ? `已从“${replaySourceLabel}”重载：${event.data.sceneId ?? "当前场景"}`
          : uiSkinCompatibilityWarnings.length > 0
            ? `实时渲染：${event.data.sceneId ?? "当前场景"}；已自动兼容 ${uiSkinCompatibilityWarnings.length} 项历史样式`
            : `实时渲染：${event.data.sceneId ?? "当前场景"}`);
        if (firstReady) {
          const selected = selectedSceneId();
          pendingScene.current = selected !== initOwner.current?.selectionAtMount && selected !== initOwner.current?.scene
            ? selected : undefined;
          if (desiredScreen.current === "playing" && pendingScene.current) startSelectedScene(pendingScene.current);
        }
        previewTransition.markReady();
        if (!workspaceActiveRef.current) pauseForWorkspace();
      }
    }
    window.addEventListener("message", handleLivePreviewResponse);
    return () => window.removeEventListener("message", handleLivePreviewResponse);
  }, [initializeLivePreview, previewTransition.phase, uiSkinCompatibilityWarnings]);

  if (collapsed) {
    return (
      <aside id="editor-live-preview" aria-label="实时场景预览" className="preview-panel is-collapsed">
        <button ref={expandButtonRef} type="button" className="preview-rail-button" aria-expanded={false} data-help-key="preview.openPanel" onClick={openPanel}>
          <strong><ChevronDown size={15} aria-hidden="true" /> 展开实时预览</strong>
          <span>{commandCount} 条</span>
        </button>
      </aside>
    );
  }

  return (
    <aside id="editor-live-preview" aria-label="实时场景预览" className={`preview-panel is-expanded${phase !== "idle" ? ` is-${phase}` : ""}`}>
      <header className="embedded-runtime-preview-header">
        <div className="embedded-runtime-preview-heading">
          <strong>实时场景预览</strong>
          <span
            role="status"
            className={`embedded-runtime-preview-status is-${status}${textPending ? " has-edits" : ""}${uiSkinCompatibilityWarnings.length > 0 ? " has-compatibility-warning" : ""}`}
            title={uiSkinCompatibilityWarnings.length > 0 ? `${message}\n${uiSkinCompatibilityWarnings.join("\n")}` : message}
          >{textPending && linePreview && status === "ready" && !uiSkinCompatibilityWarnings.length ? "正文已修改，点击行末播放键预览" : message}</span>
        </div>
        <button
          ref={reloadButtonRef}
          type="button"
          data-help-key="preview.reloadScene"
          className="embedded-runtime-refresh"
          disabled={status === "exporting" || status === "replaying" || !activeSceneId}
          aria-haspopup="menu"
          aria-expanded={routePickerOpen && !routeLine.current?.anchor}
          onClick={() => reloadCurrentScene()}
        >
          <RefreshCw size={14} aria-hidden="true" /> 重载场景
        </button>
        {(!linePreview || activeScreen === "gallery") && <label className="preview-gallery-option" title="仅影响预览，不改变正式游戏的画廊进度。">
          <input data-help-key="preview.unlockGallery" type="checkbox" checked={unlockAllGallery}
            onChange={(event) => {
              const checked = event.target.checked;
              unlockAllGalleryRef.current = checked;
              setUnlockAllGallery(checked);
              if (liveInitializedRef.current && activeRunIdRef.current) postLiveMessage({
                type: "agentvn.live-preview.control",
                protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION,
                sessionId: liveSessionRef.current,
                revision: nextLiveRevision(),
                requestId: nextRequestId("gallery-access"),
                runId: activeRunIdRef.current,
                action: "set_gallery_unlock_all",
                unlockAllGallery: checked,
              });
            }} />
          <span>直接解锁全部画廊</span>
        </label>}
        <button ref={collapseButtonRef} type="button" className="preview-collapse-button" aria-expanded={true} aria-label="收起实时预览" data-help-key="preview.closePanel" onClick={closePanel}>
          <ChevronUp size={15} aria-hidden="true" /> 收起
        </button>
        <GlassSelectionGroup className="embedded-runtime-preview-toolbar" selectedKey={activeScreen} scrollAxis="x" role="group" ariaLabel="预览游戏页面">
          {previewScreens.map((screen) => (
            <button key={screen.id} type="button" data-help-key="preview.screen" aria-pressed={activeScreen === screen.id} className={activeScreen === screen.id ? "is-active" : ""} data-glass-selected={activeScreen === screen.id} onClick={() => selectScreen(screen.id)}>
              {screen.label}
            </button>
          ))}
        </GlassSelectionGroup>
      </header>
      <div
        ref={previewFrameRef}
        className={`embedded-runtime-preview-frame is-transition-${previewTransition.phase}`}
      >
        {deferRuntimeMount
          ? <div className="embedded-runtime-preview-deferred" role="status">编辑器就绪后启动实时预览…</div>
          : (
            <iframe
              ref={iframeRef}
              title="GameCLI 内嵌预览"
              src={runtimePreviewUrl}
              style={frameFit.scale < 1 ? {
                width: frameFit.width, height: frameFit.height,
                transform: `scale(${frameFit.scale})`, transformOrigin: "top left",
              } : undefined}
              onLoad={() => {
                handshakeOwner();
                if (previewTransition.phase === "ready") void initializeLivePreview();
              }}
            />
          )}
        <RuntimePreviewMask
          visible={previewTransition.maskVisible}
          snapshot={previewTransition.snapshot}
          phase={previewTransition.phase}
        />
      </div>
      {routePickerOpen && createPortal(
        <div
          ref={routePickerRef}
          className="preview-route-picker"
          role="menu"
          aria-label="选择当前场景的进入路线"
          data-toolbar-popover-keepopen="true"
          data-hover-help-suppressed="true"
          style={{
            top: routePickerPosition.top,
            bottom: routePickerPosition.bottom,
            left: routePickerPosition.left,
            width: routePickerPosition.width,
            maxHeight: routePickerPosition.maxHeight,
          }}
        >
          <header>
            <strong>选择进入路线</strong>
            <span>从不同的上一个场景重放当前场景过渡</span>
          </header>
          <div className="preview-route-picker-list selection-scroll-region">
            {routePickerCandidates.map((candidate, index) => {
              const sourceLabel = previousSceneLabel(candidate);
              return (
                <button
                  key={candidate.id}
                  type="button"
                  role="menuitem"
                  data-help-key="preview.reloadSceneRoute"
                  onFocus={(event) => event.currentTarget.scrollIntoView({ block: "nearest" })}
                  onClick={() => {
                    const line = routeLine.current;
                    if (line) {
                      setRoutePickerOpen(false);
                      if (line.sceneId === selectedSceneId() && line.commands === selectedNode?.data.scene?.commands)
                        void replaySceneFromPath(line.sceneId, candidate, line.index);
                      return;
                    }
                    const sceneId = pendingScene.current ?? activeSceneIdRef.current;
                    if (sceneId) replaySceneFromPath(sceneId, candidate);
                  }}
                >
                  <span>路线 {index + 1} · 从“{sourceLabel}”进入</span>
                  <small>{candidate.label}</small>
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      )}
    </aside>
  );
}
