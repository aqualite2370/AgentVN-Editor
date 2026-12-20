import "./App.css";
import stationRain from "../assets/station-rain.webp?inline";
import { buildProjectAssetPath } from "../utils/projectAssets";
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine } from "lucide-react";
import { BackendProjectImportUnavailableError, backendClient } from "../api/backendClient";
import type { ProjectSummary, SharedEditorState, SharedProjectGraphState } from "../api/types";
import { AppErrorBoundary } from "../components/common/AppErrorBoundary";
import { reportFrontendError } from "../../../shared/logging/frontendErrorLogger";
import { HoverHelpLayer } from "../components/common/HoverHelpLayer";
import { NovelProcessTaskWorkbench } from "../components/novel-import/NovelProcessTaskWorkbench";
import { ProjectHome, type RecentProjectRecord } from "../components/project/ProjectHome";
import { hydrateApiKeys } from "../providers/apiKeyStorage";
import { hydrateProviderState } from "../providers/providerRegistry";
import { useEditorStore } from "../store/editorStore";
import { useNovelImportStore } from "../store/novelImportStore";
import { useProjectStore } from "../store/projectStore";
import { useThemeStore } from "../store/themeStore";
import type { NovelPersistenceState } from "../novel-import/types";
import type { EditorProjectFile } from "../types/nodes";
import { createBrowserDraftBuilder, embeddedProjectPayloadImportLimitBytes, stripEmbeddedAssetPayloadsFromProject } from "../utils/embeddedAssetPayloads";
import { parseProjectFile } from "../utils/projectImport";
import { writeProjectBackupIfChanged } from "../utils/projectTimeline";
import { ProjectEntryLoadingOverlay } from "./ProjectEntryLoadingOverlay";
import { ProjectLibrary, ProjectEntryBoundary, useProjectTransition } from "./ProjectTransition";
import { hydrateEditorFromProject as hydrateEditorFromProjectShared } from "./projectHydration";
import { installNativeInteractionGuards } from "../../../shared/ui/nativeInteractionGuards";
import { EditorUpdateDialog } from "../updates/EditorUpdateDialog";
import type { EditorUpdate } from "../updates/officialRelease";
import { checkForEditorUpdate, checkForStartupUpdate, isStartupUpdateIgnored, startupUpdateBudgetMs } from "../updates/startupUpdate";
import { captureStartupRose, captureUpdateButton, type UpdateOrigin } from "../updates/updateParticles";

const VisualNovelEditor = lazy(() =>
  import("../components/editor/VisualNovelEditor").then((module) => ({ default: module.VisualNovelEditor }))
);

const recentProjectsKey = "agentvn.recentProjects";
const currentDraftKey = "agentvn.currentProjectDraft";
const legacyProviderConnectionsKey = "agentvn.providerConnections";
const legacyProviderModelsKey = "agentvn.providerModels";
const legacyProviderSelectionsKey = "agentvn.providerSelections";
const legacyProviderSecretsKey = "agentvn.providerSecrets";
const legacyEditorStoreKey = "agentvn.editor";
const legacyProjectStoreKey = "agentvn.project";
const reducedMotionTransitionMs = 520;
const projectEntryMinLoadingMs = 1050;
const projectEntryClosingMs = 1120;
const DEFAULT_BACKEND_BASE_URL = import.meta.env.VITE_BACKEND_URL ?? "http://127.0.0.1:8278";
const legacyProjectStorageMaxChars = 16 * 1024 * 1024;
const browserProjectStorageMaxChars = 12 * 1024 * 1024;
type EntryOverlayState = "idle" | "loading" | "ready" | "closing";

function sanitizeLegacyEditorSettings(settings?: Record<string, unknown>): Record<string, unknown> {
  if (!settings) return {};
  const { backendBaseUrl: _backendBaseUrl, runtimeShellUrl: _runtimeShellUrl, ...rest } = settings as Record<string, unknown>;
  return rest;
}

function readJsonFromLocalStorage<T>(key: string, options: { maxChars?: number } = {}): T | undefined {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return undefined;
    if (options.maxChars && raw.length > options.maxChars) return undefined;
    const parsed = JSON.parse(raw) as T | { state?: T };
    if (parsed && typeof parsed === "object" && "state" in parsed && parsed.state) {
      return parsed.state;
    }
    return parsed as T;
  } catch (error) {
    reportFrontendError("editor.local-storage", error, { operation: "read", key });
    return undefined;
  }
}

function writeJsonToLocalStorage(key: string, value: unknown, options: { maxChars?: number } = {}): void {
  try {
    const serialized = JSON.stringify(value);
    if (options.maxChars && serialized.length > options.maxChars) {
      reportFrontendError("editor.local-storage", new Error("Local storage payload exceeds safety limit"), {
        operation: "write",
        key,
        chars: serialized.length,
        maxChars: options.maxChars,
      });
      return;
    }
    window.localStorage.setItem(key, serialized);
  } catch (error) {
    reportFrontendError("editor.local-storage", error, { operation: "write", key });
    // Local storage is only a fallback; quota/security errors must not block the editor.
  }
}

function projectForBrowserStorage(project: EditorProjectFile): EditorProjectFile {
  return stripEmbeddedAssetPayloadsFromProject(project);
}

function recentProjectRecordForBrowserStorage(record: RecentProjectRecord): RecentProjectRecord {
  return {
    ...record,
    project: record.project ? projectForBrowserStorage(record.project) : undefined,
  };
}

function recentProjectsForBrowserStorage(records: RecentProjectRecord[]): RecentProjectRecord[] {
  return records.map(recentProjectRecordForBrowserStorage);
}

function writeCurrentDraftToLocalStorage(projectFile?: EditorProjectFile): void {
  if (!projectFile) return;
  writeJsonToLocalStorage(currentDraftKey, projectForBrowserStorage(projectFile), { maxChars: browserProjectStorageMaxChars });
}

function removeCurrentDraftFromLocalStorage(): void {
  try {
    window.localStorage.removeItem(currentDraftKey);
  } catch (error) {
    reportFrontendError("editor.local-storage", error, { operation: "remove", key: currentDraftKey });
  }
}

function writeRecentProjectsToLocalStorage(records: RecentProjectRecord[]): void {
  writeJsonToLocalStorage(recentProjectsKey, recentProjectsForBrowserStorage(records), { maxChars: browserProjectStorageMaxChars });
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function EditorRouteFallback() {
  return (
    <div className="editor-route-loading" role="status" aria-live="polite">
      <strong>正在载入编辑器</strong>
    </div>
  );
}

function buildDraftFromSharedState(state: Pick<SharedEditorState, "project_graph" | "project_metadata">): EditorProjectFile | undefined {
  const graph = state.project_graph;
  const metadata = state.project_metadata ?? {};
  if (!Array.isArray(graph?.nodes) || graph.nodes.length === 0) return undefined;
  return {
    schema_version: metadata.schemaVersion ?? "1.0.0",
    project_id: metadata.projectId ?? "project_local",
    title: metadata.title ?? "未命名视觉小说",
    author: metadata.author ?? "",
    nodes: graph.nodes,
    edges: graph.edges,
    viewport: graph.viewport,
    memory_mode: graph.memoryMode,
    asset_manifest: Array.isArray(metadata.assetManifest) ? metadata.assetManifest : [],
    editor_settings: metadata.settings ?? {},
    created_at: metadata.createdAt ?? new Date().toISOString(),
    updated_at: metadata.updatedAt ?? new Date().toISOString(),
  };
}

function toRecentProjectRecords(projects: EditorProjectFile[]): RecentProjectRecord[] {
  return projects.map((project) => ({
    project_id: project.project_id,
    title: project.title,
    author: project.author,
    created_at: project.created_at,
    updated_at: project.updated_at,
    node_count: project.nodes.length,
    edge_count: project.edges.length,
    schema_version: project.schema_version,
    has_detail: true,
    project,
  }));
}

function summaryToRecentProjectRecord(summary: ProjectSummary): RecentProjectRecord {
  return {
    project_id: summary.project_id,
    title: summary.title,
    author: summary.author,
    created_at: summary.created_at,
    updated_at: summary.updated_at,
    node_count: summary.node_count,
    edge_count: summary.edge_count,
    size_bytes: summary.size_bytes,
    size_source: summary.size_source ?? "unknown",
    schema_version: summary.schema_version,
    has_detail: summary.has_detail,
    cover_asset_path: summary.cover_asset_path,
  };
}

function projectToRecentProjectRecord(project: EditorProjectFile): RecentProjectRecord {
  return toRecentProjectRecords([project])[0];
}

function normalizeRecentProjects(projects: RecentProjectRecord[], currentDraft?: EditorProjectFile): RecentProjectRecord[] {
  const records = projects.map((record) => ({ ...record }));
  if (!currentDraft) return records;
  const existingRecord = records.find((item) => item.project_id === currentDraft.project_id);
  const currentRecord = {
    ...projectToRecentProjectRecord(currentDraft),
    size_bytes: existingRecord?.size_bytes,
    size_source: existingRecord?.size_source,
    cover_asset_path: existingRecord?.cover_asset_path,
  };
  return [currentRecord, ...records.filter((item) => item.project_id !== currentDraft.project_id)];
}

function mergeRecentProjectRecords(primary: RecentProjectRecord[], fallback: RecentProjectRecord[]): RecentProjectRecord[] {
  const seen = new Set<string>();
  const merged: RecentProjectRecord[] = [];
  for (const record of [...primary, ...fallback]) {
    if (!record.project_id || seen.has(record.project_id)) continue;
    seen.add(record.project_id);
    merged.push(record);
  }
  return merged;
}

function hydrateNovelImportFromProject(projectFile?: EditorProjectFile): void {
  useNovelImportStore.getState().hydratePersistence(projectFile?.editor_settings?.novelPersistence as NovelPersistenceState | undefined);
}

function projectImportStatus(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const rejected = /PROJECT_IMPORT_INVALID\/[a-z_]+:\s*(.+)$/u.exec(message);
  return rejected ? `导入失败：${rejected[1]}` : message;
}

function migrateLegacyState(remote: SharedEditorState, migrateProjects: boolean): Partial<SharedEditorState> {
  const payload: Partial<SharedEditorState> = {};

  const legacyProviderConnections = remote.provider_connections.length === 0
    ? readJsonFromLocalStorage<SharedEditorState["provider_connections"]>(legacyProviderConnectionsKey)
    : undefined;
  if (remote.provider_connections.length === 0 && Array.isArray(legacyProviderConnections) && legacyProviderConnections.length > 0) {
    payload.provider_connections = legacyProviderConnections;
  }
  const legacyProviderModels = remote.provider_models.length === 0
    ? readJsonFromLocalStorage<SharedEditorState["provider_models"]>(legacyProviderModelsKey)
    : undefined;
  if (remote.provider_models.length === 0 && Array.isArray(legacyProviderModels) && legacyProviderModels.length > 0) {
    payload.provider_models = legacyProviderModels;
  }
  const legacyProviderSelections = Object.keys(remote.provider_selections).length === 0
    ? readJsonFromLocalStorage<SharedEditorState["provider_selections"]>(legacyProviderSelectionsKey)
    : undefined;
  if (Object.keys(remote.provider_selections).length === 0 && legacyProviderSelections) {
    payload.provider_selections = legacyProviderSelections;
  }
  const legacyProviderSecrets = Object.keys(remote.provider_secrets).length === 0
    ? readJsonFromLocalStorage<Record<string, string>>(legacyProviderSecretsKey)
    : undefined;
  if (Object.keys(remote.provider_secrets).length === 0 && legacyProviderSecrets) {
    payload.provider_secrets = legacyProviderSecrets;
  }

  if (migrateProjects && remote.project_graph.nodes.length === 0) {
    const legacyCurrentDraft = readJsonFromLocalStorage<EditorProjectFile>(currentDraftKey, { maxChars: legacyProjectStorageMaxChars });
    if (legacyCurrentDraft) {
      payload.project_graph = {
        nodes: legacyCurrentDraft.nodes,
        edges: legacyCurrentDraft.edges,
        viewport: legacyCurrentDraft.viewport,
        memoryMode: legacyCurrentDraft.memory_mode,
      };
      payload.project_metadata = {
        projectId: legacyCurrentDraft.project_id,
        title: legacyCurrentDraft.title,
        author: legacyCurrentDraft.author,
        createdAt: legacyCurrentDraft.created_at,
        updatedAt: legacyCurrentDraft.updated_at,
        assetManifest: legacyCurrentDraft.asset_manifest,
        settings: sanitizeLegacyEditorSettings(legacyCurrentDraft.editor_settings),
      };
    } else {
      const legacyEditorStore = readJsonFromLocalStorage<{
        nodes?: EditorProjectFile["nodes"];
        edges?: EditorProjectFile["edges"];
        viewport?: EditorProjectFile["viewport"];
        memoryMode?: SharedProjectGraphState["memoryMode"];
      }>(legacyEditorStoreKey, { maxChars: legacyProjectStorageMaxChars });
      const legacyProjectStore = legacyEditorStore ? readJsonFromLocalStorage<{
        projectId?: string;
        title?: string;
        author?: string;
        createdAt?: string;
        updatedAt?: string;
        assetManifest?: unknown[];
        settings?: Record<string, unknown>;
        schemaVersion?: string;
        editorVersion?: string;
      }>(legacyProjectStoreKey, { maxChars: legacyProjectStorageMaxChars }) : undefined;
      if (legacyEditorStore) {
        payload.project_graph = {
          nodes: legacyEditorStore.nodes ?? [],
          edges: legacyEditorStore.edges ?? [],
          viewport: legacyEditorStore.viewport ?? { x: 0, y: 0, zoom: 1 },
          memoryMode: legacyEditorStore.memoryMode ?? "hybrid",
        };
        payload.project_metadata = {
          projectId: legacyProjectStore?.projectId ?? "project_local",
          title: legacyProjectStore?.title ?? "未命名视觉小说",
          author: legacyProjectStore?.author ?? "",
          createdAt: legacyProjectStore?.createdAt,
          updatedAt: legacyProjectStore?.updatedAt,
          assetManifest: legacyProjectStore?.assetManifest ?? [],
          settings: sanitizeLegacyEditorSettings(legacyProjectStore?.settings),
          schemaVersion: legacyProjectStore?.schemaVersion,
          editorVersion: legacyProjectStore?.editorVersion,
        };
      }
    }
  }

  const legacyRecentProjects = migrateProjects && remote.recent_projects.length === 0
    ? readJsonFromLocalStorage<RecentProjectRecord[]>(recentProjectsKey, { maxChars: legacyProjectStorageMaxChars })
    : undefined;
  if (remote.recent_projects.length === 0 && Array.isArray(legacyRecentProjects) && legacyRecentProjects.length > 0) {
    payload.recent_projects = legacyRecentProjects
      .map((item) => item.project)
      .filter((project): project is EditorProjectFile => Boolean(project));
  }

  return payload;
}

export function App() {
  const newSceneGeneration = useRef<number | undefined>(undefined);
  const [recentProjects, setRecentProjects] = useState<RecentProjectRecord[]>([]);
  const [currentDraft, setCurrentDraft] = useState<EditorProjectFile | undefined>();
  const buildDraft = useRef<ReturnType<typeof createBrowserDraftBuilder> | undefined>(undefined);
  const [homeStatus, setHomeStatus] = useState<string>();
  const transition = useProjectTransition((error) => {
    reportFrontendError("editor.project", error, { operation: "prepare-editor" });
    setHomeStatus(`无法进入编辑台。${error.message}`);
  });
  const { screen, phase } = transition;
  const [homeHydrationOverlayState, setHomeHydrationOverlayState] = useState<EntryOverlayState>("loading");
  const [startupCycleReady, setStartupCycleReady] = useState(false);
  const [updateCheckSettled, setUpdateCheckSettled] = useState(false);
  const [editorUpdate, setEditorUpdate] = useState<EditorUpdate>();
  const [updateOrigin, setUpdateOrigin] = useState<UpdateOrigin>();
  const [manualUpdateStatus, setManualUpdateStatus] = useState<"checking" | "current" | "failed">();
  const startupLoader = useRef<HTMLDivElement>(null);
  const updateButton = useRef<HTMLButtonElement>(null);
  const manualUpdateStarted = useRef(false);
  const manualUpdateInFlight = useRef(false);
  const returnUpdateFocus = useRef(false);
  const getUpdateButton = useCallback(() => updateButton.current, []);
  const dismissUpdate = useCallback(() => {
    returnUpdateFocus.current = true;
    setUpdateOrigin(undefined);
  }, []);
  const [homeBusyMessage, setHomeBusyMessage] = useState<string>();
  const [backendEndpointReady, setBackendEndpointReady] = useState(false);
  const [supportsNativeProjectPicker, setSupportsNativeProjectPicker] = useState(false);
  const [didHydrate, setDidHydrate] = useState(false);
  const homeActionInFlight = useRef(false);
  const homeHydrationStartedAtRef = useRef(typeof performance === "undefined" ? 0 : performance.now());
  const themeTone = useThemeStore((state) => state.themeTone);
  const project = useProjectStore();
  const draftSettings = useMemo(() => ({ ...project.settings }), [project.settings]);
  const nodes = useEditorStore((state) => state.nodes);
  const edges = useEditorStore((state) => state.edges);
  const viewport = useEditorStore((state) => state.viewport);
  const memoryMode = useEditorStore((state) => state.memoryMode);
  const importProject = useEditorStore((state) => state.importProject);
  const exportProject = useEditorStore((state) => state.exportProject);
  const resetGraph = useEditorStore((state) => state.resetGraph);

  useEffect(() => installNativeInteractionGuards(document), []);

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) {
      backendClient.setBaseUrl(DEFAULT_BACKEND_BASE_URL);
      setBackendEndpointReady(true);
      return;
    }
    let active = true;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<string[]>("get_native_capabilities"))
      .then((capabilities) => {
        if (!active) return;
        setSupportsNativeProjectPicker(capabilities.includes("project-import-ticket-v1"));
        const backendCapability = capabilities.find((item) => item.startsWith("backend-base-url="));
        backendClient.setBaseUrl(backendCapability?.slice("backend-base-url=".length) || DEFAULT_BACKEND_BASE_URL);
        setBackendEndpointReady(true);
      })
      .catch(() => {
        if (!active) return;
        setSupportsNativeProjectPicker(false);
        backendClient.setBaseUrl(DEFAULT_BACKEND_BASE_URL);
        setBackendEndpointReady(true);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = themeTone;
  }, [themeTone]);

  useEffect(() => {
    if (!backendEndpointReady) return;
    let mounted = true;

    const localDraft = readJsonFromLocalStorage<EditorProjectFile>(currentDraftKey, { maxChars: legacyProjectStorageMaxChars });
    const localRecentProjects = readJsonFromLocalStorage<RecentProjectRecord[]>(recentProjectsKey, { maxChars: legacyProjectStorageMaxChars });
    if (localDraft) {
      hydrateEditorFromProjectShared(localDraft);
      setCurrentDraft(localDraft);
    }
    if (Array.isArray(localRecentProjects)) {
      setRecentProjects(normalizeRecentProjects(localRecentProjects, localDraft));
    }

    async function loadSharedState() {
      const loaded = await backendClient.loadProjectState({ includeProject: false, includeRecentProjects: false });
      if (!mounted) return;
      if (!loaded) {
        setDidHydrate(true);
        return;
      }
      // Keys are restored only through an explicit no-store request, never a
      // normal project-state response that Chromium could retain on disk.
      const providerSecrets = await backendClient.loadProviderSecrets();
      if (!mounted) return;
      const existingCatalog = await backendClient.loadProjectCatalog();
      if (!mounted) return;
      // The lightweight state response deliberately omits project data.
      // Its empty placeholders are not evidence that the database is empty:
      // replaying stale browser snapshots here overwrites saved layouts.
      const migrationPayload = migrateLegacyState({ ...loaded, provider_secrets: providerSecrets }, existingCatalog.length === 0);
      const hasMigration = Object.keys(migrationPayload).length > 0;
      const sharedState = hasMigration ? await backendClient.saveProjectState(migrationPayload) : loaded;
      if (!mounted) return;

      hydrateProviderState(sharedState);
      hydrateApiKeys(migrationPayload.provider_secrets ?? providerSecrets);

      const draft = buildDraftFromSharedState(sharedState);
      if (draft) {
        hydrateEditorFromProjectShared(draft);
        setCurrentDraft(draft);
      }
      const catalog = hasMigration ? await backendClient.loadProjectCatalog() : existingCatalog;
      if (!mounted) return;
      const catalogRecords = catalog.map(summaryToRecentProjectRecord);
      const sharedRecentRecords = Array.isArray(sharedState.recent_projects)
        ? toRecentProjectRecords(sharedState.recent_projects)
        : [];
      const nextRecentProjects = normalizeRecentProjects(mergeRecentProjectRecords(catalogRecords, sharedRecentRecords), draft);
      setRecentProjects(nextRecentProjects);
      writeRecentProjectsToLocalStorage(nextRecentProjects);
      setDidHydrate(true);
    }

    void loadSharedState().catch((error) => {
      reportFrontendError("editor.project", error, { operation: "hydrate-shared-state" });
      if (mounted) setHomeStatus("后端暂不可用，当前显示本机缓存项目。");
      if (mounted) setDidHydrate(true);
    });
    return () => {
      mounted = false;
    };
  }, [backendEndpointReady]);

  const isHomeHydrationOverlayVisible = homeHydrationOverlayState !== "idle";
  useEffect(() => {
    if (!didHydrate || homeHydrationOverlayState !== "loading") return;
    const elapsedMs = performance.now() - homeHydrationStartedAtRef.current;
    const timer = window.setTimeout(
      () => setHomeHydrationOverlayState("ready"),
      Math.max(0, projectEntryMinLoadingMs - elapsedMs)
    );
    return () => window.clearTimeout(timer);
  }, [didHydrate, homeHydrationOverlayState]);

  useEffect(() => {
    if (homeHydrationOverlayState !== "closing") return;
    const closingMs = prefersReducedMotion() ? reducedMotionTransitionMs : projectEntryClosingMs;
    const timer = window.setTimeout(() => setHomeHydrationOverlayState("idle"), closingMs);
    return () => window.clearTimeout(timer);
  }, [homeHydrationOverlayState]);

  useEffect(() => {
    let mounted = true;
    const deadline = window.setTimeout(() => setUpdateCheckSettled(true), startupUpdateBudgetMs);
    void checkForStartupUpdate().then((result) => {
      if (!mounted) return;
      window.clearTimeout(deadline);
      if (!manualUpdateStarted.current && result.status === "checked") setEditorUpdate(result.update);
      setUpdateCheckSettled(true);
    });
    return () => {
      mounted = false;
      window.clearTimeout(deadline);
    };
  }, []);

  useLayoutEffect(() => {
    if (homeHydrationOverlayState !== "ready" || !startupCycleReady || !updateCheckSettled) return;
    if (editorUpdate && !isStartupUpdateIgnored(editorUpdate)) {
      const rose = startupLoader.current?.querySelector<SVGSVGElement>(".rose-two-loader");
      setUpdateOrigin(captureStartupRose(rose ?? undefined));
      setHomeHydrationOverlayState("idle");
    } else {
      setHomeHydrationOverlayState("closing");
    }
  }, [editorUpdate, homeHydrationOverlayState, startupCycleReady, updateCheckSettled]);

  useLayoutEffect(() => {
    if (!updateOrigin && returnUpdateFocus.current) {
      returnUpdateFocus.current = false;
      updateButton.current?.focus({ preventScroll: true });
    }
  }, [updateOrigin]);

  useEffect(() => {
    if (!didHydrate || screen !== "editor") {
      buildDraft.current = undefined;
      return;
    }
    buildDraft.current ??= createBrowserDraftBuilder();
    const snapshot = exportProject({
      projectId: project.projectId,
      title: project.title,
      author: project.author,
      assetManifest: project.assetManifest,
      editorSettings: draftSettings,
      createdAt: project.createdAt,
    });
    setCurrentDraft(buildDraft.current(snapshot, useEditorStore.getState().projectLoadGeneration));
  }, [
    didHydrate,
    nodes,
    edges,
    viewport,
    memoryMode,
    screen,
    project.projectId,
    project.title,
    project.author,
    project.assetManifest,
    draftSettings,
    project.createdAt,
    exportProject,
  ]);

  async function refreshProjectCatalog({
    currentProject,
    fallbackRecords = recentProjects,
    useCurrentDraftFallback = true,
  }: {
    currentProject?: EditorProjectFile;
    fallbackRecords?: RecentProjectRecord[];
    useCurrentDraftFallback?: boolean;
  } = {}): Promise<RecentProjectRecord[]> {
    const projectToKeep = currentProject ?? (useCurrentDraftFallback ? currentDraft : undefined);
    try {
      const catalog = await backendClient.loadProjectCatalog();
      const records = normalizeRecentProjects(catalog.map(summaryToRecentProjectRecord), projectToKeep);
      setRecentProjects(records);
      writeRecentProjectsToLocalStorage(records);
      return records;
    } catch (error) {
      reportFrontendError("editor.project", error, { operation: "refresh-catalog" });
      const records = normalizeRecentProjects(fallbackRecords, projectToKeep);
      setRecentProjects(records);
      writeRecentProjectsToLocalStorage(records);
      setHomeStatus("后端暂不可用，已保留本机项目列表。");
      return records;
    }
  }

  async function rememberProject(
    projectFile?: EditorProjectFile,
    backupTrigger = "return_home",
    sourceSizeBytes?: number,
    onSaveError?: () => void,
  ): Promise<RecentProjectRecord[]> {
    const snapshot = projectFile ?? exportProject({
      projectId: project.projectId,
      title: project.title,
      author: project.author,
      assetManifest: project.assetManifest,
      editorSettings: { ...project.settings },
      createdAt: project.createdAt,
    });
    const browserSafeSnapshot = projectForBrowserStorage(snapshot);
    const next = normalizeRecentProjects(recentProjects, browserSafeSnapshot);
    setCurrentDraft(browserSafeSnapshot);
    setRecentProjects(next);
    writeCurrentDraftToLocalStorage(snapshot);
    writeRecentProjectsToLocalStorage(next);
    const persistedSnapshot = await backendClient.saveProject(snapshot, { sourceSizeBytes }).catch((error) => {
      reportFrontendError("editor.project", error, {
        operation: "save-project",
        projectId: snapshot.project_id,
      });
      onSaveError?.();
      return browserSafeSnapshot;
    });
    return await rememberPersistedProject(persistedSnapshot, backupTrigger);
  }

  async function rememberPersistedProject(
    persistedSnapshot: EditorProjectFile,
    backupTrigger = "return_home"
  ): Promise<RecentProjectRecord[]> {
    const browserSafeSnapshot = projectForBrowserStorage(persistedSnapshot);
    const next = normalizeRecentProjects(recentProjects, browserSafeSnapshot);
    setCurrentDraft(browserSafeSnapshot);
    setRecentProjects(next);
    writeCurrentDraftToLocalStorage(persistedSnapshot);
    writeRecentProjectsToLocalStorage(next);
    await writeProjectBackupIfChanged(persistedSnapshot, backupTrigger).catch((error) => {
      reportFrontendError("editor.timeline", error, {
        operation: "automatic-backup",
        projectId: persistedSnapshot.project_id,
        trigger: backupTrigger,
      });
    });
    return await refreshProjectCatalog({ currentProject: persistedSnapshot });
  }

  function beginHomeAction(message: string): boolean {
    if (!didHydrate || transition.active || homeActionInFlight.current) return false;
    homeActionInFlight.current = true;
    setHomeStatus(undefined);
    setHomeBusyMessage(message);
    return true;
  }

  function endHomeAction() {
    homeActionInFlight.current = false;
    setHomeBusyMessage(undefined);
  }

  async function deleteProject(record: RecentProjectRecord) {
    if (!beginHomeAction(`正在删除「${record.title || "未命名视觉小说"}」…`)) return;

    const previousRecentProjects = recentProjects;
    const previousCurrentDraft = currentDraft;
    const nextRecentProjects = previousRecentProjects.filter((item) => item.project_id !== record.project_id);
    const isCurrentDraft = previousCurrentDraft?.project_id === record.project_id;
    const isActiveProject = project.projectId === record.project_id;

    setRecentProjects(nextRecentProjects);
    writeRecentProjectsToLocalStorage(nextRecentProjects);
    if (isCurrentDraft) setCurrentDraft(undefined);

    try {
      await backendClient.deleteProject(record.project_id);

      if (isCurrentDraft) removeCurrentDraftFromLocalStorage();
      if (isActiveProject) {
        project.createProject({ title: "未命名视觉小说", author: "" });
        resetGraph();
        hydrateNovelImportFromProject(undefined);
      }
      await refreshProjectCatalog({
        currentProject: isCurrentDraft ? undefined : previousCurrentDraft,
        fallbackRecords: nextRecentProjects,
        useCurrentDraftFallback: false,
      });
      setHomeStatus(`已删除项目：${record.title || "未命名视觉小说"}`);
    } catch (error) {
      reportFrontendError("editor.project", error, {
        operation: "delete-project",
        projectId: record.project_id,
      });
      setRecentProjects(previousRecentProjects);
      writeRecentProjectsToLocalStorage(previousRecentProjects);
      if (isCurrentDraft && previousCurrentDraft) {
        setCurrentDraft(previousCurrentDraft);
        writeCurrentDraftToLocalStorage(previousCurrentDraft);
      }
      const detail = error instanceof Error ? error.message : String(error);
      setHomeStatus(`删除失败，项目已保留：${detail}`);
    } finally {
      endHomeAction();
    }
  }

  async function createProject() {
    if (!beginHomeAction("正在新建项目…")) return;
    try {
      await transition.begin();
      const archivedRecentProjects = currentDraft
        ? await rememberProject(currentDraft, "new_project")
        : recentProjects;
      project.createProject({ title: "未命名视觉小说", author: "" });
      // Only a new project owns this asset. Never resolve missing assets in
      // imported projects by guessing from a matching filename or id.
      project.setAssetManifest([{
        asset_id: "station_rain",
        asset_type: "background",
        metadata: {
          display_name: "雨夜车站", filename: "station-rain.webp", source: "bundled",
          project_path: buildProjectAssetPath("background", "station_rain", "station-rain.webp"),
          width: 1600, height: 900, mime_type: "image/webp",
          data_url: stationRain, size_bytes: atob(stationRain.split(",")[1]).length,
        },
      }]);
      resetGraph();
      hydrateNovelImportFromProject(undefined);
      const nextProject = useProjectStore.getState();
      const nextEditor = useEditorStore.getState();
      const nextDraft = nextEditor.exportProject({
        projectId: nextProject.projectId,
        title: nextProject.title,
        author: nextProject.author,
        assetManifest: nextProject.assetManifest,
        editorSettings: { ...nextProject.settings },
        createdAt: nextProject.createdAt,
      });
      await backendClient.saveProjectState({
        recent_projects: archivedRecentProjects.map((record) => record.project).filter((projectFile): projectFile is EditorProjectFile => Boolean(projectFile)),
        project_graph: {
          nodes: nextEditor.nodes,
          edges: nextEditor.edges,
          viewport: nextDraft.viewport,
          memoryMode: nextDraft.memory_mode,
        },
        project_metadata: {
          projectId: nextProject.projectId,
          title: nextProject.title,
          author: nextProject.author,
          createdAt: nextProject.createdAt,
          updatedAt: nextProject.updatedAt,
          assetManifest: nextProject.assetManifest,
          settings: { ...nextProject.settings },
        },
      });
      setCurrentDraft(projectForBrowserStorage(nextDraft));
      writeCurrentDraftToLocalStorage(nextDraft);
      const savedDraft = await backendClient.saveProject(nextDraft);
      setCurrentDraft(savedDraft);
      writeCurrentDraftToLocalStorage(savedDraft);
      await refreshProjectCatalog({ currentProject: savedDraft });
      newSceneGeneration.current = nextEditor.projectLoadGeneration;
      transition.open();
    } catch (error) {
      transition.rollback();
      reportFrontendError("editor.project", error, { operation: "create-project" });
      setHomeStatus(error instanceof Error ? error.message : String(error));
    } finally {
      endHomeAction();
    }
  }

  function openDraft() {
    if (!currentDraft) return;
    // The browser draft is a home-screen cache and can predate a successful
    // layout save. Resume through the persisted-project path, just like a
    // catalog entry, instead of importing that stale snapshot into autosave.
    void openProject({ ...projectToRecentProjectRecord(currentDraft), project: undefined });
  }

  async function openProject(record: RecentProjectRecord) {
    const title = record.title || "未命名视觉小说";
    if (!beginHomeAction(`正在打开「${title}」…`)) return;
    try {
      await transition.begin();
      const projectFile = record.project ?? await backendClient.loadProject(record.project_id, true);
      if (projectFile.project_id !== record.project_id) throw new Error("返回的项目与所选项目不一致。");
      importProject(projectFile);
      project.loadProjectMetadata(projectFile);
      hydrateNovelImportFromProject(projectFile);
      setCurrentDraft(projectFile);
      setRecentProjects(normalizeRecentProjects(recentProjects, projectForBrowserStorage(projectFile)));
      transition.open();
    } catch (error) {
      transition.rollback();
      reportFrontendError("editor.project", error, { operation: "open-project", projectId: record.project_id });
      const message = error instanceof Error ? error.message : String(error);
      setHomeStatus(`无法打开「${title}」。${message} 可重试或选择其他项目。`);
    } finally {
      endHomeAction();
    }
  }

  async function finishProjectImport(
    importedProject: EditorProjectFile,
    alreadyPersisted: boolean,
    sourceSizeBytes?: number,
  ) {
    // Import is a commit boundary, unlike ordinary offline draft caching.
    // Never replace the current graph, task session or home cache until the
    // backend has accepted the new project. rememberProject deliberately
    // tolerates save errors for other callers, so it cannot gate this path.
    const savedProject = alreadyPersisted
      ? importedProject
      : await backendClient.saveProject(importedProject, { sourceSizeBytes });
    await rememberPersistedProject(savedProject, "import_project");
    importProject(importedProject);
    /*
     * Browser persistence strips embedded asset payloads by design.  Keep the
     * freshly imported in-memory metadata (including data URLs) for the live
     * preview instead of replacing it with the stripped recent-project copy.
     */
    project.loadProjectMetadata(importedProject);
    hydrateNovelImportFromProject(importedProject);
    setHomeStatus(undefined);
    transition.open();
  }

  async function selectProjectImportFile() {
    if (!beginHomeAction("请选择要导入的 AgentVN 工程文件…")) return;
    let opening = false;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const ticket = await invoke<string | null>("select_project_import_file");
      if (!ticket) {
        setHomeStatus(undefined);
        return;
      }
      opening = true;
      await transition.begin();
      setHomeBusyMessage("正在导入项目并保存素材…");
      let backendProject: EditorProjectFile;
      try {
        backendProject = await backendClient.importProjectTicket(ticket);
      } catch (error) {
        if (error instanceof BackendProjectImportUnavailableError) {
          throw new Error("后端版本不匹配，无法导入工程。请完全退出 AgentVN，重新安装最新版后再试。");
        }
        throw error;
      }
      // The validated endpoint commits only after graph validation and asset
      // hosting. Do not run an independent, possibly divergent gate after commit.
      await finishProjectImport(backendProject, true);
    } catch (error) {
      if (opening) transition.rollback();
      reportFrontendError("editor.project", error, {
        operation: "import-project-ticket",
      });
      setHomeStatus(projectImportStatus(error));
    } finally {
      endHomeAction();
    }
  }

  async function importProjectFile(file: File) {
    if (!beginHomeAction(`正在导入「${file.name}」…`)) return;
    try {
      await transition.begin();
      let importedProject: EditorProjectFile;
      let alreadyPersisted = true;
      const browserRuntime = !("__TAURI_INTERNALS__" in window);
      if (browserRuntime && file.size <= embeddedProjectPayloadImportLimitBytes) {
        // Preserve the browser compatibility parser for smaller projects.
        // Large bundles use the validated upload so ZIP bytes and data URLs do not fill the renderer heap.
        const fallback = await parseProjectFile(file);
        if (fallback.project) {
          importedProject = fallback.project;
          alreadyPersisted = false;
          setHomeBusyMessage("项目已读取，正在保存并准备素材预览…");
        } else {
          if (fallback.invalidProject) throw new Error(fallback.error ?? "工程结构无效，未写入项目库。");
          importedProject = await backendClient.importProjectFile(file);
        }
      } else {
        try {
          importedProject = await backendClient.importProjectFile(file);
        } catch (error) {
          if (!(error instanceof BackendProjectImportUnavailableError) || browserRuntime) throw error;
          alreadyPersisted = false;
          setHomeBusyMessage("正在尝试兼容方式导入项目…");
          const fallback = await parseProjectFile(file);
          if (!fallback.project) {
            throw new Error(`${error.message} ${fallback.error ?? "浏览器兼容导入失败。"}`);
          }
          importedProject = fallback.project;
        }
      }

      await finishProjectImport(importedProject, alreadyPersisted, file.size);
    } catch (error) {
      transition.rollback();
      reportFrontendError("editor.project", error, {
        operation: "import-project-file",
        fileName: file.name,
        fileSize: file.size,
      });
      setHomeStatus(projectImportStatus(error));
    } finally {
      endHomeAction();
    }
  }

  function returnHome() {
    if (!beginHomeAction("正在保存刚才编辑的项目…")) return;
    let saveFailed = false;
    void rememberProject(undefined, "return_home", undefined, () => { saveFailed = true; }).catch((error) => {
      saveFailed = true;
      reportFrontendError("editor.project", error, {
        operation: "save-before-return-home",
        projectId: project.projectId,
      });
    }).finally(() => {
      if (saveFailed) setHomeStatus("项目库保存失败，已保留本机草稿。");
      endHomeAction();
    });
    transition.back();
  }

  function completeHomeHydrationCycle() {
    setStartupCycleReady(true);
  }

  async function refreshEditorUpdate(button: HTMLButtonElement) {
    if (manualUpdateInFlight.current || updateOrigin) return;
    manualUpdateStarted.current = true;
    manualUpdateInFlight.current = true;
    setManualUpdateStatus("checking");
    const result = await checkForEditorUpdate();
    manualUpdateInFlight.current = false;
    if (result.status === "failed") {
      setManualUpdateStatus("failed");
      return;
    }
    setEditorUpdate(result.update);
    setManualUpdateStatus(result.update ? undefined : "current");
    if (result.update && updateButton.current === button && !button.closest("[inert]")) {
      setUpdateOrigin(captureUpdateButton(button));
    }
  }

  const returning = phase === "returning";
  const mountEditor = returning || (screen === "editor" && phase !== "expanding");
  const editorClass = returning ? "is-exiting" : phase === "loading" ? "is-entry-pending"
    : phase === "revealing" ? "is-entering" : "is-active";

  return (
    <AppErrorBoundary>
      <div className="app-root">
        <div
          className={`app-transition-stage${transition.active ? " is-switching" : ""}${isHomeHydrationOverlayVisible ? " is-home-hydrating" : ""}`}
          data-project-phase={transition.active ? phase : undefined}
          onClickCapture={transition.capture}
        >
          <ProjectLibrary hidden={screen === "editor" && !transition.active}
            frozen={transition.entering || screen === "editor"} returning={returning || phase === "rollback"}>
            <ProjectHome
              recentProjects={recentProjects}
              currentDraft={currentDraft}
              onCreateProject={createProject}
              onOpenDraft={openDraft}
              onOpenProject={(record) => void openProject(record)}
              onDeleteProject={(record) => void deleteProject(record)}
              onImportProject={(file) => void importProjectFile(file)}
              onSelectProjectFile={supportsNativeProjectPicker ? () => void selectProjectImportFile() : undefined}
              statusMessage={homeStatus}
              busyMessage={transition.active ? undefined : homeBusyMessage}
              isHydrating={!didHydrate}
              updateStatus={manualUpdateStatus === "checking" ? "正在检查更新…"
                : manualUpdateStatus === "current" ? "当前已是最新版本"
                : manualUpdateStatus === "failed" ? "暂时无法检查更新，请点击重试" : undefined}
              updateAction={(
                <button
                  type="button"
                  ref={updateButton}
                  className="home-action home-update-button"
                  data-help-key="home.checkUpdate"
                  aria-haspopup="dialog"
                  aria-label={editorUpdate ? `检查更新，已发现新版本 v${editorUpdate.version}` : "检查更新"}
                  aria-disabled={Boolean(updateOrigin) || manualUpdateStatus === "checking"}
                  disabled={Boolean(updateOrigin)}
                  data-in-flight={Boolean(updateOrigin)}
                  data-has-update={Boolean(editorUpdate)}
                  onClick={(event) => void refreshEditorUpdate(event.currentTarget)}
                ><ArrowDownToLine size={20} data-particle-icon="" aria-hidden="true" /></button>
              )}
            />
          </ProjectLibrary>
          {mountEditor && (
            <div className={`app-view app-view-editor ${editorClass}`} inert={transition.active}>
              <ProjectEntryBoundary onFailure={transition.entering ? transition.rollback : undefined}>
                <Suspense fallback={<EditorRouteFallback />}>
                  <VisualNovelEditor
                    startInScene={newSceneGeneration.current === useEditorStore.getState().projectLoadGeneration}
                    onReturnHome={returnHome}
                    deferRuntimePreview={transition.entering}
                  />
                  {!transition.active && <NovelProcessTaskWorkbench />}
                </Suspense>
              </ProjectEntryBoundary>
            </div>
          )}
          {isHomeHydrationOverlayVisible && (
            <ProjectEntryLoadingOverlay kind="home-hydration" state={homeHydrationOverlayState} loaderRef={startupLoader} onReadyCycleComplete={completeHomeHydrationCycle} />
          )}
          {transition.layer}
        </div>
        {editorUpdate && updateOrigin && (
          <EditorUpdateDialog update={editorUpdate} origin={updateOrigin} dock={getUpdateButton} onDismiss={dismissUpdate} />
        )}
        <HoverHelpLayer />
      </div>
    </AppErrorBoundary>
  );
}
