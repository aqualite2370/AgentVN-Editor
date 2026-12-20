import { openWorkspaceSurface, requestCanvasNodeFocus } from "../workspace/workspaceContracts";
import { ChapterJobReview } from "./ChapterJobReview";
import { NumberInput } from "../common/NumberInput";
import { AlertTriangle, BookOpen, CheckCircle2, ChevronDown, Copy, Download, Pause, Play, RotateCcw, SkipForward, WandSparkles, XCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { FileSearch, Scissors, ShieldAlert } from "lucide-react";
import { captureNovelTaskOwnership, isNovelTaskOwnershipCurrent, novelReportLineId, getNovelImportModelStatus, useNovelImportStore } from "../../store/novelImportStore";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import type { ChapterCandidate, CharacterCandidate, CharacterCandidateReview, NovelAiInspectableResult, NovelAiOutline, NovelAiStage, NovelImportQualityReport, NovelImportValidationReport, ProgressState } from "../../novel-import/types";
import type { NovelImportPreflight, SourceDocument } from "../../novel-import/types";
import { buildChapterProcessingRows, findMatchingNovelProcessJob, isNovelProcessJobActive } from "../../novel-import/novelProcessing";
import { novelImportStatusLabel } from "../../novel-import/displayLabels";
import { inspectNovelEntryConnection } from "../../novel-import/entryConnection";
import { estimateTokens } from "../../novel-import/textChunker";
import { buildProjectAssetAudit } from "../../utils/assetAudit";
import { GlassSelectionGroup } from "../common/GlassSelectionGroup";
import { RoseTwoLoader } from "../common/RoseTwoLoader";
import { RichSelect } from "../common/RichSelect";
import { NovelDetails } from "./NovelDetails";
import { NovelAssetReviewPanel } from "./NovelAssetReviewPanel";
import "./novel-workbench-usability.css";
import { requestAdvancedTools, type NovelReturnPoint } from "../advanced/advancedToolsBridge";

const stages: Array<{ id: NovelAiStage; label: string; description: string }> = [
  { id: "landing", label: "导入文本", description: "读取小说并检查模型" },
  { id: "scan", label: "AI 全文扫描", description: "分批理解全文" },
  { id: "outline", label: "大纲确认", description: "复核章节和角色" },
  { id: "planning", label: "场景规划", description: "按章节拆成场景" },
  { id: "generate", label: "蓝图生成", description: "逐个写入节点" },
  { id: "report", label: "导入报告", description: "查看覆盖和风险" },
];

function stageIndex(stage: NovelAiStage): number {
  return stages.findIndex((item) => item.id === stage);
}

function getStageMeta(stage: NovelAiStage) {
  return stages.find((item) => item.id === stage) ?? stages[0];
}

const inlineErrorPreviewMaxLength = 180;

function summarizeNovelImportError(error?: string): string | undefined {
  if (!error) return undefined;
  const compact = error
    .replace(/https:\/\/errors\.pydantic\.dev\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return undefined;
  if (/finish_reason.?[=:].?length|output.*limit|structured output truncated|输出.*(?:超限|上限|截断)/i.test(compact)) {
    return "模型输出达到上限，解析已暂停。已完成结果保留，可从断点继续。";
  }
  if (/context.*(?:length|limit|budget)|输入超过预算|maximum context/i.test(compact)) {
    return "当前批次超过模型输入预算，解析已暂停。已完成结果保留，请调整预算或拆分范围。";
  }
  if (/小说文件读取|JSON 格式有误/.test(compact)) {
    return compact.replace(/^(?:小说文件读取(?:失败)?[：:；;]\s*)+/, "").replace(/\s*完整错误已发送到右上角报错通知。$/, "");
  }
  if (/validation errors|Input should be|not valid JSON|valid JSON|JSON/i.test(compact)) {
    return "模型返回内容未通过结构校验，当前阶段已暂停。完整错误已发送到右上角报错通知。";
  }
  if (/HTTP\s*5\d{2}|502/.test(compact)) {
    return "模型服务返回错误，当前阶段已暂停。完整错误已发送到右上角报错通知。";
  }
  const stops = ["。", "！", "？", ". "]
    .map((token) => compact.indexOf(token))
    .filter((index) => index >= 0);
  const firstStop = stops.length > 0 ? Math.min(...stops) : -1;
  const firstSentence = firstStop >= 0 ? compact.slice(0, firstStop + 1).trim() : compact;
  const preview = firstSentence.length > inlineErrorPreviewMaxLength
    ? `${firstSentence.slice(0, inlineErrorPreviewMaxLength)}...`
    : firstSentence;
  return `${preview} 完整错误已发送到右上角报错通知。`;
}

function getLatestImportErrorSummary(errors: string[]): string | undefined {
  return summarizeNovelImportError(errors[errors.length - 1]);
}

function formatNumber(value: number | undefined): string {
  return Number.isFinite(value) ? (value ?? 0).toLocaleString() : "0";
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function preflightFromDocument(document?: SourceDocument): NovelImportPreflight | undefined {
  const value = document?.metadata?.import_preflight;
  return value && typeof value === "object" ? value as NovelImportPreflight : undefined;
}

function recommendationClass(preflight: NovelImportPreflight): string {
  if (preflight.recommended_action === "split_required") return "is-required";
  if (preflight.processing_tier === "large") return "is-large";
  if (preflight.recommended_action === "split_recommended") return "is-recommended";
  return "is-direct";
}

function structureLabel(preflight: NovelImportPreflight): string {
  if (!preflight.has_chapter_structure) return "未检测到";
  if (preflight.chapter_structure.method === "epub_toc") return "EPUB 目录";
  if (preflight.chapter_structure.method === "epub_spine") return "EPUB spine";
  if (preflight.chapter_structure.method === "html_heading") return "HTML 标题";
  if (preflight.chapter_structure.method === "docx_heading") return "DOCX 标题";
  if (preflight.chapter_structure.method === "markdown_heading") return "Markdown 标题";
  if (preflight.chapter_structure.method === "txt_pattern") return "TXT 章节标题";
  return "已检测到";
}

function processingTierLabel(preflight: NovelImportPreflight): string {
  if (preflight.processing_tier === "oversized") return "超出直接上限";
  if (preflight.processing_tier === "large") return "超长文本";
  if (preflight.processing_tier === "medium") return "中等长文";
  return "小文本";
}

function StageTimeline({ activeStage, isProcessing }: { activeStage: NovelAiStage; isProcessing: boolean }) {
  const activeIndex = stageIndex(activeStage);
  return (
    <ol className="novel-ai-timeline compact" aria-label="整稿改编进度">
      {stages.map((stage, index) => (
        <li key={stage.id} aria-current={index === activeIndex ? 'step' : undefined} className={index < activeIndex ? "is-done" : index === activeIndex ? "is-active" : ""}>
          <span>{index < activeIndex ? <CheckCircle2 size={14} /> : index === activeIndex && isProcessing ? <RoseTwoLoader className="novel-stage-spinner" particleCount={32} /> : index + 1}</span>
          <div>
            <strong>{stage.label}</strong>
          </div>
        </li>
      ))}
    </ol>
  );
}

function NovelStageHeader({
  activeStage,
  isProcessing,
  errorSummary,
  onReset,
}: {
  activeStage: NovelAiStage;
  isProcessing: boolean;
  errorSummary?: string;
  onReset: () => void;
}) {
  const stage = getStageMeta(activeStage);
  const session = useNovelImportStore(state => state.session);
  const waiting = useNovelImportStore(state => Boolean(state.pendingProcessSubmission));
  const dialog = useRef<HTMLDialogElement>(null);
  const split = session.status === 'chapters_split';
  return (
    <header className="novel-stage-header">
      <div>
        <span className="panel-kicker">小说导入</span>
        <strong>{split ? '按章节处理' : activeStage === 'landing' ? (session.document ? '整稿改编' : '选择原稿') : stage.description}</strong>
        {errorSummary && <span className="novel-stage-error-hint">{activeStage === "landing" && !session.document ? "请选择修正后的文件。" : "已暂停，请查看下方错误。"}</span>}
      </div>
      {session.document && <div className="novel-stage-header-actions">

        <button type="button" data-help-key="novel.reset" disabled={isProcessing || waiting} onClick={() => dialog.current?.showModal()}>
          <RotateCcw size={14} />
          重新开始
        </button>
        <dialog ref={dialog} className="novel-restart" aria-label="重新开始导入" onKeyDown={e => e.stopPropagation()}>
          <h3>重新开始导入？</h3>
          <p>将清空当前原稿和处理进度。已写入蓝图的节点会保留。</p>
          <div className="row-actions">
            <button type="button" onClick={() => dialog.current?.close()}>保留进度</button>
            <button type="button" disabled={isProcessing || waiting} onClick={() => { dialog.current?.close(); onReset(); }}>清空并重新开始</button>
          </div>
        </dialog>
      </div>}
    </header>
  );
}

function NovelSecondaryDrawer({
  title,
  description,
  badge,
  active,
  open,
  onToggle,
  className,
  children,
}: {
  title: string;
  description: string;
  badge?: string;
  active?: boolean;
  open: boolean;
  onToggle: () => void;
  className?: string;
  children: ReactNode;
}) {
  return <NovelDetails {...{ title, description, badge, active, open, onToggle, className }}>{children}</NovelDetails>;
}

function ModelStreamPanel() {
  const processing = useNovelImportStore(state => state.isProcessing);
  const stop = useNovelImportStore(state => state.stopAiAnalysis);
  const progress = useNovelImportStore((state) => state.progress);
  const stream = useNovelImportStore((state) => state.modelStream);
  // Streaming updates must not expand diagnostics over the user's review.
  const [open, setOpen] = useState(false);
  if (!progress && !stream.responseText && stream.traces.length === 0) return null;
  return (
    <NovelSecondaryDrawer
      className="novel-model-stream-panel"
      title={stream.title}
      description={stream.status || progress?.message || "等待模型响应"}
      badge={progress ? `${progress.current}/${progress.total}` : stream.traces.length > 0 ? `${stream.traces.length} 条日志` : undefined}
      active={Boolean(progress)}
      open={open}
      onToggle={() => setOpen((value) => !value)}
    >
      {processing && <button type="button" onClick={stop} data-help-key="novel.analysis.stop">停止解析</button>}
      <section className="novel-model-stream-body" aria-label="模型完整响应">
        <h4>处理详情</h4>
        {(stream.rawLength ?? 0) > stream.responseText.length && (
          <p className="novel-model-stream-window-note">
            当前仅显示最近 {stream.responseText.length.toLocaleString()} / {(stream.rawLength ?? stream.responseText.length).toLocaleString()} 字符。
          </p>
        )}
        <pre>{stream.responseText || "尚未收到处理内容。"}</pre>
        {stream.traces.length > 0 && (
          <div className="novel-model-trace-list">
            {stream.traces.map((trace, index) => (
              <p key={trace.id ?? `${trace.phase ?? "trace"}-${index}`}>
                <strong>{trace.title ?? trace.phase ?? "状态"}</strong>
                <span>{trace.message ?? trace.level ?? ""}</span>
              </p>
            ))}
          </div>
        )}
      </section>
    </NovelSecondaryDrawer>
  );
}

function formatPhaseLabel(phase: NovelAiInspectableResult["phase"]): string {
  if (phase === "scan") return "全文扫描";
  if (phase === "outline") return "大纲合成";
  if (phase === "planning") return "场景规划";
  return "蓝图写入";
}

function formatStatusLabel(status: NovelAiInspectableResult["status"]): string {
  if (status === "waiting") return "等待中";
  if (status === "streaming") return "流式输出中";
  if (status === "review") return "需复核";
  if (status === "failed") return "失败";
  return "已解析";
}

function commandTypeSummary(payload: unknown): string {
  const candidate = payload as { adapt_response?: { adapted_scene?: { scene_beat?: { commands?: Array<{ type?: string; character_id?: string }> } } } };
  const commands = candidate.adapt_response?.adapted_scene?.scene_beat?.commands ?? [];
  if (commands.length === 0) return "无命令";
  const counts = commands.reduce<Record<string, number>>((acc, command) => {
    const type = command.type ?? "unknown";
    acc[type] = (acc[type] ?? 0) + 1;
    return acc;
  }, {});
  return Object.entries(counts).map(([type, count]) => `${type} ${count}`).join(" / ");
}

function formatElapsed(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "等待中";
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function formatResponseDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "等待首个响应";
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} 秒`;
}

function useHeartbeatTick(active: boolean) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(id);
  }, [active]);
}

function formatProgressScope(progress: ProgressState, session: ReturnType<typeof useNovelImportStore.getState>["session"], generatedCount?: number, totalScenes?: number): string {
  if (progress.phase === "scan") {
    return `扫描批次 ${Math.min(session.ai_chunk_analyses.length + 1, session.chunks.length || 1)}/${session.chunks.length || progress.total}`;
  }
  if (progress.phase === "outline") {
    return `扫描批次 ${session.ai_chunk_analyses.length}/${session.chunks.length || 0}`;
  }
  if (progress.phase === "planning") {
    return `章节 ${Math.min(progress.current + 1, progress.total)}/${progress.total}`;
  }
  if (progress.phase === "blueprint") {
    return `场景 ${generatedCount ?? progress.current}/${totalScenes ?? progress.total}`;
  }
  return `${progress.current}/${progress.total}`;
}

function NovelOperationHeartbeat() {
  const progress = useNovelImportStore((state) => state.progress);
  const stream = useNovelImportStore((state) => state.modelStream);
  const session = useNovelImportStore((state) => state.session);
  const importJob = useNovelImportStore((state) => state.importJob);
  const isProcessing = useNovelImportStore((state) => state.isProcessing);
  const active = isProcessing;
  useHeartbeatTick(active);
  if (!active) return null;

  const now = Date.now();
  const startedAt = progress?.startedAt ?? progress?.updatedAt ?? now;
  const updatedAt = progress?.updatedAt ?? startedAt;
  const stageLabel = progress?.stageLabel ?? getStageMeta(session.ai_stage).label;
  const detail = progress?.detail ?? stream.status ?? "等待模型响应";
  const progressText = progress ? formatProgressScope(progress, session, importJob?.generatedCount, importJob?.total) : "准备中";

  return (
    <section className="operation-heartbeat novel-operation-heartbeat" role="status" aria-live="polite">
      <span className="operation-heartbeat-pulse" aria-hidden="true" />
      <div className="novel-heartbeat-copy">
        <strong>{stageLabel}</strong>
        <span>{detail}</span>
      </div>
      <dl>
        <div><dt>批次/进度</dt><dd>{progressText}</dd></div>
        <div><dt>已运行</dt><dd>{formatElapsed(now - startedAt)}</dd></div>
        <div><dt>最近响应</dt><dd>{formatResponseDuration(progress?.lastResponseMs)}</dd></div>
        <div><dt>上次事件</dt><dd>{formatElapsed(now - updatedAt)}前</dd></div>
      </dl>
    </section>
  );
}

function NovelAiResultCard({ result, mode }: { result: NovelAiInspectableResult; mode: "readable" | "json" }) {
  const range = result.sourceRange ? `${result.sourceRange.start} - ${result.sourceRange.end}` : "无";
  return (
    <article className={`novel-ai-result-card is-${result.status}`} id={`novel-result-${result.id}`}>
      <header>
        <div>
          <span>{formatPhaseLabel(result.phase)}</span>
          <strong>{result.title}</strong>
        </div>
        <small>{formatStatusLabel(result.status)}</small>
      </header>
      <dl className="novel-ai-result-meta">
        <div><dt>章节</dt><dd>{result.chapterIndex !== undefined ? `第 ${result.chapterIndex + 1} 章` : "全局"}{result.chapterId ? ` · ${result.chapterId}` : ""}{result.chapterTitle ? ` · ${result.chapterTitle}` : ""}</dd></div>
        <div><dt>来源范围</dt><dd>{range}</dd></div>
        <div><dt>模型</dt><dd>{result.modelLabel}</dd></div>
      </dl>
      {mode === "readable" ? (
        <div className="novel-ai-result-readable">
          <p>{result.summary}</p>
          {result.phase === "blueprint" && <p>命令概览：{commandTypeSummary(result.payload)}</p>}
          {result.warnings.length > 0 && (
            <ul>
              {result.warnings.map((warning, index) => <li key={`${index}:${warning}`}>{warning}</li>)}
            </ul>
          )}
          {result.error && <p className="inline-error">{result.error}</p>}
        </div>
      ) : (
        <pre className="novel-ai-json-view" data-selectable-text aria-label={`${result.title} JSON`}>{JSON.stringify(result.payload, null, 2)}</pre>
      )}
    </article>
  );
}

function NovelAiResultPanel() {
  const results = useNovelImportStore((state) => state.inspectableResults);
  const [mode, setMode] = useState<"readable" | "json">("readable");
  const [open, setOpen] = useState(false);
  const chapters = useMemo(() => {
    const seen = new Set<string>();
    return results.filter((result) => {
      const key = result.chapterId ?? "global";
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [results]);
  if (results.length === 0) return null;
  return (
    <NovelSecondaryDrawer
      className="novel-ai-result-panel"
      title="查看解析结构"
      description="只读复核后端校验通过的章节、场景和写入参数。"
      badge={`${results.length} 条`}
      open={open}
      onToggle={() => setOpen((value) => !value)}
    >
      <header className="novel-ai-result-tools">
        <div>
          <strong>已解析结构</strong>
          <span>展示后端校验通过或归一化后的 JSON / 写入参数，只读可滚动。</span>
        </div>
        <GlassSelectionGroup className="segmented-control" role="tablist" ariaLabel="解析结果视图" selectedKey={mode}>
          <button type="button" role="tab" aria-selected={mode === "readable"} data-glass-selected={mode === "readable"} data-help-key="novel.resultReadable" className={mode === "readable" ? "is-active" : ""} onClick={() => setMode("readable")}>可读视图</button>
          <button type="button" role="tab" aria-selected={mode === "json"} data-glass-selected={mode === "json"} data-help-key="novel.resultJson" className={mode === "json" ? "is-active" : ""} onClick={() => setMode("json")}>JSON 视图</button>
        </GlassSelectionGroup>
      </header>
      <nav className="novel-ai-result-index" aria-label="章节索引">
        {chapters.map((result) => (
          <a href={`#novel-result-${result.id}`} key={result.id}>
            {result.chapterIndex !== undefined ? `第 ${result.chapterIndex + 1} 章` : "全局"}
            {result.chapterTitle ? ` · ${result.chapterTitle}` : ""}
          </a>
        ))}
      </nav>
      <div className="novel-ai-result-list">
        {results.map((result) => <NovelAiResultCard key={result.id} result={result} mode={mode} />)}
      </div>
    </NovelSecondaryDrawer>
  );
}

function persistentStatusLabel(status: string): string {
  return novelImportStatusLabel(status);
}

function saveTextFile(fileName: string, content: string, mimeType: string): void {
  if (!content.trim() || typeof window === "undefined") return;
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName.replace(/[\\/:*?"<>|]+/g, "_");
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => window.URL.revokeObjectURL(url), 60_000);
}

function NovelPersistentResultsPanel() {
  const persistence = useNovelImportStore((state) => state.persistence);
  const exportResults = useNovelImportStore((state) => state.exportResults);
  const retryChunkResult = useNovelImportStore((state) => state.retryChunkResult);
  const retryFailedItems = useNovelImportStore((state) => state.retryFailedItems);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"chunk" | "chapter" | "book">("chunk");
  const book = persistence.activeBookId ? persistence.books[persistence.activeBookId] : Object.values(persistence.books)[0];
  const chunkRows = useMemo(() => Object.values(persistence.chunkResults)
    .filter((result) => !book || result.bookId === book.bookId)
    .sort((a, b) => (persistence.chunks[a.chunkId]?.index ?? 0) - (persistence.chunks[b.chunkId]?.index ?? 0)), [book, persistence.chunkResults, persistence.chunks]);
  const chapterRows = useMemo(() => Object.values(persistence.chapterResults)
    .filter((result) => !book || result.bookId === book.bookId)
    .sort((a, b) => (persistence.chapters[a.chapterId]?.index ?? 0) - (persistence.chapters[b.chapterId]?.index ?? 0)), [book, persistence.chapterResults, persistence.chapters]);
  const recentEvents = useMemo(() => [...persistence.events]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 50), [persistence.events]);
  const failedCount = chunkRows.filter((row) => row.status === "failed" || row.status === "timeout_suspected").length;
  const hasResults = Boolean(book || chunkRows.length > 0 || chapterRows.length > 0 || recentEvents.length > 0);
  if (!hasResults) return null;

  const markdown = exportResults("markdown", false);
  const txt = exportResults("txt", false);
  const completedMarkdown = exportResults("markdown", true);

  return (
    <NovelSecondaryDrawer
      className="novel-ai-result-panel novel-persistent-results-panel"
      title="持久化结果"
      description={book ? `${book.title} · ${chunkRows.length} 个切片` : "任务结果、错误和事件日志"}
      badge={failedCount > 0 ? `${failedCount} 失败` : `${chapterRows.length} 章`}
      active={failedCount > 0}
      open={open}
      onToggle={() => setOpen((value) => !value)}
    >
      <header className="novel-ai-result-tools">
        <div>
          <strong>结果管理</strong>
          <span>按切片、章节和全书查看已持久化内容，可导出已完成部分。</span>
        </div>
        <GlassSelectionGroup className="segmented-control" role="tablist" ariaLabel="持久化结果视图" selectedKey={view}>
          <button type="button" role="tab" aria-selected={view === "chunk"} data-glass-selected={view === "chunk"} data-help-key="novel.resultView.chunk" className={view === "chunk" ? "is-active" : ""} onClick={() => setView("chunk")}>切片</button>
          <button type="button" role="tab" aria-selected={view === "chapter"} data-glass-selected={view === "chapter"} data-help-key="novel.resultView.chapter" className={view === "chapter" ? "is-active" : ""} onClick={() => setView("chapter")}>章节</button>
          <button type="button" role="tab" aria-selected={view === "book"} data-glass-selected={view === "book"} data-help-key="novel.resultView.book" className={view === "book" ? "is-active" : ""} onClick={() => setView("book")}>全书</button>
        </GlassSelectionGroup>
      </header>

      {view === "chunk" && (
        <div className="novel-ai-result-list">
          {chunkRows.map((result) => {
            const chunk = persistence.chunks[result.chunkId];
            const canRetry = result.status === "failed" || result.status === "timeout_suspected" || result.status === "cancelled";
            return (
              <article key={result.chunkId} className={`novel-ai-result-card is-${result.status === "completed" ? "parsed" : result.status === "failed" ? "failed" : "review"}`}>
                <header>
                  <div>
                    <span>切片 {chunk?.index ?? result.chunkId}</span>
                    <strong>{chunk ? `${chunk.startOffset} - ${chunk.endOffset}` : result.chunkId}</strong>
                  </div>
                  <small>{persistentStatusLabel(result.status)}</small>
                </header>
                <dl className="novel-ai-result-meta">
                  <div><dt>Token</dt><dd>{result.tokenUsage.total_tokens.toLocaleString()}{result.tokenUsage.estimated ? " 估算" : ""}</dd></div>
                  <div><dt>模型</dt><dd>{result.modelName ?? "未记录"}</dd></div>
                  <div><dt>重试</dt><dd>{result.retryCount}</dd></div>
                </dl>
                {result.summary && <p>{result.summary}</p>}
                {result.continuityNotes.length > 0 && <p>{result.continuityNotes.slice(0, 3).join(" / ")}</p>}
                {result.resultText && <pre className="novel-ai-json-view" data-selectable-text>{result.resultText}</pre>}
                {result.errorMessage && <p className="inline-error">{result.errorMessage}</p>}
                {canRetry && <button type="button" data-help-key="novel.result.retryChunk" onClick={() => void retryChunkResult(result.chunkId)}><RotateCcw size={14} /> 重试切片</button>}
              </article>
            );
          })}
        </div>
      )}

      {view === "chapter" && (
        <div className="novel-ai-result-list">
          {chapterRows.map((chapter) => {
            const failedChunkIds = chapter.chunkIds.filter((chunkId) => {
              const status = persistence.chunkResults[chunkId]?.status;
              return status === "failed" || status === "timeout_suspected" || status === "cancelled";
            });
            return (
              <article key={chapter.chapterId} className={`novel-ai-result-card is-${chapter.status === "completed" ? "parsed" : chapter.status === "failed" ? "failed" : "review"}`}>
                <header>
                  <div>
                    <span>章节</span>
                    <strong>{chapter.title}</strong>
                  </div>
                  <small>{persistentStatusLabel(chapter.status)}</small>
                </header>
                <dl className="novel-ai-result-meta">
                  <div><dt>切片</dt><dd>{chapter.chunkIds.length}</dd></div>
                  <div><dt>Token</dt><dd>{chapter.tokenUsage.total_tokens.toLocaleString()}</dd></div>
                  <div><dt>失败</dt><dd>{failedChunkIds.length}</dd></div>
                </dl>
                {chapter.resultText ? <pre className="novel-ai-json-view" data-selectable-text>{chapter.resultText}</pre> : <p>暂无合并结果。</p>}
                <div className="row-actions">
                  <button type="button" data-help-key="novel.result.copyChapter" disabled={!chapter.resultText} onClick={() => void navigator.clipboard?.writeText(chapter.resultText)}><Copy size={14} /> 复制</button>
                  {failedChunkIds.length > 0 && (
                    <button type="button" data-help-key="novel.result.retryChapterChunks" onClick={() => void Promise.all(failedChunkIds.map((chunkId) => retryChunkResult(chunkId)))}><RotateCcw size={14} /> 重试失败切片</button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {view === "book" && (
        <section className="novel-ai-result-readable">
          <div className="row-actions">
            <button type="button" data-help-key="novel.result.exportTxt" disabled={!txt.trim()} onClick={() => saveTextFile(`${book?.title ?? "novel-result"}.txt`, txt, "text/plain")}><Download size={14} /> TXT</button>
            <button type="button" data-help-key="novel.result.exportMarkdown" disabled={!markdown.trim()} onClick={() => saveTextFile(`${book?.title ?? "novel-result"}.md`, markdown, "text/markdown")}><Download size={14} /> Markdown</button>
            <button type="button" data-help-key="novel.result.exportCompleted" disabled={!completedMarkdown.trim()} onClick={() => saveTextFile(`${book?.title ?? "novel-result"}-completed.md`, completedMarkdown, "text/markdown")}><Download size={14} /> 已完成部分</button>
            {failedCount > 0 && <button type="button" data-help-key="novel.result.retryFailed" onClick={() => void retryFailedItems()}><RotateCcw size={14} /> 重试失败项</button>}
          </div>
          <pre className="novel-ai-json-view" data-selectable-text>{markdown || "暂无可导出的全书结果。"}</pre>
        </section>
      )}

      {recentEvents.length > 0 && (
        <section className="novel-run-log" aria-label="最近任务事件">
          <header>
            <strong>最近事件</strong>
            <span>{recentEvents.length} 条</span>
          </header>
          {recentEvents.map((event) => (
            <p key={event.eventId} className={event.level === "error" ? "inline-error" : event.level === "warning" ? "inline-warning" : "inline-status"}>
              {new Date(event.createdAt).toLocaleString("zh-CN")} · {event.message}
            </p>
          ))}
        </section>
      )}
    </NovelSecondaryDrawer>
  );
}

function validationStatusLabel(status: NovelImportValidationReport["status"]): string {
  if (status === "blocked") return "阻断错误";
  if (status === "fixed") return "自动修复";
  return "通过";
}

function NovelValidationReportPanel() {
  const reports = useNovelImportStore((state) => state.session.validation_reports);
  const [open, setOpen] = useState(false);
  const hasBlockingErrors = reports.some((report) => report.errors.length > 0);
  useEffect(() => {
    if (hasBlockingErrors) setOpen(true);
  }, [hasBlockingErrors]);
  if (reports.length === 0) return null;

  const passedCount = reports.reduce((sum, report) => sum + report.passed.length, 0);
  const fixCount = reports.reduce((sum, report) => sum + report.fixes.length, 0);
  const errorCount = reports.reduce((sum, report) => sum + report.errors.length, 0);
  const warningCount = reports.reduce((sum, report) => sum + report.warnings.length, 0);
  const latest = reports[reports.length - 1];
  const recent = [...reports].slice(-5).reverse();

  return (
    <NovelSecondaryDrawer
      className="novel-validation-panel"
      title="结构校验"
      description={`通过 ${passedCount} · 自动修复 ${fixCount} · 阻断 ${errorCount}`}
      badge={validationStatusLabel(latest.status)}
      active={errorCount > 0 || fixCount > 0}
      open={open}
      onToggle={() => setOpen((value) => !value)}
    >
      <section className={`novel-validation-summary is-${latest.status}`} data-help-key="novel.validationSummary" aria-label="小说导入结构校验摘要">
        <header>
          <strong>AI 结果入库前校验</strong>
          <span>{validationStatusLabel(latest.status)}</span>
        </header>
        <dl>
          <div><dt>通过</dt><dd>{passedCount}</dd></div>
          <div><dt>自动修复</dt><dd>{fixCount}</dd></div>
          <div><dt>阻断错误</dt><dd>{errorCount}</dd></div>
          <div><dt>警告</dt><dd>{warningCount}</dd></div>
        </dl>
      </section>
      <div className="novel-validation-list">
        {recent.map((report) => (
          <article key={report.id} className={`novel-validation-card is-${report.status}`} data-help-key="novel.validationReport">
            <header>
              <div>
                <strong>{report.title}</strong>
                <span>{report.sceneId ? `scene_id=${report.sceneId}` : report.sourceSceneCandidateId}</span>
              </div>
              <small>{validationStatusLabel(report.status)}</small>
            </header>
            {report.fixes.length > 0 && (
              <ul>
                {report.fixes.slice(0, 3).map((item, index) => <li key={`${report.id}:fix:${index}:${item}`}>{item}</li>)}
              </ul>
            )}
            {report.errors.length > 0 && (
              <ul className="is-error-list">
                {report.errors.slice(0, 4).map((item, index) => <li key={`${report.id}:error:${index}:${item}`}>{item}</li>)}
              </ul>
            )}
            {report.errors.length === 0 && report.fixes.length === 0 && <p>场景 ID（scene_id）、选项目标（choice target）、来源映射（source mapping）、分支来源和命令引用均已通过。</p>}
          </article>
        ))}
      </div>
    </NovelSecondaryDrawer>
  );
}

function qualityRiskLabel(level: NovelImportQualityReport["risk_level"]): string {
  if (level === "high") return "高风险";
  if (level === "medium") return "中风险";
  return "低风险";
}

function metricStatusLabel(status: NovelImportQualityReport["metrics"][number]["status"]): string {
  if (status === "danger") return "不足";
  if (status === "warning") return "需复核";
  return "良好";
}

function NovelQualityPanel({
  report,
  accepted,
  isProcessing,
  showActions,
  onRetry,
  onContinue,
}: {
  report: NovelImportQualityReport;
  accepted: boolean;
  isProcessing: boolean;
  showActions: boolean;
  onRetry: () => void;
  onContinue: () => void;
}) {
  const blocked = report.score < report.threshold && !accepted;
  const usableBranchCount = report.usable_branch_suggestion_count ?? report.branch_suggestion_count;
  const branchShortfall = usableBranchCount < 1;
  return (
    <section className={`novel-quality-panel${report.risk_flag ? " is-risk" : " is-pass"}`} aria-label="小说导入质量评分">
      <header className="novel-quality-header">
        <div>
          <span className="panel-kicker">可改编质量</span>
          <strong>质量评分 {report.score}/{report.threshold}</strong>
          <p>{report.risk_flag ? "存在改编风险，建议先处理不足项。" : "场景覆盖、分支和命令结构已达到当前阈值。"}</p>
        </div>
        <span className={`novel-quality-risk-pill is-${report.risk_level}`}>
          {accepted ? "已按风险继续" : qualityRiskLabel(report.risk_level)}
        </span>
      </header>
      <div className="novel-quality-metrics">
        {report.metrics.map((metric) => (
          <div key={metric.key} className={`novel-quality-metric is-${metric.status}`}>
            <span>{metric.label}</span>
            <strong>{metric.value}</strong>
            <small>{metricStatusLabel(metric.status)} · {metric.score}</small>
          </div>
        ))}
      </div>
      {report.dimensions && report.dimensions.length > 0 && (
        <div className="novel-quality-dimensions" aria-label="质量维度评分">
          {report.dimensions.map((dimension) => (
            <article key={dimension.key} className={`is-${dimension.status}`}>
              <header>
                <strong>{dimension.label}</strong>
                <span>{dimension.score}</span>
              </header>
              <div className="novel-quality-dimension-bar" aria-hidden="true">
                <i style={{ width: `${Math.max(2, Math.min(100, dimension.score))}%` }} />
              </div>
              <small>{dimension.value} · {metricStatusLabel(dimension.status)}</small>
            </article>
          ))}
        </div>
      )}
      {report.blocking_issues && report.blocking_issues.length > 0 && (
        <div className="novel-quality-blockers" role="alert" aria-label="质量阻断项">
          {report.blocking_issues.slice(0, 5).map((issue, index) => (
            <article key={`${issue.code}_${issue.sourceSceneId ?? index}`} className={`is-${issue.severity}`}>
              <strong>{issue.message}</strong>
              {issue.action && <p>{issue.action}</p>}
              {issue.evidence && <small title={issue.evidence}>{issue.sourceSceneId ? `${issue.sourceSceneId} · ` : ""}{issue.evidence}</small>}
            </article>
          ))}
        </div>
      )}
      {branchShortfall && (
        <p className="novel-quality-branch-warning">
          <AlertTriangle size={14} />
          分支建议偏少：当前 {usableBranchCount} 个可用分支；这不会阻断主线导入，后续可以手工补充选择点。
        </p>
      )}
      {report.reasons.length > 0 && (
        <ul className="novel-quality-reasons">
          {report.reasons.map((reason, index) => <li key={`quality-reason:${index}:${reason}`}>{reason}</li>)}
        </ul>
      )}
      {showActions && blocked && (
        <div className="novel-quality-actions">
          <button type="button" data-help-key="novel.retryQuality" disabled={isProcessing} onClick={onRetry}>
            <RotateCcw size={14} />
            重试规划
          </button>
          <button type="button" className="primary-action" data-help-key="novel.continueQualityRisk" disabled={isProcessing} onClick={onContinue}>
            <Play size={14} />
            按风险继续
          </button>
        </div>
      )}
    </section>
  );
}

function NovelImportPreflightCard({
  preflight,
  pending,
  isProcessing,
  modelLabel,
  onDirect,
  onSplit,
  onCancel,
}: {
  preflight: NovelImportPreflight;
  pending: boolean;
  isProcessing: boolean;
  modelLabel: string;
  onDirect: () => void;
  onSplit: () => void;
  onCancel: () => void;
}) {
  const canDirect = preflight.recommended_action !== "split_required";
  const preferDirect = preflight.recommended_action === "direct";
  const headingSamples = preflight.chapter_structure.sample_headings.slice(0, 5);
  return (
    <section className={`novel-file-preflight ${recommendationClass(preflight)}`} aria-label="小说文件导入检测">
      <header className="novel-preflight-header">
        <div>
          <strong>{preflight.recommendation_label}</strong>
          <p>{pending && preferDirect ? '整稿改编适合短文。只处理部分内容时，请先拆分章节。' : preflight.time_hint}</p>
        </div>
        <span className="novel-recommendation-pill">{processingTierLabel(preflight)}</span>
      </header>
      <dl className="novel-import-budget">
        <div><dt>字符数</dt><dd>{formatNumber(preflight.total_chars)}</dd></div>
        <div><dt>预计输入 Token</dt><dd>{formatNumber(preflight.estimated_tokens)}</dd></div>
        <div><dt>章节结构</dt><dd>{structureLabel(preflight)}</dd></div>
        <div><dt>模型</dt><dd>{modelLabel}</dd></div>
      </dl>
      <details className="novel-file-details">
        <summary>文件信息与字数统计</summary>
          <dl>
            <div><dt>文件名</dt><dd title={preflight.file_name}>{preflight.file_name}</dd></div>
            <div><dt>文件大小</dt><dd>{formatFileSize(preflight.file_size_bytes)}</dd></div>
            <div><dt>文件类型</dt><dd>{preflight.file_type}</dd></div>
            <div><dt>编码格式</dt><dd>{preflight.encoding}</dd></div>
            <div><dt>预估字数</dt><dd>{formatNumber(preflight.estimated_words)}</dd></div>
            <div><dt>标题样本</dt><dd>{headingSamples.length ? `${headingSamples.length} 条` : "无"}</dd></div>
          </dl>
      </details>
      {preflight.encoding_warning && <p className="inline-warning">{preflight.encoding_warning}</p>}
      {headingSamples.length > 0 && (
        <div className="novel-heading-samples" aria-label="章节标题样本">
          {headingSamples.map((heading, index) => <span key={`${index}:${heading}`}>{heading}</span>)}
        </div>
      )}
      {pending && (
        <div className="novel-preflight-actions">
          <button type="button" className={preferDirect ? undefined : "primary-action"} data-help-key="novel.startChapterSplit" disabled={isProcessing} onClick={onSplit}>
            <Scissors size={16} />
            开始章节拆分
          </button>
          {canDirect && (
            <button type="button" className={preferDirect ? "primary-action" : undefined} data-help-key="novel.continueDirect" disabled={isProcessing} onClick={onDirect}>
              <Play size={16} />
              继续直接处理
            </button>
          )}
          <button type="button" data-help-key="novel.cancelImport" disabled={isProcessing} onClick={onCancel}>
            <XCircle size={16} />
            取消导入
          </button>
        </div>
      )}
      {!canDirect && <p className="inline-warning">当前文件超过直接处理上限，必须先拆分。</p>}
    </section>
  );
}

function LargeTextPreflightDialog({
  preflight,
  isProcessing,
  onSplit,
  onDirect,
  onCancel,
}: {
  preflight: NovelImportPreflight;
  isProcessing: boolean;
  onSplit: () => void;
  onDirect: () => void;
  onCancel: () => void;
}) {
  const directBlocked = preflight.recommended_action === "split_required";
  return (
    <div className="novel-large-dialog-backdrop" role="presentation">
      <section className={`novel-large-dialog ${directBlocked ? "is-required" : ""}`} role="dialog" aria-modal="true" aria-labelledby="novel-large-dialog-title">
        <div className="novel-large-dialog-icon" aria-hidden="true">
          {directBlocked ? <ShieldAlert size={22} /> : <AlertTriangle size={22} />}
        </div>
        <header>
          <h3 id="novel-large-dialog-title">小说内容较大，建议先拆分</h3>
          <p>{directBlocked ? "当前文件超过直接处理上限，必须先拆分。" : "建议先按章节拆分，再进入后续 AI 处理。"}</p>
        </header>
        <dl>
          <div><dt>当前字数</dt><dd>{formatNumber(preflight.estimated_words)}</dd></div>
          <div><dt>字符数</dt><dd>{formatNumber(preflight.total_chars)}</dd></div>
          <div><dt>预估 Token</dt><dd>{formatNumber(preflight.estimated_tokens)}</dd></div>
          <div><dt>推荐处理方式</dt><dd>{preflight.recommendation_label}</dd></div>
        </dl>
        <section className="novel-large-risk">
          <strong>直接处理的风险</strong>
          <ul>
            {preflight.direct_process_risks.map((risk, index) => <li key={`direct-risk:${index}:${risk}`}>{risk}</li>)}
          </ul>
        </section>
        <div className="novel-large-dialog-actions">
          <button type="button" className="primary-action" data-help-key="novel.startChapterSplit" disabled={isProcessing} onClick={onSplit}>
            <Scissors size={16} />
            开始章节拆分
          </button>
          {!directBlocked && (
            <button type="button" data-help-key="novel.continueDirect" disabled={isProcessing} onClick={onDirect}>
              <Play size={16} />
              继续直接处理
            </button>
          )}
          <button type="button" data-help-key="novel.cancelImport" disabled={isProcessing} onClick={onCancel}>
            <XCircle size={16} />
            取消导入
          </button>
        </div>
      </section>
    </div>
  );
}

function processStatusLabel(status: string): string {
  return novelImportStatusLabel(status);
}

function splitSourceLabel(source: string): string {
  if (source === "txt_rule") return "文本规则";
  if (source === "epub_toc") return "EPUB 目录";
  if (source === "fallback_auto") return "自动兜底";
  return source;
}

function anomalyFlagLabel(flag: string): string {
  const labels: Record<string, string> = {
    too_short: "章节过短",
    too_long: "章节过长",
    low_confidence: "低置信度",
    duplicate_title: "标题重复",
    non_incremental_index: "编号不连续",
    toc_duplicate: "目录标题重复",
    suspicious_ad: "疑似广告",
    fallback_generated: "自动切片",
    below_min_chars: "低于最小长度",
    merged_short_tail: "短尾已合并",
    quote_boundary_uncertain: "引号边界待确认",
    hard_cut: "硬切分",
    cut_inside_quote: "引号内切分",
  };
  return labels[flag] ?? flag;
}

function recommendedActionLabel(action: string): string {
  if (action === "confirm") return "确认";
  if (action === "adjust_rules") return "调整规则";
  if (action === "manual_merge") return "手动合并";
  if (action === "manual_split") return "手动拆分";
  if (action === "fallback_slice") return "回退切片";
  return action;
}

type ChapterSelectionCheckboxProps = {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  className?: string;
  children?: ReactNode;
  onChange: () => void;
};

function ChapterSelectionCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  ariaLabel,
  className = "",
  children,
  onChange,
}: ChapterSelectionCheckboxProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const isMixed = indeterminate && !checked;
  const stateClass = isMixed ? "is-mixed" : checked ? "is-checked" : "is-empty";

  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = isMixed;
  }, [isMixed]);

  return (
    <label className={`novel-chapter-checkbox ${className} ${stateClass}${disabled ? " is-disabled" : ""}`}>
      <input
        ref={inputRef}
        type="checkbox"
        data-help-key="novel.chapterSelection.checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-checked={isMixed ? "mixed" : checked}
        onChange={() => onChange()}
      />
      <span className="novel-chapter-checkbox-box" aria-hidden="true" />
      {children}
    </label>
  );
}

function configureNovelModel(view: Partial<NovelReturnPoint> = {}) {
  const sessionId = useNovelImportStore.getState().session.session_id;
  requestAdvancedTools({ tab: "providers", workspaceNavigation: true,
    novelReturn: { ...view, sessionId, projectId: useProjectStore.getState().projectId } });
}

function NovelChapterSplitEntry({ point }: { point?: NovelReturnPoint }) {
  const session = useNovelImportStore((state) => state.session);
  const processing = useNovelImportStore((state) => state.processing);
  const jobCreation = useNovelImportStore((state) => state.jobCreation);
  const pendingSubmission = useNovelImportStore((state) => state.pendingProcessSubmission);
  const receiptMessage = useNovelImportStore((state) => state.processReceiptMessage);
  const checkingReceipt = useNovelImportStore((state) => state.checkingProcessReceipt);
  const checkReceipt = useNovelImportStore((state) => state.checkNovelProcessReceipt);

  const splitChapters = useNovelImportStore((state) => state.splitChapters);
  const prepareChapterSelection = useNovelImportStore((state) => state.prepareChapterSelection);
  const setGroup = useNovelImportStore(state => state.setProcessingChapterGroup);
  const toggleChapter = useNovelImportStore((state) => state.toggleProcessingChapter);
  const selectAll = useNovelImportStore((state) => state.selectAllProcessingChapters);
  const invertSelection = useNovelImportStore((state) => state.invertProcessingChapterSelection);
  const selectVolume = useNovelImportStore((state) => state.selectProcessingVolume);
  const selectUnprocessed = useNovelImportStore((state) => state.selectOnlyUnprocessedChapters);
  const selectFailed = useNovelImportStore((state) => state.selectOnlyFailedChapters);
  const clearSelection = useNovelImportStore((state) => state.clearProcessingChapterSelection);
  const updateConfig = useNovelImportStore((state) => state.updateNovelProcessingConfig);
  const updateDraft = useNovelImportStore((state) => state.updateNovelProcessingDraft);
  const createJob = useNovelImportStore((state) => state.createNovelProcessingJob);
  const model = getNovelImportModelStatus();
  const preflight = session.import_record?.preflight ?? preflightFromDocument(session.document);
  const splitReport = session.chapter_split_report;
  const samples = preflight?.chapter_structure.sample_headings.slice(0, 12) ?? [];
  const chapters = session.chapters.length > 0 ? session.chapters : processing.chapterSnapshots;
  const rows = useMemo(() => {
    const flaggedChapters = new Map((splitReport?.preview.anomalyChapters ?? [])
      .map((chapter) => [chapter.chapterId, chapter.anomalyFlags]));
    return buildChapterProcessingRows(chapters, { chunks: processing.chunks }).map((row) => ({
      ...row,
      estimatedTokens: session.document
        ? estimateTokens(session.document.normalized_text.slice(row.chapter.start_offset, row.chapter.end_offset))
        : row.estimatedTokens,
      anomalyFlags: flaggedChapters.get(row.chapter.chapter_id) ?? row.anomalyFlags,
    }));
  }, [chapters, processing.chunks, session.document, splitReport]);
  const selected = new Set(processing.selectedChapterIds);
  const volumeLabels = useMemo(() => Array.from(new Set(rows.map((row) => row.volumeLabel))), [rows]);
  const [volumeLabel, setVolumeLabel] = useState(volumeLabels[0] ?? "未分卷");
  const activeJob = processing.activeJobId ? processing.jobs.find((job) => job.jobId === processing.activeJobId) : undefined;
  const activeTasks = activeJob ? processing.tasks.filter((task) => task.jobId === activeJob.jobId) : [];
  const selectedRows = rows.filter((row) => selected.has(row.chapter.chapter_id));
  const selectedChapterCount = selectedRows.length;
  const chapterCount = rows.length;
  const canCreateFullDocumentJob = chapterCount === 0 && Boolean(session.document);
  const selectedChapterIdsForJob = canCreateFullDocumentJob ? ["__full_document__"] : selectedRows.map((row) => row.chapter.chapter_id);
  const allChaptersSelected = chapterCount > 0 && selectedChapterCount === chapterCount;
  const noChaptersSelected = selectedChapterCount === 0;
  const partiallySelected = !noChaptersSelected && !allChaptersSelected;
  const toggleAllChapters = () => {
    if (allChaptersSelected) clearSelection();
    else selectAll();
  };
  const matchingJob = useMemo(
    () => findMatchingNovelProcessJob(processing, selectedChapterIdsForJob),
    [processing, selectedChapterIdsForJob],
  );
  const isCreatingJob = jobCreation.status === "creating";
  const blocked = (!canCreateFullDocumentJob && !selectedChapterCount) || !session.document || isCreatingJob || Boolean(pendingSubmission) || isNovelProcessJobActive(activeJob);
  const visibleCreationState = jobCreation.status === "failed" || isCreatingJob ? jobCreation : undefined;
  const selectedChars = selectedRows.reduce((sum, row) => sum + row.charCount, 0);
  const [search, setSearch] = useState(point?.search ?? "");
  const [selectedOnly, setSelectedOnly] = useState(point?.selectedOnly ?? false);
  const briefRef = useRef<HTMLDetailsElement>(null);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const query = search.trim().toLocaleLowerCase();
  const visibleRows = rows.filter(({ chapter, volumeLabel }) =>
    (!selectedOnly || selected.has(chapter.chapter_id)) &&
    (!query || String(chapter.index + 1) === query ||
      (volumeLabel + " " + chapter.title).toLocaleLowerCase().includes(query)));
  const filtered = selectedOnly || !!query;
  const visibleSelected = visibleRows.filter(row => selected.has(row.chapter.chapter_id)).length;
  const outside = selectedChapterCount - visibleSelected;
  const groupChecked = visibleSelected === visibleRows.length;
  const chapterList = useRef<HTMLDivElement>(null);
  const initialFilter = useRef({ query, selectedOnly });
  const initialPoint = useRef(point);
  useEffect(() => {
    if (initialFilter.current.query !== query || initialFilter.current.selectedOnly !== selectedOnly) {
      initialPoint.current = undefined;
    }
    const resume = initialPoint.current;
    chapterList.current?.scrollTo({ top: resume?.listTop ?? 0 });
    if (!resume) return;
    if (briefRef.current) briefRef.current.open = !!resume.briefOpen;
    if (advancedRef.current) advancedRef.current.open = !!resume.advancedOpen;
  }, [query, selectedOnly]);



  useEffect(() => {
    if (volumeLabels.length > 0 && !volumeLabels.includes(volumeLabel)) setVolumeLabel(volumeLabels[0]);
  }, [volumeLabel, volumeLabels]);

  const pendingJobId = pendingSubmission?.job.jobId;
  useEffect(() => {
    if (pendingJobId) void checkReceipt();
  }, [pendingJobId, checkReceipt]);

  useEffect(() => {
    if (session.chapters.length > 0 && processing.chapterSnapshots.length === 0) {
      prepareChapterSelection();
    }
  }, [prepareChapterSelection, processing.chapterSnapshots.length, session.chapters.length]);

  return (
    <section className="novel-primary-panel novel-chapter-split-entry novel-chapter-selection-page">
      <div className="novel-split-entry-title">
        <h3>{session.document?.file_name}</h3>
        {activeJob && <span>{activeJob.backendStatus === "paused" ? "已暂停" : activeJob.backendStatus === "failed_partial" ? "部分完成" : processStatusLabel(activeJob.status)}</span>}

      </div>
      {splitReport?.lowConfidenceReason && <p className="inline-warning" role="status">{splitReport.lowConfidenceReason}</p>}
      <div className="novel-chapter-desk">
      <div className="novel-manuscript-list">
      {activeJob && <ChapterJobReview key={session.session_id + activeJob.jobId} job={activeJob} matchesSelection={matchingJob?.jobId === activeJob.jobId} />}
        <div className="novel-processing-selection-toolbar">
          {!filtered && <ChapterSelectionCheckbox
            className="novel-chapter-bulk-select"
            checked={allChaptersSelected}
            indeterminate={partiallySelected}
            disabled={chapterCount === 0}
            ariaLabel={allChaptersSelected ? "全不选章节" : "全选章节"}
            onChange={toggleAllChapters}
          >
            <span className="novel-chapter-bulk-copy">
              <strong>{allChaptersSelected ? "全不选" : "全选"}</strong>
              <span className="novel-chapter-selection-count">已选 {selectedChapterCount} / 共 {chapterCount} 章</span>
            </span>
          </ChapterSelectionCheckbox>}
          {filtered && visibleRows.length > 0 && <ChapterSelectionCheckbox
            className="novel-chapter-bulk-select"
            checked={groupChecked}
            indeterminate={visibleSelected > 0 && !groupChecked}
            ariaLabel={groupChecked ? "取消选中筛选结果" : "选中筛选结果"}
            onChange={() => setGroup(visibleRows.map(row => row.chapter.chapter_id), !groupChecked)}
          >
            <strong>{groupChecked ? "取消选中" : "选中"}这 {visibleRows.length} 章</strong>
          </ChapterSelectionCheckbox>}
          <input type="search" aria-label="查找待处理章节" placeholder="搜索章名、序号或卷名" value={search}
            onChange={event => setSearch(event.target.value)} />
          <button type="button" aria-pressed={selectedOnly} onClick={() => setSelectedOnly(value => !value)}>只看已选</button>
          {filtered && <button type="button" onClick={() => { setSearch(""); setSelectedOnly(false); }}>显示全部（{chapterCount}）</button>}
          {!filtered && <details className="novel-chapter-selection-tools">
            <summary>选择工具</summary>
            <div className="row-actions">
              <button type="button" data-help-key="novel.splitChapters" onClick={splitChapters}><Scissors size={14} /> 重新识别章节</button>
              <button type="button" data-help-key="novel.selectAllChapters" onClick={selectAll}>全选</button>
              <button type="button" data-help-key="novel.invertChapters" onClick={invertSelection}>反选</button>
              <RichSelect
                value={volumeLabel}
                options={volumeLabels.map((label) => ({ value: label, label }))}
                ariaLabel="按卷选择"
                helpKey="novel.volumeFilter"
                variant="compact"
                onChange={setVolumeLabel}
              />
              <button type="button" data-help-key="novel.selectVolume" onClick={() => selectVolume(volumeLabel)}>按卷选择</button>
              <button type="button" data-help-key="novel.selectUnprocessed" onClick={selectUnprocessed}>只选未处理</button>
              <button type="button" data-help-key="novel.selectFailed" onClick={selectFailed}>只选失败章节</button>
              <button type="button" data-help-key="novel.clearSelection" onClick={clearSelection}>清空选择</button>
            </div>
          </details>}
        </div>
      <div className="novel-chapter-table-wrap" ref={chapterList}>
        <table className="novel-chapter-table">
          <thead>
            <tr>
              <th className="novel-chapter-select-column">选择</th>
              <th>章节标题</th>
              <th>字数</th>
              <th className="novel-estimate">预估 Token</th>
              <th>处理状态</th>
              <th>异常标记</th>
              <th>置信度</th>
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row) => (
              <tr key={row.chapter.chapter_id} className={selected.has(row.chapter.chapter_id) ? "is-selected" : ""}>
                <td className="novel-chapter-select-cell">
                  <ChapterSelectionCheckbox
                    className="novel-chapter-row-select"
                    checked={selected.has(row.chapter.chapter_id)}
                    ariaLabel={`选择章节：${row.chapter.title}`}
                    onChange={() => toggleChapter(row.chapter.chapter_id)}
                  />
                </td>
                <td><strong>{row.chapter.title}</strong>{row.volumeLabel !== "未分卷" && <small>{row.volumeLabel}</small>}</td>
                <td>{formatNumber(row.charCount)}</td>
                <td className="novel-estimate">{formatNumber(row.estimatedTokens)}</td>
                <td>
                  <span className={`novel-process-status is-${row.status}`}>{processStatusLabel(row.status)}</span>
                  {activeJob && row.chunkCount > 0 && <small className="novel-process-chunk-progress">
                    {row.chunkCount > 0 ? `${row.completedChunkCount}/${row.chunkCount} 段` : "0/0 段"}
                    {row.failedChunkCount > 0 ? ` · 失败 ${row.failedChunkCount}` : ""}
                  </small>}
                </td>
                <td className={row.anomalyFlags.length > 0 ? "novel-chapter-anomaly" : undefined}>
                  {row.anomalyFlags.length > 0 ? row.anomalyFlags.map(anomalyFlagLabel).join("、") : "无"}
                </td>
                <td>{Math.round(row.chapter.confidence * 100)}%</td>
              </tr>
            ))}
            {visibleRows.length === 0 && <tr><td colSpan={7} role="status">{selectedOnly && !selectedChapterCount ? "还没有选中章节" : "没有匹配的章节"}</td></tr>}
          </tbody>
        </table>
      </div>
      </div>
      <section className="novel-processing-controls" aria-label="处理设置">
        <div className="novel-order-summary" aria-live="polite">
          <strong>{canCreateFullDocumentJob ? "整稿" : "已选 " + selectedChapterCount + " / " + chapterCount + " 章"}</strong>
          <span>{formatNumber(canCreateFullDocumentJob ? session.document?.total_chars ?? 0 : selectedChars)} 字</span>
        </div>
        {outside > 0 && <small className="novel-order-outside" role="status">含筛选外已选的 {outside} 章</small>}
        <details ref={briefRef} className="novel-processing-advanced novel-brief">
          <summary>补充改编要求{processing.userInstruction?.trim() && ' · 已填写'}</summary>
          <label className="novel-processing-user-instruction">
          <span>补充要求</span>
          <textarea data-help-key="novel.process.userInstruction" value={processing.userInstruction} placeholder="可选：写明希望保留的文风、角色关系或改编方向" onChange={(event) => updateDraft({ userInstruction: event.target.value })} />
        </label>
        </details>
        <details ref={advancedRef} className="novel-processing-advanced">
          <summary>高级处理参数</summary>
          <div className="novel-processing-config-grid">
            <label><span>目标字符</span><NumberInput type="number" data-help-key="novel.process.chunkTargetChars" min={2000} max={60000} value={processing.config.chunkTargetChars} onChange={(event) => updateConfig({ chunkTargetChars: Number(event.target.value) })} /></label>
            <label><span>最大字符</span><NumberInput type="number" data-help-key="novel.process.chunkMaxChars" min={4000} max={60000} value={processing.config.chunkMaxChars} onChange={(event) => updateConfig({ chunkMaxChars: Number(event.target.value) })} /></label>
            <label><span>最小字符</span><NumberInput type="number" data-help-key="novel.process.chunkMinChars" min={500} max={20000} value={processing.config.chunkMinChars} onChange={(event) => updateConfig({ chunkMinChars: Number(event.target.value) })} /></label>
            <label><span>上下文重叠字符</span><NumberInput type="number" data-help-key="novel.process.chunkOverlapChars" min={0} max={4000} value={processing.config.chunkOverlapChars} onChange={(event) => updateConfig({ chunkOverlapChars: Number(event.target.value) })} /></label>
            <label><span>最大并发</span><NumberInput type="number" data-help-key="novel.process.maxConcurrency" min={1} max={10} value={processing.config.maxConcurrency} onChange={(event) => updateConfig({ maxConcurrency: Number(event.target.value) })} /></label>
            <label><span>自动重试次数</span><NumberInput type="number" data-help-key="novel.process.maxRetryCount" min={0} max={10} emptyValue={5} value={processing.config.maxRetryCount} onChange={(event) => updateConfig({ maxRetryCount: Number(event.target.value) })} /></label>
          </div>
          <div className="novel-processing-draft-grid">
            <label><span>输出格式</span><input data-help-key="novel.process.outputFormat" value={processing.outputFormat} onChange={(event) => updateDraft({ outputFormat: event.target.value })} /></label>
            <label><span>处理版本</span><input data-help-key="novel.process.promptVersion" value={processing.promptVersion} onChange={(event) => updateDraft({ promptVersion: event.target.value })} /></label>
          </div>
        </details>
        <div className="row-actions novel-order-submit">
          {!model.configured && !pendingSubmission ? (
            <button type="button" className="primary-action" onClick={() => configureNovelModel({ search, selectedOnly, listTop: chapterList.current?.scrollTop,
              briefOpen: briefRef.current?.open, advancedOpen: advancedRef.current?.open })}>配置文本模型</button>
          ) : !matchingJob ? (
            <button type="button" className="primary-action" data-help-key="novel.createProcessJob" data-testid="novel-create-process-job"
              disabled={blocked} onClick={() => void createJob()}>
              {isCreatingJob ? <RoseTwoLoader className="novel-create-job-spinner" particleCount={18} /> : <Play size={14} />}
              {isCreatingJob ? "正在开始处理" : "开始处理"}
            </button>
          ) : !isNovelProcessJobActive(matchingJob) && (
            <button type="button" data-help-key="novel.regenerateProcessJob" data-testid="novel-regenerate-process-job"
              disabled={blocked} onClick={() => void createJob({ regenerate: true })}>
              <RotateCcw size={14} />重新处理
            </button>
          )}
        </div>
        {pendingSubmission && !isCreatingJob ? (
          <section className="novel-process-job-creation-status" data-testid="novel-process-pending-receipt">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>等待确认原任务</strong>
              <p role="status">{receiptMessage ?? "已保留任务编号，可查询后端是否收到提交。"}</p>
              <div className="row-actions">
                <button data-help-key="novel.queryOriginal" type="button" disabled={checkingReceipt} onClick={() => void checkReceipt()}>查询原任务</button>
                <button data-help-key="novel.retrySameSubmission" type="button" disabled={checkingReceipt || !session.document} onClick={() => void createJob({ retrySubmission: true })}>重试同一提交</button>
              </div>
              <small>{pendingJobId}</small>
            </div>
          </section>
        ) : visibleCreationState && (
          <p id="novel-process-job-creation-status" data-testid="novel-process-job-creation-status"
            role={isCreatingJob ? "status" : "alert"}>{isCreatingJob ? "正在提交所选章节…" : visibleCreationState.message}</p>
        )}
      </section>
      </div>
      <details className="novel-file-details novel-split-review">
        <summary>{splitReport?.needsHumanConfirmation ? '检查分章异常' : '查看分章详情'}</summary>
      <dl className="report-list compact-report">
        <div><dt>记录</dt><dd>{session.import_record?.record_id ?? "待创建"}</dd></div>
        <div><dt>文件</dt><dd>{preflight?.file_name ?? session.document?.file_name ?? "未知"}</dd></div>
        <div><dt>字符数</dt><dd>{formatNumber(preflight?.total_chars ?? session.document?.total_chars ?? 0)}</dd></div>
        <div><dt>结构</dt><dd>{preflight ? structureLabel(preflight) : "未检测"}</dd></div>
        <div><dt>章节</dt><dd>{chapters.length}</dd></div>
        <div><dt>已选</dt><dd>{selectedRows.length} 章 / {formatNumber(selectedChars)} 字</dd></div>
        <div><dt>处理状态</dt><dd>{activeJob ? processStatusLabel(activeJob.status) : "未开始"}</dd></div>
      </dl>
      {samples.length > 0 ? (
        <div className="novel-heading-samples is-preview">
          {samples.map((heading, index) => <span key={`${index}:${heading}`}>{heading}</span>)}
        </div>
      ) : (
        <p className="inline-warning">未检测到稳定章节标题，后续拆分需要人工规则或兜底分片。</p>
      )}
      {splitReport && (
        <section className="novel-local-split-report" aria-label="本地章节拆分报告">
          <dl className="report-list compact-report">
            <div><dt>来源</dt><dd>{splitSourceLabel(splitReport.sourceType)}</dd></div>
            <div><dt>整体置信度</dt><dd>{Math.round(splitReport.overallConfidence * 100)}%</dd></div>
            <div><dt>平均长度</dt><dd>{formatNumber(splitReport.preview.averageChapterLength)} 字</dd></div>
            <div><dt>异常比例</dt><dd>{Math.round(splitReport.anomalyRatio * 100)}%</dd></div>
            <div><dt>人工确认</dt><dd>{splitReport.needsHumanConfirmation ? "需要" : "不需要"}</dd></div>
            <div><dt>回退处理</dt><dd>{splitReport.usedFallback ? "已启用" : "未启用"}</dd></div>
          </dl>

          {splitReport.preview.anomalyChapters.length > 0 && (
            <div className="novel-split-anomalies">
              {splitReport.preview.anomalyChapters.slice(0, 8).map((chapter) => (
                <span key={chapter.chapterId}>{chapter.index + 1}. {chapter.title} · {chapter.anomalyFlags.map(anomalyFlagLabel).join("、")}</span>
              ))}
            </div>
          )}
          <p className="novel-split-actions">推荐操作：{splitReport.preview.recommendedActions.map(recommendedActionLabel).join(" / ")}</p>
        </section>
      )}
      </details>
      {activeJob && (
        <details className="novel-agent-task-panel">
          <summary>
            <span>
              <strong>分段处理详情</strong>
              <span>{activeJob.totalChunks} 段内容</span>
            </span>
            <small>{activeJob.completedChunks}/{activeJob.totalChunks} 完成 · 失败 {activeJob.failedChunks}</small>
          </summary>
          <p>任务编号：{activeJob.jobId}</p>
          <div className="novel-agent-task-list">
            {activeTasks.slice(0, 24).map((task) => (
              <article key={task.agentTaskId} className={`is-${task.status}`}>
                <header>
                  <strong>处理槽 {task.agentIndex + 1}</strong>
                  <span>{processStatusLabel(task.status)} · 重试 {task.retryCount}</span>
                </header>
                <p>{task.chunkId} · 输入 {formatNumber(task.inputTokens)} / 总计 {formatNumber(task.totalTokens)}</p>
                {task.errorMessage && <p className="inline-error">{task.errorMessage}</p>}
              </article>
            ))}
          </div>
        </details>
      )}

    </section>
  );
}

function StatusPanel() {
  const [open, setOpen] = useState(false);
  const session = useNovelImportStore((state) => state.session);
  const pendingImport = useNovelImportStore((state) => state.pendingImport);
  const importJob = useNovelImportStore((state) => state.importJob);
  const progress = useNovelImportStore((state) => state.progress);
  const scanRetries = useNovelImportStore((state) => state.scanRetries);
  const model = getNovelImportModelStatus();
  const scannedChars = session.ai_chunk_analyses.reduce((sum, analysis) => {
    const chunk = session.chunks.find((item) => item.chunk_id === analysis.chunk_id);
    return sum + (chunk ? Math.max(0, chunk.end_offset - chunk.start_offset) : 0);
  }, 0);
  const estimatedNodes = session.scenes.length || session.chapters.length * 8 || 0;
  const validationErrors = session.validation_reports.reduce((sum, report) => sum + report.errors.length, 0);
  const validationFixes = session.validation_reports.reduce((sum, report) => sum + report.fixes.length, 0);
  const checkpointSummary = [
    Object.keys(session.scan_partials).length > 0 ? `扫描 ${Object.keys(session.scan_partials).length}` : "",
    ["mainline", "structure", "index"].some(key => key in session.outline_partials)
      ? `大纲 ${["mainline", "structure", "index"].filter(key => key in session.outline_partials).length}` : "",
    session.outline_partials.batches?.length ? `汇总批次 ${session.outline_partials.batches.length}` : "",
    session.planned_chapter_ids.length > 0 ? `章节 ${session.planned_chapter_ids.length}` : "",
  ].filter(Boolean).join(" / ") || "无";
  const preflight = pendingImport?.preflight ?? session.import_record?.preflight ?? preflightFromDocument(session.document);

  return (
    <NovelDetails className="novel-task-diagnostics" title="任务详情"
      description={session.document ? `${session.document.file_name} · ${checkpointSummary === "无" ? "尚无断点" : `已存断点：${checkpointSummary}`}` : "模型、预算与断点"}
      open={open} onToggle={() => setOpen((value) => !value)}>
      <aside className="novel-ai-status-panel">
      <div className="novel-diagnostics-heading">
        <p className="novel-muted-note">只读状态；修改模型和预算请前往设置。</p>
        <button data-help-key="assistant.providerSettings" type="button" onClick={() => configureNovelModel()}>
          模型设置
        </button>
      </div>
      <dl>
        <div><dt>当前模型</dt><dd>{model.label}</dd></div>
        <div><dt>当前阶段</dt><dd>{progress?.stageLabel ?? getStageMeta(session.ai_stage).label}</dd></div>
        <div><dt>最近响应</dt><dd>{formatResponseDuration(progress?.lastResponseMs)}</dd></div>
        <div><dt>上下文预算</dt><dd>{model.contextBudget.toLocaleString()} Token</dd></div>
        <div><dt>可用输入</dt><dd>{model.availableInputBudget.toLocaleString()} Token</dd></div>
        <div><dt>保留缓冲</dt><dd>{model.reservedBudget.toLocaleString()} Token</dd></div>
        <div><dt>文本规模</dt><dd>{preflight ? `${formatNumber(preflight.total_chars)} 字 / 约 ${formatNumber(preflight.estimated_tokens)} Token` : session.document ? `${session.document.total_chars.toLocaleString()} 字 / 约 ${estimateTokens(session.document.normalized_text).toLocaleString()} Token` : "未导入"}</dd></div>
        <div><dt>推荐方式</dt><dd>{preflight?.recommendation_label ?? "待检测"}</dd></div>
        <div><dt>已扫描</dt><dd>{scannedChars.toLocaleString()} 字</dd></div>
        <div><dt>批次数</dt><dd>{session.ai_chunk_analyses.length}/{session.chunks.length || 0}</dd></div>
        <div><dt>已存断点</dt><dd>{checkpointSummary}</dd></div>
        <div><dt>失败/重试</dt><dd>{importJob?.failedSceneIds.length ?? 0} / {scanRetries + (importJob?.retryCount ?? 0)}</dd></div>
        <div><dt>结构校验</dt><dd>{session.validation_reports.length > 0 ? `修复 ${validationFixes} / 阻断 ${validationErrors}` : "待运行"}</dd></div>
        <div><dt>质量评分</dt><dd>{session.quality_report ? `${session.quality_report.score}/${session.quality_report.threshold} · ${qualityRiskLabel(session.quality_report.risk_level)}` : "待评估"}</dd></div>
        <div><dt>预计节点</dt><dd>{estimatedNodes || "待规划"}</dd></div>
      </dl>
      </aside>
    </NovelDetails>
  );
}

function NovelImportLanding() {
  const inputRef = useRef<HTMLInputElement>(null);
  const retryLimit = useNovelImportStore((state) => state.processing.config.maxRetryCount);
  const updateRetryConfig = useNovelImportStore((state) => state.updateNovelProcessingConfig);
  const session = useNovelImportStore((state) => state.session);
  const pendingImport = useNovelImportStore((state) => state.pendingImport);
  const importFile = useNovelImportStore((state) => state.importFile);
  const confirmDirectImport = useNovelImportStore((state) => state.confirmDirectImport);
  const startChapterSplitImport = useNovelImportStore((state) => state.startChapterSplitImport);
  const cancelPendingImport = useNovelImportStore((state) => state.cancelPendingImport);
  const updateImportOptions = useNovelImportStore((state) => state.updateImportOptions);
  const startAiAnalysis = useNovelImportStore((state) => state.startAiAnalysis);
  const isProcessing = useNovelImportStore((state) => state.isProcessing);
  const [textExpanded, setTextExpanded] = useState<boolean>();
  const [largeDialogKey, setLargeDialogKey] = useState<string | undefined>();
  const model = getNovelImportModelStatus();
  const document = session.document;
  const activePreflight = pendingImport?.preflight ?? session.import_record?.preflight ?? preflightFromDocument(document);
  const textCheckOpen = textExpanded ?? (!activePreflight || activePreflight.recommended_action === "direct");
  useEffect(() => {
    setTextExpanded(undefined);
  }, [document?.file_name, Boolean(pendingImport)]);
  const estimatedTokens = document ? estimateTokens(document.normalized_text) : 0;
  const canResume = session.ai_chunk_analyses.length > 0 || Object.keys(session.scan_partials).length > 0 || Object.keys(session.outline_partials).length > 0 || session.planned_chapter_ids.length > 0;
  const pendingKey = pendingImport ? `${pendingImport.preflight.file_hash_sha256 ?? pendingImport.preflight.file_name}:${pendingImport.preflight.total_chars}` : undefined;
  const shouldShowLargeDialog = Boolean(
    pendingImport &&
    pendingImport.preflight.recommended_action !== "direct" &&
    largeDialogKey === pendingKey
  );

  useEffect(() => {
    setLargeDialogKey(pendingKey);
  }, [pendingKey]);

  return (
    <section className={`novel-ai-landing novel-ai-launchpad${activePreflight ? " has-preflight" : ""}`}>
      {pendingImport && <section className="novel-reading" aria-label="待导入文本">
        <header><BookOpen size={18}/><strong>{pendingImport.document.file_name}</strong>
          <span>{pendingImport.document.normalized_text.length > 4000 ? "前 4000 字" : "文本预览"}</span></header>
        <pre data-selectable-text>{pendingImport.document.normalized_text.slice(0, 4000)}</pre>
      </section>}
      <div className="novel-ai-launchbar">
        <div className="novel-ai-copy">
          {!activePreflight && <><BookOpen size={36}/><p>TXT · Markdown · EPUB · HTML · DOCX · JSON</p></>}
        </div>
        <div className="novel-ai-main-actions">
          <span className="novel-file-picker" data-help-key="novel.importFile">
          <button type="button" className={activePreflight ? 'novel-ai-compact-button' : 'novel-ai-compact-button primary-action'} disabled={isProcessing} onClick={() => inputRef.current?.click()}>
            <FileSearch size={16} />
            {activePreflight ? "更换文件" : "选择小说文件"}
          </button>
          <input ref={inputRef} type="file" hidden accept=".txt,.md,.epub,.html,.htm,.xhtml,.docx,.json" disabled={isProcessing} onChange={event => {
            const selected = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (selected) void importFile(selected);
          }} />
          </span>

          {document && !pendingImport && <button type="button" className={`primary-action novel-ai-compact-button ai-glow-button${isProcessing ? " ai-flow-active" : ""}`} data-help-key="novel.aiStart" disabled={session.status === "chapters_split" || isProcessing || !model.configured} onClick={() => void startAiAnalysis()}>
            <WandSparkles size={16} />
            {canResume ? "继续 AI 解析" : "开始 AI 解析"}
          </button>}
        </div>
      </div>
      {document && !pendingImport && !model.configured && <div className="novel-model-link">
        <span>开始解析前，请先配置文本模型。</span>
        <button type="button" onClick={() => configureNovelModel()}>配置模型</button>
      </div>}
      {activePreflight && !shouldShowLargeDialog && (
        <NovelImportPreflightCard
          preflight={activePreflight}
          pending={Boolean(pendingImport)}
          isProcessing={isProcessing}
          modelLabel={model.label}
          onDirect={confirmDirectImport}
          onSplit={startChapterSplitImport}
          onCancel={cancelPendingImport}
        />
      )}
      {shouldShowLargeDialog && pendingImport && (
        <LargeTextPreflightDialog
          preflight={pendingImport.preflight}
          isProcessing={isProcessing}
          onSplit={startChapterSplitImport}
          onDirect={confirmDirectImport}
          onCancel={cancelPendingImport}
        />
      )}
      {document && !pendingImport && session.status !== "chapters_split" && (
        <section className="novel-direct-options" aria-label="小说直接处理选项">
          <details className="novel-processing-advanced">
            <summary>解析参数</summary>
            <div className="novel-processing-config-grid">
              <label><span>自动重试次数</span>
                <NumberInput aria-label="自动重试次数" data-help-key="novel.analysis.maxRetryCount"
                  min={0} max={10} value={retryLimit} emptyValue={5} disabled={isProcessing}
                  onChange={event => updateRetryConfig({ maxRetryCount: Number(event.target.value) })} />
              </label>
            </div>
            <p className="muted">默认5次，设为0关闭。仅重试失败请求，保留成功断点。</p>
          </details>
          <label className="novel-branch-toggle">
            <input
              type="checkbox"
              data-help-key="novel.branchSuggestions"
              checked={session.import_options.allow_branch_suggestions}
              onChange={(event) => updateImportOptions({ allow_branch_suggestions: event.target.checked })}
              disabled={isProcessing}
            />
            <span>
              <strong>推测潜在分支</strong>
              <small>开启后会分析时间线、动机和伏笔冲突，并在高置信分歧处生成选项分支节点。关闭时只解析为一条顺畅主线。</small>
            </span>
          </label>
          <article className={`novel-expand-control novel-text-check${textCheckOpen ? " is-expanded" : ""}`}>
            <button
              type="button"
              className="novel-expand-toggle"
              aria-expanded={textCheckOpen}
              aria-label={`${textCheckOpen ? "收起" : "展开"}清洗后文本`}
              data-hover-help-suppressed="true"
              onClick={() => setTextExpanded(!textCheckOpen)}
            >
              <span className="novel-expand-summary">
                <strong>清洗后文本 · {document.file_name}</strong>
              </span>
              <span className="editor-disclosure-state">{textCheckOpen ? "收起" : "展开"}</span>
              <ChevronDown className="novel-expand-chevron" size={16} />
            </button>
            {textCheckOpen ? (
              <div className="novel-expand-content-wrap">
                <div className="novel-expand-content">
                  <textarea aria-label="清洗后文本" data-help-key="novel.normalizedText" value={document.normalized_text} onChange={(event) => useNovelImportStore.getState().updateDocumentText(event.target.value)} />
                </div>
              </div>
            ) : document.normalized_text.length > 4000 && (
              <div className="novel-reading">
                <header>前 4000 字</header>
                <pre data-selectable-text>{document.normalized_text.slice(0,4000)}</pre>
              </div>
            )}
          </article>
          <p className="inline-status">预计输入 {estimatedTokens.toLocaleString()} Token，开始解析后才会调用模型。</p>
        </section>
      )}
    </section>
  );
}

function NovelAiScanPanel() {
  const retryLimit = useNovelImportStore(state => state.processing.config.maxRetryCount);
  const updateRetryConfig = useNovelImportStore(state => state.updateNovelProcessingConfig);
  const stop = useNovelImportStore(state => state.stopAiAnalysis);
  const analyses = useNovelImportStore((state) => state.session.ai_chunk_analyses);
  const isProcessing = useNovelImportStore((state) => state.isProcessing);
  const startAiAnalysis = useNovelImportStore((state) => state.startAiAnalysis);
  const model = getNovelImportModelStatus();
  return (
    <section className="novel-primary-panel novel-ai-scan-panel is-active">
      <h3>AI 全文扫描</h3>
      <p>{isProcessing
        ? "正在分批阅读并合成大纲，已完成结果自动保留。"
        : "解析已暂停，继续时复用已完成的扫描和大纲批次。"}</p>
      {isProcessing
        ? <button type="button" onClick={stop} data-help-key="novel.scan.stop">停止解析</button>
        : <details className="novel-processing-advanced">
            <summary>解析参数</summary>
            <label>自动重试次数
              <NumberInput data-help-key="novel.analysis.maxRetryCount" aria-label="扫描自动重试次数" min={0} max={10} value={retryLimit} emptyValue={5}
                onChange={event => updateRetryConfig({ maxRetryCount: Number(event.target.value) })} />
            </label>
          </details>}
      {!isProcessing && (
        <div className="novel-ai-main-actions">
          <button type="button" className="primary-action novel-ai-compact-button ai-glow-button"
            data-help-key="novel.aiStart" disabled={!model.configured} onClick={() => void startAiAnalysis()}>
            <WandSparkles size={16} /> 继续 AI 解析
          </button>
          {!model.configured && <p className="inline-warning">请先在“模型/连接”配置文本生成模型。</p>}
        </div>
      )}
      <div className="novel-ai-log-list">
        {analyses.map((analysis) => (
          <article key={analysis.chunk_id}>
            <strong>批次 {analysis.index + 1}</strong>
            <span>置信度 {Math.round(analysis.confidence * 100)}%</span>
            <p>{analysis.summary}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function NovelNextActionBanner({
  outline,
  chapters,
  characters,
  isProcessing,
  onConfirm,
}: {
  outline: NovelAiOutline;
  chapters: ChapterCandidate[];
  characters: CharacterCandidate[];
  isProcessing: boolean;
  onConfirm: () => void;
}) {
  const warningCount = outline.warnings.length + (outline.needs_review ? 1 : 0);
  return (
    <section className="novel-next-action-banner" aria-label="下一步操作">
      <div>
        <strong>核对章节和角色</strong>
        <p>确认后将调用模型规划场景，并逐个写入蓝图。</p>
      </div>
      <dl>
        <div><dt>章节</dt><dd>{chapters.length}</dd></div>
        <div><dt>角色</dt><dd>{characters.length}</dd></div>
        <div><dt>警告</dt><dd>{warningCount}</dd></div>

      </dl>
      <button type="button" className={`primary-action ai-glow-button${isProcessing ? " ai-flow-active" : ""}`} data-help-key="novel.confirmOutline" disabled={isProcessing || !chapters.length} onClick={onConfirm}>
        <BookOpen size={16} />
        确认大纲并生成蓝图
      </button>
    </section>
  );
}

function NovelOutlineReview() {
  const [chapterProcessingOpen, setChapterProcessingOpen] = useState(false);
  const outline = useNovelImportStore((state) => state.session.ai_outline);
  const chapters = useNovelImportStore((state) => state.session.chapters);
  const characters = useNovelImportStore((state) => state.session.characters);
  const characterReviews = useNovelImportStore((state) => state.session.character_candidates_review ?? []);
  const updateChapter = useNovelImportStore((state) => state.updateOutlineChapter);
  const removeChapter = useNovelImportStore((state) => state.removeOutlineChapter);
  const updateCharacter = useNovelImportStore((state) => state.updateOutlineCharacter);
  const promoteCharacterCandidate = useNovelImportStore((state) => state.promoteCharacterCandidate);
  const ignoreCharacterCandidate = useNovelImportStore((state) => state.ignoreCharacterCandidate);
  const confirmOutlineAndGenerate = useNovelImportStore((state) => state.confirmOutlineAndGenerate);
  const isProcessing = useNovelImportStore((state) => state.isProcessing);
  const pendingCharacterReviews = characterReviews.filter((review) => review.status !== "promoted");

  if (!outline) {
    return (
      <section className="novel-primary-panel novel-empty-state">
        <h3>等待大纲</h3>
        <p>请先导入小说并开始 AI 解析。</p>
      </section>
    );
  }

  return (
    <section className="novel-outline-review">
      <NovelNextActionBanner outline={outline} chapters={chapters} characters={characters} isProcessing={isProcessing} onConfirm={() => void confirmOutlineAndGenerate()} />
      <article className="novel-outline-summary">
        <h3>全书大纲确认</h3>
        <p>{outline.summary}</p>
        <strong>主线</strong>
        <p>{outline.main_plot}</p>
        {outline.needs_review && <p className="inline-warning"><AlertTriangle size={14} /> 模型认为覆盖率不足，请重点复核章节范围。</p>}
      </article>
      <div className="novel-outline-grid">
        <section className="novel-outline-section">
          <OutlineChapters chapters={chapters} onChange={updateChapter} onRemove={removeChapter} />
        </section>
        <section className="novel-outline-section">
          <div className="novel-section-heading">
            <h4>主要角色</h4>
            <span>{characters.length} 个已确认</span>
          </div>
          <div className="novel-edit-list">
            {characters.length > 0 ? (
              characters.map((character) => (
                <CharacterRow key={character.character_id} character={character} onChange={updateCharacter} />
              ))
            ) : (
              <p className="novel-muted-note">暂无已确认角色。</p>
            )}
          </div>
          <CandidateCharacterReviewPanel
            reviews={pendingCharacterReviews}
            onPromote={promoteCharacterCandidate}
            onIgnore={ignoreCharacterCandidate}
          />
        </section>
      </div>
      <NovelDetails title="按章节单独处理" description="选择部分章节，调整处理参数" open={chapterProcessingOpen}
        onToggle={() => setChapterProcessingOpen((value) => !value)}>
        <NovelChapterSplitEntry />
      </NovelDetails>
    </section>
  );
}

function OutlineChapters({ chapters, onChange, onRemove }: {
  chapters: ChapterCandidate[];
  onChange: (chapter: ChapterCandidate) => void;
  onRemove: (chapterId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const term = query.trim().toLowerCase();
  const matches = useMemo(() => chapters.filter((c, i) => !term || String(i + 1) === term ||
    c.title.toLowerCase().includes(term) || c.summary?.toLowerCase().includes(term)), [chapters, term]);
  const current = chapters.find(c => c.chapter_id === chosen) ?? matches[0];
  const index = current ? chapters.indexOf(current) : -1;
  function select(chapter: ChapterCandidate) {
    setChosen(chapter.chapter_id);
    setRemoving(undefined);
  }
  useEffect(() => {
    const container = list.current;
    const item = container?.querySelector<HTMLElement>('[aria-current=true]');
    if (!container || !item) return;
    const delta = item.getBoundingClientRect().top - container.getBoundingClientRect().top;
    if (delta < 0 || delta + item.offsetHeight > container.clientHeight) container.scrollTop += delta;
  }, [current?.chapter_id, term]);
  return <section className="novel-index" aria-label="章节校对">
    <div className="novel-section-heading"><h4>章节</h4><span>{matches.length} / {chapters.length}</span></div>
    <input type="search" aria-label="查找章节" placeholder="章节序号、标题或摘要" value={query} onChange={event => {
      setQuery(event.target.value); setChosen(undefined); setRemoving(undefined);
      if (list.current) list.current.scrollTop = 0;
    }} />
    <div ref={list} className="novel-index-list" aria-label="章节目录">
      {matches.map(c => <button type="button" key={c.chapter_id} aria-current={current === c} title={c.title}
        onClick={() => select(c)}>{c.title || '未命名章节'}</button>)}
      {!matches.length && <p role="status">{chapters.length ? '没有匹配的章节' : '没有可生成的章节'}</p>}
    </div>
    {current && <article key={current.chapter_id} className="novel-index-editor">
      <div className="novel-index-nav">
        <button type="button" disabled={index <= 0} onClick={() => { setQuery(''); select(chapters[index - 1]); }}>上一章</button>
        <span>第 {index + 1} / {chapters.length} 章</span>
        <button type="button" disabled={index + 1 >= chapters.length} onClick={() => { setQuery(''); select(chapters[index + 1]); }}>下一章</button>
      </div>
      <input data-help-key="novel.chapterTitle" aria-label="章节标题" value={current.title} onChange={event => { select(current); onChange({ ...current, title: event.target.value }); }} />
      <textarea data-help-key="novel.chapterSummary" aria-label="章节摘要" rows={4} value={current.summary ?? ''} onChange={event => { select(current); onChange({ ...current, summary: event.target.value }); }} />
      <div className="novel-index-nav">
        <span>原文 {current.start_offset}–{current.end_offset} · 置信度 {Math.round(current.confidence * 100)}%</span>
        {removing !== current.chapter_id ? <button type="button" data-help-key="novel.removeChapter" disabled={chapters.length < 2} onClick={() => setRemoving(current.chapter_id)}>移除本章</button>
          : <div className="row-actions" role="group" aria-label="确认从大纲移除本章">
            <button type="button" onClick={() => setRemoving(undefined)}>保留本章</button>
            <button type="button" onClick={() => {
              const next = chapters[index + 1] ?? chapters[index - 1];
              if (!next) return;
              setQuery(''); select(next); onRemove(current.chapter_id);
            }}>确认移除</button>
          </div>}
      </div>
    </article>}
  </section>;
}

function CharacterRow({ character, onChange }: { character: CharacterCandidate; onChange: (character: CharacterCandidate) => void }) {
  return (
    <article className="novel-edit-row">
      <input data-help-key="novel.characterId" value={character.character_id} onChange={(event) => onChange({ ...character, character_id: event.target.value })} />
      <input data-help-key="novel.characterName" value={character.name} onChange={(event) => onChange({ ...character, name: event.target.value })} />
      <textarea data-help-key="novel.characterDescription" value={character.description} onChange={(event) => onChange({ ...character, description: event.target.value })} />
    </article>
  );
}

function CandidateCharacterReviewPanel({
  reviews,
  onPromote,
  onIgnore,
}: {
  reviews: CharacterCandidateReview[];
  onPromote: (characterId: string) => void;
  onIgnore: (characterId: string) => void;
}) {
  if (reviews.length === 0) return null;
  const activeCount = reviews.filter((review) => review.status === "candidate").length;
  const ignoredCount = reviews.filter((review) => review.status === "ignored").length;
  return (
    <details className="novel-character-review" open={activeCount > 0}>
      <summary>
        <span>候选角色 / 待复核</span>
        <strong>{activeCount} 个候选</strong>
        {ignoredCount > 0 && <em>{ignoredCount} 个已忽略</em>}
        <ChevronDown size={15} aria-hidden="true" />
      </summary>
      <div className="novel-character-review-list">
        {reviews.map((review) => (
          <CandidateCharacterRow
            key={review.character.character_id}
            review={review}
            onPromote={onPromote}
            onIgnore={onIgnore}
          />
        ))}
      </div>
    </details>
  );
}

function CandidateCharacterRow({
  review,
  onPromote,
  onIgnore,
}: {
  review: CharacterCandidateReview;
  onPromote: (characterId: string) => void;
  onIgnore: (characterId: string) => void;
}) {
  const evidence = [
    `场景 ${review.evidence.sceneRefs}`,
    `命令 ${review.evidence.commandRefs}`,
    review.evidence.aliasMatches.length > 0 ? `命中 ${review.evidence.aliasMatches.slice(0, 3).join(" / ")}` : undefined,
  ].filter((item): item is string => Boolean(item));
  return (
    <article className={`novel-candidate-row${review.status === "ignored" ? " is-ignored" : ""}`}>
      <div>
        <strong>{review.character.name}</strong>
        <span>{review.character.character_id}</span>
      </div>
      <p>{review.character.description}</p>
      <div className="novel-candidate-meta">
        <span>评分 {review.score}</span>
        {review.reasons.slice(0, 4).map((reason, index) => <span key={`review-reason:${index}:${reason}`}>{reason}</span>)}
        {evidence.map((item, index) => <span key={`evidence:${index}:${item}`}>{item}</span>)}
      </div>
      <div className="row-actions">
        <button type="button" data-help-key="novel.characterReview.promote" onClick={() => onPromote(review.character.character_id)}>
          <CheckCircle2 size={14} />
          提升为主要角色
        </button>
        <button type="button" data-help-key="novel.characterReview.ignore" onClick={() => onIgnore(review.character.character_id)} disabled={review.status === "ignored"}>
          <XCircle size={14} />
          {review.status === "ignored" ? "已忽略" : "忽略"}
        </button>
      </div>
    </article>
  );
}

function NovelBlueprintGenerationPanel() {
  const session = useNovelImportStore((state) => state.session);
  const streamStatus = useNovelImportStore((state) => state.modelStream.status);
  const progress = useNovelImportStore((state) => state.progress);
  const importJob = useNovelImportStore((state) => state.importJob);
  const errors = useNovelImportStore((state) => state.errors);
  const pause = useNovelImportStore((state) => state.pauseBlueprintGeneration);
  const resume = useNovelImportStore((state) => state.resumeBlueprintGeneration);
  const skip = useNovelImportStore((state) => state.skipCurrentScene);
  const undoSkip = useNovelImportStore((state) => state.undoSkipScene);
  const resumeButton = useRef<HTMLButtonElement>(null);
  const cancel = useNovelImportStore((state) => state.cancelBlueprintGeneration);
  const isProcessing = useNovelImportStore((state) => state.isProcessing);
  const latestErrorSummary = useMemo(() => getLatestImportErrorSummary(errors), [errors]);
  const failedScene = !isProcessing && importJob?.status === "paused"
    ? session.scenes.find(scene => scene.scene_candidate_id === importJob.failedSceneIds[importJob.failedSceneIds.length - 1]) : undefined;
  const lastSkipped = !isProcessing && importJob?.status === "paused" && importJob.skippedSceneIds?.length
    ? session.scenes.find(scene => scene.scene_candidate_id === importJob.skippedSceneIds?.[importJob.skippedSceneIds.length - 1]) : undefined;

  return (
    <section className={`novel-primary-panel novel-blueprint-generation${isProcessing ? " is-active" : ""}${latestErrorSummary ? " is-error" : ""}`}>
      <h3>{session.ai_stage === "planning" ? "AI 场景规划" : "蓝图生成"}</h3>
      {latestErrorSummary ? (
        <p className="novel-step-error-hint" role="alert">{latestErrorSummary}</p>
      ) : (
        <p role="status">{session.ai_stage === 'planning' ? '根据章节划分场景' : '生成成功的场景会逐个写入蓝图'}</p>
      )}
      {progress && <progress aria-label="处理进度" value={progress.current} max={progress.total} />}
      {!isProcessing && /^(已停止等待|本地已暂停|原任务已结束)/.test(streamStatus) && (
        <p role="status">{streamStatus}</p>
      )}
      {importJob && (
        <dl className="report-list compact-report">
          <div><dt>已生成</dt><dd>{importJob.generatedCount}/{importJob.total}</dd></div>
          <div><dt>失败</dt><dd>{importJob.failedSceneIds.length}</dd></div>
          <div><dt>跳过</dt><dd>{importJob.skippedSceneIds?.length ?? 0}</dd></div>
          <div><dt>状态</dt><dd>{novelImportStatusLabel(importJob.status)}</dd></div>
        </dl>
      )}
      <div className="row-actions">
        {importJob?.status === "paused" || importJob?.status === "cancelled" ? (
          <button className="primary-action" ref={resumeButton} type="button" data-help-key="novel.resumeBlueprint" disabled={isProcessing} onClick={() => void resume()}><Play size={14} /> 继续</button>
        ) : (
          isProcessing && <button type="button" data-help-key="novel.pauseBlueprint" onClick={pause}><Pause size={14} /> 暂停</button>
        )}
        {failedScene && <button type="button" data-help-key="novel.skipScene" onClick={() => { skip(); resumeButton.current?.focus(); }}><SkipForward size={14} /> 跳过「{failedScene.title}」</button>}
        {lastSkipped && <button data-help-key="novel.undoSkipScene" type="button" onClick={() => {
          undoSkip(lastSkipped.scene_candidate_id); resumeButton.current?.focus();
        }}>撤销跳过「{lastSkipped.title}」</button>}
        {isProcessing && <button type="button" data-help-key="novel.cancelBlueprintLine" onClick={cancel}><XCircle size={14} /> 取消</button>}
      </div>
    </section>
  );
}

function NovelImportReportPanel() {
  const session = useNovelImportStore((state) => state.session);
  const importJob = useNovelImportStore((state) => state.importJob);
  const warnings = useNovelImportStore((state) => state.warnings);
  const isProcessing = useNovelImportStore((state) => state.isProcessing);
  const retryQualityCheck = useNovelImportStore((state) => state.retryQualityCheck);
  const continueWithQualityRisk = useNovelImportStore((state) => state.continueWithQualityRisk);
  const nodes = useEditorStore((state) => state.nodes);
  const edges = useEditorStore((state) => state.edges);
  const connectImportedLineToEntry = useNovelImportStore((state) => state.connectImportedLineToEntry);
  const [entryError, setEntryError] = useState<string>();
  const lineId = useNovelImportStore(state => novelReportLineId(state, nodes));
  const entry = useMemo(() => inspectNovelEntryConnection(nodes, edges, lineId), [nodes, edges, lineId]);
  const locate = async (nodeId: string) => {
    const owner = captureNovelTaskOwnership("");
    const current = () => isNovelTaskOwnershipCurrent(owner) && useEditorStore.getState().selectedNodeId === nodeId;
    const editor = useEditorStore.getState();
    editor.selectNode(nodeId);
    openWorkspaceSurface("edit");
    const deadline = performance.now() + 5000;
    while (current() && performance.now() < deadline) {
      const flow = document.querySelector(".flow-surface");
      if (flow && !flow.closest("[inert]") && !document.querySelector('.novel-import-wizard')) {
        const focused = await requestCanvasNodeFocus(nodeId, Math.min(1, editor.viewport.zoom || .82), current, new AbortController().signal);
        if (focused || !current()) return;
        break;
      }
      await new Promise(resolve => window.setTimeout(resolve, 25));
    }
    if (current()) editor.setNotice("节点已写入，画布尚未定位。请在导入报告中重试。");
  };
  const assetManifest = useProjectStore((state) => state.assetManifest);
  const importedNodes = useMemo(() => {
    return nodes.filter((node) => node.data.editorMeta?.importSessionId === session.session_id
      || (Boolean(importJob?.importLineId) && node.data.editorMeta?.importLineId === importJob?.importLineId));
  }, [nodes, session.session_id, importJob?.importLineId]);
  const assetAudit = useMemo(() => buildProjectAssetAudit(importedNodes, assetManifest, { includeOptional: true }), [assetManifest, importedNodes]);
  const skippedIds = new Set(importJob?.skippedSceneIds);
  const skippedNames = session.scenes.filter(scene => skippedIds.has(scene.scene_candidate_id)).map(scene => scene.title);
  return (
    <section className="novel-primary-panel novel-import-report-panel">
      <div className="novel-report-handoff" data-testid="novel-entry-connection" data-state={entry.status}>
        <div role="status">
          <h3>已写入 {importedNodes.length} 个场景</h3>
          <p key={entry.status}>{entry.status === "connected" ? "已接入游戏入口" : entry.message}</p>
          {entryError && <p role="alert">{entryError}</p>}
        </div>
        <div className="novel-report-actions">
          {entry.status === "available" && (
            <button type="button" className="primary-action" data-help-key="novel.connectEntry" disabled={isProcessing} onClick={() => {
              try { connectImportedLineToEntry(); setEntryError(undefined); }
              catch (error) { setEntryError(error instanceof Error ? error.message : "接入失败，请检查入口连线。"); }
            }}>
              <Play size={15} />接入游戏入口
            </button>
          )}
          {entry.firstNodeId && <button type="button" className={entry.status === "available" ? undefined : "primary-action"}
            onClick={() => void locate(entry.firstNodeId!)}>在蓝图中查看</button>}
        </div>
      </div>
      <dl className="report-list novel-priority-stats">
        <div><dt>失败场景</dt><dd>{importJob?.failedSceneIds.length ?? 0}</dd></div>
        {(importJob?.skippedSceneIds?.length ?? 0) > 0 && <div><dt>跳过场景</dt><dd>{importJob!.skippedSceneIds!.length}</dd></div>}
        <div><dt>待复核</dt><dd>{session.adapted_scenes.filter((scene) => scene.needs_review).length}</dd></div>
        <div><dt>警告</dt><dd>{warnings.length + (session.ai_outline?.warnings.length ?? 0)}</dd></div>
      </dl>
      <details className="novel-file-details"><summary>导入与素材统计</summary>
      <dl className="report-list">
        <div><dt>文本字符</dt><dd>{session.document?.total_chars ?? 0}</dd></div>
        <div><dt>AI 批次</dt><dd>{session.ai_chunk_analyses.length}</dd></div>
        <div><dt>章节</dt><dd>{session.chapters.length}</dd></div>
        <div><dt>场景规划</dt><dd>{session.scenes.length}</dd></div>

        <div><dt>缺背景场景</dt><dd>{assetAudit.missing_background_scenes.length}</dd></div>
        <div><dt>缺立绘角色</dt><dd>{assetAudit.missing_sprite_characters.length}</dd></div>
        <div><dt>缺头像角色</dt><dd>{assetAudit.missing_portrait_characters.length}</dd></div>
        <div><dt>可选建议</dt><dd>{assetAudit.pending.filter(item => item.optional).length}</dd></div>
      </dl>
      </details>
      {skippedNames.length > 0 && <p role="status">已结束本轮：跳过的场景未生成、未写入画布。{skippedNames.join("、")}</p>}
      {session.quality_report && (
        <NovelQualityPanel
          report={session.quality_report}
          accepted={session.quality_risk_accepted}
          isProcessing={isProcessing}
          showActions={false}
          onRetry={() => void retryQualityCheck()}
          onContinue={() => void continueWithQualityRisk()}
        />
      )}
      <NovelAssetReviewPanel key={session.session_id} pending={assetAudit.pending} />

    </section>
  );
}

export function NovelImportWizard({ returnPoint }: { returnPoint?: NovelReturnPoint } = {}) {
  const projectId = useProjectStore(state => state.projectId);
  const sessionId = useNovelImportStore(state => state.session.session_id);
  const point = returnPoint?.projectId === projectId && returnPoint.sessionId === sessionId ? returnPoint : undefined;
  const wizardRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!point) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active !== document.body && !active?.matches('[data-help-key="toolbar.novelImport.closeWorkbench"]')) return;
      const target = wizardRef.current?.querySelector<HTMLElement>(
        '.novel-order-submit button:enabled, .novel-ai-main-actions button.primary-action:enabled, [data-help-key="assistant.providerSettings"]');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [point]);
  const session = useNovelImportStore((state) => state.session);
  const importJob = useNovelImportStore((state) => state.importJob);
  const errors = useNovelImportStore((state) => state.errors);
  const warnings = useNovelImportStore((state) => state.warnings);
  const isProcessing = useNovelImportStore((state) => state.isProcessing);
  const resetSession = useNovelImportStore((state) => state.resetSession);
  const retryQualityCheck = useNovelImportStore((state) => state.retryQualityCheck);
  const continueWithQualityRisk = useNovelImportStore((state) => state.continueWithQualityRisk);
  const chapterReport = useNovelImportStore(state => Boolean(state.processing.activeJobId))
    && session.status === "imported_to_graph" && session.ai_stage === "report";
  const completed = chapterReport || !isProcessing && session.status === "imported_to_graph"
    && session.ai_stage === "report" && importJob?.status === "completed"
    && importJob.total > 0 && importJob.generatedCount + (importJob.skippedSceneIds?.length ?? 0) === importJob.total
    && session.adapted_scenes.length >= importJob.generatedCount && importJob.failedSceneIds.length === 0;
  const [historyOpen, setHistoryOpen] = useState(false);
  useEffect(() => setHistoryOpen(false), [session.session_id, completed]);
  const latestErrorSummary = useMemo(() => completed ? undefined : getLatestImportErrorSummary(errors), [errors, completed]);
  const historicalErrors = completed ? [...errors, ...Object.values(importJob?.skippedSceneErrors ?? {})] : [];

  const activePanel = useMemo(() => {
    if (session.status === "chapters_split") return <NovelChapterSplitEntry point={point} />;
    if (session.ai_stage === "scan") return <NovelAiScanPanel />;
    if (session.ai_stage === "outline") return <NovelOutlineReview />;
    if (session.ai_stage === "planning" || session.ai_stage === "generate") return <NovelBlueprintGenerationPanel />;
    if (session.ai_stage === "report") return <NovelImportReportPanel />;
    return <NovelImportLanding />;
  }, [session.ai_stage, session.status, point]);
  const visibleWarnings = completed ? [] : warnings.slice(-4);
  const hasRunFeedback = errors.length > 0 || visibleWarnings.length > 0;

  return (
    <section ref={wizardRef} className="advanced-tools-panel novel-import-wizard novel-ai-import">
      <NovelStageHeader activeStage={session.ai_stage} isProcessing={isProcessing} errorSummary={latestErrorSummary} onReset={resetSession} />
      {chapterReport ? null : session.status === 'chapters_split' ? <div className="novel-route-summary">选择章节 → 处理 → 预览并导入蓝图</div> :
        <StageTimeline activeStage={session.ai_stage} isProcessing={isProcessing} />}
      <NovelOperationHeartbeat />
      <div className="novel-ai-layout">
        <main>

          <div className="novel-current-stage" key={session.status === 'chapters_split' ? 'split' : session.ai_stage}>{activePanel}</div>
          {session.document && <StatusPanel />}
          {session.quality_report && session.ai_stage !== "report" && (
            <NovelQualityPanel
              report={session.quality_report}
              accepted={session.quality_risk_accepted}
              isProcessing={isProcessing}
              showActions
              onRetry={() => void retryQualityCheck()}
              onContinue={() => void continueWithQualityRisk()}
            />
          )}
          <div className="novel-secondary-stack">
            <ModelStreamPanel />
            <NovelValidationReportPanel />
            <NovelAiResultPanel />
            <NovelPersistentResultsPanel />
          </div>
          {completed && (historicalErrors.length > 0 || warnings.length > 0) && (
            <NovelDetails title="历史运行记录" description="本轮处理已结束；以下保留过程中的警告与错误。"
              badge={`${historicalErrors.length + warnings.length} 条`} open={historyOpen}
              onToggle={() => setHistoryOpen((value) => !value)} className="novel-run-history">
              {historicalErrors.map((error, index) => <p key={`error:${index}`} className="inline-error">{error}</p>)}
              {warnings.map((warning, index) => <p key={`warning:${index}`} className="inline-warning">{warning}</p>)}
            </NovelDetails>
          )}
          {!completed && hasRunFeedback && (
            <section className="novel-run-feedback" aria-live="polite">
              {errors.length > 0 && (
                <section className="novel-run-log is-error" aria-label="运行错误摘要" role="alert">
                  <header>
                    <strong>运行错误</strong>
                    <span>{errors.length} 条</span>
                  </header>
                  <p>{latestErrorSummary ?? "完整错误已发送到右上角报错通知。"}</p>
                </section>
              )}
              {visibleWarnings.length > 0 && (
                <div className="novel-run-warning-list">
                  {visibleWarnings.map((warning, index) => <p className="inline-warning" key={`${index}:${warning}`}>{warning}</p>)}
                </div>
              )}
            </section>
          )}
        </main>
      </div>
    </section>
  );
}
