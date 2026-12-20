import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { backendClient } from "../../api/backendClient";
import { hydrateEditorFromProject } from "../../app/projectHydration";
import { exportEditorCartridge, exportEditorPreviewDirectory } from "../../cartridge/exportCartridge";
import { closeGameCliPreview, getGameCliPreviewRunning, isMissingDirectoryPreviewSupport, isTauriRuntime, openGameCliPreview, openGameCliPreviewDirectory } from "../../preview/previewWindow";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { applyProjectRuntimeSettingsToScript, entrySceneLabel, exportPreviewScript, validateExportScript } from "../../utils/exportScript";
import { manifestAssetsFromProjectAssets } from "../../utils/projectAssets";
import { parseProjectJson } from "../../utils/projectImport";
import type { RuntimeScript } from "../../../../shared/cartridge/types";
import { reportFrontendError } from "../../../../shared/logging/frontendErrorLogger";
import { CartridgeValidationError } from "../../../../shared/cartridge/validationError";
import { sha256String } from "../../../../shared/cartridge/checksum";

type PreviewProgressTone = "idle" | "running" | "success" | "error";
type PreviewOperation = "open" | "close" | "reload";

function yieldForFeedback() {
  return new Promise<void>((resolve) => {
    // A hidden WebView can suspend frame callbacks.
    const timeout = window.setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, 100);
    const frame = requestAnimationFrame(() => {
      clearTimeout(timeout);
      window.setTimeout(resolve, 0);
    });
  });
}

interface PreviewProgressState {
  percent: number;
  label: string;
  detail: string;
  tone: PreviewProgressTone;
}

interface PreviewLogEntry {
  id: string;
  time: string;
  tone: Exclude<PreviewProgressTone, "idle"> | "info";
  message: string;
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

function previewLogTime(): string {
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date());
}

function clampProgress(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

const LEGACY_GAMECLI_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

export interface PreviewWindowSession {
  message?: string;
  diagnostics?: Array<{ code: string; message: string }>;
  progress: PreviewProgressState;
  logs: PreviewLogEntry[];
}

export function PreviewWindowControls({ sessionRef, onBusyChange, onBack }: {
  sessionRef?: MutableRefObject<PreviewWindowSession | undefined>;
  onBusyChange?: (busy: boolean) => void;
  onBack?: () => void;
} = {}) {
  const nodes = useEditorStore((state) => state.nodes);
  const edges = useEditorStore((state) => state.edges);
  const entryTitle = useMemo(() => entrySceneLabel(nodes, edges), [nodes, edges]);
  const setNotice = useEditorStore((state) => state.setNotice);
  const project = useProjectStore();
  const [operation, setOperation] = useState<PreviewOperation | null>(null);
  const busy = operation !== null;
  const reloadRef = useRef<AbortController | null>(null);
  const [unlockAllGallery, setUnlockAllGallery] = useState(false);
  const [windowStatus, setWindowStatus] = useState<"checking" | "running" | "closed" | "unknown">("checking");
  const inFlightRef = useRef(false);
  const lifetimeRef = useRef<object | null>(null);
  const [message, setMessage] = useState<string | undefined>(sessionRef?.current?.message);
  const [diagnostics, setDiagnostics] = useState(sessionRef?.current?.diagnostics ?? []);
  const [progress, setProgress] = useState<PreviewProgressState>(sessionRef?.current?.progress ?? {
    percent: 0,
    label: "等待预览",
    detail: "",
    tone: "idle",
  });
  const [logs, setLogs] = useState<PreviewLogEntry[]>(sessionRef?.current?.logs ?? []);

  useEffect(() => { setUnlockAllGallery(false); }, [project.projectId]);

  useEffect(() => {
    const lifetime = {};
    lifetimeRef.current = lifetime;
    return () => { lifetimeRef.current = null; };
  }, []);

  useEffect(() => {
    if (sessionRef) sessionRef.current = { message, progress, logs, diagnostics };
  }, [message, progress, logs, diagnostics, sessionRef]);

  // Query only while this task is mounted. Cancel stale reads across operations
  // and remounts; process status must never overwrite the operation's error/log.
  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const running = await getGameCliPreviewRunning();
        if (!cancelled && !inFlightRef.current) setWindowStatus(running ? "running" : "closed");
      } catch {
        if (!cancelled && !inFlightRef.current) setWindowStatus("unknown");
      }
      if (!cancelled) timer = setTimeout(() => void refresh(), 1000);
    }
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [busy]);

  function beginOperation(kind: PreviewOperation) {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    setOperation(kind);
    onBusyChange?.(true);
    return true;
  }

  function endOperation() {
    inFlightRef.current = false;
    setOperation(null);
    onBusyChange?.(false);
  }

  function addLog(nextMessage: string, tone: PreviewLogEntry["tone"] = "info") {
    setLogs((current) => [
      ...current.slice(-79),
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        time: previewLogTime(),
        tone,
        message: nextMessage,
      },
    ]);
  }

  function updateProgress(percent: number, label: string, detail: string, tone: PreviewProgressTone = "running") {
    setProgress({ percent: clampProgress(percent), label, detail, tone });
  }

  async function reloadProjectFromBackend() {
    if (!beginOperation("reload")) return;
    const controller = new AbortController();
    reloadRef.current = controller;
    const projectId = useProjectStore.getState().projectId;
    const generation = useEditorStore.getState().projectLoadGeneration;
    const graphHistory = useEditorStore.getState().graphHistory;
    const lifetime = lifetimeRef.current;
    const isMountedOwner = () => lifetime !== null && lifetimeRef.current === lifetime;
    const isCurrentOwner = () => isMountedOwner()
      && useProjectStore.getState().projectId === projectId
      && useEditorStore.getState().projectLoadGeneration === generation
      && useEditorStore.getState().graphHistory === graphHistory;
    const discardStale = () => {
      // Only this abandoned operation's local presentation can be cleared.
      // Never publish its success/error notice into the newer project session.
      if (!isMountedOwner()) return;
      setMessage("工程会话已变化，本次旧重载未应用。");
      updateProgress(0, "重载已忽略", "请在当前工程中重新发起重载。", "idle");
      setLogs([]);
    };
    setMessage(undefined);
    setDiagnostics([]);
    setLogs([]);
    updateProgress(12, "重新加载工程", "正在读取已保存的版本，取消会保留当前草稿。");
    addLog("开始从后端重新加载当前工程。");
    try {
      if (!projectId.trim()) throw new Error("PROJECT_RELOAD_ID_MISSING：当前工程没有有效编号。");
      const response = await backendClient.loadProject(projectId, false, controller.signal);
      if (controller.signal.aborted) return;
      if (!isCurrentOwner()) {
        reportFrontendError("editor.preview", new Error("PROJECT_RELOAD_STALE：已忽略旧会话响应。"),
          { operation: "reload-project", projectId, generation, stale: true });
        discardStale();
        return;
      }
      if (response?.project_id !== projectId) {
        throw new Error("PROJECT_RELOAD_ID_MISMATCH：后端返回了其它工程，当前草稿保持不变。");
      }
      const parsed = parseProjectJson(response);
      if (!parsed.project || parsed.project.nodes.length === 0) {
        throw new Error(`PROJECT_RELOAD_INVALID：${parsed.error ?? "工程没有可导入的节点。"}`);
      }
      const draft = parsed.project;
      // No await between the ownership check and this synchronous commit.
      // importProject advances the generation so earlier requests cannot commit.
      updateProgress(58, "解析工程", "已校验当前工程详情，正在应用到编辑器。");
      addLog("当前工程详情已返回，工程编号和图结构校验通过。");
      hydrateEditorFromProject(draft);
      const text = `已从后端重载工程：${draft.title}`;
      setMessage(text);
      updateProgress(100, "重载完成", `已加载 ${draft.nodes.length} 个节点、${draft.edges.length} 条连线。`, "success");
      addLog(text, "success");
      setNotice({
        tone: "success",
        message: text,
        source: "GameCLI Preview",
        action: "现在点击 GameCLI 预览会从这份新内存状态导出卡带。",
        context: { projectId: draft.project_id, nodeCount: draft.nodes.length, edgeCount: draft.edges.length },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      reportFrontendError("editor.preview", error, {
        operation: "reload-project", projectId, generation, stale: !isCurrentOwner(),
      });
      if (!isCurrentOwner()) { discardStale(); return; }
      const detail = errorText(error, "从后端重载工程失败。");
      setMessage(detail);
      updateProgress(0, "重载失败", detail, "error");
      addLog(detail, "error");
      setNotice({
        tone: "error",
        message: "从后端重载工程失败",
        source: "GameCLI Preview",
        detail,
        error,
        action: "确认后端服务正在运行、当前工程已保存；核对工程编号后重试，不会回退读取共享旧图。",
        context: { projectId, generation },
      });
    } finally {
      // An unmounted panel must not release a replacement panel's busy owner.
      if (isMountedOwner()) {
        reloadRef.current = null;
        if (controller.signal.aborted) {
          setMessage(undefined);
          updateProgress(0, "已取消重载", "当前草稿保持不变。", "idle");
          addLog("已取消重载。");
        }
        endOperation();
      }
    }
  }

  async function syncPreview() {
    if (!beginOperation("open")) return;
    const lifetime = lifetimeRef.current;
    const { nodes, edges, selectedNodeId, projectLoadGeneration } = useEditorStore.getState();
    const project = useProjectStore.getState();
    let previewScript: RuntimeScript | undefined;
    const previewOptions = { unlockAllGallery };
    const ownsPreview = () => lifetime !== null && lifetimeRef.current === lifetime
      && useProjectStore.getState().projectId === project.projectId
      && useEditorStore.getState().projectLoadGeneration === projectLoadGeneration;
    const pause = async () => {
      await new Promise<void>(resolve => window.setTimeout(resolve, 0));
      if (!ownsPreview()) throw new Error("预览所属工程已切换");
    };
    setMessage(undefined);
    setDiagnostics([]);
    setLogs([]);
    updateProgress(4, "准备预览", "正在读取当前编辑器内存状态。");
    addLog("开始生成 GameCLI 预览。");
    try {
      await yieldForFeedback();
      if (!ownsPreview()) throw new Error("预览所属工程已切换");
      const snapshot = await exportPreviewScript(nodes, edges, pause);
      const longScript = snapshot.scenes.reduce((count, scene) => count + scene.commands.length, 0) > 4000;
      if (longScript) await pause();
      previewScript = {
        ...applyProjectRuntimeSettingsToScript(snapshot as RuntimeScript, project.settings),
        game_id: project.projectId,
        title: project.title,
      };
      updateProgress(10, "校验剧本", "正在检查入口、场景连线和导出结构。");
      addLog("正在校验导出剧本。");
      const issues = validateExportScript(previewScript, { nodes, edges });
      const errors = issues.filter((issue) => issue.severity !== "warning");
      const warnings = issues.filter((issue) => issue.severity === "warning").map((issue) => issue.message);
      if (errors.length > 0) {
        const detail = `发现 ${errors.length} 项校验问题，请按下方编号查看位置。`;
        setDiagnostics(errors.map(({ code, message }) => ({ code, message })));
        setMessage(detail);
        updateProgress(10, "校验失败", detail, "error");
        addLog(`校验未通过（${errors.length} 项）。`, "error");
        setNotice({
          tone: "error",
          message: "GameCLI 预览前校验失败",
          source: "GameCLI Preview",
          detail,
          action: "先修复导出校验错误，再重新启动 GameCLI 调试预览。",
          context: { warnings, issueCount: issues.length, selectedNodeId },
        });
        return;
      }

      updateProgress(24, "收集素材", `正在整理 ${project.assetManifest.length} 个素材引用。`);
      addLog(`校验通过，发现 ${warnings.length} 条警告，准备整理素材清单。`, warnings.length > 0 ? "info" : "success");
      const manifestAssets = manifestAssetsFromProjectAssets(project.assetManifest);
      updateProgress(34, "生成预览清单", `正在整理 ${manifestAssets.length} 个运行时素材。`);
      addLog(`运行时素材清单：${manifestAssets.length} 个。`);

      const exportInput = {
        script: previewScript,
        pauseForPreview: longScript ? pause : undefined,
        // Do not let slug normalization collapse distinct project IDs into a
        // single external preview save identity.
        gameId: `editorpreview_${await sha256String(project.projectId)}`,
        title: project.title,
        author: project.author,
        version: "0.1.0-preview",
        language: "zh-CN",
        description: project.settings.packageAppearance.about?.description ?? `${project.title} GameCLI 预览`,
        includeGallery: true,
        includeMetadata: true,
        projectAssets: manifestAssets,
        projectAssetRefs: project.assetManifest,
        uiSkin: project.settings.runtimeUILayout,
        uiLayoutProfiles: project.settings.runtimeUILayoutProfiles,
        packageAppearance: project.settings.packageAppearance,
        characterDialogStyles: project.settings.characterDialogStyles,
      };

      if (isTauriRuntime()) {
        try {
          const previewDirectory = await exportEditorPreviewDirectory(exportInput);
          if (!ownsPreview()) throw new Error("预览所属工程已切换");
          const estimatedSize = previewDirectory.textFiles.reduce((total, file) => total + new TextEncoder().encode(file.contents).byteLength, 0)
            + previewDirectory.assets.reduce((total, asset) => total + (asset.expectedSize ?? asset.data?.byteLength ?? 0), 0);
          updateProgress(52, "同步素材", `正在同步 ${previewDirectory.assets.length} 个素材，预计 ${formatBytes(estimatedSize)}。`);
          addLog(`快速目录预览清单已生成：${previewDirectory.textFiles.length} 个 JSON 文件，${previewDirectory.assets.length} 个素材。`, "success");
          const result = await openGameCliPreviewDirectory({
            fileName: previewDirectory.fileName,
            textFiles: previewDirectory.textFiles,
            assets: previewDirectory.assets,
            previewOptions,
            onProgress: (event) => {
              const mappedPercent = event.phase === "launch"
                ? 94 + (((event.percent ?? 0) / 100) * 6)
                : event.phase === "validate"
                  ? 84 + (((event.percent ?? 0) / 100) * 10)
                  : 44 + (((event.percent ?? 0) / 100) * 38);
              updateProgress(mappedPercent, event.phase === "launch" ? "启动 GameCLI" : event.phase === "validate" ? "生成校验清单" : "同步素材", event.message);
              addLog(event.message);
            },
          });
          setMessage(warnings.length > 0 ? `${result.message}\n${warnings.join("\n")}` : result.message);
          updateProgress(100, "预览已启动", result.message, "success");
          addLog(result.message, "success");
          return;
        } catch (error) {
          if (!isMissingDirectoryPreviewSupport(error)) throw error;
          reportFrontendError("editor.preview", error, {
            operation: "directory-preview-fallback",
          });
          const detail = errorText(error, "当前桌面宿主不支持快速目录预览。");
          addLog(detail, "error");
          addLog("尝试回退到旧版临时卡带预览。");
        }
      }

      updateProgress(46, "导出卡带", `正在打包 ${manifestAssets.length} 个运行时素材。`);
      const cartridge = await exportEditorCartridge(exportInput);
      if (!ownsPreview()) throw new Error("预览所属工程已切换");
      if (isTauriRuntime() && cartridge.blob.size > LEGACY_GAMECLI_PREVIEW_MAX_BYTES) {
        throw new Error("桌面宿主过旧，请更新后使用快速目录预览；当前大卡带不再通过旧版上传链路启动。");
      }
      updateProgress(62, "卡带生成完成", `临时卡带 ${cartridge.fileName}，大小 ${formatBytes(cartridge.blob.size)}。`);
      addLog(`临时卡带已生成：${cartridge.fileName}（${formatBytes(cartridge.blob.size)}）。`, "success");

      const result = await openGameCliPreview({
        cartridge: cartridge.blob,
        fileName: cartridge.fileName,
        previewOptions,
        onProgress: (event) => {
          const mappedPercent = event.phase === "upload" || event.phase === "legacy"
            ? 66 + ((event.percent ?? 0) * 0.24)
            : event.phase === "launch"
              ? 92 + (((event.percent ?? 0) / 100) * 8)
              : 70 + (((event.percent ?? 0) / 100) * 20);
          updateProgress(mappedPercent, event.phase === "launch" ? "启动 GameCLI" : "传输预览卡带", event.message);
          addLog(event.message);
        },
      });
      setMessage(warnings.length > 0 ? `${result.message}\n${warnings.join("\n")}` : result.message);
      updateProgress(100, "预览已启动", result.message, "success");
      addLog(result.message, "success");
    } catch (error) {
      if (!ownsPreview()) {
        if (lifetime === lifetimeRef.current) {
          updateProgress(0, "预览已取消", "工程已切换，请重新启动预览。", "idle");
          setMessage(undefined);
          setLogs([]);
        }
        return;
      }
      reportFrontendError("editor.preview", error, { operation: "open" });
      const validationFailure = error instanceof CartridgeValidationError;
      const detail = validationFailure
        ? `发现 ${error.issues.length} 项校验问题，请按下方编号查看位置。`
        : errorText(error, "GameCLI 预览启动失败。");
      if (validationFailure) setDiagnostics(error.issues);
      setMessage(detail);
      updateProgress(0, "预览失败", detail, "error");
      addLog(detail, "error");
      setNotice({
        tone: "error",
        message: "GameCLI 预览启动失败",
        source: "GameCLI Preview",
        detail,
        error,
        action: validationFailure
          ? "按预览详情中的场景和事件序号修正素材，再重试。"
          : "确认正在使用 AgentVN 桌面版；检查 GameCLI 是否已构建，或设置 AGENTVN_GAMECLI_EXE 指向可执行文件。",
        context: {
          selectedNodeId,
          entrySceneId: previewScript?.entry_scene_id,
          commandCount: previewScript?.scenes.reduce((total, scene) => total + scene.commands.length, 0),
        },
      });
    } finally {
      if (lifetime === lifetimeRef.current) endOperation();
    }
  }

  async function closePreview() {
    if (!beginOperation("close")) return;
    updateProgress(0, "正在关闭游戏窗口", "等待窗口关闭确认。");
    try {
      await closeGameCliPreview();
      setMessage("已关闭 GameCLI 预览。");
      updateProgress(0, "等待预览", "已关闭预览窗口，可重新启动。", "idle");
      addLog("已请求关闭 GameCLI 预览。");
    } catch (error) {
      reportFrontendError("editor.preview", error, { operation: "close" });
      const detail = errorText(error, "关闭预览失败。");
      setMessage(detail);
      updateProgress(0, "关闭失败", detail, "error");
      addLog(detail, "error");
      setNotice({
        tone: "error",
        message: "GameCLI 预览关闭失败",
        source: "GameCLI Preview",
        detail,
        error,
        action: "如果当前不是桌面版，请手动关闭 GameCLI；如果是桌面版，检查预览进程是否已经退出。",
        context: { selectedNodeId: useEditorStore.getState().selectedNodeId },
      });
    } finally {
      endOperation();
    }
  }

  return (
    <section className="advanced-card gamecli-preview-card preview-launch-panel" data-testid="preview-launch-panel" aria-busy={busy}>
      <header className="preview-launch-header">
        <div><h3>独立游戏预览</h3></div>
        {onBack && <button type="button" data-help-key="preview.back" disabled={busy} onClick={onBack}>返回编辑</button>}
      </header>
      <div className="preview-launch-body">
      <dl className="preview-launch-summary">
        <div><dt>工程</dt><dd>{project.title}</dd></div>
        <div><dt>入口场景</dt><dd>{entryTitle}</dd></div>
        <div><dt>素材</dt><dd>{project.assetManifest.length} 个</dd></div>
      </dl>
      <p className="preview-launch-hint">预览使用当前草稿，不覆盖已保存工程。</p>
      <label className="preview-gallery-option" title="仅影响本次预览，不改变正式游戏的画廊进度。">
        <input data-help-key="preview.unlockGallery" type="checkbox" checked={unlockAllGallery} disabled={busy}
          onChange={(event) => setUnlockAllGallery(event.target.checked)} />
        <span>直接解锁全部画廊</span>
      </label>
      <p className="preview-launch-hint" data-testid="preview-window-status" role="status">
        外部窗口：{windowStatus === "running" ? "运行中" : windowStatus === "closed" ? "已关闭" : windowStatus === "unknown" ? "状态未知，正在重新检查" : "正在检查"}
      </p>
      <section className={`gamecli-preview-progress is-${progress.tone}`} aria-live="polite" aria-label="GameCLI 预览生成进度">
        <div className="gamecli-preview-progress-header">
          <strong>{progress.label}</strong>
          <span>{progress.percent}%</span>
        </div>
        <div className="gamecli-preview-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
          <span style={{ width: `${progress.percent}%` }} />
        </div>
        <p>{progress.detail}</p>
      </section>
      {logs.length > 0 && <section className="gamecli-preview-log" aria-label="GameCLI 预览日志">
        <header>
          <strong>预览日志</strong>
          <button type="button" data-help-key="preview.clear-log" onClick={() => setLogs([])} disabled={busy || logs.length === 0}>
            清空日志
          </button>
        </header>
        <ol>
          {logs.map((item) => (
              <li key={item.id} className={`is-${item.tone}`}>
                <time>{item.time}</time>
                <span>{item.message}</span>
              </li>
          ))}
        </ol>
      </section>}
      {message && (
        <section className="gamecli-preview-detail" aria-label="GameCLI 预览详情">
          <strong>预览详情</strong>
          <p>{message}</p>
          {diagnostics.length > 0 && (
            <ol className="gamecli-preview-issues" aria-label="预览校验问题">
              {diagnostics.map((issue, index) => (
                <li key={`${issue.code}-${index}`}>{issue.message}</li>
              ))}
            </ol>
          )}
        </section>
      )}
      <details className="preview-launch-maintenance" onKeyDown={event => {
        if (event.key !== "Escape" || busy || !event.currentTarget.open) return;
        event.stopPropagation();
        event.preventDefault();
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus({ preventScroll: true });
      }}>
        <summary data-help-key="preview.reloadOptions">工程重载</summary>
        <p>将以已保存的后端状态替换当前编辑草稿，请先保存改动。</p>
        <button type="button" data-help-key="preview.reload-project" onClick={() => void reloadProjectFromBackend()} disabled={busy}>
          从后端重载工程
        </button>
      </details>
      </div>
      <footer className="preview-launch-actions">
        <button className="preview-launch-primary" type="button" data-help-key="preview.open" onClick={() => void syncPreview()} disabled={busy}>
          {operation === "reload" ? "正在重载工程…" : operation === "close" ? "正在关闭窗口…" :
            operation === "open" ? "正在准备预览…" : progress.label === "预览失败" ? "重试 GameCLI 预览" : "启动 GameCLI 预览"}
        </button>
        {operation === "reload" ? <button type="button" onClick={() => reloadRef.current?.abort()}>取消重载</button> :
        <button type="button" data-help-key="preview.close" onClick={() => void closePreview()} disabled={busy || windowStatus === "closed" || windowStatus === "checking"}>
          关闭游戏窗口
        </button>}
        {busy && <span role="status">操作结束后可切换工作区</span>}
      </footer>
    </section>
  );
}
