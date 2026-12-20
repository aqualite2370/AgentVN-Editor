import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from "lucide-react";
import { chapterEdition, chapterUpdates, ChapterEditionChanged, completedChapters } from "../../novel-import/chapterEdition";
import { backendClient, type NovelProcessJobResultsResponse } from "../../api/backendClient";
import type { NovelProcessJob } from "../../novel-import/novelProcessing";
import { captureNovelTaskOwnership, isNovelTaskOwnershipCurrent, useNovelImportStore } from "../../store/novelImportStore";

type Action = "pause" | "resume" | "retry" | "import";

function previewChapters(result: NovelProcessJobResultsResponse) {
  const chunks = new Map(result.completedResults.map(chunk => [chunk.chunkId, chunk]));
  return completedChapters(result)
    .map(chapter => {
      const text = chapter.scene?.commands.flatMap(command =>
        "text" in command && typeof command.text === "string" ? [command.text] : []
      ).join("\n") || chapter.sourceChunkIds.map(id => chunks.get(id)?.resultText).filter(Boolean).join("\n");
      return { title: chapter.chapterTitle, index: chapter.chapterIndex, text, warnings: chapter.qualityWarnings };
    });
}

type PreviewRows = ReturnType<typeof previewChapters>;

// Keep only the last reading position, never the manuscript or search terms.
// Successful retries can insert chapters before the one being read.
let bookmark: { owner: string; index: number; top: number } | undefined;

type Updates = ReturnType<typeof chapterUpdates>;

function ChapterReader({ chapters: all, owner, updates }: { chapters: PreviewRows; owner: string; updates?: Updates }) {
  const [onlyUpdates, setOnlyUpdates] = useState(false);
  const changedRows = useMemo(() => updates ? all.filter(row => updates.updated.has(row.index)) : [], [all, updates]);
  const chapters = onlyUpdates ? changedRows : all;
  const [selectedIndex, setSelectedIndex] = useState(() => changedRows[0]?.index
    ?? (bookmark?.owner === owner ? bookmark.index : undefined));
  const selected = Math.max(0, chapters.findIndex(row => row.index === selectedIndex));
  const body = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState("");
  const [cursor, setCursor] = useState(0);
  const query = search.trim().toLocaleLowerCase();
  const matches = useMemo(() => {
    if (!query) return [];
    const byNumber = /^\d+$/.test(query);
    return chapters.flatMap((row, i) => (byNumber
      ? row.index + 1 === Number(query)
      : row.title?.toLocaleLowerCase().includes(query)) ? [i] : []);
  }, [chapters, query]);
  const current = query ? matches[cursor] : selected;
  const chapter = chapters[current];
  const many = chapters.length > 1;
  const readingIndex = query ? undefined : chapter?.index;
  useLayoutEffect(() => {
    if (readingIndex === undefined || !body.current) return;
    if (bookmark?.owner !== owner || bookmark.index !== readingIndex) {
      bookmark = { owner, index: readingIndex, top: 0 };
    }
    body.current.scrollTop = bookmark.top;
  }, [owner, readingIndex]);
  useLayoutEffect(() => {
    const target = body.current;
    if (!updates || !target) return;
    if (changedRows.length) target.scrollTop = 0;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
  }, [updates, changedRows]);
  function finish(commit: boolean) {
    if (commit && chapter) setSelectedIndex(chapter.index);
    setSearch("");
    setCursor(0);
  }
  function move(step: number) {
    if (query) setCursor(value => value + step);
    else setSelectedIndex(chapters[selected + step]?.index);
  }
  const position = query ? cursor : selected;
  const count = query ? matches.length : chapters.length;
  return (
    <div className="novel-job-pages">
      {updates && <div className="novel-reader-updates">
        <span role="status">{changedRows.length ? changedRows.length + " 章有更新" : !updates.removed.length && "已重新读取"}
          {updates.removed.length > 0 && (changedRows.length ? " · " : "") + "本次不含第 " + updates.removed.map(i => i + 1).join("、") + " 章"}
        </span>
        {changedRows.length > 0 && changedRows.length < all.length && <button type="button" aria-pressed={onlyUpdates}
          onClick={() => {
            setSelectedIndex(chapter && (onlyUpdates || updates.updated.has(chapter.index)) ? chapter.index : changedRows[0].index);
            setOnlyUpdates(!onlyUpdates);
            finish(false);
          }}>只看更新</button>}
      </div>}
      {many && <nav aria-label="校读章节">
        <input type="search" aria-label="查找已处理章节" placeholder="章名或原章序号" value={search}
          onChange={event => { setSearch(event.currentTarget.value); setCursor(0); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || !search) return;
            const key = event.key;
            if (!["Escape", "Enter", "ArrowUp", "ArrowDown"].includes(key)) return;
            event.stopPropagation();
            event.preventDefault();
            if (key === "Escape") finish(false);
            else if (key === "Enter") { if (chapter) finish(true); }
            else if (key === "ArrowDown" && cursor + 1 < matches.length) move(1);
            else if (key === "ArrowUp" && cursor > 0) move(-1);
          }} />
        <button type="button" aria-label="上一章" disabled={position === 0} onClick={() => move(-1)}><ChevronLeft size={16} /></button>
        <span>{query && "匹配 "}{count ? position + 1 : 0} / {count}</span>
        <button type="button" aria-label="下一章" disabled={position + 1 >= count} onClick={() => move(1)}><ChevronRight size={16} /></button>
        {query && chapter && <button type="button" onClick={() => finish(true)}>定位</button>}
      </nav>}
      <strong role="status">{chapter && updates?.updated.has(chapter.index) && !onlyUpdates && <span className="novel-chapter-updated">更新</span>}{chapter ? chapter.title || "第 " + (chapter.index + 1) + " 章" : "没有匹配的章节"}</strong>
      {chapter && <div ref={body} key={chapter.index} className="novel-reader-body" role="region" aria-label="章节正文" tabIndex={0}
        onScroll={event => {
          if (bookmark?.owner === owner && bookmark.index === readingIndex) bookmark.top = event.currentTarget.scrollTop;
        }}>
        {chapter.warnings?.map((warning, i) => <p key={i} className="inline-warning">{warning}</p>)}
        <pre>{chapter.text || "此场景没有可预览的正文。"}</pre>
      </div>}
    </div>
  );
}

export function ChapterJobReview({ job, matchesSelection }: { job: NovelProcessJob; matchesSelection: boolean }) {
  const { jobId, status, completedChunks, failedChunks, totalChunks } = job;
  const generation = useNovelImportStore(state => state.ownershipGeneration);
  const sessionId = useNovelImportStore(state => state.session.session_id);
  const readerOwner = JSON.stringify([generation, sessionId, jobId]);
  const done = status === "completed" || status === "failed";
  const paused = job.backendStatus === "paused";
  const [refresh, setRefresh] = useState(0);
  const previous = useRef<ReturnType<typeof chapterEdition> | undefined>(undefined);
  const [preview, setPreview] = useState<{ edition: ReturnType<typeof chapterEdition>; rows: PreviewRows; updates?: Updates }>();
  const chapters = preview?.rows;
  const [changed, setChanged] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [busy, setBusy] = useState<Action>();
  const lock = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    setPreview(undefined);
    setChanged(false);
    setLoadError(undefined);
    if (!done) return;
    const owner = captureNovelTaskOwnership(jobId);
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && isNovelTaskOwnershipCurrent(owner)
      && useNovelImportStore.getState().processing.activeJobId === jobId;
    void backendClient.getNovelProcessJobResults(jobId, controller.signal).then(result => {
      if (!current()) return;
      if (result.jobId !== jobId) throw new Error("章节与当前任务不匹配。");
      const rows = completedChapters(result);
      if (!rows.length && status === "completed") throw new Error("暂未读到完整章节。");
      const edition = chapterEdition(result);
      const updates = previous.current?.jobId === jobId ? chapterUpdates(previous.current, edition) : undefined;
      previous.current = undefined;
      setPreview({ edition, rows: previewChapters(result), updates });
    }).catch(error => {
      if (current()) setLoadError(error instanceof Error ? error.message : String(error));
    });
    return () => controller.abort();
  }, [jobId, generation, status, done, completedChunks, failedChunks, refresh]);

  async function run(action: Action) {
    if (lock.current) return;
    const owner = captureNovelTaskOwnership(jobId);
    const current = () => mounted.current && isNovelTaskOwnershipCurrent(owner)
      && useNovelImportStore.getState().processing.activeJobId === jobId;
    if (!current()) return;
    lock.current = true;
    setBusy(action);
    setActionError(undefined);
    try {
      if (action === "import") {
        if (!preview || changed) return;
        const result = await useNovelImportStore.getState().importNovelProcessJobResults(jobId, preview.edition);
        if (!result && current()) setActionError("导入未完成，请检查运行错误后重试。");
        return;
      }
      const next = await (action === "pause" ? backendClient.pauseNovelProcessJob(jobId)
        : action === "resume" ? backendClient.resumeNovelProcessJob(jobId) : backendClient.retryFailedChunks(jobId));
      if (!current()) return;
      if (next.jobId !== jobId) throw new Error("任务已变更，请重新打开。");
      useNovelImportStore.getState().syncNovelProcessingJobSnapshot(next);
    } catch (error) {
      if (current()) {
        if (error instanceof ChapterEditionChanged) previous.current = preview?.edition;
        setChanged(error instanceof ChapterEditionChanged);
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      lock.current = false;
      if (current()) setBusy(undefined);
    }
  }

  const ready = chapters?.length ?? 0;
  return (
    <section className="novel-job-review" aria-label="章节处理结果" aria-busy={Boolean(busy)}>
      <header>
        <strong role="status">{matchesSelection ? "本次任务" : "上次提交"} · {done && chapters
          ? ready + " / " + job.totalChapters + " 章可导入" : completedChunks + " / " + totalChunks + " 段完成"}</strong>
        <div className="row-actions">
          {!done && status !== "cancelled" && <button type="button" disabled={!!busy} onClick={() => void run(paused ? "resume" : "pause")}>
            {paused ? <Play size={14} /> : <Pause size={14} />}{paused ? "继续处理" : "暂停处理"}
          </button>}
          {status === "failed" && failedChunks > 0 && <button type="button" disabled={!!busy} onClick={() => void run("retry")}>
            <RotateCcw size={14} />重试失败部分
          </button>}
          {done && ready > 0 && <button type="button" className="primary-action" disabled={!!busy || changed} onClick={() => void run("import")}>
            {busy === "import" ? "正在导入…" : ready < job.totalChapters ? "仅导入已完成章节" : ready === 1 ? "导入蓝图" : "导入全部 " + ready + " 章"}
          </button>}
        </div>
      </header>
      {actionError && <div className="row-actions"><span role="alert">{actionError}</span>
        {changed && <button type="button" disabled={!!busy} onClick={() => {
          setActionError(undefined);
          setRefresh(value => value + 1);
        }}>重新读取</button>}
      </div>}
      {failedChunks > 0 && <p className="inline-warning">{failedChunks} 段处理失败，未完成的章节不会导入。</p>}
      {done && (loadError ? <div className="row-actions"><span role="alert">读取结果失败：{loadError}</span>
        <button type="button" onClick={() => setRefresh(value => value + 1)}>重新读取</button></div>
        : !chapters ? <span role="status">正在读取章节…</span> : ready > 0 && <ChapterReader key={readerOwner} chapters={chapters} owner={readerOwner} updates={preview?.updates} />)}
    </section>
  );
}
