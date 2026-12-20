import { create, type StoreApi } from "zustand";
import { nanoid } from "nanoid";
import { type ChapterEdition, ChapterEditionChanged, completedChapters, sameChapterEdition } from "../novel-import/chapterEdition";
import { backendClient, type NovelProcessChunkPayload, type NovelProcessJobApiResponse, type NovelProcessJobCreatePayload } from "../api/backendClient";
import { getProviderSelectionPayload } from "../providers/providerRegistry";
import type { ProviderSelectionPayload } from "../providers/types";
import { acknowledgeNovelAdaptationReceipt, aiAdaptNovelSceneStream, aiBuildNovelOutlineStream, aiPlanNovelChapterStream, aiScanNovelChunkStream, cancelActiveNovelAiRequests, NovelStopUnconfirmedError, verifyNovelAiRoutes, type AiCheckpointEvent, type AiTraceEvent } from "../novel-import/adaptationClient";
import { analyzeNovelFile, novelPreflightThresholds } from "../novel-import/importNovelFile";
import { adaptedSceneToNode, createNovelImportLayout, importedNovelEdge, type NovelImportLayout } from "../novel-import/importToGraph";
import { splitChaptersAsync as splitNovelChaptersAsync } from "../novel-import/chapterSplitter";
import { evaluateNovelImportQuality, suggestedSceneCountForText } from "../novel-import/quality";
import { chapterPlanningContext } from "../novel-import/planningContext";
import { adaptationInputFingerprint, mergeCachedAdaptationCheckpoints, verifiedAdaptationCheckpoint } from "../novel-import/adaptationCheckpoint";
import { auditChapterPlanningSource, repairPlanningSourceGaps, uncoveredChapterRanges } from "../novel-import/planningSource";
import { clearNovelTaskCache, novelTaskCacheKey, readLargeNovelTaskCache, readNovelTaskCacheCopies, readSmallNovelTaskCache, writeNovelTaskCache } from "../novel-import/taskCache";
import { createMockNovelProcessSnapshot, persistNovelProcessTaskSnapshot } from "../novel-import/novelProcessJobAdapter";
import { updateSourceMappingAfterEdit } from "../novel-import/sourceMapping";
import { connectNovelEntry, isDefaultOpeningNode } from "../novel-import/entryConnection";
import { validateNovelBlueprintWrite } from "../novel-import/structureValidator";
import { ensureUniqueSceneBeatId, nextUniqueSceneId, remapSceneSelfTargets } from "../novel-import/sceneIdUniqueness";
import { reportFrontendError } from "../../../shared/logging/frontendErrorLogger";
import { chunkText, normalizeText } from "../novel-import/textChunker";
import {
  buildInitialChapterSelection,
  createAgentTasksForJob,
  createChunksForSelectedChapters,
  createEmptyNovelProcessingState,
  createNovelProcessJob,
  deriveBookId,
  findMatchingNovelProcessJob,
  getChapterProcessStatus,
  getChapterVolumeLabel,
  initializeChunkDispatch,
  isNovelProcessJobActive,
  markAgentTaskFailedInState,
  retryAgentTaskInState,
  retryFailedAgentTasksInState,
  sanitizeNovelProcessingConfig,
  setChunkResultInState,
  type AgentTask,
  type ChunkRecord,
  type NovelProcessStatus,
  type NovelProcessingConfig,
  type NovelProcessJob,
  type NovelProcessJobStatus,
  type NovelProcessingState,
} from "../novel-import/novelProcessing";
import type {
  NovelProcessAgentProgress,
  NovelProcessChapterProgress,
  NovelProcessJob as NovelProcessPanelJob,
} from "../novel-import/processJobTypes";
import {
  buildNovelResultExport,
  chunksMatchDocument,
  createEmptyNovelPersistenceState,
  deriveNovelPersistenceState,
  findReusableBookByHash,
  findSameNameDifferentHash,
  normalizeNovelPersistenceState,
  recoverNovelPersistenceState,
} from "../novel-import/persistence";
import { estimateTextTokens, getAvailableInputTokens } from "../utils/contextBudget";
import type {
  AdaptedScene,
  AssetSuggestion,
  BranchSuggestion,
  BookImportRecord,
  ChapterCandidate,
  ChapterSplitReport,
  CharacterCandidate,
  CharacterCandidateReview,
  ConflictPoint,
  ImportOptions,
  NovelImportEntryMode,
  NovelImportPreflight,
  NovelAiChunkAnalysis,
  NovelAiChunkPartial,
  NovelAiInspectableResult,
  NovelAiOutlinePartial,
  NovelAiStage,
  NovelImportSession,
  NovelPersistenceState,
  NovelPendingImport,
  ProgressState,
  ProgressiveImportJob,
  SceneCandidate,
  SourceDocument,
  TextChunk,
} from "../novel-import/types";
import { defaultImportOptions } from "../novel-import/types";
import { useEditorStore } from "./editorStore";
import { useProjectStore } from "./projectStore";
import { createEndNode } from "../utils/nodeFactory";
import type { EditorEdge, EditorNode, GraphImportMode } from "../types/nodes";
import type { SceneBeat } from "../types/scene";
import {
  buildPendingVisualAssetsForScene,
  ensureDefaultBackgroundPlaceholderAsset,
  ensureSceneHasBackgroundPlaceholder,
} from "../utils/assetAudit";

export interface NovelImportModelStatus {
  configured: boolean;
  label: string;
  contextBudget: number;
  availableInputBudget: number;
  reservedBudget: number;
}

export interface NovelModelStreamState {
  open: boolean;
  title: string;
  status: string;
  responseText: string;
  responseSegments?: string[];
  rawLength?: number;
  traces: AiTraceEvent[];
  requestId?: string;
}

export type NovelProcessJobCreationStatus = "idle" | "creating" | "created" | "duplicate" | "failed";

export interface NovelProcessJobCreationState {
  status: NovelProcessJobCreationStatus;
  message?: string;
  jobId?: string;
  chunkCount?: number;
}

interface NovelProcessSubmission {
  job: NovelProcessJob;
  chunks: ChunkRecord[];
  fingerprint: string;
}

export interface NovelGraphImportResult {
  lastInsertedNodeId?: string;
  mode: GraphImportMode;
  reusedExistingImport: boolean;
  notice: string;
  importedNodeIds: string[];
  importLineId?: string;
}

const novelResultImports = new Map<string, Promise<NovelGraphImportResult | undefined>>();

type NovelSplitDiagnosticStatus = "idle" | "started" | "completed" | "failed";

interface NovelSplitDiagnostic {
  status: NovelSplitDiagnosticStatus;
  startedAt?: string;
  completedAt?: string;
  chapterCount?: number;
  errorMessage?: string;
}

interface NovelImportStore {
  ownershipGeneration: number;
  session: NovelImportSession;
  pendingImport?: NovelPendingImport;
  importJob?: ProgressiveImportJob;
  progress?: ProgressState;
  modelStream: NovelModelStreamState;
  inspectableResults: NovelAiInspectableResult[];
  errors: string[];
  warnings: string[];
  splitDiagnostic: NovelSplitDiagnostic;
  jobCreation: NovelProcessJobCreationState;
  pendingProcessSubmission?: NovelProcessSubmission;
  processReceiptMessage?: string;
  checkingProcessReceipt: boolean;
  processing: NovelProcessingState;
  persistence: NovelPersistenceState;
  scanRetries: number;
  isProcessing: boolean;
  toggleModelStream: () => void;
  hydratePersistence: (persistence?: NovelPersistenceState) => void;
  exportResults: (format: "txt" | "markdown", completedOnly?: boolean) => string;
  retryChunkResult: (chunkId: string) => Promise<void>;
  retryFailedItems: () => Promise<void>;
  resetSession: () => void;
  importFile: (file: File) => Promise<void>;
  confirmDirectImport: () => void;
  startChapterSplitImport: () => Promise<void>;
  cancelPendingImport: () => void;
  updateDocumentText: (text: string) => void;
  updateImportOptions: (options: Partial<ImportOptions>) => void;
  splitChapters: () => Promise<void>;
  prepareChapterSelection: () => void;
  toggleProcessingChapter: (chapterId: string) => void;
  setProcessingChapterGroup: (chapterIds: string[], checked: boolean) => void;
  selectAllProcessingChapters: () => void;
  invertProcessingChapterSelection: () => void;
  selectProcessingVolume: (volumeLabel: string) => void;
  selectOnlyUnprocessedChapters: () => void;
  selectOnlyFailedChapters: () => void;
  clearProcessingChapterSelection: () => void;
  updateNovelProcessingConfig: (config: Partial<NovelProcessingConfig>) => void;
  updateNovelProcessingDraft: (draft: Partial<Pick<NovelProcessingState, "userInstruction" | "outputFormat" | "promptVersion">>) => void;
  createNovelProcessingJob: (options?: { regenerate?: boolean; retrySubmission?: boolean }) => Promise<void>;
  checkNovelProcessReceipt: () => Promise<void>;
  syncNovelProcessingJobStatus: (jobId: string, status: string) => void;
  syncNovelProcessingJobSnapshot: (job: NovelProcessPanelJob) => void;
  retryNovelAgentTask: (agentTaskId: string) => void;
  retryFailedNovelAgentTasks: () => void;
  markNovelAgentTaskFailed: (agentTaskId: string, errorMessage: string) => void;
  setNovelChunkResult: (chunkId: string, result: string, tokenUsage?: { inputTokens?: number; outputTokens?: number }) => void;
  importNovelProcessJobResults: (jobId: string, reviewed?: ChapterEdition) => Promise<NovelGraphImportResult | undefined>;
  connectImportedLineToEntry: () => void;
  updateChapter: (chapter: ChapterCandidate) => void;
  updateOutlineChapter: (chapter: ChapterCandidate) => void;
  removeOutlineChapter: (chapterId: string) => void;
  splitScenes: () => void;
  updateSceneCandidate: (scene: SceneCandidate) => void;
  extractCharacters: () => void;
  updateCharacter: (character: CharacterCandidate) => void;
  updateOutlineCharacter: (character: CharacterCandidate) => void;
  promoteCharacterCandidate: (characterId: string) => void;
  ignoreCharacterCandidate: (characterId: string) => void;
  updateAdaptedScene: (scene: AdaptedScene) => void;
  startAiAnalysis: () => Promise<void>;
  confirmOutlineAndGenerate: () => Promise<void>;
  generateBlueprintLine: () => Promise<void>;
  continueWithQualityRisk: () => Promise<void>;
  retryQualityCheck: () => Promise<void>;
  pauseBlueprintGeneration: () => void;
  resumeBlueprintGeneration: () => Promise<void>;
  skipCurrentScene: () => void;
  undoSkipScene: (id: string) => void;
  cancelBlueprintGeneration: () => void;
  stopAiAnalysis: () => void;
}

function createEmptySession(options?: Partial<ImportOptions>): NovelImportSession {
  const now = new Date().toISOString();
  return {
    session_id: `novel_session_${nanoid(8)}`,
    chunks: [],
    chapters: [],
    scenes: [],
    characters: [],
    character_candidates_review: [],
    adapted_scenes: [],
    adaptation_checkpoints: undefined,
    asset_suggestions: [],
    branch_suggestions: [],
    conflict_points: [],
    ai_chunk_analyses: [],
    scan_partials: {},
    outline_partials: {},
    planned_chapter_ids: [],
    validation_reports: [],
    quality_risk_accepted: false,
    ai_stage: "landing",
    status: "idle",
    created_at: now,
    updated_at: now,
    import_options: { ...defaultImportOptions, ...options },
  };
}

function createEmptyModelStream(): NovelModelStreamState {
  return { open: false, title: "模型响应", status: "等待开始", responseText: "", responseSegments: [], rawLength: 0, traces: [] };
}

const modelStreamMaxVisibleChars = 18_000;
const modelStreamMaxSegments = 120;
const eagerDocumentEditChunkLimit = 60_000;

const novelProcessingStorageKey = "agentvn.novelProcessing.v1";
let novelStoreProjectId = useProjectStore.getState().projectId;
const processingKey = (projectId: string) => `${novelProcessingStorageKey}.${encodeURIComponent(projectId)}`;
const processSubmissionKey = (projectId: string) => `agentvn.novelProcessSubmission.v1.${encodeURIComponent(projectId)}`;
const persistenceKey = novelTaskCacheKey;

function loadProcessSubmission(projectId: string): NovelProcessSubmission | undefined {
  const raw = window.localStorage.getItem(processSubmissionKey(projectId));
  if (!raw) return undefined;
  const submission: NovelProcessSubmission = JSON.parse(raw);
  if (!/^novel_request_[a-f0-9-]{36}$/.test(submission.job?.jobId)
      || typeof submission.fingerprint !== "string" || !Array.isArray(submission.chunks)) {
    throw new Error("本地任务提交记录无法读取。");
  }
  return submission;
}

async function processSubmissionFingerprint(payload: NovelProcessJobCreatePayload): Promise<string> {
  const selection = payload.providerSelection;
  const data = JSON.stringify({
    ...payload,
    requestId: undefined,
    providerSelection: selection ? { ...selection, api_key: undefined } : undefined,
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function loadNovelProcessingState(projectId = novelStoreProjectId): NovelProcessingState {
  if (typeof window === "undefined") return createEmptyNovelProcessingState();
  try {
    const raw = window.localStorage.getItem(processingKey(projectId));
    if (!raw) return createEmptyNovelProcessingState();
    const parsed = JSON.parse(raw) as Partial<NovelProcessingState>;
    return createEmptyNovelProcessingState({
      ...parsed,
      restoredAt: new Date().toISOString(),
    });
  } catch (error) {
    reportFrontendError("editor.novel-import", error, {
      operation: "restore-processing-state",
    });
    return createEmptyNovelProcessingState();
  }
}

function persistNovelProcessingState(processing: NovelProcessingState, projectId = novelStoreProjectId): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(processingKey(projectId), JSON.stringify({ ...processing, updatedAt: new Date().toISOString() }));
    return true;
  } catch (error) {
    reportFrontendError("editor.novel-import", error, {
      operation: "persist-processing-state",
    });
    return false;
  }
}

function recoverLocalProcessJobs(processing: NovelProcessingState, projectId: string): NovelProcessingState {
  const local = loadNovelProcessingState(projectId);
  const knownJobs = new Set(processing.jobs.map(job => job.jobId));
  const newJobs = local.jobs.filter(job => job.jobId.startsWith("novel_request_") && !knownJobs.has(job.jobId));
  if (!newJobs.length) return processing;
  const recoveredIds = new Set(newJobs.map(job => job.jobId));
  return {
    ...processing,
    jobs: [...processing.jobs, ...newJobs],
    tasks: [...processing.tasks, ...local.tasks.filter(task => recoveredIds.has(task.jobId))],
    activeJobId: processing.activeJobId ?? (recoveredIds.has(local.activeJobId ?? "") ? local.activeJobId : undefined),
  };
}

function finishProcessSubmission(
  receipt: NovelProcessJobApiResponse,
  submission: NovelProcessSubmission,
  projectId: string,
  state: NovelImportStore,
): Partial<NovelImportStore> {
  if (receipt.jobId !== submission.job.jobId || receipt.bookId !== submission.job.bookId) {
    throw new Error("后端返回的任务与原提交不一致。");
  }
  const job = { ...submission.job, status: panelJobStatusToLocal(receipt.status), totalChunks: receipt.totalChunks };
  const current = state.processing;
  const known = current.jobs.some(item => item.jobId === job.jobId);
  const currentBook = state.session.document?.document_id;
  const sameBook = !currentBook || currentBook === job.bookId;
  const chunks = initializeChunkDispatch(submission.chunks, job);
  const processing: NovelProcessingState = {
    ...current,
    ...(sameBook && !known ? { chunks, selectedChapterIds: job.selectedChapterIds } : {}),
    jobs: known ? current.jobs.map(item => item.jobId === job.jobId ? { ...item, ...job } : item) : [...current.jobs, job],
    tasks: known ? current.tasks : [...current.tasks, ...createAgentTasksForJob({ job, chunks })],
    activeJobId: job.jobId,
    updatedAt: new Date().toISOString(),
  };
  const persisted = persistNovelProcessingState(processing, projectId);
  if (persisted && loadProcessSubmission(projectId)?.job.jobId === job.jobId) {
    window.localStorage.removeItem(processSubmissionKey(projectId));
  }
  const snapshot = createMockNovelProcessSnapshot({
    projectId,
    projectTitle: useProjectStore.getState().title,
    session: state.session,
    importJob: state.importJob,
    progress: state.progress,
    errors: state.errors,
    warnings: state.warnings,
    inspectableResults: state.inspectableResults,
    isProcessing: state.isProcessing,
    processing,
  });
  if (snapshot) persistNovelProcessTaskSnapshot(projectId, snapshot);
  return {
    processing,
    pendingProcessSubmission: persisted ? undefined : submission,
    checkingProcessReceipt: false,
    processReceiptMessage: persisted ? undefined : "任务已找到。本机暂时无法保存任务索引，已保留原提交记录。",
    jobCreation: { status: "created", message: `任务已进入工作台，共 ${job.totalChunks} 个切片。`,
      jobId: job.jobId, chunkCount: job.totalChunks },
  };
}

function panelJobStatusToLocal(status: string): NovelProcessJobStatus {
  if (status === "completed") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "failed" || status === "failed_partial") return "failed";
  return "processing";
}

function panelAgentStatusToLocal(status: string): NovelProcessStatus {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "failed_partial") return "failed";
  if (status === "cancelled") return "cancelled";
  if (status === "waiting" || status === "paused") return "waiting";
  return "processing";
}

function clampPanelCount(value: number | undefined, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.floor(value ?? 0)));
}

function normalizePanelChapterTitle(value: string): string {
  return value.trim().replace(/\s+/g, "").toLowerCase();
}

function findLocalChapterIdForPanelChapter(processing: NovelProcessingState, panelChapter: NovelProcessChapterProgress): string | undefined {
  const direct = processing.chapterSnapshots.find((chapter) => chapter.chapter_id === panelChapter.chapterId);
  if (direct) return direct.chapter_id;
  const byIndex = processing.chapterSnapshots.find((chapter) => chapter.index === panelChapter.chapterIndex);
  if (byIndex) return byIndex.chapter_id;
  const panelTitle = normalizePanelChapterTitle(panelChapter.title);
  return processing.chapterSnapshots.find((chapter) => normalizePanelChapterTitle(chapter.title) === panelTitle)?.chapter_id;
}

function syncNovelProcessingFromPanelJob(processing: NovelProcessingState, panelJob: NovelProcessPanelJob): NovelProcessingState {
  const localJob = processing.jobs.find((job) => job.jobId === panelJob.jobId);
  if (!localJob) return processing;

  let changed = false;
  const updatedAt = panelJob.updatedAt ?? new Date().toISOString();
  const localStatus = panelJobStatusToLocal(panelJob.status);
  const selectedChapterIds = new Set(localJob.selectedChapterIds);
  const scopedChunk = (chunk: ChunkRecord) => chunk.bookId === localJob.bookId && selectedChapterIds.has(chunk.chapterId);
  const chunks = processing.chunks.map((chunk) => ({ ...chunk }));
  const tasks = processing.tasks.map((task) => ({ ...task }));
  const chunkById = new Map(chunks.map((chunk) => [chunk.chunkId, chunk]));
  const tasksByChunkId = new Map<string, AgentTask[]>();
  for (const task of tasks) {
    if (task.jobId !== panelJob.jobId) continue;
    const rows = tasksByChunkId.get(task.chunkId) ?? [];
    rows.push(task);
    tasksByChunkId.set(task.chunkId, rows);
  }

  const updateTaskForChunk = (
    chunkId: string,
    status: NovelProcessStatus,
    agent?: NovelProcessAgentProgress,
  ) => {
    const rows = tasksByChunkId.get(chunkId) ?? [];
    for (const task of rows) {
      if (task.status !== status) {
        task.status = status;
        changed = true;
      }
      if (agent) {
        const nextStartedAt = agent.taskStartedAt ?? task.startedAt;
        const nextFinishedAt = agent.taskCompletedAt ?? (status === "completed" || status === "failed" || status === "cancelled" ? agent.heartbeatAt : task.finishedAt);
        const nextPreview = agent.partialPreview || agent.outputPreview || task.resultPreview;
        const nextError = status === "failed" ? (agent.outputPreview || agent.staleReason || task.errorMessage) : task.errorMessage;
        if (task.startedAt !== nextStartedAt) {
          task.startedAt = nextStartedAt;
          changed = true;
        }
        if (task.finishedAt !== nextFinishedAt) {
          task.finishedAt = nextFinishedAt;
          changed = true;
        }
        if (nextPreview && task.resultPreview !== nextPreview.slice(0, 180)) {
          task.resultPreview = nextPreview.slice(0, 180);
          changed = true;
        }
        if (task.errorMessage !== nextError) {
          task.errorMessage = nextError;
          changed = true;
        }
        if (Number.isFinite(agent.retryCount) && task.retryCount !== agent.retryCount) {
          task.retryCount = agent.retryCount;
          changed = true;
        }
      }
    }
  };

  const updateChunkStatus = (
    chunkId: string | undefined | null,
    status: NovelProcessStatus,
    agent?: NovelProcessAgentProgress,
  ) => {
    if (!chunkId) return;
    const chunk = chunkById.get(chunkId);
    if (!chunk || !scopedChunk(chunk)) return;
    if (chunk.status !== status) {
      chunk.status = status;
      changed = true;
    }
    if (agent?.agentTaskId && chunk.assignedAgentId !== `agent_${agent.agentIndex}`) {
      chunk.assignedAgentId = `agent_${agent.agentIndex}`;
      changed = true;
    }
    updateTaskForChunk(chunk.chunkId, status, agent);
  };

  for (const agent of panelJob.agents ?? []) {
    const assignedChunkIds = agent.assignedChunkIds?.length ? agent.assignedChunkIds : agent.currentChunkId ? [agent.currentChunkId] : [];
    const completedCount = clampPanelCount(agent.completedTaskCount, assignedChunkIds.length);
    const failedCount = clampPanelCount(agent.failedTaskCount, Math.max(0, assignedChunkIds.length - completedCount));
    assignedChunkIds.forEach((chunkId, index) => {
      if (index < completedCount) updateChunkStatus(chunkId, "completed", agent);
      else if (index < completedCount + failedCount) updateChunkStatus(chunkId, "failed", agent);
      else if (chunkId === agent.currentChunkId) updateChunkStatus(chunkId, panelAgentStatusToLocal(agent.status), agent);
      else updateChunkStatus(chunkId, "waiting", agent);
    });
  }

  for (const panelChapter of panelJob.chapters ?? []) {
    const chapterId = findLocalChapterIdForPanelChapter(processing, panelChapter);
    if (!chapterId) continue;
    const chapterChunks = chunks
      .filter((chunk) => scopedChunk(chunk) && chunk.chapterId === chapterId)
      .sort((a, b) => a.indexInChapter - b.indexInChapter);
    const completedCount = clampPanelCount(panelChapter.completedChunks, chapterChunks.length);
    const failedCount = clampPanelCount(panelChapter.failedChunks, Math.max(0, chapterChunks.length - completedCount));
    chapterChunks.forEach((chunk, index) => {
      if (index < completedCount) updateChunkStatus(chunk.chunkId, "completed");
      else if (index < completedCount + failedCount) updateChunkStatus(chunk.chunkId, "failed");
      else if (chunk.status === "completed" || chunk.status === "failed") updateChunkStatus(chunk.chunkId, "waiting");
    });
  }

  const jobs = processing.jobs.map((job) => {
    if (job.jobId !== panelJob.jobId) return job;
    const next = {
      ...job,
      status: localStatus,
      backendStatus: panelJob.status,
      totalChunks: panelJob.totalChunks,
      completedChunks: panelJob.completedChunks,
      failedChunks: panelJob.failedChunks,
      skippedChunks: panelJob.cancelledChunks,
      actualInputTokens: panelJob.tokenStats?.totalInputTokens ?? job.actualInputTokens,
      actualOutputTokens: panelJob.tokenStats?.totalOutputTokens ?? job.actualOutputTokens,
      actualTotalTokens: panelJob.tokenStats?.totalTokens ?? job.actualTotalTokens,
      finishedAt: localStatus === "completed" || localStatus === "failed" || localStatus === "cancelled"
        ? panelJob.completedAt ?? job.finishedAt ?? updatedAt
        : undefined,
    };
    const didChange = JSON.stringify(job) !== JSON.stringify(next);
    if (didChange) changed = true;
    return next;
  });

  if (!changed) return processing;
  return {
    ...processing,
    chunks,
    tasks,
    jobs,
    activeJobId: processing.activeJobId ?? panelJob.jobId,
    updatedAt,
  };
}

function syncProcessingChapters(processing: NovelProcessingState, chapters: ChapterCandidate[]): NovelProcessingState {
  const selectedChapterIds = buildInitialChapterSelection(chapters, processing.selectedChapterIds);
  return {
    ...processing,
    chapterSnapshots: chapters.map((chapter) => ({ ...chapter })),
    selectedChapterIds,
    updatedAt: new Date().toISOString(),
  };
}

function clearNovelProcessingState(): void {
  if (typeof window === "undefined") return;
  void clearNovelTaskCache(novelStoreProjectId).catch(error => reportFrontendError("editor.novel-import", error, {
    operation: "clear-large-task-cache", projectId: novelStoreProjectId,
  }));
  try {
    window.localStorage.removeItem(processingKey(novelStoreProjectId));
    window.localStorage.removeItem(persistenceKey(novelStoreProjectId));
  } catch (error) {
    reportFrontendError("editor.novel-import", error, {
      operation: "clear-processing-state",
    });
    // Best-effort cleanup.
  }
}

function touch(session: NovelImportSession): NovelImportSession {
  return { ...session, updated_at: new Date().toISOString() };
}

function createBookImportRecord(document: SourceDocument, preflight: NovelImportPreflight, entryMode: NovelImportEntryMode): BookImportRecord {
  return {
    record_id: `book_import_${nanoid(8)}`,
    document_id: document.document_id,
    file_name: document.file_name,
    file_hash_sha256: preflight.file_hash_sha256,
    entry_mode: entryMode,
    status: entryMode === "direct" ? "direct_ready" : "split_preview",
    created_at: new Date().toISOString(),
    preflight,
  };
}

function resetSessionForCommittedImport(
  session: NovelImportSession,
  document: SourceDocument,
  importRecord: BookImportRecord,
  chunks: TextChunk[],
  status: NovelImportSession["status"],
): NovelImportSession {
  return touch({
    ...session,
    document: {
      ...document,
      metadata: {
        ...document.metadata,
        import_record_id: importRecord.record_id,
        import_preflight: importRecord.preflight,
      },
    },
    import_record: importRecord,
    chunks,
    ai_stage: "landing",
    status,
    ai_chunk_analyses: [],
    scan_partials: {},
    outline_partials: {},
    planned_chapter_ids: [],
    validation_reports: [],
    quality_report: undefined,
    quality_risk_accepted: false,
    ai_outline: undefined,
    chapters: [],
    chapter_split_report: undefined,
    scenes: [],
    characters: [],
    character_candidates_review: [],
    adapted_scenes: [],
    adaptation_checkpoints: undefined,
    asset_suggestions: [],
    branch_suggestions: [],
    conflict_points: [],
  });
}

function contextBudgetToChunkChars(options?: Partial<ImportOptions>): number {
  const selection = getNovelProviderSelectionPayload();
  const { available } = getAvailableInputTokens(selection);
  const configured = Number(options?.max_chunk_chars ?? defaultImportOptions.max_chunk_chars);
  return Math.max(2600, Math.min(8000, configured, Math.floor(available * 0.24)));
}

function chunkDocumentText(documentId: string, text: string, options: ImportOptions, chapters?: ChapterCandidate[]): TextChunk[] {
  const baseChunkChars = contextBudgetToChunkChars(options);
  const boundedChunkChars = Math.max(2600, Math.min(8000, baseChunkChars));
  const overlapChars = Math.max(240, Math.min(720, Math.floor(boundedChunkChars * 0.08)));
  if (!chapters?.length) return chunkText(documentId, text, boundedChunkChars, overlapChars);
  const chunks: TextChunk[] = [];
  for (const chapter of [...chapters].sort((a, b) => a.index - b.index)) {
    const start = Math.max(0, Math.min(text.length, chapter.start_offset));
    const end = Math.max(start, Math.min(text.length, chapter.end_offset));
    const localText = text.slice(start, end);
    const localChunks = chunkText(documentId, localText, boundedChunkChars, overlapChars);
    chunks.push(...localChunks.map((chunk) => ({
      ...chunk,
      chunk_id: `${chunk.chunk_id}_${chapter.chapter_id.slice(-6)}`,
      index: chunks.length + chunk.index,
      text: chunk.text,
      start_offset: start + chunk.start_offset,
      end_offset: start + chunk.end_offset,
      chapter_hint: chapter.title,
    })));
  }
  return chunks.map((chunk, index) => ({ ...chunk, index }));
}

function shouldRefreshChunksImmediatelyAfterEdit(text: string): boolean {
  return text.length <= eagerDocumentEditChunkLimit;
}

function buildProcessingStateForChapters(input: {
  document: SourceDocument;
  sessionId: string;
  chapters: ChapterCandidate[];
  previous?: NovelProcessingState;
}): NovelProcessingState {
  const bookId = deriveBookId({ documentId: input.document.document_id, sessionId: input.sessionId });
  const base = syncProcessingChapters(input.previous ?? createEmptyNovelProcessingState(), input.chapters);
  const selectedChapterIds = buildInitialChapterSelection(input.chapters, base.selectedChapterIds);
  const chunks = createChunksForSelectedChapters({
    bookId,
    documentText: input.document.normalized_text,
    chapters: input.chapters,
    selectedChapterIds,
    config: base.config,
  });
  return {
    ...base,
    selectedChapterIds,
    chapterSnapshots: input.chapters.map((chapter) => ({ ...chapter })),
    chunks,
    jobs: [],
    tasks: [],
    activeJobId: undefined,
    updatedAt: new Date().toISOString(),
  };
}

function getNovelProviderSelectionPayload(): ProviderSelectionPayload | undefined {
  const selection = getProviderSelectionPayload("text_generation");
  if (!selection) return undefined;
  const parameters = selection.parameters ?? {};
  return {
    ...selection,
    parameters: {
      ...parameters,
      structured_mode: "json_object",
      max_tokens: Math.max(Number(parameters.max_tokens ?? 0), 3000),
      request_timeout_seconds: Math.max(Number(parameters.request_timeout_seconds ?? 0), 300),
      context_budget_tokens: Math.max(Number(parameters.context_budget_tokens ?? 0), 24000),
      thinking_mode: false,
    },
  };
}

function formatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/sk-[A-Za-z0-9_\-]{8,}/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer ***");
}

type NovelImportSet = StoreApi<NovelImportStore>["setState"];

function classifyNovelImportError(error: unknown, detail: string, phase: string): string {
  if (error instanceof NovelStopUnconfirmedError) return /无法写入本机缓存/.test(detail) ? "本机结果保存失败" : "原任务待确认";
  const haystack = `${error instanceof Error ? error.name : ""}\n${phase}\n${detail}`.toLowerCase();
  if (/finish_reason.?[=:].?length|output.*limit|structured output truncated|输出.*(?:超限|上限|截断)/.test(haystack)) return "模型输出超限，已保留断点";
  if (/context.*(?:length|limit|budget)|输入超过预算|maximum context/.test(haystack)) return "模型输入超过预算，已保留断点";
  if (/aborterror|timed out|timeout|超时|超过\s+\d+\s*秒/.test(haystack)) return "请求超时";
  if (/missing novel ai routes|backend route is missing|接口版本|openapi/.test(haystack)) return "后端小说 AI 接口缺失";

  const statusMatch = haystack.match(/(?:http|returned http|后端请求失败)\s*(\d{3})/i);
  if (statusMatch) {
    const status = Number(statusMatch[1] ?? 0);
    if (status === 401 || status === 403) return "模型鉴权失败";
    if (status === 429) return "模型服务限流";
    return `后端 HTTP ${status} 错误`;
  }

  if (/failed to fetch|无法连接后端|network|econn|enotfound|connection refused|连接.*失败/.test(haystack)) return "后端连接失败";
  if (/\bapi[_-]?key\b|\bauthorization\b|\bauthentication\b|\bunauthorized\b|\bforbidden\b|bearer|invalid api key|incorrect api key|鉴权|访问密钥|密钥/.test(haystack)) return "模型鉴权失败";
  if (/rate limit|too many requests|限流|请求过于频繁/.test(haystack)) return "模型服务限流";
  if (/safety|content policy|blocked|安全策略|策略阻止/.test(haystack)) return "模型安全策略阻止";
  if (haystack.includes("小说文件读取") || haystack.includes("JSON 格式有误".toLowerCase())) return "小说文件读取";
  if (/json|schema|structured|final structured payload|结构化|解析|校验/.test(haystack)) return "模型结构化输出解析失败";
  if (/stream|sse|readable stream|流式/.test(haystack)) return "模型流式响应失败";
  if (/route|backend|后端/.test(haystack)) return "后端请求失败";
  if (/文件|file|读取|decode|encoding|格式/.test(haystack)) return "小说文件读取失败";
  return /ai|模型|蓝图/.test(haystack) ? "模型调用失败" : "导入流程失败";
}

function buildNovelImportErrorDetail(input: { activeDetail?: string; modelTranscript?: string }, detail: string): string {
  const modelTranscript = input.modelTranscript?.trim().slice(-modelStreamMaxVisibleChars);
  return [
    input.activeDetail,
    detail,
    modelTranscript ? `===== 模型完整输出 =====\n${modelTranscript}` : undefined,
  ].filter((section): section is string => Boolean(section?.trim())).join("\n\n");
}

function appendModelTranscript(current: string, title: string, body: string): string {
  const trimmed = body.trim();
  const compactBody = trimmed.length <= 1200
    ? trimmed
    : /^[\[{]/.test(trimmed)
      ? `Structured result is available in the parsed results panel. Realtime log skipped ${trimmed.length.toLocaleString()} JSON characters to keep the UI responsive.`
      : `${trimmed.slice(0, 900)}\n...\n[truncated ${Math.max(0, trimmed.length - 900).toLocaleString()} characters]`;
  const section = `\n\n===== ${title} =====\n${compactBody}`;
  return trimModelTranscript(`${current.trimEnd()}${section}`.trimStart());
}

function shallowStructuredPayloadSummary(payload: unknown): string {
  if (!payload || typeof payload !== "object") return String(payload ?? "");
  if (Array.isArray(payload)) return `Structured result array with ${payload.length.toLocaleString()} items. Full data is available in the parsed results panel.`;
  const record = payload as Record<string, unknown>;
  const keys = Object.keys(record);
  const lines = keys.slice(0, 14).map((key) => {
    const value = record[key];
    if (Array.isArray(value)) return `${key}: ${value.length.toLocaleString()} items`;
    if (value && typeof value === "object") return `${key}: object`;
    if (typeof value === "string") return `${key}: ${value.length > 180 ? `${value.slice(0, 180)}...` : value}`;
    if (value === undefined) return `${key}: undefined`;
    return `${key}: ${String(value)}`;
  });
  if (keys.length > lines.length) lines.push(`...${(keys.length - lines.length).toLocaleString()} more fields`);
  return [
    "Structured result is available in the parsed results panel.",
    "Realtime log records a shallow summary to keep the UI responsive.",
    ...lines,
  ].join("\n");
}

function appendStructuredModelTranscript(current: string, title: string, payload: unknown): string {
  const section = `\n\n===== ${title} =====\n${shallowStructuredPayloadSummary(payload)}`;
  return trimModelTranscript(`${current.trimEnd()}${section}`.trimStart());
}

function invalidChapterSourceRanges(chapters: ChapterCandidate[], text: string): string[] {
  return [...chapters]
    .sort((a, b) => a.index - b.index)
    .flatMap((chapter, index, ordered) => {
      const issues: string[] = [];
      if (chapter.start_offset < 0 || chapter.end_offset > text.length) issues.push(`${chapter.title} 原文范围越界`);
      if (chapter.end_offset <= chapter.start_offset) issues.push(`${chapter.title} 章节原文为空`);
      if (!text.slice(chapter.start_offset, chapter.end_offset).trim()) issues.push(`${chapter.title} 未映射到有效原文`);
      if (index > 0 && chapter.start_offset < ordered[index - 1].end_offset) issues.push(`${chapter.title} 与上一章节原文范围重叠`);
      return issues;
    });
}

function appendModelTranscriptHeader(current: string, title: string): string {
  const section = `\n\n===== ${title} =====\n`;
  return trimModelTranscript(`${current.trimEnd()}${section}`.trimStart());
}

function trimModelTranscript(value: string): string {
  if (value.length <= modelStreamMaxVisibleChars) return value;
  return `...[showing the latest ${modelStreamMaxVisibleChars.toLocaleString()} realtime characters]\n${value.slice(-modelStreamMaxVisibleChars)}`;
}

function appendModelStreamSegment(stream: NovelModelStreamState, chunk: string): NovelModelStreamState {
  const responseText = trimModelTranscript(`${stream.responseText}${chunk}`);
  const responseSegments = [...(stream.responseSegments ?? []), chunk].slice(-modelStreamMaxSegments);
  return {
    ...stream,
    responseText,
    responseSegments,
    rawLength: (stream.rawLength ?? stream.responseText.length) + chunk.length,
  };
}

function createFullDocumentProcessingChapter(document: SourceDocument): ChapterCandidate {
  return {
    chapter_id: `full_document_${document.document_id}`,
    book_id: document.document_id,
    title: document.title || document.file_name || "全文处理",
    normalized_title: document.title || document.file_name || "全文处理",
    index: 0,
    start_offset: 0,
    end_offset: document.normalized_text.length,
    char_count: document.normalized_text.length,
    estimated_tokens: estimateTextTokens(document.normalized_text),
    source_type: "fallback_auto",
    status: "confirmed",
    anomaly_flags: ["fallback_generated"],
    summary: "未选择章节切分时自动创建的全文处理范围。",
    confidence: 1,
    metadata: { synthetic_full_document: true },
  };
}

const modelStreamDeltaBuffers = new Map<string, string>();
const modelStreamDeltaFrames = new Map<string, number>();

function scheduleModelStreamFrame(callback: FrameRequestCallback): number {
  return typeof window.requestAnimationFrame === "function"
    ? window.requestAnimationFrame(callback)
    : window.setTimeout(() => callback(Date.now()), 16);
}

function cancelModelStreamFrame(handle: number): void {
  if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(handle);
  else window.clearTimeout(handle);
}

function clearModelStreamDeltaQueue(requestId?: string): void {
  const ids = requestId ? [requestId] : [...modelStreamDeltaFrames.keys()];
  for (const id of ids) {
    const frame = modelStreamDeltaFrames.get(id);
    if (frame !== undefined) cancelModelStreamFrame(frame);
    modelStreamDeltaFrames.delete(id);
    modelStreamDeltaBuffers.delete(id);
  }
}

function flushModelStreamDeltaQueue(set: NovelImportSet, requestId: string): void {
  const frame = modelStreamDeltaFrames.get(requestId);
  if (frame !== undefined) cancelModelStreamFrame(frame);
  modelStreamDeltaFrames.delete(requestId);
  const chunk = modelStreamDeltaBuffers.get(requestId) ?? "";
  modelStreamDeltaBuffers.delete(requestId);
  if (!chunk) return;
  set((current) => {
    if (current.modelStream.requestId !== requestId) return {};
    return {
      modelStream: {
        ...appendModelStreamSegment(current.modelStream, chunk),
        status: "流式输出中",
      },
      progress: markProgressHeartbeat(current.progress),
    };
  });
}

function queueModelStreamDelta(set: NovelImportSet, requestId: string, delta: string): void {
  if (!delta) return;
  modelStreamDeltaBuffers.set(requestId, `${modelStreamDeltaBuffers.get(requestId) ?? ""}${delta}`);
  if (modelStreamDeltaFrames.has(requestId)) return;
  const frame = scheduleModelStreamFrame(() => {
    modelStreamDeltaFrames.delete(requestId);
    const chunk = modelStreamDeltaBuffers.get(requestId) ?? "";
    modelStreamDeltaBuffers.delete(requestId);
    if (!chunk) return;
    set((current) => {
      if (current.modelStream.requestId !== requestId) return {};
      return {
        modelStream: {
          ...appendModelStreamSegment(current.modelStream, chunk),
          status: "流式输出中",
        },
        progress: markProgressHeartbeat(current.progress),
      };
    });
  });
  modelStreamDeltaFrames.set(requestId, frame);
}

function progressPhaseLabel(phase: string): string {
  if (phase === "import") return "读取小说文件";
  if (phase === "version") return "接口版本确认";
  if (phase === "scan") return "AI 全文扫描";
  if (phase === "outline") return "全书大纲合成";
  if (phase === "planning") return "场景规划";
  if (phase === "blueprint") return "蓝图生成";
  return phase;
}

function createProgressState(
  input: Pick<ProgressState, "phase" | "current" | "total" | "message" | "cancellable"> & Partial<ProgressState>,
  previous?: ProgressState,
): ProgressState {
  const now = Date.now();
  return {
    ...input,
    stageLabel: input.stageLabel ?? progressPhaseLabel(input.phase),
    detail: input.detail ?? input.message,
    startedAt: previous?.startedAt ?? now,
    updatedAt: now,
    lastResponseMs: input.lastResponseMs ?? previous?.lastResponseMs,
  };
}

function markProgressHeartbeat(progress?: ProgressState): ProgressState | undefined {
  return progress ? { ...progress, updatedAt: Date.now() } : undefined;
}

function markProgressResponse(progress: ProgressState | undefined, requestStartedAt: number): ProgressState | undefined {
  return progress ? { ...progress, updatedAt: Date.now(), lastResponseMs: Date.now() - requestStartedAt } : undefined;
}

const genericCharacterNamePattern = /^(众人|众|大家|所有人|旁白|系统|声音|路人|群众|村民|人群|士兵|守卫|侍卫|卫兵|黑衣人|白衣人|男人|女人|男子|女子|少年|少女|老人|老者|仆人|侍女|丫鬟|店小二|掌柜|官兵|敌人|怪物|妖怪|那人|那女子|那男子|某人|一人|一名.+|几名.+|.+之一)$/;
const descriptiveCharacterNamePattern = /(之一|其中|某个|几个|一群|众|们|声音|目光|身影|影子|气息|旁白|系统)/;

function filterCharacterCandidates(characters: CharacterCandidate[]): CharacterCandidate[] {
  return characters.filter((character) => {
    const id = character.character_id?.trim();
    const name = character.name?.trim();
    const description = character.description?.trim();
    return Boolean(id && name && description) && !looksLikeCharacterDescription(name);
  });
}

function looksLikeCharacterDescription(name: string): boolean {
  const value = name.trim();
  return !value || value.length > 24 || /[，。！？、,.;:]/.test(value);
}

function characterIdentityKey(value?: string | null): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[「」『』“”"'\s·・,，。！？、:：；;（）()【】\[\]<>《》]/g, "");
}

const cjkRomanizationAliases: Record<string, string[]> = {
  阿: ["a"],
  奥: ["ao"],
  百: ["bai"],
  布: ["bu"],
  德: ["de"],
  佛: ["fo", "fu"],
  格: ["ge"],
  哈: ["ha"],
  怀: ["huai"],
  加: ["jia"],
  科: ["ke"],
  莱: ["lai"],
  勒: ["le", "lei"],
  列: ["lie"],
  鲁: ["lu"],
  米: ["mi"],
  内: ["nei"],
  诺: ["nuo"],
  斯: ["si"],
  特: ["te"],
  维: ["wei"],
  伊: ["yi"],
  以: ["yi"],
  尔: ["er"],
};

const westernCharacterNameAliases: Record<string, string[]> = {
  [characterIdentityKey("布鲁斯")]: ["bruce"],
  [characterIdentityKey("加百列")]: ["gabriel"],
  [characterIdentityKey("伊文斯")]: ["evans"],
  [characterIdentityKey("科勒怀尔")]: ["colewell", "kellerwell", "keller_well"],
  [characterIdentityKey("管家")]: ["butler"],
  [characterIdentityKey("莱尔")]: ["laier", "leir", "leyer", "leeevans", "lee_evans", "leirevans", "leir_evans", "leo", "evans"],
  [characterIdentityKey("伯恩山")]: ["butler"],
  [characterIdentityKey("以佛")]: ["yifo", "yifu", "ifo", "ife", "ifrit"],
  [characterIdentityKey("学长")]: ["xuezhang", "senpai", "senior", "upperclassman"],
};

function westernAliasesForCharacterToken(token: string): string[] {
  const key = characterIdentityKey(token);
  if (!key) return [];
  const aliases = new Set<string>();
  for (const [sourceKey, values] of Object.entries(westernCharacterNameAliases)) {
    if (key === sourceKey || key.includes(sourceKey)) {
      values.map(characterIdentityKey).filter(Boolean).forEach((value) => aliases.add(value));
    }
  }
  return [...aliases];
}

function romanizedCharacterKeys(value?: string | null): string[] {
  const raw = (value ?? "").trim();
  if (!raw) return [];
  const tokens = [raw, ...raw.split(/[·・.\s_-]+/)].map((item) => item.trim()).filter(Boolean);
  const aliases: string[] = [];
  for (const token of tokens) {
    aliases.push(...westernAliasesForCharacterToken(token));
    let sawCjk = false;
    let variants = [""];
    let blocked = false;
    for (const char of token) {
      const mapped = cjkRomanizationAliases[char];
      if (mapped) {
        sawCjk = true;
        variants = variants.flatMap((prefix) => mapped.map((part) => `${prefix}${part}`));
        continue;
      }
      if (/[\u4e00-\u9fff]/.test(char)) {
        blocked = true;
        break;
      }
      if (/[A-Za-z0-9]/.test(char)) variants = variants.map((prefix) => `${prefix}${char.toLowerCase()}`);
    }
    if (!blocked && sawCjk) aliases.push(...variants.map(characterIdentityKey).filter((key) => key.length >= 2));
  }
  return [...new Set(aliases)];
}

function characterReferenceKeys(value?: string | null): string[] {
  return [...new Set([characterIdentityKey(value), ...romanizedCharacterKeys(value)].filter(Boolean))];
}

function characterKeysForReview(character: CharacterCandidate): string[] {
  return [
    character.character_id,
    character.name,
    ...character.aliases,
  ].map(characterIdentityKey).filter(Boolean);
}

function characterKeysForCommandReference(character: CharacterCandidate): string[] {
  return [
    character.character_id,
    character.name,
    ...character.aliases,
  ].flatMap(characterReferenceKeys).filter(Boolean);
}

function isLikelyMinorCharacterName(name: string): boolean {
  const value = name.trim();
  return genericCharacterNamePattern.test(value) || descriptiveCharacterNamePattern.test(value);
}

function mergeCharacterCandidateList(characters: CharacterCandidate[]): CharacterCandidate[] {
  const merged: CharacterCandidate[] = [];
  for (const character of filterCharacterCandidates(characters)) {
    const keys = new Set(characterKeysForReview(character));
    const index = merged.findIndex((item) => characterKeysForReview(item).some((key) => keys.has(key)));
    if (index >= 0) {
      const existing = merged[index];
      merged[index] = {
        ...existing,
        ...character,
        character_id: existing.character_id || character.character_id,
        name: existing.name || character.name,
        aliases: [...new Set([...existing.aliases, ...character.aliases, existing.name, character.name].filter(Boolean))],
        first_seen_offset: Math.min(existing.first_seen_offset ?? 0, character.first_seen_offset ?? 0),
        description: character.description || existing.description,
        speaking_style_hint: character.speaking_style_hint || existing.speaking_style_hint,
        confidence: Math.max(existing.confidence ?? 0, character.confidence ?? 0),
      };
    } else {
      merged.push(character);
    }
  }
  return merged;
}

function characterReferenceEvidence(character: CharacterCandidate, session: NovelImportSession): CharacterCandidateReview["evidence"] {
  const keys = new Set(characterKeysForReview(character));
  const sceneRefs = session.scenes.filter((scene) => scene.characters.some((value) => keys.has(characterIdentityKey(value)))).length;
  const commandValues = session.adapted_scenes.flatMap((adapted) => adapted.scene_beat.commands.flatMap((command) => {
    if (command.type === "dialog" || command.type === "sprite") return [command.character_id];
    if (command.type === "animation" && command.target.startsWith("sprite:")) return [command.target.slice("sprite:".length)];
    return [];
  }));
  const matchedCommands = commandValues.filter((value) => keys.has(characterIdentityKey(value)));
  return {
    sceneRefs,
    commandRefs: matchedCommands.length,
    aliasMatches: [...new Set(matchedCommands)],
  };
}

function characterOutlineReferenceCount(character: CharacterCandidate, session: NovelImportSession): number {
  const outline = session.ai_outline;
  if (!outline) return 0;
  const searchable = characterIdentityKey([
    outline.summary,
    outline.main_plot,
    ...outline.chapters.map((chapter) => `${chapter.title} ${chapter.summary}`),
    ...(outline.conflict_points ?? []).map((point) => `${point.source_scene_display_name ?? ""} ${point.description} ${point.mainline_resolution}`),
  ].join("\n"));
  return characterKeysForReview(character)
    .filter((key) => key.length >= 2)
    .filter((key) => searchable.includes(key)).length;
}

function reviewCharacterCandidate(character: CharacterCandidate, allCharacters: CharacterCandidate[], session: NovelImportSession, previous?: CharacterCandidateReview): CharacterCandidateReview {
  const keys = characterKeysForReview(character);
  const occurrenceRefs = allCharacters.filter((item) => characterKeysForReview(item).some((key) => keys.includes(key))).length;
  const evidence = characterReferenceEvidence(character, session);
  const outlineRefs = characterOutlineReferenceCount(character, session);
  const reasons: string[] = [];
  let score = 0;
  if ((character.confidence ?? 0) >= 0.78) {
    score += 24;
    reasons.push("模型置信度高");
  } else if ((character.confidence ?? 0) >= 0.62) {
    score += 14;
  } else {
    reasons.push("置信度偏低");
  }
  if (character.description.trim().length >= 12) score += 10;
  else reasons.push("描述信息不足");
  if (character.speaking_style_hint?.trim()) score += 5;
  if (character.aliases.length > 0) score += Math.min(10, character.aliases.length * 4);
  if (occurrenceRefs > 1) {
    score += Math.min(24, occurrenceRefs * 8);
    reasons.push(`重复出现 ${occurrenceRefs} 次`);
  } else {
    reasons.push("出现次数低");
  }
  if (evidence.sceneRefs > 0) {
    score += Math.min(30, evidence.sceneRefs * 15);
    reasons.push(`场景引用 ${evidence.sceneRefs} 次`);
  }
  if (outlineRefs > 0) {
    score += Math.min(20, outlineRefs * 10);
    reasons.push(`大纲文本提及 ${outlineRefs} 次`);
  }
  if (evidence.commandRefs > 0) {
    score += Math.min(45, evidence.commandRefs * 20);
    reasons.push(`对白/立绘引用 ${evidence.commandRefs} 次`);
  } else {
    reasons.push("无对白/立绘引用");
  }
  if (isLikelyMinorCharacterName(character.name)) {
    score -= 30;
    reasons.push("疑似称谓或群体角色");
  }
  const promotedByEvidence = evidence.commandRefs > 0 || evidence.sceneRefs >= 2;
  const strongOutlineRole = outlineRefs > 0 && (character.confidence ?? 0) >= 0.72 && character.description.trim().length >= 10;
  const shouldPromote = promotedByEvidence || strongOutlineRole || (score >= 46 && !isLikelyMinorCharacterName(character.name));
  const previousStatus = previous?.status;
  const status: CharacterCandidateReview["status"] = previousStatus === "ignored"
    ? "ignored"
    : previousStatus === "promoted" || shouldPromote
      ? "promoted"
      : "candidate";
  return {
    character,
    score: Math.max(0, Math.round(score)),
    status,
    reasons: [...new Set(reasons)],
    evidence,
  };
}

function buildCharacterCandidateReviews(
  characters: CharacterCandidate[],
  session: NovelImportSession,
  previousReviews: CharacterCandidateReview[] = session.character_candidates_review ?? [],
): CharacterCandidateReview[] {
  const merged = mergeCharacterCandidateList(characters);
  const previousByKey = new Map(previousReviews.flatMap((review) => characterKeysForReview(review.character).map((key) => [key, review] as const)));
  return merged
    .map((character) => reviewCharacterCandidate(character, characters, session, previousByKey.get(characterKeysForReview(character)[0] ?? "")))
    .sort((a, b) => b.score - a.score || a.character.first_seen_offset - b.character.first_seen_offset);
}

function splitReviewedCharacters(
  characters: CharacterCandidate[],
  session: NovelImportSession,
  previousReviews: CharacterCandidateReview[] = session.character_candidates_review ?? [],
): { confirmed: CharacterCandidate[]; reviews: CharacterCandidateReview[] } {
  const reviews = buildCharacterCandidateReviews(characters, session, previousReviews);
  return {
    confirmed: reviews.filter((review) => review.status === "promoted").map((review) => review.character),
    reviews,
  };
}

function characterReviewSources(session: NovelImportSession, updates: CharacterCandidate[] = []): CharacterCandidate[] {
  return [
    ...session.characters,
    ...(session.character_candidates_review ?? []).map((review) => review.character),
    ...updates,
  ];
}

function textFingerprint(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function partialMatchesChunk(partial: NovelAiChunkPartial | undefined, chunk: TextChunk): partial is NovelAiChunkPartial {
  return Boolean(
    partial &&
    partial.document_id === chunk.document_id &&
    partial.chunk_id === chunk.chunk_id &&
    partial.start_offset === chunk.start_offset &&
    partial.end_offset === chunk.end_offset &&
    partial.text_hash === textFingerprint(chunk.text)
  );
}

function withChunkMetadata(chunk: TextChunk, partial: NovelAiChunkPartial): NovelAiChunkPartial {
  return {
    ...partial,
    document_id: chunk.document_id,
    chunk_id: chunk.chunk_id,
    start_offset: chunk.start_offset,
    end_offset: chunk.end_offset,
    text_hash: textFingerprint(chunk.text),
  };
}

function isScanCheckpointStage(stage: string): stage is "summary" | "entities" | "timeline" {
  return stage === "summary" || stage === "entities" || stage === "timeline";
}

function isOutlineCheckpointStage(stage: string): stage is "mainline" | "structure" | "index" {
  return stage === "mainline" || stage === "structure" || stage === "index";
}

function applyScanCheckpoint(
  owner: NovelTaskOwnership,
  chunk: TextChunk,
  checkpoint: AiCheckpointEvent,
  modelName: string,
): void {
  if (!isNovelTaskOwnershipCurrent(owner)) return;
  if (!isScanCheckpointStage(checkpoint.stage)) {
    useNovelImportStore.setState((state) => isNovelTaskOwnershipCurrent(owner)
      ? ({ warnings: [...state.warnings, `未知扫描检查点：${checkpoint.stage}`] })
      : {});
    return;
  }
  useNovelImportStore.setState((state) => {
    if (!isNovelTaskOwnershipCurrent(owner)) return {};
    const current = partialMatchesChunk(state.session.scan_partials[chunk.chunk_id], chunk)
      ? state.session.scan_partials[chunk.chunk_id]
      : withChunkMetadata(chunk, {});
    const next = { ...current, modelName };
    if (checkpoint.stage === "summary") next.summary = checkpoint.payload as NovelAiChunkPartial["summary"];
    if (checkpoint.stage === "entities") next.entities = checkpoint.payload as NovelAiChunkPartial["entities"];
    if (checkpoint.stage === "timeline") next.timeline = checkpoint.payload as NovelAiChunkPartial["timeline"];
    return {
      session: touch({ ...state.session, scan_partials: { ...state.session.scan_partials, [chunk.chunk_id]: withChunkMetadata(chunk, next) } }),
      progress: markProgressHeartbeat(state.progress),
    };
  });
}

function applyOutlineCheckpoint(owner: NovelTaskOwnership, checkpoint: AiCheckpointEvent): void {
  if (!isNovelTaskOwnershipCurrent(owner)) return;
  if (checkpoint.stage === "source") {
    if (typeof checkpoint.payload !== "string" || !/^[a-f0-9]{64}$/.test(checkpoint.payload)) return;
    const sourceHash = checkpoint.payload;
    useNovelImportStore.setState((state) => {
      if (!isNovelTaskOwnershipCurrent(owner)) return {};
      const previous = state.session.outline_partials;
      const changed = previous.source_hash && previous.source_hash !== sourceHash;
      return { session: touch({ ...state.session, outline_partials: changed
        ? { batches: previous.batches, source_hash: sourceHash }
        : { ...previous, source_hash: sourceHash } }) };
    });
    flushNovelPersistenceSync(owner.projectId, true);
    return;
  }
  if (checkpoint.stage === "batch") {
    const row = checkpoint.payload as NonNullable<NovelAiOutlinePartial["batches"]>[number] | undefined;
    if (!row || !/^[a-f0-9]{64}$/.test(row.key) || !isOutlineCheckpointStage(row.stage)
      || !row.payload || typeof row.payload !== "object") return;
    useNovelImportStore.setState((state) => {
      if (!isNovelTaskOwnershipCurrent(owner)) return {};
      const previous = state.session.outline_partials;
      const batches = [...(previous.batches ?? []).filter(b => b.key !== row.key), row];
      return { session: touch({ ...state.session, outline_partials: { ...previous, batches } }),
        progress: markProgressHeartbeat(state.progress) };
    });
    flushNovelPersistenceSync(owner.projectId, true);
    return;
  }
  if (!isOutlineCheckpointStage(checkpoint.stage)) {
    useNovelImportStore.setState((state) => isNovelTaskOwnershipCurrent(owner)
      ? ({ warnings: [...state.warnings, `未知大纲检查点：${checkpoint.stage}`] })
      : {});
    return;
  }
  useNovelImportStore.setState((state) => {
    if (!isNovelTaskOwnershipCurrent(owner)) return {};
    const next = { ...state.session.outline_partials };
    if (checkpoint.stage === "mainline") next.mainline = checkpoint.payload as NovelAiOutlinePartial["mainline"];
    if (checkpoint.stage === "structure") next.structure = checkpoint.payload as NovelAiOutlinePartial["structure"];
    if (checkpoint.stage === "index") next.index = checkpoint.payload as NovelAiOutlinePartial["index"];
    return {
      session: touch({ ...state.session, outline_partials: next }),
      progress: markProgressHeartbeat(state.progress),
    };
  });
  flushNovelPersistenceSync(owner.projectId, true);
}

function applyScenePlanCheckpoint(
  owner: NovelTaskOwnership, chapterId: string, checkpoint: AiCheckpointEvent,
): void {
  if (!isNovelTaskOwnershipCurrent(owner) || checkpoint.stage !== "scene_batch") return;
  const row = checkpoint.payload as import("../novel-import/types").NovelAiSceneBatchCheckpoint | undefined;
  if (!row || typeof row.key !== "string" || !/^[a-f0-9]{64}$/.test(row.key)
    || !row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) return;
  useNovelImportStore.setState((state) => {
    if (!isNovelTaskOwnershipCurrent(owner)
      || !state.session.chapters.some(chapter => chapter.chapter_id === chapterId)) return {};
    const previous = state.session.scene_plan_partials ?? {};
    const batches = [...(previous[chapterId] ?? []).filter(item => item.key !== row.key), row];
    return {
      session: touch({ ...state.session, scene_plan_partials: { ...previous, [chapterId]: batches } }),
      progress: markProgressHeartbeat(state.progress),
    };
  });
  flushNovelPersistenceSync(owner.projectId, true);
}

function appendInspectableResult(result: Omit<NovelAiInspectableResult, "id" | "createdAt">): void {
  useNovelImportStore.setState((state) => ({
    inspectableResults: [
      ...state.inspectableResults,
      {
        ...result,
        id: `novel_ai_result_${nanoid(8)}`,
        createdAt: new Date().toISOString(),
      },
    ],
  }));
}

function stringifyPayload(payload: unknown): string {
  try {
    return shallowStructuredPayloadSummary(payload);
  } catch {
    // error-log-ignore: 这里只生成简短的调试摘要，无法序列化时退回普通字符串。
    return String(payload);
  }
}

function reportNovelImportError(input: {
  phase: string;
  modelLabel?: string;
  error: unknown;
  session: NovelImportSession;
  progress?: ProgressState;
  activeDetail?: string;
  modelTranscript?: string;
}): string {
  const detail = formatError(input.error);
  const errorType = classifyNovelImportError(input.error, detail, input.phase);
  const compactDetail = detail.replace(/\s+/g, " ").trim().slice(0, 180);
  const message = `${input.phase}：${errorType}${compactDetail ? `；${compactDetail}` : ""}`;
  const fullDetail = buildNovelImportErrorDetail(input, detail);
  const model = input.modelLabel ?? (input.modelTranscript?.trim() ? getNovelImportModelStatus().label : undefined);
  useEditorStore.getState().setLastError({
    message,
    tone: "error",
    reportable: true,
    source: "小说导入",
    detail: fullDetail,
    action: input.modelTranscript?.trim()
      ? "点击打开完整错误报告，查看模型完整输出、当前阶段和项目快照。"
      : "点击打开完整错误报告，查看当前阶段和项目快照。",
    error: input.error instanceof Error ? input.error : detail,
    context: {
      phase: input.phase,
      errorType,
      model,
      sessionId: input.session.session_id,
      aiStage: input.session.ai_stage,
      status: input.session.status,
      progress: input.progress,
      hasModelTranscript: Boolean(input.modelTranscript?.trim()),
      modelTranscriptLength: input.modelTranscript?.length ?? 0,
      chunkCount: input.session.chunks.length,
      scannedChunkCount: input.session.ai_chunk_analyses.length,
      chapterCount: input.session.chapters.length,
      sceneCount: input.session.scenes.length,
      document: input.session.document ? {
        documentId: input.session.document.document_id,
        fileName: input.session.document.file_name,
        totalChars: input.session.document.total_chars,
      } : undefined,
    },
  });
  return message;
}

function isBlankMainLine(): boolean {
  const editor = useEditorStore.getState();
  if (editor.nodes.length === 1 && editor.nodes[0]?.data.nodeKind === "start" && editor.edges.length === 0) return true;
  if (editor.nodes.length !== 2 || editor.edges.length !== 1) return false;
  const start = editor.nodes.find((node) => node.data.nodeKind === "start");
  const opening = editor.nodes.find((node) => isDefaultOpeningNode(node));
  const edge = editor.edges[0];
  return Boolean(start && opening && edge.source === start.id && edge.target === opening.id && (!edge.sourceHandle || edge.sourceHandle === "default"));
}

function removeDefaultOpeningLine(nodes: EditorNode[], edges: EditorEdge[]): { nodes: EditorNode[]; edges: EditorEdge[] } {
  const openingIds = new Set(nodes.filter((node) => isDefaultOpeningNode(node)).map((node) => node.id));
  if (openingIds.size === 0) return { nodes, edges };
  return {
    nodes: nodes.filter((node) => !openingIds.has(node.id)),
    edges: edges.filter((edge) => !openingIds.has(edge.source) && !openingIds.has(edge.target)),
  };
}

function novelGraphImportNotice(mode: GraphImportMode, count: number, reusedExistingImport = false): string {
  if (reusedExistingImport) {
    return "该 subagent job 的结果已经写入过蓝图，本次没有重复追加，已定位到已有解析节点树。";
  }
  if (mode === "blank_autoconnect") {
    return `已写入 ${count} 个解析节点，并自动接入空白蓝图入口主线。`;
  }
  return `已写入 ${count} 个解析节点，生成结果已放在画布空白区域作为独立节点树；未覆盖原有节点，也未接入现有工程流，需要启用时请手动连线。`;
}

function findImportLineMode(importLineId?: string): GraphImportMode | undefined {
  if (!importLineId) return undefined;
  return useEditorStore.getState().nodes.find((node) => node.data.editorMeta?.importLineId === importLineId)?.data.editorMeta?.graphImportMode;
}

function resolveNovelGraphImportMode(existingJob?: ProgressiveImportJob): GraphImportMode {
  const previous = existingJob?.graphImportMode ?? findImportLineMode(existingJob?.importLineId);
  if (previous === "append_isolated") return previous;
  if (previous === "blank_autoconnect") {
    const editor = useEditorStore.getState();
    const lineNodes = editor.nodes.filter(node => node.data.editorMeta?.importLineId === existingJob?.importLineId);
    // A saved decision is not permission to delete content authored while planning.
    if (lineNodes.length) {
      const allowed = new Set(lineNodes.map(node => node.id));
      for (const node of editor.nodes) if (node.data.nodeKind === "start") allowed.add(node.id);
      if (editor.nodes.every(node => allowed.has(node.id))
        && editor.edges.every(edge => allowed.has(edge.source) && allowed.has(edge.target))) return previous;
      return "append_isolated";
    }
  }
  return isBlankMainLine() ? "blank_autoconnect" : "append_isolated";
}

function graphBaseForImportMode(mode: GraphImportMode, nodes: EditorNode[], edges: EditorEdge[]): { nodes: EditorNode[]; edges: EditorEdge[] } {
  return mode === "blank_autoconnect" ? removeDefaultOpeningLine(nodes, edges) : { nodes, edges };
}

function withNovelGraphMetadata(node: EditorNode, input: { mode: GraphImportMode; sourceProcessJobId?: string; sourceProcessChapterIndex?: number }): EditorNode {
  return {
    ...node,
    data: {
      ...node.data,
      editorMeta: {
        ...node.data.editorMeta,
        graphImportMode: input.mode,
        sourceProcessJobId: input.sourceProcessJobId,
        sourceProcessChapterIndex: input.sourceProcessChapterIndex,
      },
    },
  };
}

function importedNovelLineEdges(
  layout: NovelImportLayout,
  nodes: EditorNode[],
  mode: GraphImportMode,
  lastInsertedNodeId?: string,
  edgeIndexOffset = 0,
): EditorEdge[] {
  return nodes
    .map((node, index) => {
      const sourceId = index === 0
        ? lastInsertedNodeId ?? (mode === "blank_autoconnect" ? "start" : undefined)
        : nodes[index - 1].id;
      return sourceId ? importedNovelEdge(layout.importLineId, sourceId, node.id, edgeIndexOffset + index) : undefined;
    })
    .filter((edge): edge is EditorEdge => Boolean(edge));
}

// Only split edges still owned by this import. An author may have changed the
// route while missing chapters were being retried; keep those edits verbatim.
function rejoinProcessChapters(
  layout: NovelImportLayout, previous: EditorNode[], incoming: EditorNode[], mode: GraphImportMode,
  current: { nodes: EditorNode[]; edges: EditorEdge[] },
) {
  const chapter = (node: EditorNode) => node.data.editorMeta!.sourceProcessChapterIndex!;
  const ordered = [...previous, ...incoming].sort((a, b) => chapter(a) - chapter(b));
  const ranks = new Map(ordered.map((node, rank) => [node.id, rank]));
  const normalized = (node: EditorNode): EditorNode => {
    const rank = ranks.get(node.id);
    if (rank === undefined || node.data.editorMeta?.importIndex === rank) return node;
    return { ...node, data: { ...node.data, editorMeta: { ...node.data.editorMeta, importIndex: rank } } };
  };
  const base = previous.length ? current : graphBaseForImportMode(mode, current.nodes, current.edges);
  const nodes = [...base.nodes.map(normalized), ...incoming.map(normalized)];
  if (!previous.length) {
    return { nodes, edges: [...base.edges, ...importedNovelLineEdges(layout, ordered, mode)], manual: false };
  }

  const fresh = new Set(incoming.map(node => node.id));
  const removed = new Set<string>();
  const added: EditorEdge[] = [];
  const taken = new Set(base.edges.map(edge => edge.id));
  let serial = ordered.length;
  let manual = false;
  const connect = (source: string, target: string) => {
    let edge = importedNovelEdge(layout.importLineId, source, target, serial++);
    while (taken.has(edge.id)) edge = importedNovelEdge(layout.importLineId, source, target, serial++);
    added.push(edge);
  };
  for (let i = 0; i < ordered.length;) {
    if (!fresh.has(ordered[i].id)) { i++; continue; }
    const first = i;
    while (i < ordered.length && fresh.has(ordered[i].id)) i++;
    const left = ordered[first - 1]?.id ?? (mode === "blank_autoconnect" ? "start" : undefined);
    const right = ordered[i]?.id;
    const outgoing = left ? base.edges.filter(edge => edge.source === left) : [];
    const gap = outgoing.find(edge => edge.target === right && edge.sourceHandle === "default"
      && edge.id.startsWith("novel_edge_" + layout.importLineId + "_")
      && !edge.targetHandle && !edge.data && !edge.label);
    const safe = left && right ? gap && outgoing.length === 1
      : left ? !outgoing.length : !base.edges.some(edge => edge.target === right);
    if (safe && gap) removed.add(gap.id);
    if (safe && left) connect(left, ordered[first].id);
    for (let j = first + 1; j < i; j++) connect(ordered[j - 1].id, ordered[j].id);
    if (safe && right) connect(ordered[i - 1].id, right);
    if (!safe) manual = true;
  }
  return { nodes, edges: [...base.edges.filter(edge => !removed.has(edge.id)), ...added], manual };
}

function findExistingProcessJobImport(jobId: string): NovelGraphImportResult | undefined {
  const importedNodes = useEditorStore.getState().nodes
    .filter((node) => node.data.editorMeta?.sourceProcessJobId === jobId)
    .sort((a, b) => (a.data.editorMeta?.importIndex ?? 0) - (b.data.editorMeta?.importIndex ?? 0));
  if (importedNodes.length === 0) return undefined;
  const lastNode = importedNodes[importedNodes.length - 1];
  const mode = lastNode.data.editorMeta?.graphImportMode ?? "append_isolated";
  return {
    lastInsertedNodeId: lastNode.id,
    mode,
    reusedExistingImport: true,
    notice: novelGraphImportNotice(mode, importedNodes.length, true),
    importedNodeIds: importedNodes.map((node) => node.id),
    importLineId: lastNode.data.editorMeta?.importLineId,
  };
}

function importedProcessChapterIndexes(jobId: string): Set<number> {
  return new Set(
    useEditorStore.getState().nodes
      .filter((node) => node.data.editorMeta?.sourceProcessJobId === jobId)
      .map((node) => node.data.editorMeta?.sourceProcessChapterIndex)
      .filter((value): value is number => typeof value === "number" && Number.isInteger(value)),
  );
}

function hasLegacyProcessJobImport(jobId: string): boolean {
  return useEditorStore.getState().nodes.some(
    (node) => node.data.editorMeta?.sourceProcessJobId === jobId
      && node.data.editorMeta?.sourceProcessChapterIndex === undefined,
  );
}

function characterLookupKey(value?: string | null): string {
  return characterIdentityKey(value);
}

const protagonistPlaceholderKeys = new Set([
  "protagonist",
  "main_character",
  "maincharacter",
  "main_char",
  "mainchar",
  "mainrole",
  "lead",
  "hero",
  "heroine",
  "player",
  "mc",
  "主角",
  "主人公",
  "男主",
  "女主",
  "我",
].map(characterLookupKey));

function isProtagonistPlaceholder(value?: string | null): boolean {
  const key = characterLookupKey(value);
  return Boolean(key && protagonistPlaceholderKeys.has(key));
}

function characterDisplayName(characterId: string, characters: CharacterCandidate[]): string {
  const key = characterLookupKey(characterId);
  if (!key) return characterId;
  const directMatches = characters.filter((character) => [
    characterLookupKey(character.character_id),
    characterLookupKey(character.name),
    ...character.aliases.map(characterLookupKey),
  ].includes(key));
  const romanizedMatches = characters.filter((character) => characterKeysForCommandReference(character).includes(key));
  const matched = directMatches.length === 1
    ? directMatches[0]
    : romanizedMatches.length === 1
      ? romanizedMatches[0]
      : undefined;
  return matched?.name?.trim() || characterId;
}

function preferredSceneCharacterName(sceneCharacters: string[] = [], characters: CharacterCandidate[]): string | undefined {
  const sceneName = sceneCharacters
    .map((item) => item.trim())
    .find((item) => item && !isLikelyMinorCharacterName(item))
    ?? sceneCharacters.map((item) => item.trim()).find(Boolean);
  if (sceneName) {
    const displayName = characterDisplayName(sceneName, characters).trim();
    return displayName || sceneName;
  }
  return characters.find((character) => {
    const directKeys = [character.character_id, character.name, ...character.aliases];
    return directKeys.some(isProtagonistPlaceholder) || /主角|主人公/.test(character.description);
  })?.name?.trim();
}

function buildSceneCharacterFallbacks(adapted: AdaptedScene, characters: CharacterCandidate[], sceneCharacters: string[] = []): Map<string, string> {
  const ids = new Set<string>();
  for (const command of adapted.scene_beat.commands) {
    if (command.type === "dialog" || command.type === "sprite") ids.add(command.character_id);
  }
  const fallback = preferredSceneCharacterName(sceneCharacters, characters);
  const fallbacks = new Map<string, string>();
  if (fallback) {
    for (const id of ids) {
      if (isProtagonistPlaceholder(id)) fallbacks.set(id, fallback);
    }
  }
  const singleCharacterFallback = sceneCharacters.map((item) => item.trim()).find(Boolean);
  if (ids.size === 1 && singleCharacterFallback) {
    const [onlyId] = [...ids];
    if (!fallbacks.has(onlyId)) fallbacks.set(onlyId, singleCharacterFallback);
  }
  return fallbacks;
}

function applyCharacterDisplayNames(adapted: AdaptedScene, characters: CharacterCandidate[], sceneCharacters: string[] = []): AdaptedScene {
  const fallbackNames = buildSceneCharacterFallbacks(adapted, characters, sceneCharacters);
  return {
    ...adapted,
    scene_beat: {
      ...adapted.scene_beat,
      commands: adapted.scene_beat.commands.map((command) => {
        if (command.type === "dialog" || command.type === "sprite") {
          const fromRegistry = characterDisplayName(command.character_id, characters);
          return { ...command, character_id: fromRegistry === command.character_id ? fallbackNames.get(command.character_id) ?? fromRegistry : fromRegistry };
        }
        return command;
      }),
    },
  };
}

function collectUsedSceneIds(adaptedScenes: AdaptedScene[] = []): Set<string> {
  const editorSceneIds = useEditorStore.getState().nodes
    .map((node) => node.data.scene?.scene_id)
    .filter((sceneId): sceneId is string => Boolean(sceneId));
  const adaptedSceneIds = adaptedScenes
    .map((scene) => scene.scene_beat.scene_id)
    .filter((sceneId): sceneId is string => Boolean(sceneId));
  return new Set([...editorSceneIds, ...adaptedSceneIds]);
}

interface SceneIdAliasIndex {
  aliases: Map<string, Set<string>>;
  labels: Map<string, string>;
}

function normalizeSceneAlias(value?: string | null): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function addSceneAlias(index: SceneIdAliasIndex, alias: string | undefined | null, sceneId: string): void {
  const key = normalizeSceneAlias(alias);
  if (!key || !sceneId) return;
  const matches = index.aliases.get(key) ?? new Set<string>();
  matches.add(sceneId);
  index.aliases.set(key, matches);
}

function sceneDisplayLabel(scene?: AdaptedScene["scene_beat"], fallback?: string): string {
  return scene?.scene_display_name?.trim() || scene?.title?.trim() || fallback || "";
}

function buildSceneIdAliasIndex(scenes: SceneCandidate[], adaptedScenes: AdaptedScene[]): SceneIdAliasIndex {
  const index: SceneIdAliasIndex = { aliases: new Map(), labels: new Map() };
  const candidatesById = new Map(scenes.map((scene) => [scene.scene_candidate_id, scene]));

  for (const adapted of adaptedScenes) {
    const finalSceneId = adapted.scene_beat.scene_id;
    if (!finalSceneId) continue;
    const candidate = candidatesById.get(adapted.source_scene_candidate_id);
    index.labels.set(finalSceneId, sceneDisplayLabel(adapted.scene_beat, candidate?.display_name ?? candidate?.title));
    for (const alias of [
      finalSceneId,
      adapted.source_scene_candidate_id,
      adapted.scene_beat.title,
      adapted.scene_beat.scene_display_name,
      candidate?.title,
      candidate?.display_name,
    ]) {
      addSceneAlias(index, alias, finalSceneId);
    }
  }

  for (const node of useEditorStore.getState().nodes) {
    const scene = node.data.scene;
    if (!scene?.scene_id) continue;
    index.labels.set(scene.scene_id, sceneDisplayLabel(scene, node.data.label));
    addSceneAlias(index, scene.scene_id, scene.scene_id);
    addSceneAlias(index, scene.title, scene.scene_id);
    addSceneAlias(index, scene.scene_display_name, scene.scene_id);
    addSceneAlias(index, node.data.label, scene.scene_id);
  }

  return index;
}

function resolveSceneAlias(index: SceneIdAliasIndex, value?: string | null): string | undefined {
  const key = normalizeSceneAlias(value);
  if (!key) return undefined;
  const matches = index.aliases.get(key);
  if (!matches || matches.size !== 1) return undefined;
  return [...matches][0];
}

function resolveBranchSuggestions(input: {
  suggestions: BranchSuggestion[];
  scenes: SceneCandidate[];
  adaptedScenes: AdaptedScene[];
}): { suggestions: BranchSuggestion[]; warnings: string[] } {
  const index = buildSceneIdAliasIndex(input.scenes, input.adaptedScenes);
  const warnings: string[] = [];
  const resolved: BranchSuggestion[] = [];
  const seenSuggestionIds = new Set<string>();

  for (const suggestion of input.suggestions) {
    if (seenSuggestionIds.has(suggestion.suggestion_id)) {
      warnings.push(`已跳过重复的联想节点 "${suggestion.suggestion_id}"。`);
      continue;
    }
    seenSuggestionIds.add(suggestion.suggestion_id);

    if (suggestion.confidence < 0.6) {
      warnings.push(`已跳过低置信度联想节点 "${suggestion.suggestion_id}"（confidence=${suggestion.confidence}）。`);
      continue;
    }

    const sourceSceneId =
      resolveSceneAlias(index, suggestion.source_scene_id) ??
      resolveSceneAlias(index, suggestion.source_scene_display_name);
    if (!sourceSceneId) {
      warnings.push(`已跳过无法解析来源场景的联想节点 "${suggestion.suggestion_id}"：source_scene_id=${suggestion.source_scene_id || "(空)"}。`);
      continue;
    }

    resolved.push({
      ...suggestion,
      source_scene_id: sourceSceneId,
      source_scene_display_name: suggestion.source_scene_display_name ?? index.labels.get(sourceSceneId),
      enabled_by_default: false,
    });
  }

  return { suggestions: resolved, warnings };
}

function ensureUniqueImportedSceneId(adapted: AdaptedScene, usedSceneIds: Set<string>, fallbackSeed: string): AdaptedScene {
  const previousSceneId = adapted.scene_beat.scene_id;
  const fallback = `novel_scene_${fallbackSeed.replace(/[^A-Za-z0-9_-]/g, "_") || nanoid(8)}`;
  const sceneId = nextUniqueSceneId(previousSceneId, usedSceneIds, fallback);
  if (sceneId === previousSceneId) return adapted;
  const scene = {
    ...adapted.scene_beat,
    scene_id: sceneId,
    commands: remapSceneSelfTargets(adapted.scene_beat.commands, previousSceneId, sceneId),
  };
  return {
    ...adapted,
    scene_beat: scene,
    source_mapping: updateSourceMappingAfterEdit(adapted.source_mapping, scene),
    warnings: [
      ...adapted.warnings,
      `Novel import renamed duplicate or invalid scene_id "${previousSceneId || fallbackSeed}" to "${sceneId}" before writing the graph.`,
    ],
  };
}

function remapBranchSuggestionSourceSceneIds(suggestions: BranchSuggestion[], fromSceneId: string, toSceneId: string): BranchSuggestion[] {
  if (!fromSceneId || fromSceneId === toSceneId) return suggestions;
  return suggestions.map((suggestion) => suggestion.source_scene_id === fromSceneId ? { ...suggestion, source_scene_id: toSceneId } : suggestion);
}

function remapAssetSuggestionSourceSceneIds(
  suggestions: AssetSuggestion[],
  fromSceneIds: string[],
  toSceneId: string,
  displayName?: string | null,
): AssetSuggestion[] {
  const sources = new Set(fromSceneIds.filter(Boolean));
  return suggestions.map((suggestion) => sources.has(suggestion.source_scene_id)
    ? { ...suggestion, source_scene_id: toSceneId, source_scene_display_name: suggestion.source_scene_display_name ?? displayName ?? undefined }
    : suggestion);
}

function buildLayout(sessionId: string, existingJob?: ProgressiveImportJob): NovelImportLayout {
  const editor = useEditorStore.getState();
  const blank = isBlankMainLine();
  const base = createNovelImportLayout(editor.nodes, sessionId);
  if (existingJob?.layoutStartPosition) {
    return {
      ...base,
      importLineId: existingJob.importLineId,
      startPosition: existingJob.layoutStartPosition,
      columnGap: existingJob.layoutColumnGap ?? base.columnGap,
      rowGap: existingJob.layoutRowGap ?? base.rowGap,
      columns: existingJob.layoutColumns ?? base.columns,
    };
  }
  return {
    ...base,
    importLineId: existingJob?.importLineId ?? base.importLineId,
    startPosition: blank ? { x: (editor.nodes[0]?.position?.x ?? 40) + 360, y: editor.nodes[0]?.position?.y ?? 220 } : base.startPosition,
  };
}

const playerVisibleDiagnosticPattern = /章节原文缺失|原文内容缺失|原文缺失|原文不可用|原文未提供|未返回结构化\s*scenes|fallback\s*scene|待复核的\s*subagent\s*输出|source text is incomplete|source is incomplete/i;

function safeProcessResultText(result: { resultText: string; summary: string; chapterTitle: string; chunkIndex: number }): string {
  const candidate = (result.resultText || result.summary).trim();
  if (candidate && !playerVisibleDiagnosticPattern.test(candidate)) return candidate;
  const title = result.chapterTitle ? `${result.chapterTitle} ` : "";
  return `${title}第 ${result.chunkIndex + 1} 个切片需要作者复核后写入正式剧情。`;
}

function fallbackSceneFromProcessResult(result: { chunkId: string; chapterTitle: string; chapterIndex: number; chunkIndex: number; resultText: string; summary: string }): SceneBeat {
  const text = safeProcessResultText(result);
  return {
    scene_id: `process_${result.chunkId}`,
    scene_display_name: result.chapterTitle ? `${result.chapterTitle} · 切片 ${result.chunkIndex + 1}` : `切片 ${result.chunkIndex + 1}`,
    title: result.chapterTitle ? `${result.chapterTitle} · 切片 ${result.chunkIndex + 1}` : `导入切片 ${result.chunkIndex + 1}`,
    summary: result.summary || text.slice(0, 180),
    chapter: result.chapterIndex,
    tags: ["novel_process", "needs_review"],
    commands: [{ type: "narration", text: text.slice(0, 1200) }],
  };
}

function adaptedFromProcessScene(scene: SceneBeat, input: { chunkId: string; resultText: string; summary: string; usedFallbackScene?: boolean; qualityWarnings?: string[]; warnings?: string[] }): AdaptedScene {
  const qualityWarnings = [
    ...(scene.tags.includes("needs_review") ? ["该场景由非结构化切片结果生成，请作者复核后再发布。"] : []),
    ...(input.usedFallbackScene ? ["该切片未返回结构化场景，当前结果仅供作者复核。"] : []),
    ...(input.qualityWarnings ?? []),
    ...(input.warnings ?? []),
  ];
  return {
    adapted_scene_id: `adapted_${scene.scene_id}`,
    source_scene_candidate_id: input.chunkId,
    scene_beat: scene,
    source_mapping: {
      document_id: input.chunkId,
      start_offset: 0,
      end_offset: input.resultText.length,
      source_excerpt: input.summary || input.resultText.slice(0, 400),
      adapted_command_ids: scene.commands.map((_, index) => `cmd_${index + 1}`),
    },
    warnings: [...new Set(qualityWarnings)],
    needs_review: qualityWarnings.length > 0,
  };
}

function applyLinkPolishPatchToScene(scene: SceneBeat, patch: { choiceId: string; choiceText: string; choiceDisplayName?: string | null; targetSceneId: string; targetTitle: string; targetSummary: string; openingText?: string | null }): SceneBeat {
  const commands = scene.commands.map((command) => {
    if (command.type !== "choice") return command;
    return {
      ...command,
      choices: command.choices.map((choice) => (
        choice.choice_id === patch.choiceId
          ? { ...choice, text: patch.choiceText, choice_display_name: patch.choiceDisplayName ?? choice.choice_display_name }
          : choice
      )),
    };
  });
  if (scene.scene_id !== patch.targetSceneId) return { ...scene, commands };
  const targetCommands = [...commands];
  const firstTextIndex = targetCommands.findIndex((command) => command.type === "narration" || command.type === "dialog");
  if (patch.openingText && firstTextIndex >= 0) {
    const command = targetCommands[firstTextIndex];
    targetCommands[firstTextIndex] = { ...command, text: patch.openingText } as typeof command;
  }
  return {
    ...scene,
    title: patch.targetTitle,
    scene_display_name: patch.targetTitle,
    summary: patch.targetSummary,
    commands: targetCommands,
  };
}

async function polishProcessScenes(scenes: SceneBeat[], providerSelection?: ProviderSelectionPayload): Promise<{ scenes: SceneBeat[]; warnings: string[] }> {
  const byId = new Map(scenes.map((scene) => [scene.scene_id, scene]));
  const links = scenes.flatMap((sourceScene) => sourceScene.commands.flatMap((command) => {
    if (command.type !== "choice") return [];
    return command.choices.flatMap((choice) => {
      const targetScene = byId.get(choice.target_scene_id);
      if (!targetScene) return [];
      return [{
        sourceScene,
        targetScene,
        choiceId: choice.choice_id,
        choiceText: choice.text,
        choiceDisplayName: choice.choice_display_name,
      }];
    });
  }));
  if (links.length === 0) return { scenes, warnings: [] };
  const response = await backendClient.polishNovelProcessLinks({ links, providerSelection });
  let nextScenes = scenes;
  for (const patch of response.patches) {
    nextScenes = nextScenes.map((scene) => applyLinkPolishPatchToScene(scene, patch));
  }
  return { scenes: nextScenes, warnings: response.warnings.concat(response.patches.flatMap((patch) => patch.warnings ?? [])) };
}

function materializeBranchSuggestions(input: {
  importLineId: string;
  suggestions: BranchSuggestion[];
  memoryMode: ImportOptions["memory_mode"];
}): number {
  const grouped = new Map<string, BranchSuggestion[]>();
  for (const suggestion of input.suggestions) {
    if (suggestion.enabled_by_default || suggestion.confidence < 0.6) continue;
    const list = grouped.get(suggestion.source_scene_id) ?? [];
    list.push(suggestion);
    grouped.set(suggestion.source_scene_id, list);
  }
  if (grouped.size === 0) return 0;

  let created = 0;
  const createdNodeIds: string[] = [];
  useEditorStore.getState().recordGraphHistory();
  useEditorStore.setState((editor) => {
    const nodes = [...editor.nodes];
    const edges = [...editor.edges];
    const nodesBySceneId = new Map(nodes
      .filter((node) => node.data.scene && node.data.editorMeta?.importLineId === input.importLineId)
      .map((node) => [node.data.scene!.scene_id, node]));
    const nextNodes: EditorNode[] = [];
    const nextEdges: EditorEdge[] = [];

    for (const [sourceSceneId, suggestions] of grouped) {
      const sourceNode = nodesBySceneId.get(sourceSceneId);
      if (!sourceNode) continue;
      const alreadyMaterialized = nodes.some((node) => node.data.editorMeta?.importLineId === input.importLineId && node.data.editorMeta?.debugNotes === `branch_source:${sourceNode.id}`);
      if (alreadyMaterialized) continue;

      const defaultEdges = edges.filter((edge) => edge.source === sourceNode.id && (!edge.sourceHandle || edge.sourceHandle === "default"));
      // An ambiguous or broken authored continuation needs review, not a fabricated ending.
      if (defaultEdges.length > 1) continue;
      const defaultEdge = defaultEdges[0];
      const nextNode = defaultEdge ? nodes.find((node) => node.id === defaultEdge.target) : undefined;
      if (defaultEdge && !nextNode) continue;
      // Explicit in-scene control flow owns its destinations.
      if (sourceNode.data.scene!.commands.some((command) =>
        command.type === "jump" || command.type === "conditional_jump" || command.type === "choice")) continue;
      const choiceId = `choice_import_${nanoid(8)}`;
      const x = sourceNode.position.x + 340;
      const y = sourceNode.position.y + 40;
      const choiceNode: EditorNode = {
        id: choiceId,
        type: "choiceNode",
        position: { x, y },
        data: {
          nodeKind: "choice",
          label: "AI 推测分支",
          description: "小说导入时根据冲突点生成的分支入口。主线会继续原文顺序，其他选项供作者继续开发。",
          memoryMode: input.memoryMode,
          aiSettings: { authorGoal: "继续扩写导入的剧情分支。", generationOutline: "", autoExtractMemory: false, autoApplyMemory: false },
          previewState: { currentCommandIndex: 0, isPlaying: false },
          editorMeta: {
            collapsedInspectorSections: [],
            source: "imported",
            importLineId: input.importLineId,
            debugNotes: `branch_source:${sourceNode.id}`,
          },
          choice: {
            type: "choice",
            choices: [
              { choice_id: "mainline", choice_display_name: "继续原文主线", text: "继续原文主线", target_scene_id: "", conditions: [] },
              ...suggestions.map((suggestion, index) => ({
                choice_id: `branch_${index + 1}_${suggestion.suggestion_id}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64),
                choice_display_name: suggestion.choice_display_name ?? "推测分支",
                text: suggestion.choice_text,
                target_scene_id: "",
                conditions: [],
              })),
            ],
          },
        },
      };
      nextNodes.push(choiceNode);
      createdNodeIds.push(choiceNode.id);
      nextEdges.push({ id: `novel_branch_edge_${input.importLineId}_${sourceNode.id}_choice`, source: sourceNode.id, target: choiceNode.id, sourceHandle: "default" });
      let mainlineTarget = nextNode;
      if (!mainlineTarget) {
        const endingNode = createEndNode({ x: x + 340, y }, input.memoryMode);
        endingNode.data.label = "原文结束";
        endingNode.data.description = "已导入原文的终点；推测分支仍需作者审阅与续写。";
        endingNode.data.ending!.ending_title = "原文结束";
        endingNode.data.editorMeta = {
          ...endingNode.data.editorMeta,
          source: "imported",
          importLineId: input.importLineId,
          debugNotes: `branch_mainline_end:${sourceNode.id}`,
        };
        nextNodes.push(endingNode);
        createdNodeIds.push(endingNode.id);
        mainlineTarget = endingNode;
      }
      nextEdges.push({ id: `novel_branch_edge_${input.importLineId}_${choiceNode.id}_mainline`, source: choiceNode.id, target: mainlineTarget.id, sourceHandle: "mainline" });
      // The explicit end node now owns termination, so the source must reach the choice.
      if (sourceNode.data.scene!.is_ending) {
        const sourceIndex = nodes.findIndex((node) => node.id === sourceNode.id);
        nodes[sourceIndex] = { ...sourceNode, data: { ...sourceNode.data,
          scene: { ...sourceNode.data.scene!, is_ending: false } } };
      }
      suggestions.forEach((suggestion, index) => {
        const branchNodeId = `node_import_branch_${nanoid(8)}`;
        const branchSceneId = `import_branch_${nanoid(8)}`;
        const branchHandle = choiceNode.data.choice!.choices[index + 1].choice_id;
        const branchNode: EditorNode = {
          id: branchNodeId,
          type: "sceneNode",
          position: { x: x + 340, y: y + (index + 1) * 220 },
          data: {
            nodeKind: "scene",
            label: suggestion.choice_display_name ?? "AI 推测分支",
            description: `${suggestion.branch_summary}\n\nAI 推测分支，待作者继续开发。`,
            memoryMode: input.memoryMode,
            aiSettings: { authorGoal: suggestion.branch_summary, generationOutline: suggestion.branch_summary, autoExtractMemory: false, autoApplyMemory: false },
            previewState: { currentCommandIndex: 0, isPlaying: false },
            editorMeta: {
              collapsedInspectorSections: [],
              source: "imported",
              importLineId: input.importLineId,
              debugNotes: `branch_suggestion:${suggestion.suggestion_id}`,
              needsReview: true,
            },
            scene: {
              scene_id: branchSceneId,
              title: suggestion.choice_display_name ?? "AI 推测分支",
              summary: suggestion.branch_summary,
              commands: [{ type: "narration", text: `AI 推测分支占位：${suggestion.branch_summary}` }],
              tags: ["novel_import", "ai_branch_stub"],
              chapter: 0,
            },
          },
        };
        nextNodes.push(branchNode);
        createdNodeIds.push(branchNode.id);
        nextEdges.push({ id: `novel_branch_edge_${input.importLineId}_${choiceNode.id}_${branchNode.id}`, source: choiceNode.id, target: branchNode.id, sourceHandle: branchHandle });
      });
      if (defaultEdge) {
        const edgeIndex = edges.findIndex((edge) => edge.id === defaultEdge.id);
        if (edgeIndex >= 0) edges.splice(edgeIndex, 1);
      }
      created += 1;
    }

    if (nextNodes.length === 0) return {};
    return { nodes: [...nodes, ...nextNodes], edges: [...edges, ...nextEdges], dirty: true };
  });
  if (createdNodeIds.length > 0) useEditorStore.getState().declutterNodesAround(createdNodeIds);
  return created;
}

export function getNovelImportModelStatus(): NovelImportModelStatus {
  const selection = getNovelProviderSelectionPayload();
  const budget = getAvailableInputTokens(selection);
  return {
    configured: Boolean(selection),
    label: selection ? `${selection.connection_id} / ${selection.model_id}` : "未配置文本生成模型",
    contextBudget: budget.budget,
    availableInputBudget: budget.available,
    reservedBudget: budget.reserved,
  };
}

export const useNovelImportStore = create<NovelImportStore>((set, get) => ({
  ownershipGeneration: 0,
  session: createEmptySession(),
  pendingImport: undefined,
  modelStream: createEmptyModelStream(),
  inspectableResults: [],
  errors: [],
  warnings: [],
  splitDiagnostic: { status: "idle" },
  jobCreation: { status: "idle" },
  checkingProcessReceipt: false,
  processing: loadNovelProcessingState(),
  persistence: createEmptyNovelPersistenceState(),
  scanRetries: 0,
  isProcessing: false,

  toggleModelStream: () => set((state) => ({ modelStream: { ...state.modelStream, open: !state.modelStream.open } })),
  connectImportedLineToEntry: () => {
    const current = get();
    if (current.isProcessing) throw new Error("请先等待生成结束，再接入游戏入口。");
    const lineId = novelReportLineId(current, useEditorStore.getState().nodes);
    if (!lineId) throw new Error("当前任务没有可接入的生成结果。");
    const editor = useEditorStore.getState();
    const connected = connectNovelEntry(editor.nodes, editor.edges, lineId);
    editor.recordGraphHistory();
    useEditorStore.setState({
      nodes: connected.nodes, edges: connected.edges, dirty: true,
      selectedNodeId: connected.inspection.firstNodeId,
    });
    editor.setNotice(`已将 ${connected.inspection.importedCount} 个生成场景接入游戏入口，可撤销。`);
  },
  hydratePersistence: (persistence) => {
    flushNovelPersistenceSync();
    if (novelPersistenceSyncTimer !== undefined) window.clearTimeout(novelPersistenceSyncTimer);
    novelPersistenceSyncTimer = undefined;
    novelStoreProjectId = useProjectStore.getState().projectId;
    const suppliedPersistence = persistence;
    if (!persistence && typeof window !== "undefined") {
      try {
        persistence = readSmallNovelTaskCache(novelStoreProjectId);
      } catch (error) {
        reportFrontendError("editor.novel-import", error, { operation: "restore-project-task-cache", projectId: novelStoreProjectId });
      }
    }
    set((current) => ({ ownershipGeneration: current.ownershipGeneration + 1 }));
    const restoreProjectId = novelStoreProjectId;
    const restoreGeneration = get().ownershipGeneration;
    try {
      set({ pendingProcessSubmission: loadProcessSubmission(restoreProjectId), processReceiptMessage: undefined, checkingProcessReceipt: false });
    } catch (error) {
      reportFrontendError("editor.novel-import", error, { operation: "restore-process-submission", projectId: restoreProjectId });
      set({ pendingProcessSubmission: undefined, processReceiptMessage: "无法读取本机任务提交记录。", checkingProcessReceipt: false });
    }
    const restore = (value: NovelPersistenceState) => {
      const restored = recoverNovelPersistenceState(normalizeNovelPersistenceState(value));
      const savedProcessing = restored.processingSnapshot
        ? createEmptyNovelProcessingState(restored.processingSnapshot)
        : createEmptyNovelProcessingState();
      const processing = recoverLocalProcessJobs(savedProcessing, restoreProjectId);
      const importJob = restored.importJobSnapshot?.status === "running"
        ? { ...restored.importJobSnapshot, status: "paused" as const, pauseRequested: false, cancelRequested: false }
        : restored.importJobSnapshot;
      persistNovelProcessingState(processing);
      set({
        session: restored.sessionSnapshot ?? createEmptySession(),
        pendingImport: undefined, importJob, progress: undefined, modelStream: createEmptyModelStream(),
        processing, persistence: restored, inspectableResults: restored.inspectableResults,
        errors: restored.errors, warnings: restored.warnings,
        splitDiagnostic: { status: "idle" }, jobCreation: { status: "idle" }, isProcessing: false,
      });
    };
    if (!persistence) {
      clearModelStreamDeltaQueue();
      const emptyPersistence = createEmptyNovelPersistenceState();
      set({
        session: createEmptySession(),
        pendingImport: undefined,
        importJob: undefined,
        progress: undefined,
        modelStream: createEmptyModelStream(),
        inspectableResults: [],
        errors: [],
        warnings: [],
        splitDiagnostic: { status: "idle" },
        jobCreation: { status: "idle" },
        processing: loadNovelProcessingState(),
        persistence: emptyPersistence,
        scanRetries: 0,
        isProcessing: false,
      });
      restoringNovelTaskCache = { projectId: restoreProjectId, generation: restoreGeneration };
      void readLargeNovelTaskCache(restoreProjectId).then(value => {
        if (novelStoreProjectId !== restoreProjectId || useProjectStore.getState().projectId !== restoreProjectId
          || get().ownershipGeneration !== restoreGeneration || get().session.document || get().pendingImport || get().isProcessing) return;
        if (value) restore(value);
      }).catch(error => reportFrontendError("editor.novel-import", error, {
        operation: "restore-large-task-cache", projectId: restoreProjectId,
      })).finally(() => {
        if (restoringNovelTaskCache?.projectId === restoreProjectId
          && restoringNovelTaskCache.generation === restoreGeneration) {
          restoringNovelTaskCache = undefined;
          scheduleNovelPersistenceSync();
        }
      });
      return;
    }
    const restored = recoverNovelPersistenceState(normalizeNovelPersistenceState(persistence));
    const processing = restored.processingSnapshot
      ? createEmptyNovelProcessingState(restored.processingSnapshot)
      : createEmptyNovelProcessingState();
    // Only migrate the legacy global cache when the supplied project's saved
    // job identities prove its owner. Unattributed data remains recoverable.
    if (suppliedPersistence && typeof window !== "undefined") {
      try {
        const legacyRaw = window.localStorage.getItem(novelProcessingStorageKey);
        if (legacyRaw) {
          const legacy = JSON.parse(legacyRaw) as Partial<NovelProcessingState>;
          const known = new Set(processing.jobs.map(job => job.jobId));
          if (legacy.jobs?.length && legacy.jobs.every(job => known.has(job.jobId))) {
            persistNovelProcessingState(processing);
            window.localStorage.removeItem(novelProcessingStorageKey);
          }
        }
      } catch (error) {
        reportFrontendError("editor.novel-import", error, { operation: "validate-legacy-task-cache", projectId: novelStoreProjectId });
      }
    }
    // A paid response can finish writing to IndexedDB before the project
    // metadata write is acknowledged. Restore only missing receipts from that
    // exact session so an older project snapshot cannot cause a new request.
    if (suppliedPersistence?.sessionSnapshot?.document && typeof window !== "undefined") {
      let inFlight: Promise<boolean> | undefined;
      const recovery: NonNullable<typeof restoringNovelTaskCache> = {
        projectId: restoreProjectId, generation: restoreGeneration,
        readPaidReceipts: () => {
          if (restoringNovelTaskCache !== recovery || get().ownershipGeneration !== restoreGeneration) return Promise.resolve(false);
          inFlight ??= readNovelTaskCacheCopies(restoreProjectId).then(copies => {
            if (restoringNovelTaskCache !== recovery || novelStoreProjectId !== restoreProjectId
              || useProjectStore.getState().projectId !== restoreProjectId
              || get().ownershipGeneration !== restoreGeneration) return false;
            const current = get().session;
            const session = copies.reduce((session, copy) => mergeCachedAdaptationCheckpoints(session, copy?.sessionSnapshot), current);
            if (session !== current) set({ session });
            restoringNovelTaskCache = undefined;
            scheduleNovelPersistenceSync();
            return true;
          }).catch(error => {
            reportFrontendError("editor.novel-import", error, { operation: "restore-paid-adaptation-receipts", projectId: restoreProjectId });
            return false;
          }).finally(() => { inFlight = undefined; });
          return inFlight;
        },
      };
      restoringNovelTaskCache = recovery;
      restore(persistence);
      void recovery.readPaidReceipts?.();
    } else {
      restore(persistence);
    }
  },

  exportResults: (format, completedOnly = false) => buildNovelResultExport(get().persistence, format, { completedOnly, includeAppendix: true }),

  retryChunkResult: async (chunkId) => {
    const state = get();
    const task = state.processing.tasks.find((item) => item.chunkId === chunkId);
    if (task) get().retryNovelAgentTask(task.agentTaskId);
    else if (state.session.chunks.some((chunk) => chunk.chunk_id === chunkId)) {
      set((current) => ({
        session: touch({
          ...current.session,
          ai_chunk_analyses: current.session.ai_chunk_analyses.filter((analysis) => analysis.chunk_id !== chunkId),
        }),
        warnings: [...current.warnings, "已将该扫描 chunk 置回待处理；继续 AI 解析时会跳过已完成 chunk，只重跑缺失项。"],
      }));
      await get().startAiAnalysis();
    }
  },

  retryFailedItems: async () => {
    get().retryFailedNovelAgentTasks();
    const hasFailedScanChunk = Object.values(get().persistence.chunkResults).some((result) =>
      (result.status === "failed" || result.status === "timeout_suspected") &&
      get().session.chunks.some((chunk) => chunk.chunk_id === result.chunkId)
    );
    if (hasFailedScanChunk) await get().startAiAnalysis();
  },

  updateImportOptions: (options) => set((state) => ({
    session: touch({ ...state.session, import_options: { ...state.session.import_options, ...options } }),
  })),

  resetSession: () => {
    set((current) => ({ ownershipGeneration: current.ownershipGeneration + 1 }));
    clearModelStreamDeltaQueue();
    clearNovelProcessingState();
    set({
      session: createEmptySession(),
      pendingImport: undefined,
      importJob: undefined,
      progress: undefined,
      modelStream: createEmptyModelStream(),
      inspectableResults: [],
      errors: [],
      warnings: [],
      splitDiagnostic: { status: "idle" },
      jobCreation: { status: "idle" },
      processing: createEmptyNovelProcessingState(),
      persistence: createEmptyNovelPersistenceState(),
      scanRetries: 0,
      isProcessing: false,
    });
  },

  importFile: async (file) => {
    if (get().isProcessing) return;
    clearModelStreamDeltaQueue();
    set({
      isProcessing: true,
      errors: [],
      splitDiagnostic: { status: "idle" },
      jobCreation: { status: "idle" },
      progress: createProgressState({
        phase: "import",
        current: 0,
        total: 1,
        message: "正在分析小说文件",
        detail: `正在分析 ${file.name} 的格式、编码、文本规模和章节结构。`,
        cancellable: false,
      }),
    });
    try {
      const pendingImport = await analyzeNovelFile(file, get().session.import_options.language);
      const sameNameDifferentHash = findSameNameDifferentHash(get().persistence, pendingImport.document);
      const reusableBook = findReusableBookByHash(get().persistence, pendingImport.document);
      const reusableSession = reusableBook && get().persistence.sessionSnapshot?.document?.document_id === reusableBook.bookId
        ? get().persistence.sessionSnapshot
        : undefined;
      if (sameNameDifferentHash) {
        const warning = `检测到同名文件 "${pendingImport.document.file_name}" 的内容 hash 已变化；不会复用上次章节拆分，请重新拆分。`;
        set((state) => ({ warnings: [...state.warnings, warning] }));
        if (typeof window !== "undefined") window.alert(warning);
      }
      if (reusableBook && reusableSession?.document && !sameNameDifferentHash) {
        const shouldReuse = typeof window === "undefined"
          ? true
          : window.confirm(`检测到相同文件 hash，可复用《${reusableBook.title}》上次章节拆分和已完成结果。是否恢复？`);
        if (shouldReuse) {
          const sourcePaths = Array.from(new Set([
            ...(reusableSession.document.source_paths ?? []),
            ...(pendingImport.document.source_paths ?? []),
            pendingImport.document.original_path ?? pendingImport.document.file_name,
          ].filter(Boolean)));
          const restoredSession = touch({
            ...reusableSession,
            document: {
              ...reusableSession.document,
              file_name: pendingImport.document.file_name,
              file_hash: pendingImport.document.file_hash,
              file_size: pendingImport.document.file_size,
              original_path: pendingImport.document.original_path,
              source_paths: sourcePaths,
              metadata: {
                ...reusableSession.document.metadata,
                ...pendingImport.document.metadata,
                reused_from_book_id: reusableBook.bookId,
              },
            },
          });
          set({
            pendingImport: undefined,
            session: restoredSession,
            inspectableResults: get().persistence.inspectableResults,
            processing: get().persistence.processingSnapshot ? createEmptyNovelProcessingState(get().persistence.processingSnapshot) : get().processing,
            errors: [],
            warnings: [`已复用相同 hash 的上次章节拆分和已完成结果：${reusableBook.title}`],
            progress: undefined,
            isProcessing: false,
          });
          return;
        }
      }
      set({
        pendingImport,
        inspectableResults: [],
        progress: undefined,
        isProcessing: false,
      });
    } catch (error) {
      const summary = reportNovelImportError({
        phase: "小说文件读取",
        error,
        session: get().session,
        progress: get().progress,
        activeDetail: `正在读取 ${file.name}`,
      });
      set((state) => ({ errors: [...state.errors, summary], progress: undefined, isProcessing: false }));
    }
  },

  confirmDirectImport: () => set((state) => {
    const pending = state.pendingImport;
    if (!pending) return {};
    if (pending.preflight.recommended_action === "split_required") {
      return {
        errors: [...state.errors, "当前文件超过直接处理上限，必须先拆分，不能整本直接处理。"],
        progress: undefined,
        isProcessing: false,
      };
    }
    const importRecord = createBookImportRecord(pending.document, pending.preflight, "direct");
    const chunks = chunkDocumentText(pending.document.document_id, pending.document.normalized_text, state.session.import_options);
    clearNovelProcessingState();
    return {
      pendingImport: undefined,
      session: resetSessionForCommittedImport(state.session, pending.document, importRecord, chunks, "imported"),
      importJob: undefined,
      inspectableResults: [],
      processing: createEmptyNovelProcessingState({ config: state.processing.config }),
      errors: [],
      warnings: pending.preflight.encoding_warning ? [pending.preflight.encoding_warning] : [],
      progress: undefined,
      isProcessing: false,
    };
  }),

  startChapterSplitImport: async () => {
    const pending = get().pendingImport;
    if (!pending || get().isProcessing) return;
    const importRecord = createBookImportRecord(pending.document, pending.preflight, "chapter_split");
    set((state) => ({
      progress: createProgressState({
        phase: "import",
        current: 0,
        total: pending.document.normalized_text.length || 1,
        message: "正在进行本地章节拆分",
        detail: pending.document.file_name,
        cancellable: false,
      }, state.progress),
      isProcessing: true,
      errors: [],
      splitDiagnostic: { status: "started", startedAt: new Date().toISOString() },
    }));
    try {
      const { chapters, report } = await splitNovelChaptersAsync(pending.document.normalized_text, {
        bookId: deriveBookId({ documentId: pending.document.document_id, sessionId: get().session.session_id }),
        fileType: pending.document.file_type,
        metadata: pending.document.metadata,
        onProgress: (progress) => {
          set((state) => ({
            progress: createProgressState({
              phase: "import",
              current: progress.current,
              total: progress.total,
              message: progress.message,
              detail: pending.document.file_name,
              cancellable: false,
            }, state.progress),
          }));
        },
      });
      const chunks = chunkDocumentText(pending.document.document_id, pending.document.normalized_text, get().session.import_options, chapters);
      const baseSession = resetSessionForCommittedImport(get().session, pending.document, importRecord, chunks, "chapters_split");
      const processing = buildProcessingStateForChapters({
        document: pending.document,
        sessionId: baseSession.session_id,
        chapters,
        previous: get().processing,
      });
      persistNovelProcessingState(processing);
      set((state) => ({
        pendingImport: undefined,
        session: touch({ ...baseSession, chapters, chunks, chapter_split_report: report }),
        importJob: undefined,
        inspectableResults: [],
        processing,
        errors: [],
        splitDiagnostic: {
          status: "completed",
          startedAt: get().splitDiagnostic.startedAt,
          completedAt: new Date().toISOString(),
          chapterCount: chapters.length,
        },
        warnings: [
          ...(pending.preflight.encoding_warning ? [pending.preflight.encoding_warning] : []),
          report.needsHumanConfirmation
            ? `本地章节拆分完成：${chapters.length} 个章节，需要人工确认低置信度或异常章节。`
            : `本地章节拆分完成：${chapters.length} 个章节，可进入章节预览和勾选。`,
          ...state.warnings.filter((warning) => !warning.includes("本地章节拆分完成")),
        ],
        progress: undefined,
        isProcessing: false,
      }));
    } catch (error) {
      const summary = reportNovelImportError({
        phase: "本地章节拆分",
        error,
        session: get().session,
        progress: get().progress,
        activeDetail: `正在拆分 ${pending.document.file_name}`,
      });
      set((state) => ({
        errors: [...state.errors, summary],
        splitDiagnostic: {
          status: "failed",
          startedAt: state.splitDiagnostic.startedAt,
          completedAt: new Date().toISOString(),
          errorMessage: summary,
        },
        progress: undefined,
        isProcessing: false,
      }));
    }
  },

  cancelPendingImport: () => set({
    pendingImport: undefined,
    progress: undefined,
    isProcessing: false,
  }),

  updateDocumentText: (text) => set((state) => {
    const document = state.session.document;
    if (!document) return {};
    const normalized = normalizeText(text);
    const nextDocument = { ...document, normalized_text: normalized, total_chars: normalized.length };
    const chunks = shouldRefreshChunksImmediatelyAfterEdit(normalized)
      ? chunkDocumentText(nextDocument.document_id, normalized, state.session.import_options)
      : [];
    clearNovelProcessingState();
    return {
      session: touch({
        ...state.session,
        document: nextDocument,
        chunks,
        ai_stage: "landing",
        ai_chunk_analyses: [],
        scan_partials: {},
        outline_partials: {},
        planned_chapter_ids: [],
        validation_reports: [],
        quality_report: undefined,
        quality_risk_accepted: false,
        ai_outline: undefined,
        chapters: [],
        chapter_split_report: undefined,
        scenes: [],
        characters: [],
        character_candidates_review: [],
        adapted_scenes: [],
        adaptation_checkpoints: undefined,
        asset_suggestions: [],
        branch_suggestions: [],
        conflict_points: [],
      }),
      inspectableResults: [],
      processing: createEmptyNovelProcessingState({ config: state.processing.config }),
    };
  }),

  splitChapters: async () => {
    const state = get();
    const document = state.session.document;
    if (!document) {
      set((current) => ({ errors: [...current.errors, "请先导入小说文本。"] }));
      return;
    }
    if (state.isProcessing) return;
    set((current) => ({
      progress: createProgressState({
        phase: "import",
        current: 0,
        total: document.normalized_text.length || 1,
        message: "正在重新拆分章节",
        detail: document.file_name,
        cancellable: false,
      }, current.progress),
      isProcessing: true,
      errors: [],
      splitDiagnostic: { status: "started", startedAt: new Date().toISOString() },
    }));
    try {
      const { chapters, report } = await splitNovelChaptersAsync(document.normalized_text, {
        bookId: deriveBookId({ documentId: document.document_id, sessionId: get().session.session_id }),
        fileType: document.file_type,
        metadata: document.metadata,
        onProgress: (progress) => {
          set((current) => ({
            progress: createProgressState({
              phase: "import",
              current: progress.current,
              total: progress.total,
              message: progress.message,
              detail: document.file_name,
              cancellable: false,
            }, current.progress),
          }));
        },
      });
      const chunks = chunkDocumentText(document.document_id, document.normalized_text, get().session.import_options, chapters);
      const processing = buildProcessingStateForChapters({
        document,
        sessionId: get().session.session_id,
        chapters,
        previous: get().processing,
      });
      persistNovelProcessingState(processing);
      set((current) => ({
        session: touch({ ...current.session, chapters, chunks, status: "chapters_split", chapter_split_report: report }),
        processing,
        warnings: [
          ...current.warnings,
          report.needsHumanConfirmation
            ? `本地章节拆分完成：${chapters.length} 个章节，需要人工确认。`
            : `本地章节拆分完成：${chapters.length} 个章节。`,
        ],
        progress: undefined,
        isProcessing: false,
        splitDiagnostic: {
          status: "completed",
          startedAt: get().splitDiagnostic.startedAt,
          completedAt: new Date().toISOString(),
          chapterCount: chapters.length,
        },
      }));
    } catch (error) {
      const summary = reportNovelImportError({
        phase: "本地章节拆分",
        error,
        session: get().session,
        progress: get().progress,
        activeDetail: `正在拆分 ${document.file_name}`,
      });
      set((current) => ({
        errors: [...current.errors, summary],
        splitDiagnostic: {
          status: "failed",
          startedAt: current.splitDiagnostic.startedAt,
          completedAt: new Date().toISOString(),
          errorMessage: summary,
        },
        progress: undefined,
        isProcessing: false,
      }));
    }
  },
  prepareChapterSelection: () => set((state) => {
    const document = state.session.document;
    const chapters = state.session.chapters.length > 0 ? state.session.chapters : state.processing.chapterSnapshots;
    if (chapters.length === 0) return { errors: [...state.errors, document ? "请先完成本地章节拆分。" : "没有可选择的章节，请先导入小说或恢复已有任务。"] };
    const processing = syncProcessingChapters(state.processing, chapters);
    persistNovelProcessingState(processing);
    return {
      session: document && state.session.chapters.length === 0 ? touch({ ...state.session, chapters, status: "chapters_split" }) : state.session,
      processing,
    };
  }),
  toggleProcessingChapter: (chapterId) => set((state) => {
    const selected = new Set(state.processing.selectedChapterIds);
    if (selected.has(chapterId)) selected.delete(chapterId);
    else selected.add(chapterId);
    const processing = { ...state.processing, selectedChapterIds: [...selected], updatedAt: new Date().toISOString() };
    persistNovelProcessingState(processing);
    return { processing, jobCreation: { status: "idle" } };
  }),
  setProcessingChapterGroup: (ids, checked) => set((state) => {
    const chapters = state.session.chapters.length ? state.session.chapters : state.processing.chapterSnapshots;
    const group = new Set(ids);
    const selected = new Set(state.processing.selectedChapterIds);
    const selectedChapterIds = chapters.map(chapter => chapter.chapter_id)
      .filter(id => group.has(id) ? checked : selected.has(id));
    const processing = { ...state.processing, selectedChapterIds, updatedAt: new Date().toISOString() };
    persistNovelProcessingState(processing);
    return { processing, jobCreation: { status: "idle" } };
  }),
  selectAllProcessingChapters: () => set((state) => {
    const chapters = state.session.chapters.length > 0 ? state.session.chapters : state.processing.chapterSnapshots;
    const processing = { ...state.processing, selectedChapterIds: chapters.map((chapter) => chapter.chapter_id), updatedAt: new Date().toISOString() };
    persistNovelProcessingState(processing);
    return { processing, jobCreation: { status: "idle" } };
  }),
  invertProcessingChapterSelection: () => set((state) => {
    const chapters = state.session.chapters.length > 0 ? state.session.chapters : state.processing.chapterSnapshots;
    const selected = new Set(state.processing.selectedChapterIds);
    const processing = {
      ...state.processing,
      selectedChapterIds: chapters.filter((chapter) => !selected.has(chapter.chapter_id)).map((chapter) => chapter.chapter_id),
      updatedAt: new Date().toISOString(),
    };
    persistNovelProcessingState(processing);
    return { processing, jobCreation: { status: "idle" } };
  }),
  selectProcessingVolume: (volumeLabel) => set((state) => {
    const chapters = state.session.chapters.length > 0 ? state.session.chapters : state.processing.chapterSnapshots;
    const processing = {
      ...state.processing,
      selectedChapterIds: chapters.filter((chapter) => getChapterVolumeLabel(chapter) === volumeLabel).map((chapter) => chapter.chapter_id),
      updatedAt: new Date().toISOString(),
    };
    persistNovelProcessingState(processing);
    return { processing, jobCreation: { status: "idle" } };
  }),
  selectOnlyUnprocessedChapters: () => set((state) => {
    const chapters = state.session.chapters.length > 0 ? state.session.chapters : state.processing.chapterSnapshots;
    const processing = {
      ...state.processing,
      selectedChapterIds: chapters
        .filter((chapter) => getChapterProcessStatus(chapter.chapter_id, state.processing) === "unprocessed")
        .map((chapter) => chapter.chapter_id),
      updatedAt: new Date().toISOString(),
    };
    persistNovelProcessingState(processing);
    return { processing, jobCreation: { status: "idle" } };
  }),
  selectOnlyFailedChapters: () => set((state) => {
    const chapters = state.session.chapters.length > 0 ? state.session.chapters : state.processing.chapterSnapshots;
    const processing = {
      ...state.processing,
      selectedChapterIds: chapters
        .filter((chapter) => getChapterProcessStatus(chapter.chapter_id, state.processing) === "failed")
        .map((chapter) => chapter.chapter_id),
      updatedAt: new Date().toISOString(),
    };
    persistNovelProcessingState(processing);
    return { processing, jobCreation: { status: "idle" } };
  }),
  clearProcessingChapterSelection: () => set((state) => {
    const processing = { ...state.processing, selectedChapterIds: [], updatedAt: new Date().toISOString() };
    persistNovelProcessingState(processing);
    return { processing, jobCreation: { status: "idle" } };
  }),
  updateNovelProcessingConfig: (config) => set((state) => {
    const processing = { ...state.processing, config: sanitizeNovelProcessingConfig({ ...state.processing.config, ...config }), updatedAt: new Date().toISOString() };
    persistNovelProcessingState(processing);
    return { processing };
  }),
  updateNovelProcessingDraft: (draft) => set((state) => {
    const processing = { ...state.processing, ...draft, updatedAt: new Date().toISOString() };
    persistNovelProcessingState(processing);
    return { processing };
  }),
  checkNovelProcessReceipt: async () => {
    const state = get();
    const submission = state.pendingProcessSubmission;
    if (!submission || state.checkingProcessReceipt || state.jobCreation.status === "creating") return;
    const owner = captureNovelTaskOwnership(submission.job.jobId);
    set({ checkingProcessReceipt: true, processReceiptMessage: "正在查询原任务…" });
    try {
      const receipt = await backendClient.readNovelProcessReceipt(submission.job.jobId);
      if (!isNovelTaskOwnershipCurrent(owner) || get().pendingProcessSubmission?.job.jobId !== submission.job.jobId) return;
      if (receipt) set(finishProcessSubmission(receipt, submission, owner.projectId, get()));
      else set({ processReceiptMessage: "后端暂未找到原任务。可再次查询，或在原文与处理设置一致时重试同一提交。" });
    } catch (error) {
      if (isNovelTaskOwnershipCurrent(owner)) {
        set({ processReceiptMessage: `原任务暂时无法查询。${formatError(error)}` });
      }
    } finally {
      if (isNovelTaskOwnershipCurrent(owner)) set({ checkingProcessReceipt: false });
    }
  },
  createNovelProcessingJob: async (options) => {
    const state = get();
    const ownership = captureNovelTaskOwnership("creating");
    if (state.jobCreation.status === "creating" || state.checkingProcessReceipt) return;
    let pending: NovelProcessSubmission | undefined;
    try {
      pending = loadProcessSubmission(ownership.projectId);
    } catch (error) {
      set({ jobCreation: { status: "failed", message: `无法读取本机任务提交记录。${formatError(error)}` } });
      return;
    }
    if (pending && !options?.retrySubmission) {
      set({ pendingProcessSubmission: pending });
      await get().checkNovelProcessReceipt();
      return;
    }
    if (!pending && options?.retrySubmission) return;
    const document = state.session.document;
    const existingChapters = state.session.chapters.length > 0 ? state.session.chapters : state.processing.chapterSnapshots;
    const chapters = existingChapters.length > 0
      ? existingChapters
      : document
        ? [createFullDocumentProcessingChapter(document)]
        : [];
    if (!document && chapters.length === 0) {
      const message = "没有可编排的章节；请先导入小说或恢复已有 job。";
      set({ errors: [...state.errors, message], jobCreation: { status: "failed", message } });
      return;
    }
    if (!document) {
      const message = "当前只恢复了任务快照，缺少原文，不能重新生成 chunk。已有任务仍可查看和重试。";
      set({ errors: [...state.errors, message], jobCreation: { status: "failed", message } });
      return;
    }
    const retainedSelectedChapterIds = state.processing.selectedChapterIds.filter((chapterId) => chapters.some((chapter) => chapter.chapter_id === chapterId));
    const selectedChapterIds = retainedSelectedChapterIds.length > 0
      ? retainedSelectedChapterIds
      : existingChapters.length === 0 && chapters.length === 1
        ? [chapters[0].chapter_id]
        : [];
    if (selectedChapterIds.length === 0) {
      const message = "请至少勾选一个章节。";
      set({ errors: [...state.errors, message], jobCreation: { status: "failed", message } });
      return;
    }
    const matchingJob = findMatchingNovelProcessJob(state.processing, selectedChapterIds);
    if (matchingJob && !options?.regenerate && !pending) {
      const message = `相同章节已存在任务 ${matchingJob.jobId}，未重复创建。请查看任务工作台；需要再次执行时使用“重新生成 chunk/task”。`;
      set({
        warnings: [...state.warnings, message],
        jobCreation: { status: "duplicate", message, jobId: matchingJob.jobId, chunkCount: matchingJob.totalChunks },
      });
      return;
    }
    if (options?.regenerate && isNovelProcessJobActive(matchingJob)) {
      const message = `任务 ${matchingJob?.jobId ?? ""} 仍在运行，不能同时重新生成。请先等待任务结束或在任务工作台中取消。`;
      set({
        warnings: [...state.warnings, message],
        jobCreation: { status: "duplicate", message, jobId: matchingJob?.jobId, chunkCount: matchingJob?.totalChunks },
      });
      return;
    }
    const providerSelection = getNovelProviderSelectionPayload();
    if (!providerSelection) {
      set({ jobCreation: { status: "failed", message: "请先在“模型/连接”中配置文本生成模型。" } });
      set({ errors: [...state.errors, "请先在“模型/连接”中配置文本生成模型，subagent 批处理需要后端模型。"] });
      return;
    }
    set({
      jobCreation: {
        status: "creating",
        message: options?.regenerate ? "正在重新生成 chunk 并创建任务…" : "正在创建任务…",
      },
    });
    const config = sanitizeNovelProcessingConfig(state.processing.config);
    const bookId = deriveBookId({ projectId: useProjectStore.getState().projectId, documentId: document.document_id, sessionId: state.session.session_id });
    const rawChunks = createChunksForSelectedChapters({
      bookId,
      documentText: document.normalized_text,
      chapters,
      selectedChapterIds,
      config,
    });
    const chapterById = new Map(chapters.map((chapter) => [chapter.chapter_id, chapter]));
    const apiChunks: NovelProcessChunkPayload[] = rawChunks.map((chunk) => {
      const chapter = chapterById.get(chunk.chapterId);
      return {
        chunkId: pending?.chunks[chunk.globalIndex]?.chunkId ?? chunk.chunkId,
        chapterTitle: chapter?.title ?? "",
        chapterIndex: chapter?.index ?? 0,
        chunkIndex: chunk.indexInChapter,
        chunkText: document.normalized_text.slice(chunk.startOffset, chunk.endOffset),
        startOffset: chunk.startOffset,
        endOffset: chunk.endOffset,
        previousContextSummary: chunk.overlapBefore.slice(-800),
        nextContextHint: chunk.overlapAfter.slice(0, 800),
      };
    });
    try {
      set({
        jobCreation: {
          status: "creating",
          message: `正在创建任务：${rawChunks.length} 个 chunk，最大并发 ${config.maxConcurrency}…`,
          chunkCount: rawChunks.length,
        },
      });
      const payload: NovelProcessJobCreatePayload = {
        bookId,
        title: document.title || document.file_name || useProjectStore.getState().title,
        chunks: apiChunks,
        userInstruction: state.processing.userInstruction || "请把小说切片改写为可合并的 AgentVN 视觉小说场景草案。",
        outputFormat: state.processing.outputFormat || "visual_novel_blueprint",
        promptVersion: state.processing.promptVersion || "novel-process-v3",
        maxConcurrency: config.maxConcurrency,
        maxRetries: config.maxRetryCount,
        providerSelection,
      };
      const localJob = createNovelProcessJob({
        bookId,
        selectedChapterIds,
        chunks: rawChunks,
        config,
        userInstruction: state.processing.userInstruction,
        outputFormat: state.processing.outputFormat,
        promptVersion: state.processing.promptVersion,
      });
      const job = { ...localJob, jobId: pending?.job.jobId ?? `novel_request_${crypto.randomUUID()}`,
        modelName: `${providerSelection.connection_id} / ${providerSelection.model_id}` };
      const fingerprint = await processSubmissionFingerprint(payload);
      if (!isNovelTaskOwnershipCurrent(ownership)) return;
      const saveSubmission = () => {
        if (!isNovelTaskOwnershipCurrent(ownership)) return undefined;
        const previous = loadProcessSubmission(ownership.projectId);
        if (previous && (previous.job.jobId !== pending?.job.jobId || previous.fingerprint !== fingerprint)) {
          set({ pendingProcessSubmission: previous, jobCreation: { status: "idle" },
            processReceiptMessage: "请恢复原文、章节选择和处理设置，再重试同一提交。仍可按原编号查询。" });
          return undefined;
        }
        const submission = previous ?? { job, chunks: rawChunks, fingerprint };
        window.localStorage.setItem(processSubmissionKey(ownership.projectId), JSON.stringify(submission));
        return submission;
      };
      const submission = navigator.locks
        ? await navigator.locks.request(processSubmissionKey(ownership.projectId), saveSubmission)
        : saveSubmission();
      if (!submission || !isNovelTaskOwnershipCurrent(ownership)) return;
      set({ pendingProcessSubmission: submission, processReceiptMessage: undefined });
      const apiJob = await backendClient.createNovelProcessJob({ ...payload, requestId: submission.job.jobId });
      if (!isNovelTaskOwnershipCurrent(ownership)) return;
      set(finishProcessSubmission(apiJob, submission, ownership.projectId, get()));
    } catch (error) {
      reportFrontendError("editor.novel-import", error, { operation: "create-processing-job", ...ownership });
      if (!isNovelTaskOwnershipCurrent(ownership)) return;
      const detail = error instanceof Error ? error.message : String(error);
      if (get().jobCreation.status === "created") {
        set((current) => ({ warnings: [...current.warnings, `任务已创建，但任务面板快照暂未读取成功：${detail}`] }));
        return;
      }
      if (get().pendingProcessSubmission) {
        set({ jobCreation: { status: "idle" }, processReceiptMessage: "未收到任务提交确认。请查询原任务，避免重复执行。" });
        await get().checkNovelProcessReceipt();
        return;
      }
      const message = `创建后端 subagent job 失败：${detail}`;
      set((current) => ({
        errors: [...current.errors, message],
        jobCreation: { status: "failed", message },
      }));
    }
  },
  syncNovelProcessingJobStatus: (jobId, status) => set((state) => {
    const localStatus: NovelProcessJobStatus = status === "completed"
      ? "completed"
      : status === "cancelled"
        ? "cancelled"
        : status === "failed" || status === "failed_partial"
          ? "failed"
          : "processing";
    let changed = false;
    const jobs = state.processing.jobs.map((job) => {
      if (job.jobId !== jobId || job.status === localStatus) return job;
      changed = true;
      return { ...job, status: localStatus };
    });
    if (!changed) return {};
    const processing = { ...state.processing, jobs, updatedAt: new Date().toISOString() };
    persistNovelProcessingState(processing);
    return { processing };
  }),
  syncNovelProcessingJobSnapshot: (job) => set((state) => {
    const processing = syncNovelProcessingFromPanelJob(state.processing, job);
    if (processing === state.processing) return {};
    persistNovelProcessingState(processing);
    return { processing };
  }),
  retryNovelAgentTask: (agentTaskId) => set((state) => {
    const processing = retryAgentTaskInState(state.processing, agentTaskId);
    persistNovelProcessingState(processing);
    return { processing };
  }),
  retryFailedNovelAgentTasks: () => set((state) => {
    const processing = retryFailedAgentTasksInState(state.processing);
    persistNovelProcessingState(processing);
    return { processing };
  }),
  markNovelAgentTaskFailed: (agentTaskId, errorMessage) => set((state) => {
    const processing = markAgentTaskFailedInState(state.processing, agentTaskId, errorMessage);
    persistNovelProcessingState(processing);
    return { processing };
  }),
  setNovelChunkResult: (chunkId, result, tokenUsage) => set((state) => {
    const processing = setChunkResultInState(state.processing, chunkId, result, tokenUsage);
    persistNovelProcessingState(processing);
    return { processing };
  }),
  importNovelProcessJobResults: async (jobId, reviewed) => {
    const ownership = captureNovelTaskOwnership(jobId);
    const activeAtStart = get().processing.activeJobId;
    const ownsImport = () => isNovelTaskOwnershipCurrent(ownership) && get().processing.activeJobId === activeAtStart;
    const requestKey = JSON.stringify(ownership);
    const existingRequest = novelResultImports.get(requestKey);
    if (existingRequest) return existingRequest;
    const pending = (async () => {
    const providerSelection = getNovelProviderSelectionPayload();
    try {
      const results = await backendClient.getNovelProcessJobResults(jobId);
      if (results.jobId !== jobId) throw new Error("返回的章节不属于当前任务，请重新读取。");
      if (!ownsImport()) return undefined;
      if (reviewed && !sameChapterEdition(reviewed, results)) throw new ChapterEditionChanged();
      if (hasLegacyProcessJobImport(jobId)) {
        return findExistingProcessJobImport(jobId);
      }
      const importedChapterIndexes = importedProcessChapterIndexes(jobId);
      const chapterEntries = completedChapters(results)
        .filter((result) => !importedChapterIndexes.has(result.chapterIndex));
      const scenes = chapterEntries.map((entry) => entry.scene);
      if (scenes.length === 0) {
        const existingImport = findExistingProcessJobImport(jobId);
        if (existingImport) return existingImport;
        set((current) => ({ errors: [...current.errors, "暂无可导入的完整章节，请先重试失败部分。"] }));
        return undefined;
      }
      const usedSceneIds = collectUsedSceneIds(get().session.adapted_scenes);
      for (const node of useEditorStore.getState().nodes) {
        const sceneId = node.data.scene?.scene_id?.trim();
        if (sceneId) usedSceneIds.add(sceneId);
      }
      const sceneIdWarnings: string[] = [];
      const uniqueScenes = scenes.map((scene, index) => {
        const sourceResult = chapterEntries[Math.min(index, chapterEntries.length - 1)];
        const unique = ensureUniqueSceneBeatId(scene, usedSceneIds, `process_${jobId}_chapter_${sourceResult.chapterIndex + 1}`);
        if (unique.renamedFrom !== undefined) {
          sceneIdWarnings.push(
            `小说导入已将重复或无效 scene_id "${unique.renamedFrom || "(空)"}" 自动改为 "${unique.scene.scene_id}"。`,
          );
        }
        return unique.scene;
      });
      const polished = await polishProcessScenes(uniqueScenes, providerSelection);
      if (!ownsImport()) return undefined;
      const processCharacterCandidates = results.completedResults.flatMap((result) => result.characterCandidates ?? []);
      const mergedProcessCharacters = mergeCharacterCandidateList([
        ...get().session.characters,
        ...processCharacterCandidates,
      ]);
      const reviewedProcessCharacters = splitReviewedCharacters(
        mergedProcessCharacters,
        get().session,
        get().session.character_candidates_review,
      );
      const adaptedScenes = polished.scenes.map((scene, index) => {
        const chapterResult = chapterEntries[Math.min(index, chapterEntries.length - 1)];
        const sourceResult = results.completedResults.find((result) => chapterResult.sourceChunkIds.includes(result.chunkId));
        // Keep zero-based job identity for retries, but number scenes from the original chapter order.
        return adaptedFromProcessScene({ ...scene, chapter: chapterResult.chapterIndex + 1 }, {
          chunkId: `chapter_${chapterResult.chapterIndex}`,
          resultText: chapterResult.summary,
          summary: chapterResult.summary,
          qualityWarnings: chapterResult.qualityWarnings,
          warnings: sourceResult?.warnings,
        });
      });
      const currentState = get();
      if (!ownsImport()) return undefined;
      const existingImport = findExistingProcessJobImport(jobId);
      const graphImportMode = existingImport?.mode ?? resolveNovelGraphImportMode();
      const layout = buildLayout(currentState.session.session_id);
      if (existingImport?.importLineId) layout.importLineId = existingImport.importLineId;
      const memoryMode = currentState.session.import_options.memory_mode;
      const editor = useEditorStore.getState();
      const nodes = adaptedScenes.map((adapted, index) =>
        withNovelGraphMetadata(adaptedSceneToNode(adapted, layout, index, memoryMode), {
          mode: graphImportMode,
          sourceProcessJobId: jobId,
          sourceProcessChapterIndex: chapterEntries[index]?.chapterIndex,
        })
      );
      const existingImportedNodes = useEditorStore.getState().nodes
        .filter((node) => node.data.editorMeta?.sourceProcessJobId === jobId)
        .sort((a, b) => (a.data.editorMeta?.sourceProcessChapterIndex ?? 0) - (b.data.editorMeta?.sourceProcessChapterIndex ?? 0));
      const graph = rejoinProcessChapters(layout, existingImportedNodes, nodes, graphImportMode, editor);
      editor.recordGraphHistory();
      useEditorStore.setState({ nodes: graph.nodes, edges: graph.edges, dirty: true });
      for (const node of nodes) {
        editor.registerNewNodeEffect(node.id, "imported");
      }
      editor.declutterNodesAround(nodes.map((node) => node.id));
      const lastInsertedNodeId = nodes[nodes.length - 1]?.id;
      const importResult: NovelGraphImportResult = {
        lastInsertedNodeId,
        mode: graphImportMode,
        reusedExistingImport: false,
        notice: graph.manual
          ? "已补入章节，保留了手动调整的连线。请在蓝图中连接新增场景。"
          : existingImportedNodes.length > 0
          ? `已补写 ${adaptedScenes.length} 个恢复完成的章节场景，已有章节未重复导入。`
          : novelGraphImportNotice(graphImportMode, adaptedScenes.length),
        importedNodeIds: nodes.map((node) => node.id),
        importLineId: layout.importLineId,
      };
      set((current) => ({
        session: touch({
          ...current.session,
          characters: mergedProcessCharacters,
          character_candidates_review: reviewedProcessCharacters.reviews,
          ai_outline: current.session.ai_outline
            ? { ...current.session.ai_outline, characters: mergedProcessCharacters }
            : current.session.ai_outline,
          adapted_scenes: [...current.session.adapted_scenes, ...adaptedScenes],
          ai_stage: "report",
          status: "imported_to_graph",
        }),
        importJob: current.importJob ? { ...current.importJob, status: "completed", generatedCount: adaptedScenes.length, lastInsertedNodeId, completedAt: new Date().toISOString(), graphImportMode } : current.importJob,
        warnings: [...current.warnings, ...results.warnings, ...sceneIdWarnings, ...polished.warnings, importResult.notice],
      }));
      return importResult;
    } catch (error) {
      if (error instanceof ChapterEditionChanged) throw error;
      reportFrontendError("editor.novel-import", error, { operation: "import-processing-results", ...ownership });
      if (!ownsImport()) return undefined;
      const detail = error instanceof Error ? error.message : String(error);
      set((current) => ({ errors: [...current.errors, `导入章节失败：${detail}`] }));
      return undefined;
    }
    })();
    novelResultImports.set(requestKey, pending);
    const release = () => {
      if (novelResultImports.get(requestKey) === pending) novelResultImports.delete(requestKey);
    };
    void pending.then(release, release);
    return pending;
  },
  splitScenes: () => set({ errors: ["默认小说导入流程已改为大模型场景规划，请先确认 AI 大纲。"] }),
  extractCharacters: () => set({ errors: ["角色识别已由 AI 全文扫描生成，请在大纲确认页复核。"] }),

  updateChapter: (chapter) => get().updateOutlineChapter(chapter),
  updateOutlineChapter: (chapter) => set((state) => {
    const chapters = state.session.chapters.map((item) => item.chapter_id === chapter.chapter_id ? chapter : item);
    const processing = syncProcessingChapters(state.processing, chapters);
    persistNovelProcessingState(processing);
    return { session: touch({ ...state.session, chapters, ai_outline: state.session.ai_outline ? { ...state.session.ai_outline, chapters } : undefined }), processing };
  }),
  removeOutlineChapter: (chapterId) => set((state) => {
    const chapters = state.session.chapters.filter((chapter) => chapter.chapter_id !== chapterId).map((chapter, index) => ({ ...chapter, index }));
    const processing = syncProcessingChapters(state.processing, chapters);
    persistNovelProcessingState(processing);
    return { session: touch({ ...state.session, chapters, ai_outline: state.session.ai_outline ? { ...state.session.ai_outline, chapters } : undefined }), processing };
  }),
  updateSceneCandidate: (scene) => set((state) => ({
    session: touch({ ...state.session, scenes: state.session.scenes.map((item) => item.scene_candidate_id === scene.scene_candidate_id ? scene : item) }),
  })),
  updateCharacter: (character) => get().updateOutlineCharacter(character),
  updateOutlineCharacter: (character) => set((state) => {
    const characters = state.session.characters.map((item) => item.character_id === character.character_id ? character : item);
    const character_candidates_review = state.session.character_candidates_review?.map((review) =>
      review.character.character_id === character.character_id ? { ...review, character } : review
    );
    return { session: touch({ ...state.session, characters, character_candidates_review, ai_outline: state.session.ai_outline ? { ...state.session.ai_outline, characters } : undefined }) };
  }),
  promoteCharacterCandidate: (characterId) => set((state) => {
    const review = state.session.character_candidates_review?.find((item) => item.character.character_id === characterId);
    if (!review) return {};
    const characters = mergeCharacterCandidateList([...state.session.characters, review.character]);
    const character_candidates_review = state.session.character_candidates_review?.map((item) =>
      item.character.character_id === characterId ? { ...item, status: "promoted" as const } : item
    );
    return {
      session: touch({
        ...state.session,
        characters,
        character_candidates_review,
        ai_outline: state.session.ai_outline ? { ...state.session.ai_outline, characters } : undefined,
      }),
    };
  }),
  ignoreCharacterCandidate: (characterId) => set((state) => {
    const characters = state.session.characters.filter((character) => character.character_id !== characterId);
    const character_candidates_review = state.session.character_candidates_review?.map((item) =>
      item.character.character_id === characterId ? { ...item, status: "ignored" as const } : item
    );
    return {
      session: touch({
        ...state.session,
        characters,
        character_candidates_review,
        ai_outline: state.session.ai_outline ? { ...state.session.ai_outline, characters } : undefined,
      }),
    };
  }),
  updateAdaptedScene: (scene) => set((state) => ({
    session: touch({ ...state.session, adapted_scenes: state.session.adapted_scenes.map((item) => item.adapted_scene_id === scene.adapted_scene_id ? scene : item) }),
  })),

  startAiAnalysis: async () => {
    const state = get();
    const document = state.session.document;
    const providerSelection = getNovelProviderSelectionPayload();
    if (state.isProcessing) return;
    if (!document) {
      set({ errors: ["请先导入小说文本。"] });
      return;
    }
    if (state.session.import_record?.preflight.recommended_action === "split_required") {
      set({ errors: ["当前文件超过直接处理上限，必须先拆分，不能整本直接进入 AI 解析。"] });
      return;
    }
    if (document.normalized_text.length >= novelPreflightThresholds.max_direct_process_chars) {
      set({ errors: ["当前文本超过直接处理上限，必须先拆分，不能整本直接进入 AI 解析。"] });
      return;
    }
    if (state.session.status === "chapters_split") {
      set({ errors: ["当前已进入章节拆分预览入口，请先完成章节拆分后再启动后续处理。"] });
      return;
    }
    if (!providerSelection) {
      set({ errors: ["请先在“模型/连接”中配置文本生成模型，小说导入不会默认使用纯规则切分。"] });
      return;
    }

    set((current) => ({ ownershipGeneration: current.ownershipGeneration + 1 }));
    const ownership = captureNovelTaskOwnership(`analysis:${nanoid(10)}`);

    if (state.session.ai_outline && state.session.ai_stage !== "scan") {
      set((current) => ({
        session: touch({ ...current.session, ai_stage: "outline", status: "outline_ready" }),
        progress: undefined,
        isProcessing: false,
      }));
      return;
    }

    const savedChunksMatch = chunksMatchDocument(state.session.chunks, document);
    if (!savedChunksMatch && state.session.ai_chunk_analyses.length > 0) {
      set({
        isProcessing: false,
        progress: undefined,
        errors: ["已有扫描与当前文本分块不匹配，未自动重扫，也未调用模型。请检查文本修改，或重新导入后开始新任务；原扫描和大纲断点保持。"],
      });
      return;
    }
    const chunks = savedChunksMatch
      ? state.session.chunks
      : chunkDocumentText(document.document_id, document.normalized_text, state.session.import_options);
    const chunkIds = new Set(chunks.map((chunk) => chunk.chunk_id));
    const chunksById = new Map(chunks.map((chunk) => [chunk.chunk_id, chunk]));
    const existingAnalyses = state.session.ai_chunk_analyses
      .filter((analysis) => chunkIds.has(analysis.chunk_id))
      .sort((a, b) => a.index - b.index);
    const existingScanPartials = Object.fromEntries(
      Object.entries(state.session.scan_partials).filter(([chunkId, partial]) => {
        const chunk = chunksById.get(chunkId);
        return Boolean(chunk && partialMatchesChunk(partial, chunk));
      })
    );
    const modelLabel = `${providerSelection.connection_id} / ${providerSelection.model_id}`;
    const budget = getAvailableInputTokens(providerSelection);
    set({
      isProcessing: true,
      errors: [],
      warnings: [`上下文预算：全文约 ${estimateTextTokens(document.normalized_text).toLocaleString()} tokens，可用输入约 ${budget.available.toLocaleString()} tokens；小说将分为 ${chunks.length} 个批次扫描。`],
      scanRetries: 0,
      progress: createProgressState({
        phase: "version",
        current: 0,
        total: chunks.length + 2,
        message: `当前模型：${modelLabel}`,
        detail: "正在确认后端小说 AI 接口版本。",
        cancellable: false,
      }),
      modelStream: { open: true, title: `当前模型：${modelLabel}`, status: "正在确认后端小说 AI 接口版本", responseText: "", traces: [], requestId: `version_${nanoid(8)}` },
      session: touch({ ...state.session, modelName: modelLabel, chunks, ai_chunk_analyses: existingAnalyses, scan_partials: existingScanPartials, validation_reports: [], quality_report: undefined, quality_risk_accepted: false, ai_outline: undefined, chapters: [], scenes: [], characters: [], character_candidates_review: [], asset_suggestions: [], branch_suggestions: [], conflict_points: [], ai_stage: "scan", status: "ai_scanning" }),
    });

    const analyses: NovelAiChunkAnalysis[] = [...existingAnalyses];
    let rollingSummary = existingAnalyses.map((analysis) => analysis.summary).join("\n").slice(-2400);
    let activeDetail = "正在确认后端小说 AI 接口版本";
    try {
      const versionCheckStartedAt = Date.now();
      await verifyNovelAiRoutes();
      if (!isNovelTaskOwnershipCurrent(ownership)) return;
      set((current) => isNovelTaskOwnershipCurrent(ownership)
        ? ({ progress: markProgressResponse(current.progress, versionCheckStartedAt) })
        : {});
      for (let index = 0; index < chunks.length; index += 1) {
        if (!isNovelTaskOwnershipCurrent(ownership)) return;
        const chunk = chunks[index];
        if (analyses.some((analysis) => analysis.chunk_id === chunk.chunk_id)) {
          continue;
        }
        const streamRequestId = `scan_${chunk.chunk_id}_${nanoid(8)}`;
        clearModelStreamDeltaQueue();
        const savedPartial = get().session.scan_partials[chunk.chunk_id];
        const partial = partialMatchesChunk(savedPartial, chunk) ? savedPartial : {};
        activeDetail = `正在扫描文本块 ${index + 1}/${chunks.length}，chunk_id=${chunk.chunk_id}，offset=${chunk.start_offset}-${chunk.end_offset}`;
        set({
          progress: createProgressState({
            phase: "scan",
            current: index + 1,
            total: chunks.length + 2,
            message: `当前模型：${modelLabel}`,
            detail: `正在扫描文本块 ${index + 1}/${chunks.length}，offset ${chunk.start_offset}-${chunk.end_offset}。`,
            cancellable: false,
          }, get().progress),
          modelStream: {
            ...get().modelStream,
            open: true,
            title: `当前模型：${modelLabel}`,
            status: `正在扫描文本块 ${index + 1}/${chunks.length}`,
            responseText: appendModelTranscriptHeader(get().modelStream.responseText, `文本块 ${index + 1}/${chunks.length}`),
            traces: [],
            requestId: streamRequestId,
          },
        });
        const scanStartedAt = Date.now();
        const analysis = await aiScanNovelChunkStream({
          document_id: document.document_id,
          chunk_id: chunk.chunk_id,
          index: chunk.index,
          text: chunk.text,
          start_offset: chunk.start_offset,
          end_offset: chunk.end_offset,
          previous_summary: rollingSummary,
          partial_summary: partial.summary,
          partial_entities: partial.entities,
          partial_timeline: partial.timeline,
          provider_selection: providerSelection,
        }, {
          onDelta: (delta) => {
            if (isNovelTaskOwnershipCurrent(ownership)) queueModelStreamDelta(set, streamRequestId, delta);
          },
          onStatus: (status) => set((current) => isNovelTaskOwnershipCurrent(ownership)
            && current.modelStream.requestId === streamRequestId
            ? ({ modelStream: { ...current.modelStream, status }, progress: markProgressHeartbeat(current.progress) })
            : {}),
          onTrace: (trace) => set((current) => isNovelTaskOwnershipCurrent(ownership)
            && current.modelStream.requestId === streamRequestId
            ? ({ modelStream: { ...current.modelStream, traces: [...current.modelStream.traces.slice(-14), trace] }, progress: markProgressHeartbeat(current.progress) })
            : {}),
          onCheckpoint: (checkpoint) => applyScanCheckpoint(ownership, chunk, checkpoint, modelLabel),
          onFinal: (payload) => {
            if (!isNovelTaskOwnershipCurrent(ownership)) return;
            flushModelStreamDeltaQueue(set, streamRequestId);
            set((current) => isNovelTaskOwnershipCurrent(ownership)
              && current.modelStream.requestId === streamRequestId ? ({
              progress: markProgressResponse(current.progress, scanStartedAt),
              modelStream: {
                ...current.modelStream,
                status: "工具参数已通过 AgentVN 结构校验",
                responseText: appendStructuredModelTranscript(current.modelStream.responseText, `文本块 ${index + 1}/${chunks.length} 规范化结果`, payload),
              },
            }) : {});
          },
          onError: (message) => {
            if (!isNovelTaskOwnershipCurrent(ownership)) return;
            flushModelStreamDeltaQueue(set, streamRequestId);
            set((current) => isNovelTaskOwnershipCurrent(ownership)
              && current.modelStream.requestId === streamRequestId ? ({
              progress: markProgressHeartbeat(current.progress),
              modelStream: {
                ...current.modelStream,
                status: "模型扫描失败",
                responseText: appendModelTranscript(current.modelStream.responseText, `文本块 ${index + 1}/${chunks.length} 错误`, message),
              },
            }) : {});
          },
        });
        if (!isNovelTaskOwnershipCurrent(ownership)) return;
        appendInspectableResult({
          phase: "scan",
          title: `全文扫描 · 文本块 ${index + 1}/${chunks.length}`,
          sourceRange: { start: chunk.start_offset, end: chunk.end_offset },
          status: analysis.warnings.length > 0 ? "review" : "parsed",
          modelLabel,
          summary: analysis.summary,
          payload: analysis,
          warnings: analysis.warnings,
        });
        analyses.push({ ...analysis, modelName: modelLabel });
        rollingSummary = `${rollingSummary}\n${analysis.summary}`.slice(-2400);
        set((current) => ({ session: touch({ ...current.session, ai_chunk_analyses: [...analyses] }) }));
      }
      if (!isNovelTaskOwnershipCurrent(ownership)) return;
      const outlineStreamRequestId = `outline_${document.document_id}_${nanoid(8)}`;
      clearModelStreamDeltaQueue();
      set({
        progress: createProgressState({
          phase: "outline",
          current: chunks.length + 1,
          total: chunks.length + 2,
          message: `当前模型：${modelLabel}`,
          detail: `正在合成全书大纲，已完成扫描批次 ${analyses.length}/${chunks.length}。`,
          cancellable: false,
        }, get().progress),
        modelStream: { open: true, title: `当前模型：${modelLabel}`, status: "正在合成全书大纲", responseText: appendModelTranscriptHeader("", "全书大纲合成"), traces: [], requestId: outlineStreamRequestId },
      });
      activeDetail = `正在合成全书大纲，已完成扫描批次 ${analyses.length}/${chunks.length}`;
      const outlineStartedAt = Date.now();
      if (!isNovelTaskOwnershipCurrent(ownership)) return;
      const outlineState = get();
      const outline = await aiBuildNovelOutlineStream({
        document_id: document.document_id,
        title: document.title,
        total_chars: document.total_chars,
        analyses,
        allow_branch_suggestions: outlineState.session.import_options.allow_branch_suggestions,
        partial_mainline: outlineState.session.outline_partials.mainline,
        partial_structure: outlineState.session.outline_partials.structure,
        partial_index: outlineState.session.outline_partials.index,
        partial_batches: outlineState.session.outline_partials.batches,
        partial_source_hash: outlineState.session.outline_partials.source_hash,
        provider_selection: providerSelection,
      }, {
        onDelta: (delta) => {
          if (isNovelTaskOwnershipCurrent(ownership)) queueModelStreamDelta(set, outlineStreamRequestId, delta);
        },
        onStatus: (status) => set((current) => isNovelTaskOwnershipCurrent(ownership)
          && current.modelStream.requestId === outlineStreamRequestId
          ? ({ modelStream: { ...current.modelStream, status }, progress: markProgressHeartbeat(current.progress) })
          : {}),
        onTrace: (trace) => set((current) => isNovelTaskOwnershipCurrent(ownership)
          && current.modelStream.requestId === outlineStreamRequestId
          ? ({ modelStream: { ...current.modelStream, traces: [...current.modelStream.traces.slice(-14), trace] }, progress: markProgressHeartbeat(current.progress) })
          : {}),
        onCheckpoint: (checkpoint) => applyOutlineCheckpoint(ownership, checkpoint),
        onFinal: (payload) => {
          if (!isNovelTaskOwnershipCurrent(ownership)) return;
          flushModelStreamDeltaQueue(set, outlineStreamRequestId);
          set((current) => isNovelTaskOwnershipCurrent(ownership)
            && current.modelStream.requestId === outlineStreamRequestId ? ({
            progress: markProgressResponse(current.progress, outlineStartedAt),
            modelStream: {
              ...current.modelStream,
              responseText: appendStructuredModelTranscript(current.modelStream.responseText, "Outline normalized result", payload),
            },
          }) : {});
        },
      });
      if (!isNovelTaskOwnershipCurrent(ownership)) return;
      appendInspectableResult({
        phase: "outline",
        title: "大纲合成 · 全书结构",
        status: outline.needs_review ? "review" : "parsed",
        modelLabel,
        summary: outline.summary,
        payload: outline,
        warnings: outline.warnings,
      });
      set((current) => {
        if (!isNovelTaskOwnershipCurrent(ownership)) return {};
        const processing = syncProcessingChapters(current.processing, outline.chapters);
        const outlineSession = {
          ...current.session,
          ai_outline: outline,
          chapters: outline.chapters,
          conflict_points: outline.conflict_points ?? [],
        };
        const reviewedCharacters = splitReviewedCharacters(outline.characters, outlineSession);
        persistNovelProcessingState(processing);
        return {
          session: touch({
            ...current.session,
            ai_outline: { ...outline, characters: reviewedCharacters.confirmed },
            chapters: outline.chapters,
            characters: reviewedCharacters.confirmed,
            character_candidates_review: reviewedCharacters.reviews,
            conflict_points: outline.conflict_points ?? [],
            ai_stage: "outline",
            status: "outline_ready",
          }),
          processing,
          progress: undefined,
          isProcessing: false,
          modelStream: { ...current.modelStream, status: "全书大纲已生成", requestId: undefined },
        };
      });
    } catch (error) {
      if (!isNovelTaskOwnershipCurrent(ownership)) {
        reportFrontendError("editor.novel-import", error, { operation: "ai-analysis-stale-response", ...ownership });
        return;
      }
      // Flush pending rAF text before entering a terminal state. It must never
      // run afterwards and turn a failed task back into "streaming".
      const failedRequestId = get().modelStream.requestId;
      if (failedRequestId) flushModelStreamDeltaQueue(set, failedRequestId);
      clearModelStreamDeltaQueue(failedRequestId);
      const summary = reportNovelImportError({
        phase: get().progress?.phase === "outline" ? "AI 大纲合成" : "AI 全文扫描",
        modelLabel,
        error,
        session: get().session,
        progress: get().progress,
        activeDetail,
        modelTranscript: get().modelStream.responseText,
      });
      set((current) => ({
        errors: [...current.errors, summary],
        progress: undefined,
        isProcessing: false,
        modelStream: { ...current.modelStream, open: true, status: "解析已暂停，可从断点继续", requestId: undefined },
        session: touch({ ...current.session, ai_stage: "scan" }),
      }));
      flushNovelPersistenceSync(ownership.projectId, true);
    }
  },

  confirmOutlineAndGenerate: async () => {
    const state = get();
    if (state.isProcessing) return;
    if (!state.session.ai_outline) {
      set({ errors: ["请先完成并确认全书大纲。"] });
      return;
    }
    const document = state.session.document;
    const rangeErrors = document ? invalidChapterSourceRanges(state.session.chapters, document.normalized_text) : ["小说原文未加载。"];
    if (rangeErrors.length > 0) {
      set({ errors: [`章节原文映射校验失败，已阻止生成低质量蓝图：${rangeErrors.join("；")}`] });
      return;
    }
    set((current) => ({ session: touch({ ...current.session, ai_stage: "planning", status: "scene_planning" }) }));
    await get().generateBlueprintLine();
  },

  continueWithQualityRisk: async () => {
    const state = get();
    if (state.isProcessing) return;
    if (!state.session.ai_outline) {
      set({ errors: ["请先完成并确认全书大纲。"] });
      return;
    }
    set((current) => ({
      session: touch({
        ...current.session,
        quality_report: current.session.quality_report ?? evaluateNovelImportQuality(current.session),
        quality_risk_accepted: true,
        ai_stage: "planning",
        status: "scene_planning",
      }),
      errors: [],
      warnings: [...current.warnings, "已确认按风险继续；导入报告和写入节点会保留低质量风险标记。"],
    }));
    await get().generateBlueprintLine();
  },

  retryQualityCheck: async () => {
    const state = get();
    if (state.isProcessing) return;
    if (!state.session.document || !state.session.ai_outline) {
      set({ errors: ["请先完成 AI 全文扫描和大纲确认。"] });
      return;
    }
    if (state.session.adapted_scenes.length > 0) {
      set({ errors: ["已有场景写入画布，不能直接重试场景规划；请重新开始导入或手动处理现有节点。"] });
      return;
    }
    set((current) => ({
      session: touch({
        ...current.session,
        scenes: [],
        planned_chapter_ids: [],
        scene_plan_partials: {},
        adaptation_checkpoints: undefined,
        branch_suggestions: [],
        conflict_points: [],
        validation_reports: [],
        quality_report: undefined,
        quality_risk_accepted: false,
        ai_stage: "planning",
        status: "scene_planning",
      }),
      importJob: undefined,
      errors: [],
      warnings: [...current.warnings, "已清空本次低质量场景规划，正在重新请求模型规划。"],
    }));
    await get().generateBlueprintLine();
  },

  generateBlueprintLine: async () => {
    const beforeCacheRead = captureNovelTaskOwnership("");
    const recovery = restoringNovelTaskCache;
    if (recovery?.readPaidReceipts && recovery.projectId === beforeCacheRead.projectId
        && recovery.generation === get().ownershipGeneration) {
      const ready = await recovery.readPaidReceipts();
      if (!isNovelTaskOwnershipCurrent(beforeCacheRead)) return;
      if (!ready) {
        set({ errors: ["暂时无法读取已保存的场景返回。再次点击继续可重试读取。"] });
        return;
      }
    }
    const state = get();
    const document = state.session.document;
    const providerSelection = getNovelProviderSelectionPayload();
    if (state.isProcessing) return;
    if (!document || !state.session.ai_outline) {
      set({ errors: ["请先完成 AI 全文扫描和大纲确认。"] });
      return;
    }
    const rangeErrors = invalidChapterSourceRanges(state.session.chapters, document.normalized_text);
    if (rangeErrors.length > 0) {
      set({
        errors: [`章节原文映射校验失败，已阻止生成低质量蓝图：${rangeErrors.join("；")}`],
        isProcessing: false,
      });
      return;
    }
    if (!providerSelection) {
      set({ errors: ["请先配置文本生成模型。"] });
      return;
    }

    const modelLabel = `${providerSelection.connection_id} / ${providerSelection.model_id}`;
    const existingJob = state.importJob && (state.importJob.status === "paused" || state.importJob.status === "cancelled")
      ? state.importJob
      : undefined;
    const layout = buildLayout(state.session.session_id, existingJob);
    const ownership = captureNovelTaskOwnership(layout.importLineId);
    let graphImportMode = resolveNovelGraphImportMode(existingJob);
    let chapters = [...state.session.chapters].sort((a, b) => a.index - b.index);
    const startedAt = new Date().toISOString();
    let scenes = [...state.session.scenes].sort((a, b) => a.index - b.index);
    const validChapterIds = new Set(chapters.map((chapter) => chapter.chapter_id));
    const sceneChapterIds = new Set(scenes.map((scene) => scene.chapter_id).filter((chapterId) => validChapterIds.has(chapterId)));
    const plannedChapterIds = new Set(
      state.session.planned_chapter_ids.filter((chapterId) => validChapterIds.has(chapterId) && sceneChapterIds.has(chapterId))
    );
    for (const chapterId of sceneChapterIds) plannedChapterIds.add(chapterId);
    const legacyRepairs = chapters.filter(chapter => plannedChapterIds.has(chapter.chapter_id)
      && auditChapterPlanningSource(chapter, scenes, document.normalized_text).length > 0);
    const protectedLegacy = legacyRepairs.filter(chapter => scenes.some(scene => scene.chapter_id === chapter.chapter_id
      && state.session.adapted_scenes.some(adapted => adapted.source_scene_candidate_id === scene.scene_candidate_id)));
    if (protectedLegacy.length) {
      set({ errors: [`第${protectedLegacy.map(chapter => chapter.index + 1).join("、")}章旧规划的摘录与原文不一致，且已有改编结果；已保留数据，请先审核对应章节，未自动重规划或写图。`] });
      return;
    }
    for (const chapter of legacyRepairs) plannedChapterIds.delete(chapter.chapter_id);
    let lastInsertedNodeId = existingJob?.lastInsertedNodeId;
    let activeSceneCandidateId: string | undefined;
    let activeDetail = "正在准备小说导入蓝图生成";
    const adaptedByCandidate = new Map(state.session.adapted_scenes.map(scene => [scene.source_scene_candidate_id, scene]));
    const skippedSceneIds = new Set(existingJob?.skippedSceneIds);

    set({
      isProcessing: true,
      errors: [],
      progress: createProgressState({
        phase: "planning",
        current: 0,
        total: Math.max(1, chapters.length),
        message: `当前模型：${modelLabel}`,
        detail: `正在准备规划 ${chapters.length} 个章节。`,
        cancellable: true,
      }),
      importJob: {
        importLineId: layout.importLineId,
        graphImportMode,
        layoutStartPosition: layout.startPosition,
        layoutColumnGap: layout.columnGap,
        layoutRowGap: layout.rowGap,
        layoutColumns: layout.columns,
        status: "running",
        total: Math.max(1, scenes.length),
        generatedCount: scenes.filter(scene => adaptedByCandidate.has(scene.scene_candidate_id)).length,
        failedSceneIds: existingJob?.failedSceneIds ?? [],
        retryCount: existingJob?.retryCount ?? 0,
        skippedSceneIds: existingJob?.skippedSceneIds ?? [],
        skippedSceneErrors: existingJob?.skippedSceneErrors,
        lastInsertedNodeId,
        cancelRequested: false,
        pauseRequested: false,
        startedAt: existingJob?.startedAt ?? startedAt,
      },
      session: touch({ ...state.session, modelName: modelLabel, planned_chapter_ids: [...plannedChapterIds], validation_reports: existingJob ? state.session.validation_reports : [], ai_stage: "planning", status: "scene_planning" }),
      warnings: legacyRepairs.length ? [...state.warnings,
        `检测到${legacyRepairs.length}章旧规划原文不完整；仅重规划这些章节，替换前保留原结果，扫描和大纲保持。`] : state.warnings,
    });

    try {
      if (plannedChapterIds.size < chapters.length) {
        const planned: SceneCandidate[] = [...scenes];
        for (let chapterIndex = 0; chapterIndex < chapters.length; chapterIndex += 1) {
          const chapter = chapters[chapterIndex];
          const pendingJob = get().importJob;
          if (pendingJob?.pauseRequested || pendingJob?.cancelRequested) {
            set({ isProcessing: false, progress: undefined,
              importJob: { ...pendingJob, status: pendingJob.cancelRequested ? "cancelled" : "paused",
                pauseRequested: false, cancelRequested: false } });
            flushNovelPersistenceSync(ownership.projectId, true);
            return;
          }
          if (plannedChapterIds.has(chapter.chapter_id)) continue;
          const text = document.normalized_text.slice(chapter.start_offset, chapter.end_offset);
          const planningStreamRequestId = `planning_${chapter.chapter_id}_${nanoid(8)}`;
          clearModelStreamDeltaQueue();
          activeDetail = `正在规划章节 ${chapterIndex + 1}/${chapters.length}：${chapter.title}，offset=${chapter.start_offset}-${chapter.end_offset}`;
          set({
            progress: createProgressState({
              phase: "planning",
              current: chapterIndex,
              total: chapters.length,
              message: `当前模型：${modelLabel}，正在规划章节 ${chapterIndex + 1}/${chapters.length}`,
              detail: `正在规划章节 ${chapterIndex + 1}/${chapters.length}：${chapter.title}。`,
              cancellable: true,
            }, get().progress),
          });
          set({
            modelStream: {
              open: true,
              title: `当前模型：${modelLabel}`,
              status: `正在规划章节 ${chapterIndex + 1}/${chapters.length}`,
              responseText: appendModelTranscriptHeader(get().modelStream.responseText, `章节规划 ${chapterIndex + 1}/${chapters.length} · ${chapter.title}`),
              traces: [],
              requestId: planningStreamRequestId,
            },
          });
          const planningStartedAt = Date.now();
          const response = await aiPlanNovelChapterStream({
            document_id: document.document_id,
            chapter,
            outline_summary: chapterPlanningContext(get().session, chapter.chapter_id),
            known_characters: get().session.characters,
            text,
            suggested_scene_count: suggestedSceneCountForText(text.length, get().session.import_options.max_scene_chars),
            min_scene_count: suggestedSceneCountForText(text.length, get().session.import_options.max_scene_chars),
            min_branch_suggestion_count: 1,
            allow_branch_suggestions: get().session.import_options.allow_branch_suggestions,
            partial_batches: get().session.scene_plan_partials?.[chapter.chapter_id] ?? [],
            provider_selection: providerSelection,
          }, {
            onDelta: (delta) => { if (isNovelTaskOwnershipCurrent(ownership)) queueModelStreamDelta(set, planningStreamRequestId, delta); },
            onStatus: (status) => { if (isNovelTaskOwnershipCurrent(ownership)) set((current) => current.modelStream.requestId === planningStreamRequestId ? ({ modelStream: { ...current.modelStream, status }, progress: markProgressHeartbeat(current.progress) }) : {}); },
            onTrace: (trace) => { if (isNovelTaskOwnershipCurrent(ownership)) set((current) => current.modelStream.requestId === planningStreamRequestId ? ({ modelStream: { ...current.modelStream, traces: [...current.modelStream.traces.slice(-14), trace] }, progress: markProgressHeartbeat(current.progress) }) : {}); },
            onCheckpoint: (checkpoint) => applyScenePlanCheckpoint(ownership, chapter.chapter_id, checkpoint),
            onFinal: (payload) => {
              if (!isNovelTaskOwnershipCurrent(ownership)) return;
              flushModelStreamDeltaQueue(set, planningStreamRequestId);
              set((current) => current.modelStream.requestId === planningStreamRequestId ? ({
                modelStream: {
                  ...current.modelStream,
                  status: "章节规划结构已校验",
                  responseText: appendStructuredModelTranscript(current.modelStream.responseText, `章节规划 ${chapterIndex + 1}/${chapters.length} 结构化结果`, payload),
                },
                progress: markProgressResponse(current.progress, planningStartedAt),
              }) : {});
            },
            onError: (message) => {
              if (!isNovelTaskOwnershipCurrent(ownership)) return;
              flushModelStreamDeltaQueue(set, planningStreamRequestId);
              set((current) => current.modelStream.requestId === planningStreamRequestId ? ({
                modelStream: {
                  ...current.modelStream,
                  status: "章节规划失败",
                  responseText: appendModelTranscript(current.modelStream.responseText, `章节规划 ${chapterIndex + 1}/${chapters.length} 错误`, message),
                },
                progress: markProgressHeartbeat(current.progress),
              }) : {});
            },
          });
          if (!isNovelTaskOwnershipCurrent(ownership)) return;
          set((current) => ({ progress: markProgressResponse(current.progress, planningStartedAt) }));
          const sourceIssues = auditChapterPlanningSource(chapter, response.scenes, document.normalized_text);
          if (sourceIssues.length) throw new Error(`第${chapter.index + 1}章原文校验失败：${sourceIssues.join("；")}。原结果保留，未替换。`);
          const previousScenes = planned.filter(scene => scene.chapter_id === chapter.chapter_id);
          const previousIds = new Set(previousScenes.map(scene => scene.scene_candidate_id));
          if (get().session.adapted_scenes.some(scene => previousIds.has(scene.source_scene_candidate_id))) {
            throw new Error(`第${chapter.index + 1}章已有改编结果，未覆盖旧规划。`);
          }
          if (previousScenes.length) {
            appendInspectableResult({
              phase: "planning", title: `旧规划留存 · 第 ${chapter.index + 1} 章`,
              chapterId: chapter.chapter_id, chapterTitle: chapter.title, chapterIndex: chapter.index,
              modelLabel: "历史规划", sourceRange: { start: chapter.start_offset, end: chapter.end_offset },
              status: "review", summary: "原文校验未通过的旧结果；已保留，新规划通过后仅替换当前章。",
              payload: { scenes: previousScenes,
                conflict_points: get().session.conflict_points.filter(item => previousIds.has(item.source_scene_id)),
                branch_suggestions: get().session.branch_suggestions.filter(item => previousIds.has(item.source_scene_id)) },
              warnings: auditChapterPlanningSource(chapter, previousScenes, document.normalized_text),
            });
            for (let i = planned.length - 1; i >= 0; i -= 1) {
              if (planned[i].chapter_id === chapter.chapter_id) planned.splice(i, 1);
            }
          }
          const nextScenes = response.scenes.map((scene, offset) => ({ ...scene, index: planned.length + offset, chapter_id: chapter.chapter_id }));
          planned.push(...nextScenes);
          const chapterOrder = new Map(chapters.map((item, index) => [item.chapter_id, index]));
          planned.sort((a, b) => (chapterOrder.get(a.chapter_id) ?? 0) - (chapterOrder.get(b.chapter_id) ?? 0)
            || a.start_offset - b.start_offset);
          planned.forEach((scene, index) => { if (scene.index !== index) planned[index] = { ...scene, index }; });
          plannedChapterIds.add(chapter.chapter_id);
          appendInspectableResult({
            phase: "planning",
            title: `场景规划 · 第 ${chapter.index + 1} 章`,
            chapterId: chapter.chapter_id,
            chapterTitle: chapter.title,
            chapterIndex: chapter.index,
            sourceRange: { start: chapter.start_offset, end: chapter.end_offset },
            status: response.needs_review || response.warnings.length > 0 ? "review" : "parsed",
            modelLabel,
            summary: `规划 ${response.scenes.length} 个场景，冲突点 ${response.conflict_points.length} 个。`,
            payload: response,
            warnings: response.warnings,
          });
          set((current) => ({
            session: touch({
              ...current.session,
              scenes: [...planned],
              conflict_points: current.session.conflict_points.filter(item => !previousIds.has(item.source_scene_id)),
              branch_suggestions: current.session.branch_suggestions.filter(item => !previousIds.has(item.source_scene_id)),
              planned_chapter_ids: [...plannedChapterIds],
              ai_stage: "planning",
              status: "scene_planning",
            }),
            importJob: current.importJob ? { ...current.importJob, total: Math.max(current.importJob.total, planned.length) } : undefined,
          }));
          if (response.conflict_points?.length) set((current) => ({ session: touch({ ...current.session, conflict_points: [...current.session.conflict_points, ...response.conflict_points] }) }));
          if (response.branch_suggestions?.length) set((current) => ({ session: touch({ ...current.session, branch_suggestions: [...current.session.branch_suggestions, ...response.branch_suggestions.filter((item) => !current.session.branch_suggestions.some((existing) => existing.suggestion_id === item.suggestion_id))] }) }));
          if (response.warnings.length) set((current) => ({ warnings: [...current.warnings, ...response.warnings.map(formatError)] }));
          flushNovelPersistenceSync(ownership.projectId, true);
        }
        scenes = planned;
      }

      const recovered = repairPlanningSourceGaps({
        chapters, scenes, text: document.normalized_text,
        maxSceneChars: get().session.import_options.max_scene_chars,
        adaptedSceneIds: get().session.adapted_scenes.map(scene => scene.source_scene_candidate_id),
      });
      if (recovered.repairs.length) {
        if (get().session.adapted_scenes.length) {
          throw new Error("已有场景写入画布，补齐原文将改变剧情顺序；原数据保留，请先审核，未自动重排。");
        }
        if (!isNovelTaskOwnershipCurrent(ownership)) return;
        appendInspectableResult({
          phase: "planning", title: "原文覆盖修复留存", status: "review", modelLabel: "本机原文范围恢复",
          summary: `恢复${recovered.repairs.length}处章节边界，未重新请求已有规划；原章节与场景留存供审核。`,
          payload: { chapters, scenes, repairs: recovered.repairs },
          warnings: ["补充范围均来自权威原文；长缺口按场景上限分段，后续改编仍需审核。"],
        });
        chapters = recovered.chapters; scenes = recovered.scenes;
        set((current) => ({
          session: touch({ ...current.session, chapters, scenes,
            ai_outline: current.session.ai_outline ? { ...current.session.ai_outline, chapters, needs_review: true } : undefined }),
          processing: syncProcessingChapters(current.processing, chapters),
          warnings: [...current.warnings, `已按原文补齐${recovered.repairs.length}处章节边界；原规划留存，未重扫或重新生成已完成章节。`],
        }));
        flushNovelPersistenceSync(ownership.projectId, true);
      }
      const plannedSession = touch({ ...get().session, scenes, ai_stage: "planning", status: "scene_planning" });
      const planningQuality = evaluateNovelImportQuality(plannedSession, "planning");
      const sourceGaps = uncoveredChapterRanges(chapters, document.normalized_text);
      if (sourceGaps.length) {
        planningQuality.blocking_issues.push(...sourceGaps.map(gap => ({
          code: "outline_source_gap", severity: "blocked" as const,
          message: `${gap.before ? `「${gap.before}」之后` : "正文开头"}${gap.after ? `、「${gap.after}」之前` : ""}有未纳入大纲的原文（范围${gap.start}–${gap.end}，${gap.end - gap.start}字）。`,
          action: "审核并补齐大纲原文范围后继续；成功扫描和已规划章节保留，未自动扩展章节或吞入正文。",
        })));
        planningQuality.reasons.push(`旧大纲存在${sourceGaps.length}段未覆盖原文，已暂停改编，需审核章节边界。`);
        planningQuality.risk_flag = true;
        planningQuality.risk_level = "high";
      }
      const sourceBlocked = planningQuality.blocking_issues.some(issue =>
        issue.code === "planning_source_mismatch" || issue.code === "outline_source_gap");
      if (sourceBlocked || (planningQuality.score < planningQuality.threshold && !plannedSession.quality_risk_accepted)) {
        set((current) => ({
          session: touch({ ...current.session, scenes, quality_report: planningQuality, ai_stage: "planning", status: "scene_planning" }),
          importJob: current.importJob ? { ...current.importJob, total: scenes.length, status: "paused" } : undefined,
          progress: undefined,
          isProcessing: false,
          warnings: [...current.warnings, sourceBlocked
            ? "原文校验未通过，已暂停写入蓝图；请先修复对应章节，不能通过接受质量风险绕过。"
            : "小说导入质量评分低于阈值，已暂停写入蓝图；请重试规划或确认继续并标记风险。"],
        }));
        return;
      }

      set((current) => ({
        session: touch({ ...current.session, scenes, quality_report: planningQuality, ai_stage: "generate", status: "blueprint_generating" }),
        importJob: current.importJob ? { ...current.importJob, total: scenes.length } : undefined,
      }));

      const usedSceneIds = collectUsedSceneIds(get().session.adapted_scenes);
      let generatedCount = scenes.filter(scene => adaptedByCandidate.has(scene.scene_candidate_id)).length;
      let previous: string | undefined;
      for (let index = 0; index < scenes.length; index += 1) {
        const job = get().importJob;
        if (job?.cancelRequested || job?.pauseRequested) {
          set((current) => ({
            isProcessing: false,
            progress: undefined,
            importJob: current.importJob ? { ...current.importJob, status: job.cancelRequested ? "cancelled" : "paused", generatedCount, lastInsertedNodeId, cancelRequested: false, pauseRequested: false } : undefined,
          }));
          return;
        }
        const scene = scenes[index];
        const existingAdapted = adaptedByCandidate.get(scene.scene_candidate_id);
        if (existingAdapted) {
          previous = existingAdapted.scene_beat.summary;
          continue;
        }
        if (skippedSceneIds.has(scene.scene_candidate_id)) continue;
        const blueprintStreamRequestId = `blueprint_${scene.scene_candidate_id}_${nanoid(8)}`;
        clearModelStreamDeltaQueue();
        activeDetail = `正在改编场景 ${index + 1}/${scenes.length}：${scene.title}，scene_candidate_id=${scene.scene_candidate_id}`;
        set({
          progress: createProgressState({
            phase: "blueprint",
            current: generatedCount,
            total: scenes.length,
            message: `当前模型：${modelLabel}，正在改编场景 ${index + 1}/${scenes.length}`,
            detail: `正在改编场景 ${index + 1}/${scenes.length}：${scene.title}。`,
            cancellable: true,
          }, get().progress),
        });
        set({
          modelStream: {
            open: true,
            title: `当前模型：${modelLabel}`,
            status: `正在改编场景 ${index + 1}/${scenes.length}`,
            responseText: appendModelTranscriptHeader(get().modelStream.responseText, `场景改编 ${index + 1}/${scenes.length} · ${scene.title}`),
            traces: [],
            requestId: blueprintStreamRequestId,
          },
        });
        const blueprintStartedAt = Date.now();
        activeSceneCandidateId = scene.scene_candidate_id;
        const adaptationRequest = {
          scene_candidate: scene,
          known_characters: get().session.characters,
          previous_scene_summary: previous,
          outline_summary: chapterPlanningContext(get().session, scene.chapter_id),
          import_options: get().session.import_options,
          memory_mode: get().session.import_options.memory_mode,
          provider_selection: providerSelection,
        };
        const inputFingerprint = await adaptationInputFingerprint(adaptationRequest, modelLabel);
        if (!isNovelTaskOwnershipCurrent(ownership)) return;
        const checkpoint = get().session.adaptation_checkpoints?.[scene.scene_candidate_id];
        const savedResponse = verifiedAdaptationCheckpoint(checkpoint, inputFingerprint, adaptationRequest, document.document_id);
        const response = savedResponse ?? await aiAdaptNovelSceneStream({ ...adaptationRequest,
          ...(!savedResponse && checkpoint?.partial ? { scene_beat_checkpoint: checkpoint.partial.sceneBeat,
            scene_beat_warnings: checkpoint.partial.warnings } : {}),
        }, {
          adaptationFingerprint: inputFingerprint,
          onCheckpoint: event => {
            if (event.stage !== "scene_beat" || !isNovelTaskOwnershipCurrent(ownership)
              || get().session.adaptation_checkpoints?.[scene.scene_candidate_id]) return;
            const sceneBeat = event.payload as SceneBeat | undefined;
            if (!sceneBeat || typeof sceneBeat.scene_id !== "string" || !Array.isArray(sceneBeat.commands)) return;
            const warnings = Array.isArray(event.warnings) ? event.warnings.filter((value): value is string => typeof value === "string") : [];
            set(current => ({ session: touch({ ...current.session, adaptation_checkpoints: {
              ...current.session.adaptation_checkpoints,
              [scene.scene_candidate_id]: { inputFingerprint, createdAt: new Date().toISOString(), partial: {
                candidateId: scene.scene_candidate_id, documentId: document.document_id, sceneBeat, warnings,
              } },
            } }) }));
            // Fire the cache write at event receipt, not when optional analysis
            // returns. A terminal response supersedes this intermediate receipt.
            flushNovelPersistenceSync(ownership.projectId, true);
          },
          onDelta: (delta) => queueModelStreamDelta(set, blueprintStreamRequestId, delta),
          onStatus: (status) => set((current) => current.modelStream.requestId === blueprintStreamRequestId ? ({ modelStream: { ...current.modelStream, status }, progress: markProgressHeartbeat(current.progress) }) : {}),
          onTrace: (trace) => set((current) => current.modelStream.requestId === blueprintStreamRequestId ? ({ modelStream: { ...current.modelStream, traces: [...current.modelStream.traces.slice(-14), trace] }, progress: markProgressHeartbeat(current.progress) }) : {}),
          onFinal: (payload) => {
            flushModelStreamDeltaQueue(set, blueprintStreamRequestId);
            set((current) => current.modelStream.requestId === blueprintStreamRequestId ? ({
              modelStream: {
                ...current.modelStream,
                status: "场景改编结构已校验",
                responseText: appendStructuredModelTranscript(current.modelStream.responseText, `场景改编 ${index + 1}/${scenes.length} 结构化结果`, payload),
              },
              progress: markProgressResponse(current.progress, blueprintStartedAt),
            }) : {});
          },
          onError: (message) => {
            flushModelStreamDeltaQueue(set, blueprintStreamRequestId);
            set((current) => current.modelStream.requestId === blueprintStreamRequestId ? ({
              modelStream: {
                ...current.modelStream,
                status: "场景改编失败",
                responseText: appendModelTranscript(current.modelStream.responseText, `场景改编 ${index + 1}/${scenes.length} 错误`, message),
              },
              progress: markProgressResponse(current.progress, blueprintStartedAt),
            }) : {});
          },
        });
        if (!isNovelTaskOwnershipCurrent(ownership)) return;
        if (!savedResponse) {
          set(current => ({ session: touch({ ...current.session, adaptation_checkpoints: {
            ...current.session.adaptation_checkpoints,
            [scene.scene_candidate_id]: { inputFingerprint, response, createdAt: new Date().toISOString() },
          } }) }));
          // A completed paid response is recoverable before validation or graph
          // operations allocate more memory. Failure leaves it in the session.
          flushNovelPersistenceSync(ownership.projectId);
        }
        try {
          // A verified response may only be in memory after an earlier cache
          // failure. Recommit it before releasing the WS identity or writing
          // the graph, even when this attempt made no model request.
          await writeNovelTaskCache(ownership.projectId, buildPersistenceForCurrentState(get()));
        } catch (error) {
          reportFrontendError("editor.novel-import", error, { operation: "persist-full-adaptation-receipt", ...ownership });
          throw new NovelStopUnconfirmedError("场景结果已收到，但无法写入本机缓存。请恢复本机存储后再继续；不会重新请求当前结果。");
        }
        if (!isNovelTaskOwnershipCurrent(ownership)) return;
        acknowledgeNovelAdaptationReceipt(ownership, inputFingerprint);
        if (!savedResponse) {
          await backendClient.saveProjectState(() => {
            if (!isNovelTaskOwnershipCurrent(ownership)) return {};
            const project = useProjectStore.getState();
            return { project_metadata: {
              projectId: project.projectId, title: project.title, author: project.author,
              createdAt: project.createdAt, updatedAt: project.updatedAt,
              assetManifest: project.assetManifest, settings: { ...project.settings },
            } };
          });
          if (!isNovelTaskOwnershipCurrent(ownership)) return;
        }
        const blueprintResponseMs = Date.now() - blueprintStartedAt;
        const sessionBeforeCharacterMerge = get().session;
        const reviewedCharacters = splitReviewedCharacters(
          characterReviewSources(sessionBeforeCharacterMerge, response.character_updates),
          {
            ...sessionBeforeCharacterMerge,
            adapted_scenes: [...sessionBeforeCharacterMerge.adapted_scenes, response.adapted_scene],
          },
        );
        const mergedCharacters = reviewedCharacters.confirmed;
        const adaptedBeforeSceneIdDedupe = applyCharacterDisplayNames(response.adapted_scene, mergedCharacters, scene.characters);
        const plannedBranchSuggestionsForScene = get().session.branch_suggestions
          .filter((item) => item.source_scene_id === scene.scene_candidate_id);
        const sceneIdAliasIndex = buildSceneIdAliasIndex(get().session.scenes, get().session.adapted_scenes);
        const validation = validateNovelBlueprintWrite({
          reportId: `novel_validation_${nanoid(8)}`,
          document,
          sceneCandidate: scene,
          adaptedScene: adaptedBeforeSceneIdDedupe,
          branchSuggestions: [...plannedBranchSuggestionsForScene, ...response.branch_suggestions],
          conflictPoints: response.conflict_points ?? [],
          knownCharacters: mergedCharacters,
          usedSceneIds,
          projectAssets: useProjectStore.getState().assetManifest,
          allowBranchSuggestions: get().session.import_options.allow_branch_suggestions,
          resolveSceneId: (sourceSceneId, context) =>
            resolveSceneAlias(sceneIdAliasIndex, sourceSceneId) ??
            resolveSceneAlias(sceneIdAliasIndex, context?.suggestion?.source_scene_display_name ?? context?.conflict?.source_scene_display_name),
        });
        set((current) => ({
          session: touch({ ...current.session, validation_reports: [...current.session.validation_reports, validation.report] }),
        }));
        if (validation.blocked) {
          appendInspectableResult({
            phase: "blueprint",
            title: `结构校验阻断 · ${scene.title}`,
            chapterId: scene.chapter_id,
            chapterTitle: scene.title,
            chapterIndex: scene.index,
            sourceRange: { start: scene.start_offset, end: scene.end_offset },
            status: "failed",
            modelLabel,
            summary: `写入前结构校验发现 ${validation.report.errors.length} 个阻断错误，蓝图未写入。`,
            payload: {
              scene_candidate: scene,
              raw_adapt_response: response,
              validation: validation.report,
            },
            warnings: validation.report.warnings,
            error: validation.report.errors.join("\n"),
          });
          throw new Error(`AI 结构校验阻断：${validation.report.errors.join("；")}`);
        }
        const backgroundResult = ensureSceneHasBackgroundPlaceholder(validation.adaptedScene.scene_beat);
        if (backgroundResult.inserted) {
          const projectState = useProjectStore.getState();
          const nextAssets = ensureDefaultBackgroundPlaceholderAsset(projectState.assetManifest);
          if (nextAssets.length !== projectState.assetManifest.length) projectState.setAssetManifest(nextAssets);
        }
        const adapted: AdaptedScene = {
          ...validation.adaptedScene,
          modelName: modelLabel,
          scene_beat: backgroundResult.scene,
          source_mapping: updateSourceMappingAfterEdit(validation.adaptedScene.source_mapping, backgroundResult.scene),
          warnings: backgroundResult.inserted
            ? [...validation.adaptedScene.warnings, "Inserted an explicit default visual placeholder background; replace it with a final background asset before release."]
            : validation.adaptedScene.warnings,
          needs_review: validation.adaptedScene.needs_review || backgroundResult.inserted,
        };
        const responseAssetSuggestions = remapAssetSuggestionSourceSceneIds(
          response.asset_suggestions ?? [],
          [adaptedBeforeSceneIdDedupe.scene_beat.scene_id, scene.scene_candidate_id],
          adapted.scene_beat.scene_id,
          adapted.scene_beat.scene_display_name ?? adapted.scene_beat.title,
        );
        const responseBranchSuggestions = validation.branchSuggestions.filter((item) => !item.enabled_by_default);
        const responseConflictPoints = validation.conflictPoints;
        const qualityReport = get().session.quality_report;
        const qualityRisk = qualityReport?.risk_flag ? qualityReport.risk_level : undefined;
        const baseNode = adaptedSceneToNode(adapted, layout, index, get().session.import_options.memory_mode);
        const pendingVisualAssets = buildPendingVisualAssetsForScene(adapted.scene_beat, {
          nodeId: baseNode.id,
          projectAssets: useProjectStore.getState().assetManifest,
          assetSuggestions: responseAssetSuggestions,
        });
        const currentImportMode = resolveNovelGraphImportMode(get().importJob);
        if (currentImportMode !== graphImportMode) {
          graphImportMode = currentImportMode;
          set(current => ({ importJob: current.importJob ? { ...current.importJob, graphImportMode } : undefined }));
        }
        const node = withNovelGraphMetadata({
          ...baseNode,
          data: {
            ...baseNode.data,
            editorMeta: {
              ...baseNode.data.editorMeta,
              needsReview: Boolean(baseNode.data.editorMeta.needsReview || adapted.needs_review || qualityRisk),
              qualityRisk,
              pendingVisualAssets,
            },
          },
        }, { mode: graphImportMode });
        const edge = importedNovelLineEdges(layout, [node], graphImportMode, lastInsertedNodeId, index)[0];
        if (!isNovelTaskOwnershipCurrent(ownership)) return;
        useEditorStore.getState().recordGraphHistory();
        useEditorStore.setState((editor) => {
          const base = graphBaseForImportMode(graphImportMode, editor.nodes, editor.edges);
          return {
            nodes: [...base.nodes, node],
            edges: edge ? [...base.edges, edge] : base.edges,
            dirty: true,
          };
        });
        useEditorStore.getState().registerNewNodeEffect(node.id, "imported");
        useEditorStore.getState().declutterNodesAround([node.id]);
        lastInsertedNodeId = node.id;
        appendInspectableResult({
          phase: "blueprint",
          title: `蓝图写入 · ${adapted.scene_beat.title}`,
          chapterId: scene.chapter_id,
          chapterTitle: scene.title,
          chapterIndex: adapted.scene_beat.chapter,
          sourceRange: { start: scene.start_offset, end: scene.end_offset },
          status: adapted.needs_review || adapted.warnings.length > 0 ? "review" : "parsed",
          modelLabel,
          summary: `写入节点 ${node.id}，scene_id=${adapted.scene_beat.scene_id}，命令 ${adapted.scene_beat.commands.length} 条。`,
          payload: {
            scene_candidate: scene,
            adapt_response: response,
            raw_adapt_response: response,
            validated_adapted_scene: adapted,
            pending_visual_assets: pendingVisualAssets,
            validation: validation.report,
            write_result: {
              node_id: node.id,
              scene_id: adapted.scene_beat.scene_id,
              chapter: adapted.scene_beat.chapter,
              edge,
              needs_review: adapted.needs_review,
            },
          },
          warnings: [...adapted.warnings, ...pendingVisualAssets.map((asset) => `${asset.scene_title}: ${asset.label} (${asset.asset_id ?? asset.character_id ?? asset.kind})`)],
        });
        set((current) => ({
          session: touch({
            ...current.session,
            adaptation_checkpoints: Object.fromEntries(Object.entries(current.session.adaptation_checkpoints ?? {})
              .filter(([id]) => id !== scene.scene_candidate_id)),
            characters: mergedCharacters,
            character_candidates_review: reviewedCharacters.reviews,
            ai_outline: current.session.ai_outline ? { ...current.session.ai_outline, characters: mergedCharacters } : current.session.ai_outline,
            adapted_scenes: [...current.session.adapted_scenes.filter((item) => item.source_scene_candidate_id !== scene.scene_candidate_id), adapted],
            asset_suggestions: [
              ...current.session.asset_suggestions.filter((item) => item.source_scene_id !== adapted.scene_beat.scene_id),
              ...responseAssetSuggestions,
            ],
            branch_suggestions: [
              ...current.session.branch_suggestions.filter((item) => item.source_scene_id !== adapted.scene_beat.scene_id && item.source_scene_id !== scene.scene_candidate_id),
              ...responseBranchSuggestions,
            ],
            conflict_points: [
              ...current.session.conflict_points,
              ...responseConflictPoints,
            ],
            status: "imported_to_graph",
            ai_stage: "generate",
          }),
          importJob: current.importJob ? { ...current.importJob, generatedCount: generatedCount + 1, lastInsertedNodeId,
            failedSceneIds: current.importJob.failedSceneIds.filter(id => id !== scene.scene_candidate_id) } : undefined,
          progress: createProgressState({
            phase: "blueprint",
            current: generatedCount + 1,
            total: scenes.length,
            message: `已写入节点 ${generatedCount + 1}/${scenes.length}`,
            detail: `已写入 ${adapted.scene_beat.title}，继续处理下一场景。`,
            lastResponseMs: blueprintResponseMs,
            cancellable: true,
          }, current.progress),
        }));
        generatedCount += 1;
        previous = adapted.scene_beat.summary;
        activeSceneCandidateId = undefined;
      }
      if (get().session.import_options.allow_branch_suggestions) {
        const resolvedBranches = resolveBranchSuggestions({
          suggestions: get().session.branch_suggestions,
          scenes: get().session.scenes,
          adaptedScenes: get().session.adapted_scenes,
        });
        set((current) => ({
          session: touch({ ...current.session, branch_suggestions: resolvedBranches.suggestions }),
          warnings: [...current.warnings, ...resolvedBranches.warnings],
        }));
        const createdBranches = materializeBranchSuggestions({
          importLineId: layout.importLineId,
          suggestions: resolvedBranches.suggestions,
          memoryMode: get().session.import_options.memory_mode,
        });
        if (createdBranches > 0) {
          set((current) => ({ warnings: [...current.warnings, `已根据冲突分析生成 ${createdBranches} 个推测分支节点。`] }));
        }
      }
      const finalQuality = evaluateNovelImportQuality(get().session);
      const finalImportNotice = novelGraphImportNotice(graphImportMode, generatedCount);
      set((current) => ({
        session: touch({ ...current.session, quality_report: finalQuality, ai_stage: "report", status: "imported_to_graph" }),
        importJob: current.importJob ? { ...current.importJob, status: "completed", generatedCount, lastInsertedNodeId, completedAt: new Date().toISOString(), graphImportMode } : undefined,
        progress: undefined,
        isProcessing: false,
        warnings: current.warnings.includes(finalImportNotice) ? current.warnings : [...current.warnings, finalImportNotice],
      }));
      flushNovelPersistenceSync(ownership.projectId, true);
    } catch (error) {
      if (!isNovelTaskOwnershipCurrent(ownership)) {
        reportFrontendError("editor.novel-import", error, { operation: "blueprint-generation", ...ownership });
        return;
      }
      const summary = reportNovelImportError({
        phase: "蓝图生成",
        modelLabel,
        error,
        session: get().session,
        progress: get().progress,
        activeDetail,
        modelTranscript: get().modelStream.responseText,
      });
      set((current) => ({
        errors: [...current.errors, summary],
        progress: current.progress ? { ...current.progress, updatedAt: Date.now(),
          cancellable: false, detail: summary } : undefined,
        isProcessing: false,
        importJob: current.importJob ? { ...current.importJob, status: "paused",
          failedSceneIds: activeSceneCandidateId && !(error instanceof NovelStopUnconfirmedError)
            ? [...new Set([...current.importJob.failedSceneIds, activeSceneCandidateId])]
            : current.importJob.failedSceneIds } : undefined,
      }));
    }
  },

  pauseBlueprintGeneration: () => {
    if (get().importJob) get().stopAiAnalysis();
  },
  resumeBlueprintGeneration: async () => {
    if (get().isProcessing) return;
    // Keep paused/cancelled identity until generateBlueprintLine captures it.
    set((state) => state.importJob ? { importJob: { ...state.importJob, pauseRequested: false,
      retryCount: (state.importJob.retryCount ?? 0) + (state.errors.length > 0 ? 1 : 0) } } : {});
    await get().generateBlueprintLine();
  },
  skipCurrentScene: () => {
    const state = get();
    const job = state.importJob;
    if (state.isProcessing || job?.status !== "paused") return;
    const id = job.failedSceneIds[job.failedSceneIds.length - 1];
    if (!id || state.session.adapted_scenes.some(scene => scene.source_scene_candidate_id === id)
      || !state.session.scenes.some(scene => scene.scene_candidate_id === id)) return;
    const failure = state.errors[state.errors.length - 1];
    set({ errors: failure ? state.errors.slice(0, -1) : state.errors,
      importJob: { ...job, failedSceneIds: job.failedSceneIds.filter(sceneId => sceneId !== id),
        skippedSceneIds: [...new Set([...(job.skippedSceneIds ?? []), id])],
        skippedSceneErrors: failure ? { ...job.skippedSceneErrors, [id]: failure } : job.skippedSceneErrors } });
    flushNovelPersistenceSync(novelStoreProjectId, true);
  },
  undoSkipScene: (id) => {
    const { importJob: job, isProcessing, errors } = get();
    if (isProcessing || job?.status !== "paused" || !job.skippedSceneIds?.includes(id)) return;
    const skippedSceneErrors = { ...job.skippedSceneErrors };
    const failure = skippedSceneErrors[id];
    delete skippedSceneErrors[id];
    set({ errors: failure ? [...errors, failure] : errors,
      importJob: { ...job, skippedSceneIds: job.skippedSceneIds.filter(sceneId => sceneId !== id),
        skippedSceneErrors, failedSceneIds: [...new Set([...job.failedSceneIds, id])] } });
    flushNovelPersistenceSync(novelStoreProjectId, true);
  },
  cancelBlueprintGeneration: () => {
    if (!get().importJob || !get().isProcessing) return;
    get().stopAiAnalysis();
    set(state => ({ importJob: state.importJob ? { ...state.importJob, status: "cancelled" } : undefined }));
    flushNovelPersistenceSync(novelStoreProjectId, true);
  },
  stopAiAnalysis: () => {
    const confirmation = cancelActiveNovelAiRequests();
    clearModelStreamDeltaQueue();
    set(state => ({ ownershipGeneration: state.ownershipGeneration + 1, isProcessing: false,
      progress: undefined, modelStream: { ...state.modelStream, requestId: undefined, status: "已停止等待，正在确认原任务状态…" },
      importJob: state.importJob ? { ...state.importJob, status: "paused", pauseRequested: false, cancelRequested: false } : undefined }));
    const owner = captureNovelTaskOwnership("stop");
    void confirmation.then(result => {
      if (!isNovelTaskOwnershipCurrent(owner) || get().isProcessing) return;
      const status = result === "terminal" ? "原任务已结束，已保存断点保留。"
        : result === "unknown" ? "本地已暂停；尚未确认原任务结束。继续时会先查询原任务。"
        : "已停止等待，已保存断点保留；未确认后台状态。";
      set(state => ({ modelStream: { ...state.modelStream, status } }));
    });
    flushNovelPersistenceSync(novelStoreProjectId, true);
  },
}));

export interface NovelTaskOwnership {
  projectId: string;
  sessionId: string;
  jobId: string;
  generation: number;
}

export function novelReportLineId(current: Pick<NovelImportStore, "processing" | "session" | "importJob">,
  nodes: ReturnType<typeof useEditorStore.getState>["nodes"]) {
  const jobId = current.processing.activeJobId;
  if (jobId && current.session.status === "imported_to_graph") {
    const node = nodes.find(item => item.data.editorMeta?.sourceProcessJobId === jobId
      && item.data.editorMeta?.importSessionId === current.session.session_id);
    if (node) return node.data.editorMeta?.importLineId;
  }
  return current.importJob?.importLineId;
}

export function captureNovelTaskOwnership(jobId: string): NovelTaskOwnership {
  const state = useNovelImportStore.getState();
  return { projectId: useProjectStore.getState().projectId, sessionId: state.session.session_id,
    jobId, generation: state.ownershipGeneration };
}

export function isNovelTaskOwnershipCurrent(owner: NovelTaskOwnership): boolean {
  const state = useNovelImportStore.getState();
  return useProjectStore.getState().projectId === owner.projectId
    && novelStoreProjectId === owner.projectId
    && state.session.session_id === owner.sessionId && state.ownershipGeneration === owner.generation;
}

let novelPersistenceSyncTimer: number | undefined;
let syncingNovelPersistence = false;
let lastNovelPersistenceSnapshot = "";
let restoringNovelTaskCache: { projectId: string; generation: number; readPaidReceipts?: () => Promise<boolean> } | undefined;
const taskCacheFailures = new Set<string>();
const taskCacheWarning = "本机断点缓存写入失败，请保持编辑器打开并保存工程；诊断日志已记录。";

function hasNovelPersistenceContent(state: NovelImportStore): boolean {
  return Boolean(
    state.session.document ||
    state.processing.jobs.length > 0 ||
    state.processing.chunks.length > 0 ||
    Object.keys(state.persistence.books).length > 0 ||
    Object.keys(state.persistence.jobs).length > 0
  );
}

function buildPersistenceForCurrentState(state: NovelImportStore): NovelPersistenceState {
  if (state.session.document) {
    return deriveNovelPersistenceState({
      previous: state.persistence,
      session: state.session,
      importJob: state.importJob,
      progress: state.progress,
      processing: state.processing,
      inspectableResults: state.inspectableResults,
      errors: state.errors,
      warnings: state.warnings,
      modelName: state.session.modelName,
    });
  }
  return {
    ...normalizeNovelPersistenceState(state.persistence),
    sessionSnapshot: undefined,
    importJobSnapshot: state.importJob,
    progressSnapshot: state.progress,
    processingSnapshot: state.processing,
    inspectableResults: state.inspectableResults,
    errors: state.errors,
    warnings: state.warnings,
    updatedAt: new Date().toISOString(),
  };
}

function flushNovelPersistenceSync(projectId = novelStoreProjectId, persistCheckpoint = false): void {
  if (syncingNovelPersistence) return;
  const state = useNovelImportStore.getState();
  if (restoringNovelTaskCache?.projectId === projectId
    && restoringNovelTaskCache.generation === state.ownershipGeneration) return;
  const next = buildPersistenceForCurrentState(state);
  const snapshot = JSON.stringify({ projectId, next });
  if (snapshot === lastNovelPersistenceSnapshot) return;
  lastNovelPersistenceSnapshot = snapshot;
  syncingNovelPersistence = true;
  useNovelImportStore.setState({ persistence: next });
  if (useProjectStore.getState().projectId === projectId)
    useProjectStore.getState().setNovelPersistence(hasNovelPersistenceContent(state) ? next : undefined);
  persistNovelProcessingState(state.processing, projectId);
  if (typeof window !== "undefined" && hasNovelPersistenceContent(state)) {
    const generation = state.ownershipGeneration;
    void writeNovelTaskCache(projectId, next).then(() => {
      if (taskCacheFailures.delete(projectId) && novelStoreProjectId === projectId
        && useNovelImportStore.getState().ownershipGeneration === generation) {
        useNovelImportStore.setState(current => ({ warnings: current.warnings.filter(w => w !== taskCacheWarning) }));
      }
    }).catch(error => {
      if (taskCacheFailures.has(projectId)) return;
      taskCacheFailures.add(projectId);
      reportFrontendError("editor.novel-import", error, { operation: "persist-project-task-cache", projectId });
      if (novelStoreProjectId === projectId && useNovelImportStore.getState().ownershipGeneration === generation)
        useNovelImportStore.setState(current => ({ warnings: [...current.warnings, taskCacheWarning] }));
    });
  }
  syncingNovelPersistence = false;
  if (persistCheckpoint && useProjectStore.getState().projectId === projectId) {
    // Checkpoints cannot depend on the UI metadata debounce: task/stream
    // updates may keep resetting it while a long model operation runs.
    // Use the same serialized writer, taking a fresh snapshot when it starts.
    void backendClient.saveProjectState(() => {
      const project = useProjectStore.getState();
      if (project.projectId !== projectId) return {};
      return { project_metadata: {
        projectId, title: project.title, author: project.author,
        createdAt: project.createdAt, updatedAt: project.updatedAt,
        assetManifest: project.assetManifest, settings: { ...project.settings },
      } };
    }).catch(error => reportFrontendError("editor.novel-import", error, {
      operation: "persist-outline-checkpoint", projectId,
    }));
  }
}

function scheduleNovelPersistenceSync(): void {
  if (syncingNovelPersistence) return;
  if (typeof window === "undefined") {
    flushNovelPersistenceSync();
    return;
  }
  if (novelPersistenceSyncTimer !== undefined) window.clearTimeout(novelPersistenceSyncTimer);
  const owner = captureNovelTaskOwnership("");
  novelPersistenceSyncTimer = window.setTimeout(() => {
    novelPersistenceSyncTimer = undefined;
    if (!isNovelTaskOwnershipCurrent(owner)) return;
    flushNovelPersistenceSync();
  }, 350);
}

useNovelImportStore.subscribe(() => scheduleNovelPersistenceSync());
useProjectStore.subscribe((current, previous) => {
  if (current.projectId === previous.projectId) return;
  useNovelImportStore.getState().hydratePersistence(current.settings.novelPersistence);
});

if (typeof window !== "undefined") {
  (window as Window & { __AGENTVN_NOVEL_IMPORT_STORE__?: typeof useNovelImportStore }).__AGENTVN_NOVEL_IMPORT_STORE__ = useNovelImportStore;
}
