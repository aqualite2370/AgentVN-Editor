import { TranslationRulesPanel } from './TranslationRulesPanel';
import { TranslationMemory } from "./TranslationMemoryPanel";
import { indexConfirmed, memoryFor } from "./translationMemory";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Languages, Pause, Play, Settings2, Sparkles, Square, X } from "lucide-react";
import { nanoid } from "nanoid";
import { storyLanguages, type StoryLanguage } from "../../../../shared/cartridge/storyTranslations";
import { commitTranslationNodes, useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { getActiveProviderConfig } from "../../providers/providerRegistry";
import { NumberInput } from "../common/NumberInput";
import { RichSelect } from "../common/RichSelect";
import { translationLockName, applyDrafts, collectLines, groupLines, languageOptions, translateLines, translationProvider, type TranslationRow } from "./storyTranslation";
import { openReceipts, recoverReview, type ReviewReference } from "./translationReceipts";
import "../../styles/translation-workbench.css";

const filters = ["全部", "未译", "待采用", "已译", "已省略", "原文已改", "待核实"] as const;
const lineHeight = 48;
type Props = { initialLanguage: StoryLanguage; onClose: () => void; onApply: (code: StoryLanguage) => void };
type TranslationTask = { abort: AbortController; stop: boolean; pause: boolean; resume?: () => void };

export function TranslationWorkbench({ initialLanguage, onClose, onApply }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [language, setLanguage] = useState(initialLanguage);
  const [leaving, setLeaving] = useState<"close" | StoryLanguage>();
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  useLayoutEffect(() => {
    if (!leaving) return;
    const modal = dialog.current!;
    let active = true;
    // Keep the native modal barrier until the surface and its backdrop have
    // settled. Never wait for children's spinners or a guessed timeout.
    void Promise.allSettled(modal.getAnimations().map(a => a.finished)).then(() => {
      if (!active || !modal.open) return;
      if (leaving === "close") onClose();
      else onApply(leaving);
    });
    return () => { active = false; };
  }, [leaving, onClose, onApply]);
  return createPortal(<dialog className="translation-workbench" role="dialog" ref={dialog} aria-modal="true"
    data-leaving={!!leaving} aria-label="翻译工作台" onCancel={e => { e.preventDefault(); if (!leaving) dialog.current?.querySelector<HTMLButtonElement>(".tw-confirm button, .tw-head:not([inert]) .tw-close")?.click(); }}
    onKeyDown={e => { e.stopPropagation(); if (leaving) e.preventDefault(); }}>
    <TranslationTable key={language} language={language} changeLanguage={setLanguage} onClose={() => setLeaving("close")} onApply={setLeaving}
      portal={() => dialog.current} />
  </dialog>, document.body);
}

// Restore the user's selection only. Reopening never starts paid work.
function savedTargets(key: string, initial: StoryLanguage): StoryLanguage[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(saved) && saved.every(item => languageOptions.some(option => option.value === item))) {
      return [...new Set<StoryLanguage>(saved)];
    }
  } catch { /* Storage can be unavailable in a private session. */ }
  return [initial];
}

function ColumnDivider({ onResize }: { onResize: (percent: number) => void }) {
  const [percent, setPercent] = useState(50);
  const drag = useRef<{ pointer: number; x: number; width: number; start: number } | null>(null);
  function resize(value: number) {
    const next = Math.min(70, Math.max(30, Math.round(value)));
    setPercent(next);
    onResize(next);
  }
  return <i className="tw-divider" role="separator" tabIndex={0} aria-label="原文列宽" aria-orientation="vertical"
    aria-valuenow={percent} aria-valuemin={30} aria-valuemax={70} aria-valuetext={percent + '%'}
    title="拖动调整原文与译文宽度，双击还原"
    onPointerDown={e => {
      if (e.button !== 0 || !e.isPrimary) return;
      const source = e.currentTarget.parentElement!;
      const width = source.clientWidth + (source.nextElementSibling?.clientWidth ?? 0);
      if (!width) return;
      drag.current = { pointer: e.pointerId, x: e.clientX, width, start: percent };
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e => {
      const d = drag.current;
      if (d?.pointer === e.pointerId) resize(d.start + (e.clientX - d.x) * 100 / d.width);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onDoubleClick={() => resize(50)}
    onKeyDown={e => {
      if (e.key === 'ArrowLeft') resize(percent - 2);
      else if (e.key === 'ArrowRight') resize(percent + 2);
      else if (e.key === 'Home') resize(30);
      else if (e.key === 'End') resize(70);
      else if (e.key === 'Enter') resize(50);
      else return;
      e.preventDefault();
    }} />;
}

type ReviewDB = Awaited<ReturnType<typeof openReceipts>>;
type Plan = { ids: Set<string>; batches: number; uncertain: number; protectedCount: number };
function planLanguage(rows: TranslationRow[], code: StoryLanguage, candidates: ReadonlySet<string>, unknown: ReadonlySet<string>): Plan {
  const missing = rows.filter(r => !r.original.translations?.entries[code] && !candidates.has(r.id) && !unknown.has(r.id));
  return { ids: new Set(missing.map(r => r.id)), batches: groupLines(missing).length,
    uncertain: unknown.size, protectedCount: rows.length - missing.length - unknown.size };
}

function TranslationTable({ language, changeLanguage, onClose, onApply, portal }: Omit<Props, "initialLanguage"> & {
  language: StoryLanguage; changeLanguage: (language: StoryLanguage) => void; portal: () => HTMLDialogElement | null;
}) {
  const [snapshot] = useState(() => {
    const { nodes, projectLoadGeneration, selectedNodeId } = useEditorStore.getState();
    const { projectId, settings } = useProjectStore.getState();
    const rows = collectLines(nodes, settings.characterDisplayNames);
    const scenes = new Map<string, { title: string; count: number }>();
    for (const row of rows) {
      const title = `${row.chapter ? `第 ${row.chapter} 章 · ` : ""}${row.scene}`;
      scenes.set(row.nodeId, { title, count: (scenes.get(row.nodeId)?.count ?? 0) + 1 });
    }
    const model = getActiveProviderConfig("text_generation");
    return { rows, scenes, selectedNodeId, projectId, projectLoadGeneration, model: model?.provider_type !== "mock" ? model?.model_id : undefined };
  });
  const { rows, scenes } = snapshot;
  const entry = useMemo(() => (row: TranslationRow) => row.original.translations?.entries[language], [language]);
  const [scene, setScene] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<typeof filters[number]>("全部");
  const [selection, setSelection] = useState(new Set<string>());
  const [confirmAdoption, setConfirmAdoption] = useState(false);
  // A text edit doesn't change which rows have drafts. Keep the membership
  // index stable while typing so counts and batch plans stay cached.
  const [{ texts: drafts, ids: draftIds, empty: blankDrafts }, updateDrafts] = useState(() => ({
    texts: new Map<string, string>(), ids: new Set<string>(), empty: new Set<string>(),
  }));
  function setDrafts(value: Map<string, string> | ((old: Map<string, string>) => Map<string, string>)) {
    updateDrafts(({ texts }) => {
      const next = typeof value === 'function' ? value(texts) : value;
      const empty = new Set<string>();
      for (const [id, text] of next) if (text.split('\f').some(part => !part.trim())) empty.add(id);
      return { texts: next, ids: new Set(next.keys()), empty };
    });
  }
  function typeDraft(id: string, text: string) {
    updateDrafts(({ texts, ids, empty }) => {
      const blank = text.split('\f').some(part => !part.trim());
      let nextEmpty = empty;
      if (empty.has(id) !== blank) {
        nextEmpty = new Set(empty);
        if (blank) nextEmpty.add(id); else nextEmpty.delete(id);
      }
      return { texts: new Map(texts).set(id, text), ids: ids.has(id) ? ids : new Set(ids).add(id), empty: nextEmpty };
    });
  }
  const [uncertain, setUncertain] = useState(new Set<string>());
  const [current, setCurrent] = useState(() => rows.find(r => r.nodeId === snapshot.selectedNodeId)?.id);
  const [multi, setMulti] = useState(false);
  const targetKey = 'agentvn.translation.targets.v1:' + snapshot.projectId;
  const [targets, setTargets] = useState<StoryLanguage[]>(() => snapshot.projectId ? savedTargets(targetKey, language) : [language]);
  const [plans, setPlans] = useState<Partial<Record<StoryLanguage, Plan>>>({});
  const [outcomes, setOutcomes] = useState<Partial<Record<StoryLanguage, string>>>({});
  const [planRevision, refreshPlans] = useState(0);
  const [settings, setSettings] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [intents, setIntents] = useState(new Map<string, string>());
  const [limit, setLimit] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [ready, setReady] = useState(false);
  const [stage, setStage] = useState<"idle" | "running" | "pausing" | "paused" | "stopping">("idle");
  const [progress, setProgress] = useState("");
  const [fraction, setFraction] = useState(0);
  const [clearing, setClearing] = useState(false);
  const receipts = useRef<Awaited<ReturnType<typeof openReceipts>> | null>(null);
  const control = useRef<TranslationTask | null>(null);
  const transitioning = useRef(false);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<"discard" | "retry">();
  const [previous, setPrevious] = useState<ReviewReference[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  const reviewRevision = useRef(0);
  const savedRevision = useRef(0);
  const pendingSave = useRef<{ revision: number; write: Promise<void> } | null>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  const [reviewState, setReviewState] = useState<"idle" | "pending" | "saved" | "failed">("idle");
  const center = useRef<HTMLElement>(null);
  const table = useRef<HTMLDivElement>(null);
  const draftInput = useRef<HTMLTextAreaElement>(null);
  const review = useRef<HTMLElement>(null);
  const [scroll, setScroll] = useState(0);
  const [height, setHeight] = useState(900);
  const [occupied, setOccupied] = useState(false);
  const busy = stage !== "idle" || saving || clearing;
  const canRequest = ready && !busy && reviewState !== "failed";
  useEffect(() => {
    const observer = new ResizeObserver(([e]) => setHeight(Math.ceil(e.contentRect.height / lineHeight) * lineHeight));
    observer.observe(table.current!);
    let alive = true;
    const waiting = new AbortController();
    let release: (() => void) | undefined;
    async function restore(writable: boolean) {
      const db = await openReceipts(snapshot.projectId, language, rows);
      if (!alive) { db.close(); return; }
      receipts.current?.close();
      receipts.current = db;
      const [records, history] = await Promise.all([db.read(), db.references()]);
      if (!alive) return;
      const { recovered, unknown } = recoverReview(records, rows, language);
      setPrevious(history);
      setDrafts(recovered); setUncertain(unknown); setReady(writable);
      setOccupied(!writable);
      setNotice(writable && (recovered.size || unknown.size) ? `已恢复 ${recovered.size} 条候选，${unknown.size} 条待核实` : "");
    }
    // A checkpoint replaces the whole draft set. Serializing individual IDB
    // writes alone cannot prevent an older tab from erasing newer edits.
    async function acquire() {
      const name = translationLockName(snapshot.projectId, language);
      const own = async () => {
        if (!alive) return;
        await restore(true);
        if (alive) await new Promise<void>(resolve => { release = resolve; });
      };
      if (!navigator.locks) throw new Error("Web Locks unavailable");
      await navigator.locks.request(name, { ifAvailable: true }, async lock => {
        if (!alive) return;
        if (lock) await own();
        else await restore(false);
      });
      // Queue only after the read-only snapshot has finished loading. A new
      // owner always reads the last committed drafts before enabling input.
      if (alive) await navigator.locks.request(name, { signal: waiting.signal }, own);
    }
    void acquire().catch(() => {
      if (alive) setError(navigator.locks ? "无法读取本地翻译记录，已暂停模型请求。" : "此浏览器不支持跨窗口草稿保护，请使用新版编辑器。");
    });
    return () => {
      alive = false; observer.disconnect();
      waiting.abort(); release?.();
      window.clearTimeout(saveTimer.current);
      receipts.current?.close(); receipts.current = null;
      control.current?.abort.abort(); control.current?.resume?.();
    };
  }, [snapshot, language, rows, entry]);

  const status = useMemo(() => (r: TranslationRow) => draftIds.has(r.id) ? "待采用" : uncertain.has(r.id) ? "待核实"
    : !entry(r) ? "未译" : entry(r)?.source !== r.text ? "原文已改" : entry(r)?.omitted ? "已省略" : "已译", [draftIds, uncertain, entry]);
  // Keep the active row under the cursor while typing in a filtered list.
  const [editing, setEditing] = useState<string>();
  const query = search.trim().toLowerCase();
  const searchedDrafts = query ? drafts : undefined;
  const filtered = useMemo(() => rows.filter(r => r.id === editing || (!scene || r.nodeId === scene) && (filter === "全部" || status(r) === filter) &&
    (!query || [r.text, r.speaker, r.scene, entry(r)?.text, searchedDrafts?.get(r.id)].some(s => s?.toLowerCase().includes(query)))),
    [rows, scene, filter, status, query, entry, searchedDrafts, editing]);
  const pending = useMemo(() => rows.filter(r => status(r) === "未译"), [rows, status]);
  useEffect(() => {
    if (!multi || busy || !ready) return;
    let active = true;
    setPlans({});
    void (async () => {
      const next: typeof plans = {};
      for (const code of targets) {
        if (!active) return;
        if (code === language) next[code] = planLanguage(rows, code, draftIds, uncertain);
        else {
          const db = await openReceipts(snapshot.projectId, code, rows);
          try {
            const { recovered, unknown } = recoverReview(await db.read(), rows, code);
            next[code] = planLanguage(rows, code, new Set(recovered.keys()), unknown);
          } finally { db.close(); }
        }
      }
      if (active) setPlans(next);
    })().catch(() => { if (active) setError('无法读取所选语言的候选，请重新选择。'); });
    return () => { active = false; };
  }, [multi, busy, ready, targets, rows, language, draftIds, uncertain, snapshot, planRevision]);
  const planned = targets.reduce((n, code) => n + (plans[code]?.ids.size ?? 0), 0);
  const requests = targets.reduce((n, code) => n + (plans[code]?.batches ?? 0), 0);
  const groups = useMemo(() => groupLines(pending), [pending]);
  const selectable = useMemo(() => filtered.filter(r => !entry(r) && (status(r) === "未译" || draftIds.has(r.id))), [filtered, status, draftIds, entry]);
  const selected = useMemo(() => selectable.filter(r => selection.has(r.id) && !draftIds.has(r.id)), [selectable, selection, draftIds]);
  const candidateRows = useMemo(() => filtered.filter(row => !entry(row) && draftIds.has(row.id)
    && (!selection.size || selection.has(row.id))), [filtered, entry, draftIds, selection]);
  const hasBlank = useMemo(() => !!blankDrafts.size && candidateRows.some(row => blankDrafts.has(row.id)), [candidateRows, blankDrafts]);
  const allSelected = useMemo(() => !!selectable.length && selectable.every(row => selection.has(row.id)), [selectable, selection]);
  const hasFilter = !!scene || !!query || filter !== "全部";
  const filled = useMemo(() => rows.filter(r => status(r) === "已译" || status(r) === "已省略").length, [rows, status]);
  const focus = filtered.find(r => r.id === current) ?? filtered[0];
  const memory = useMemo(() => indexConfirmed(rows, language), [rows, language]);
  const matches = useMemo(() => focus ? memoryFor(memory, focus) : [], [memory, focus]);
  const references = useMemo(() => {
    if (!focus) return [];
    const sameLine: ReviewReference[] = [], sameText: ReviewReference[] = [];
    for (const item of previous) {
      if (item.nodeId === focus.nodeId && item.position === focus.position) sameLine.push(item);
      else if (item.source === focus.text) sameText.push(item);
    }
    return sameLine.concat(sameText);
  }, [focus, previous]);
  const first = Math.max(0, Math.floor(scroll / lineHeight) - 4);
  const visible = filtered.slice(first, first + Math.ceil(height / lineHeight) + 8);
  // Restoring a wider result set must keep the selected sentence visible.
  // Only reposition on scope changes, never while the author scrolls or types.
  useLayoutEffect(() => {
    const view = table.current!;
    const index = focus ? filtered.indexOf(focus) : 0;
    view.scrollTop = Math.max(0, index * lineHeight - Math.floor((view.clientHeight - lineHeight) / 2));
    setScroll(view.scrollTop);
  }, [scene, search, filter]);
  useLayoutEffect(() => { review.current!.scrollTop = 0; }, [focus]);
  function reveal(element: HTMLElement | null, offset: string) {
    if (!element) return;
    element.getAnimations().find(a => a.id === "translation-change")?.cancel();
    const css = getComputedStyle(element);
    element.animate([{ opacity: .58, transform: offset }, { opacity: 1, transform: "none" }], {
      id: "translation-change", easing: css.getPropertyValue("--ease-editor-crossfade").trim() || "ease-out",
      duration: 150 * Number(css.getPropertyValue("--motion-scale").trim() || 1),
    });
  }
  function toggle(ids: string[], checked: boolean) {
    setSelection(previous => {
      const next = new Set(previous);
      for (const id of ids) checked ? next.add(id) : next.delete(id);
      return next;
    });
  }
  function move(delta: number) {
    if (!focus) return;
    const index = Math.min(filtered.length - 1, Math.max(0, filtered.indexOf(focus) + delta));
    if (focus !== filtered[index]) { setEditing(undefined); setCurrent(filtered[index].id); }
    const view = table.current!;
    if (index * lineHeight < view.scrollTop) view.scrollTop = index * lineHeight;
    else if ((index + 1) * lineHeight > view.scrollTop + view.clientHeight) view.scrollTop = (index + 1) * lineHeight - view.clientHeight;
  }
  function stop() {
    const task = control.current;
    if (task) { task.stop = true; task.resume?.(); setStage("stopping"); }
  }
  function pause() {
    const task = control.current;
    if (!task) return;
    task.pause = !task.pause;
    if (!task.pause) task.resume?.();
    setStage(task.pause ? "pausing" : "running");
  }
  // Persist local review separately from adopting it into the project. Keep one
  // transaction in flight; a newer edit may arrive before that write completes.
  async function saveReview() {
    window.clearTimeout(saveTimer.current);
    const revision = reviewRevision.current;
    if (revision === savedRevision.current) return;
    const db = receipts.current;
    if (!db) throw new Error("本地草稿尚未就绪。");
    while (pendingSave.current) {
      const prior = pendingSave.current;
      // Same-revision consumers share the failure; an older failed write
      // must not strand a newer draft that was typed while storage was busy.
      if (prior.revision === revision) return prior.write;
      await prior.write.catch(() => undefined);
    }
    if (revision !== reviewRevision.current || receipts.current !== db) throw new Error("草稿已变化。");
    if (revision <= savedRevision.current) return;
    const write = db.checkpoint(Array.from(drafts, ([id, text]) => ({ id, text })), Array.from(uncertain, id => ({ id })));
    pendingSave.current = { revision, write };
    try {
      await write;
      savedRevision.current = revision;
      if (receipts.current === db && revision === reviewRevision.current) {
        setReviewState("saved");
        setError(previous => previous.startsWith("本地草稿保存失败") ? "" : previous);
      }
    } catch (reason) {
      if (receipts.current === db && revision === reviewRevision.current) setReviewState("failed");
      throw reason;
    } finally {
      if (pendingSave.current?.write === write) pendingSave.current = null;
    }
  }
  function markReviewChanged() {
    reviewRevision.current += 1;
    setReviewState("pending");
  }
  useEffect(() => {
    if (!ready || busy || reviewState !== "pending") return;
    const flush = () => { void saveReview().catch(() => undefined); };
    const hide = () => { if (document.hidden) flush(); };
    saveTimer.current = window.setTimeout(flush, 320);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.clearTimeout(saveTimer.current);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [ready, busy, drafts, reviewState]);
  async function run(targets: TranslationRow[], queue?: StoryLanguage[]) {
    const db = receipts.current;
    if ((!queue && !targets.length) || !ready || !db || control.current || clearing) return;
    if (targets.some(row => (entry(row)?.locked || entry(row)?.omitted) || drafts.has(row.id))) return;
    if (transitioning.current) return;
    if (reviewState === "failed") {
      setConfirm(undefined);
      setError("本地草稿保存失败，未发送翻译请求。请先重试保存。");
      return;
    }
    const maximum = limit || Infinity;
    const total = queue ? planned : targets.length;
    let sent = 0;
    const sourceNodes = useEditorStore.getState().nodes;
    const { characterDisplayNames: names, translationRules } = useProjectStore.getState().settings;
    const ownsSource = () => {
      const state = useEditorStore.getState();
      const project = useProjectStore.getState();
      return state.projectLoadGeneration === snapshot.projectLoadGeneration && state.nodes === sourceNodes
        && project.projectId === snapshot.projectId && project.settings.characterDisplayNames === names && project.settings.translationRules === translationRules;
    };
    const live = collectLines(sourceNodes, names);
    if (!ownsSource() || live.length !== rows.length || live.some((line, i) => line.original !== rows[i].original ||
      line.text !== rows[i].text || line.speaker !== rows[i].speaker || line.scene !== rows[i].scene ||
      line.nodeId !== rows[i].nodeId || line.position !== rows[i].position)) {
      setConfirm(undefined); setError("工程内容已变化，未发送请求。请重新打开工作台核对。"); return;
    }
    setConfirm(undefined);
    const task: TranslationTask = { abort: new AbortController(), stop: false, pause: false };
    control.current = task;
    setStage("running"); setNotice(""); setError(""); setProgress(""); setFraction(0);
    let completed = 0;
    try {
      const provider = translationProvider();
      // Protect local edits before the first potentially billable request.
      try { await saveReview(); }
      catch {
        setError("本地草稿保存失败，未发送翻译请求。请检查存储空间后重试。");
        return;
      }
      if (queue) setOutcomes({});
      async function execute(code: StoryLanguage, db: ReviewDB, available: TranslationRow[]) {
        let done = 0;
        const batches = groupLines(available);
        for (const [i, batch] of batches.entries()) {
          if (task.pause && !task.stop && !task.abort.signal.aborted) {
            setStage("paused");
            await new Promise<void>(resolve => { task.resume = resolve; });
          }
          if (task.stop || task.abort.signal.aborted) break;
          if (!ownsSource()) { setError("工程内容已变化，已停止发送。请重新打开工作台核对。"); break; }
          if (sent >= maximum) { setNotice("已达到本次请求上限，剩余原文未发送。"); break; }
          const token = nanoid();
          setProgress(`${storyLanguages[code]} · ${completed} / ${total} 条 · 第 ${i + 1} / ${batches.length} 批`);
          await db.write(token, provider.model_id, batch.map(({ id }) => ({ id })));
          if (task.pause && !task.stop && !task.abort.signal.aborted) {
            setStage("paused");
            await new Promise<void>(resolve => { task.resume = resolve; });
          }
          if (task.abort.signal.aborted) return;
          if (task.stop || !ownsSource()) {
            // This batch has not been sent, so it needs no billing confirmation.
            await db.write(token, provider.model_id, []);
            if (!task.stop) setError("工程内容已变化，已停止发送。请重新打开工作台核对。");
            break;
          }
          try {
            sent++;
            const result = await translateLines(provider, code, batch[0].scene, batch, instructions, task.abort.signal, translationRules, intents);
            await db.write(token, provider.model_id, result);
            if (task.abort.signal.aborted) return;
            if (!ownsSource()) {
              setError("工程内容已变化，译文已留在原稿记录中。请重新打开工作台核对。"); break;
            }
            if (code === language) setDrafts(old => { const next = new Map(old); for (const row of result) next.set(row.id, row.text); return next; });
            if (code === language) setUncertain(old => { const next = new Set(old); for (const row of result) next.delete(row.id); return next; });
            completed += result.length;
            done += result.length;
            if (queue) setOutcomes(old => ({ ...old, [code]: '已生成 ' + done + '/' + available.length }));
            setFraction(completed / total);
            setProgress(`${storyLanguages[code]} · ${completed} / ${total} 条`);
          } catch (e) {
            if (task.abort.signal.aborted) return;
            if (code === language) setUncertain(old => new Set([...old, ...batch.map(r => r.id)]));
            if (queue) setOutcomes(old => ({ ...old, [code]: '请求中断' }));
            setError(e instanceof Error ? e.message : "未能保存回执，请核实本次请求。");
            break;
          }
        }
      }
      for (const code of queue ?? [language]) {
        if (task.stop || task.abort.signal.aborted || !ownsSource()) break;
        if (sent >= maximum) { setNotice('已达到本次请求上限，剩余原文未发送。'); break; }
        if (code === language) {
          await execute(code, db, queue ? pending.filter(r => plans[code]?.ids.has(r.id)) : targets);
          continue;
        }
        // Never wait for another workbench while holding the current language lock.
        await navigator.locks.request(translationLockName(snapshot.projectId, code), { ifAvailable: true }, async lock => {
          if (!lock) { setOutcomes(old => ({ ...old, [code]: '另一窗口占用' })); return; }
          const other = await openReceipts(snapshot.projectId, code, rows);
          try {
            const { recovered, unknown } = recoverReview(await other.read(), rows, code);
            const available = rows.filter(r => plans[code]?.ids.has(r.id) && !recovered.has(r.id) && !unknown.has(r.id) && !r.original.translations?.entries[code]);
            if (task.stop || task.abort.signal.aborted) return;
            if (available.length !== plans[code]?.ids.size) {
              setOutcomes(old => ({ ...old, [code]: '候选有变化，请重新核对' })); return;
            }
            await execute(code, other, available);
          } finally { other.close(); }
        });
      }
      if (queue) refreshPlans(n => n + 1);
      if (task.stop) setNotice("已停止，已生成的候选保留。");
    } catch (e) { setError(e instanceof Error ? e.message : "无法保存翻译记录，已停止。"); }
    finally { control.current = null; setStage("idle"); }
  }
  // Commit the local checkpoint before closing or rebinding to the new language.
  async function finish(action: "apply" | "close" | StoryLanguage, replace?: TranslationRow, omit?: TranslationRow) {
    const alternate = replace && drafts.get(replace.id);
    if (replace && (!alternate?.trim() || !entry(replace) || (entry(replace)?.locked || entry(replace)?.omitted))) return;
    if (omit && (drafts.has(omit.id) || uncertain.has(omit.id))) return;
    const adoption = omit ? new Map([[omit.id, '']]) : replace ? new Map([[replace.id, alternate!]]) : new Map<string, string>();
    if (action === 'apply' && !omit && !replace) {
      if (hasBlank) return;
      for (const row of candidateRows) adoption.set(row.id, drafts.get(row.id)!);
    }
    if (busy || transitioning.current || control.current) return;
    if (action === "apply" && (!ready || !adoption.size)) return;
    transitioning.current = true;
    setSaving(true);
    const owner = () => useEditorStore.getState().projectLoadGeneration === snapshot.projectLoadGeneration
      && useProjectStore.getState().projectId === snapshot.projectId;
    try {
      await saveReview();
      if (action === "close") { onClose(); return; }
      if (action !== "apply") { changeLanguage(action); return; }
      const state = useEditorStore.getState();
      const changed = applyDrafts(state.nodes, language, rows, adoption, replace ? false : confirmAdoption, replace?.id, omit?.id);
      const stale = "原文或译稿已变化，本次没有写入。请重新打开工作台核对。";
      if (!owner() || !changed.count || changed.count !== adoption.size) {
        setError(stale); return;
      }
      // First adoption creates translation IDs. Carry the rest to that exact
      // snapshot before the synchronous commit. Keep the old set for undo.
      const remaining = Array.from(drafts, ([id, text]) => ({ id, text })).filter(line => !adoption.has(line.id));
      if (remaining.length || uncertain.size) {
        const nextRows = collectLines(changed.nodes, useProjectStore.getState().settings.characterDisplayNames);
        if (nextRows.length !== rows.length || nextRows.some((r, i) => r.nodeId !== rows[i].nodeId ||
          r.text !== rows[i].text || r.position !== rows[i].position || r.speaker !== rows[i].speaker ||
          r.scene !== rows[i].scene || (!adoption.has(r.id) && r.original !== rows[i].original))) {
          setError(stale); return;
        }
        const db = await openReceipts(snapshot.projectId, language, nextRows);
        try {
          // Replacing an existing translation doesn't change its identity. A
          // checkpoint on the same key would destroy the draft needed by undo.
          if (db.key !== receipts.current?.key) await db.checkpoint(remaining, Array.from(uncertain, id => ({ id })));
        } finally { db.close(); }
      }
      if (!owner() || !commitTranslationNodes(snapshot.projectLoadGeneration, state.nodes, changed.nodes)) {
        setError(stale); return;
      }
      state.setNotice(omit ? (entry(omit)?.omitted ? "已取消省略" : "已省略本句") : `已写入 ${changed.count} 条译文，可整批撤销。`, "success");
      onApply(language);
    } catch {
      setError("本地草稿保存失败，请保留此窗口，检查存储空间后重试。");
    } finally {
      transitioning.current = false;
      setSaving(false);
    }
  }
  async function discard() {
    if (!ready) return;
    setConfirm(undefined);
    setClearing(true);
    try {
      window.clearTimeout(saveTimer.current);
      if (pendingSave.current) await pendingSave.current.write.catch(() => undefined);
      await receipts.current?.clear();
      setPrevious([]);
      savedRevision.current = ++reviewRevision.current;
      setReviewState("idle");
      setSelection(new Set()); setEditing(undefined); setDrafts(new Map()); setUncertain(new Set()); setNotice(""); setProgress(""); setError(""); setFraction(0);
    } catch { setError("未能清除翻译记录。"); }
    finally { setClearing(false); }
  }
  return <>
    <header className="tw-head" ref={el => { if (el) el.inert = !!confirm; }}>
      <Languages size={22}/><h2>翻译工作台</h2>
      <span>{filled} / {rows.length} 已处理</span><progress value={filled} max={rows.length || 1}/>
      <span className="tw-model">{snapshot.model || "请先配置文本模型"}</span>
      <RichSelect ariaLabel="译入语言" value={language} options={languageOptions} disabled={busy}
        onChange={code => { if (code !== language) void finish(code); }} portalContainer={portal()} className="tw-language"/>
      <button type="button" disabled={multi && busy} className="tw-preferences" aria-controls="tw-settings" aria-expanded={settings} onClick={() => { setMulti(false); setSettings(!settings); }}><Settings2 size={16}/>翻译偏好</button>
      <button type="button" aria-expanded={multi} aria-controls="tw-multi" disabled={busy} onClick={() => { setSettings(false); setMulti(!multi); }}>多语翻译</button>
      {!multi && <button type="button" className="tw-main" onClick={() => void run(pending)} disabled={!canRequest || !pending.length}>
        <Sparkles size={16}/>翻译全工程 · {pending.length}</button>}
      <button type="button" className="tw-close" aria-label="关闭翻译工作台" disabled={busy} onClick={() => { if (confirm) setConfirm(undefined); else void finish("close"); }}><X size={18}/></button>
    </header>
    <div id="tw-multi" className="tw-fold" data-open={multi} ref={el => { if (el) el.inert = !multi || !!confirm; }}>
      <div><section className="tw-multi-panel" aria-label="全工程目标语言">
        <div className="tw-targets">{languageOptions.map(({ value: code, label }) => {
          const checked = targets.includes(code), plan = checked ? plans[code] : undefined;
          return <label key={code} data-selected={checked}>
            <input type="checkbox" aria-label={label} checked={checked} disabled={busy} onChange={() => {
              const next = checked ? targets.filter(x => x !== code) : [...targets, code];
              setOutcomes({}); setPlans({}); setTargets(next);
              if (snapshot.projectId) {
                try { localStorage.setItem(targetKey, JSON.stringify(next)); } catch { /* Session-only selection. */ }
              }
            }}/><span>{label}</span>
            {plan && <small>{outcomes[code] || (plan.ids.size + ' 待译 · ' + plan.batches + ' 批')}
              {plan.protectedCount > 0 && ' · ' + plan.protectedCount + ' 已保留'}{plan.uncertain > 0 && ' · ' + plan.uncertain + ' 待核实'}</small>}
          </label>;
        })}</div>
        <div className="tw-multi-submit"><span role="status">{targets.every(code => plans[code]) ? <>仅补空白 · {targets.length} 种语言 · {planned} 条 · 预计 {Math.min(requests, limit || Infinity)} 次请求</> : '正在核对各语言的候选…'}</span>
          <button className="tw-main" type="button" disabled={!canRequest || !planned || !targets.every(code => plans[code])}
            onClick={() => void run([], targets)}>开始多语翻译</button></div>
      </section></div>
    </div>
    <div id="tw-settings" className="tw-fold" data-open={settings} ref={el => { if (el) el.inert = !settings || !!confirm; }}>
      <div><section className="tw-options">
      <label>本次译法与术语<input disabled={busy} placeholder="例如：口语简练，渡轮统一译为 ferry" value={instructions} maxLength={1200} onChange={e => setInstructions(e.target.value)}/></label>
      <label>请求上限（0 为不限）<NumberInput disabled={busy} aria-label="请求上限" value={limit} min={0} max={100000} step={1} onChange={e => setLimit(Math.floor(e.currentTarget.valueAsNumber))}/></label>
      <span>仅发送场景名、说话人、原文和适用规则。费用以模型服务账单为准。</span>
      </section></div>
    </div>
    <div className="tw-body" data-compact={collapsed} ref={el => { if (el) el.inert = !!confirm; }}>
      <nav aria-label="翻译范围">
        <button type="button" aria-pressed={!scene} onClick={e => { if (scene && e.detail) reveal(table.current, "translateY(4px)"); setEditing(undefined); setSelection(new Set()); setScene(""); }}>全部剧情 <small>{rows.length}</small></button>
        {[...scenes].map(([id, s]) => <button type="button" key={id} aria-pressed={scene === id} onClick={e => {
          if (scene !== id && e.detail) reveal(table.current, "translateY(4px)");
          setEditing(undefined); setSelection(new Set()); setScene(id);
        }}>
          <span title={s.title}>{s.title}</span><small>{s.count}</small></button>)}
      </nav>
      <section className="tw-center" ref={center}>
        <div className="tw-tools">
          <button type="button" aria-label="场景目录" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>目录</button>
          <input type="search" aria-label="搜索译稿" placeholder="查找原文、译文或角色" value={search}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || !focus) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                setCurrent(focus.id);
                move(0);
                if (draftInput.current && !draftInput.current.disabled) draftInput.current.focus();
                else table.current?.focus();
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1);
              }
            }} onChange={e => { setEditing(undefined); setSelection(new Set()); setSearch(e.target.value); }}/>
          {filters.map(f => <button type="button" key={f} aria-pressed={filter === f} onClick={e => {
            if (filter !== f && e.detail) reveal(table.current, "translateY(4px)");
            setEditing(undefined); setSelection(new Set()); setFilter(f);
          }}>{f}</button>)}
          <button type="button" disabled={!canRequest || !selected.length} onClick={() => void run(selected)}>翻译所选 · {selected.length}</button>
        </div>
        <div className="tw-columns tw-labels"><input type="checkbox" aria-label="全选当前结果中的未译行和候选" checked={allSelected} ref={el => { if (el) el.indeterminate = !!selection.size && !allSelected; }}
          disabled={!selectable.length} onChange={e => toggle(selectable.map(r => r.id), e.target.checked)}/>
          <span>位置</span><span className="tw-source">原文<ColumnDivider onResize={value => {
            center.current?.style.setProperty('--tw-text-columns', 'minmax(0,' + value + 'fr) minmax(0,' + (100 - value) + 'fr)');
          }}/></span><span>{storyLanguages[language]}</span><span>状态</span></div>
        <div className="tw-list" ref={table} onScroll={e => setScroll(e.currentTarget.scrollTop)} tabIndex={0} onKeyDown={e => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); move(e.key === "ArrowDown" ? 1 : -1); }
        }}>
          <div style={{ height: filtered.length * lineHeight, paddingTop: first * lineHeight, boxSizing: "border-box" }}>
            {visible.map(r => <div key={r.id} className="tw-columns tw-row" data-current={focus === r} onClick={e => {
              if (focus !== r && e.detail) reveal(review.current, "translateX(6px)");
              setEditing(undefined); setCurrent(r.id);
            }}>
              <input aria-label={`选择 ${r.id}`} type="checkbox" checked={selection.has(r.id)} disabled={!!entry(r) || (status(r) !== "未译" && !drafts.has(r.id))}
                onChange={e => toggle([r.id], e.target.checked)}/>
              <span>{r.position} · {r.speaker}</span><span>{r.text}</span><span lang={language}>{entry(r)?.omitted ? "—" : drafts.get(r.id) ?? entry(r)?.text ?? "—"}</span>
              <small data-state={status(r)}>{entry(r)?.locked && status(r) === "已译" ? "已锁定" : status(r)}</small></div>)}
          </div>
          {!filtered.length && <p>没有符合条件的剧本行</p>}
        </div>
      </section>
      <aside ref={review} aria-label="校稿">
        {focus && <>
        <small>{focus.scene} / {focus.speaker} · {focus.position}</small>
        <p>{focus.text}</p>
        {entry(focus) && <><strong>{entry(focus)?.locked && "已锁定 · "}{entry(focus)?.confirmed && status(focus) === "已译" ? "已确认" : status(focus)}</strong>{!entry(focus)?.omitted && <p>{entry(focus)?.text}</p>}</>}
        {'type' in focus.original && (focus.original.type === 'dialog' || focus.original.type === 'narration') &&
          !entry(focus)?.locked && (!entry(focus) || entry(focus)?.omitted || status(focus) === "已译") &&
          !drafts.has(focus.id) && !uncertain.has(focus.id) &&
          <button type="button" disabled={!ready || busy || clearing} aria-pressed={!!entry(focus)?.omitted}
            title="仅影响当前语言，保留原稿" onClick={() => void finish("apply", undefined, focus)}>
            {entry(focus)?.omitted ? '取消省略' : '省略本句'}
          </button>}
        {status(focus) === "未译" && <button type="button" disabled={!canRequest} onClick={() => void run([focus])}><Sparkles size={15}/>试译本句</button>}
        {entry(focus) && !(entry(focus)?.locked || entry(focus)?.omitted) && !drafts.has(focus.id) && !uncertain.has(focus.id) &&
          <button type="button" disabled={!canRequest} onClick={() => void run([focus])}><Sparkles size={15}/>另译一版</button>}
        {(!entry(focus) || drafts.has(focus.id)) && !(entry(focus)?.locked || entry(focus)?.omitted) && !uncertain.has(focus.id) && <><strong>{drafts.has(focus.id) ? "候选译文" : "手动翻译"}</strong>
          <textarea ref={draftInput} aria-label="候选译文" lang={language} rows={6} placeholder="输入译文，Ctrl + Enter 到下一条" disabled={!ready || busy || clearing} value={drafts.get(focus.id)?.split('\f').join('\n〔下一句〕\n') ?? ""} onChange={e => {
            const text = focus.position.includes('.') ? e.target.value : e.target.value.split('\n〔下一句〕\n').join('\f');
            setEditing(focus.id);
            markReviewChanged();
            typeDraft(focus.id, text);
          }} onKeyDown={e => { if (!e.nativeEvent.isComposing && e.ctrlKey && e.key === "Enter") { e.preventDefault(); move(1); } }}/>
          <div className="tw-review-actions">
            {!focus.position.includes('.') && <button type="button" disabled={busy || !ready || !drafts.get(focus.id)?.trim()}
              onClick={() => {
                const el = draftInput.current;
                if (!el) return;
                const before = el.value.slice(0, el.selectionStart), after = el.value.slice(el.selectionStart);
                const left = before.split('\n〔下一句〕\n').join('\f'), right = after.split('\n〔下一句〕\n').join('\f');
                if (!left.split('\f').pop()?.trim() || !right.split('\f')[0].trim() || (left + right) !== drafts.get(focus.id)) {
                  setError('请把光标放在要分开的两句之间。'); el.focus(); return;
                }
                setError(''); setEditing(focus.id); markReviewChanged(); typeDraft(focus.id, left + '\f' + right);
                el.focus();
              }}>在光标处分句</button>}
            {entry(focus) ? <button type="button" className="tw-main" disabled={busy || !ready || clearing || !drafts.get(focus.id)?.trim()}
              onClick={() => void finish("apply", focus)}>替换本句译文</button>
              : <button type="button" onClick={() => move(1)}>下一条 · Ctrl + Enter</button>}
            {reviewState === "saved" && <small>草稿已存本机</small>}
            {reviewState === "pending" && <small>正在保存…</small>}
          </div>
          {drafts.has(focus.id) && <button type="button" disabled={!ready || busy || clearing} onClick={() => {
            setEditing(undefined); setNotice(""); setProgress(""); setFraction(0);
            toggle([focus.id], false);
            markReviewChanged();
            setDrafts(old => { const next = new Map(old); next.delete(focus.id); return next; });
          }}>{drafts.get(focus.id)?.trim() ? '舍弃本句候选' : '取消空白草稿'}</button>}</>}
        {!(entry(focus)?.locked || entry(focus)?.omitted) && <TranslationRulesPanel language={language} actor={focus.actor} speaker={focus.speaker}
          task={instructions} intent={intents.get(focus.id) ?? ''} disabled={busy || !ready ||
            useEditorStore.getState().projectLoadGeneration !== snapshot.projectLoadGeneration || useProjectStore.getState().projectId !== snapshot.projectId}
          onIntent={value => setIntents(old => new Map(old).set(focus.id, value))}/>}
        {!!matches.length && <TranslationMemory key={language + focus.id} matches={matches} language={language}
          blocked={busy || clearing || !ready || !!entry(focus) || uncertain.has(focus.id) || !!drafts.get(focus.id)?.trim()}
          onFill={text => {
            setEditing(focus.id);
            markReviewChanged();
            setDrafts(old => new Map(old).set(focus.id, text));
            review.current?.querySelector('textarea')?.focus();
          }} />}
        {!!references.length && <ReviewHistory key={focus.id} items={references} row={focus}
          blocked={busy || !ready || !!entry(focus) || uncertain.has(focus.id) || !!drafts.get(focus.id)?.trim()}
          onUse={text => {
            markReviewChanged();
            setEditing(focus.id);
            setDrafts(old => new Map(old).set(focus.id, text));
            review.current?.querySelector('textarea')?.focus();
          }}/>}
      </>}</aside>
    </div>
    <footer data-stage={stage} data-local-review={reviewState} data-confirm={!!confirm}>
      <div className="tw-progress" aria-hidden="true"><div style={{ transform: `scaleX(${fraction})` }}/></div>
      {confirm && <div className="tw-confirm" role="alertdialog" aria-label={confirm === "retry" ? "重试待核实请求" : "清除本地候选"}>
        <span>{confirm === "retry" ? `上次请求可能已计费。重新发送 ${uncertain.size} 条？` : "清除当前稿的候选、待核实记录和本语言的旧稿参考？工程译文会保留。"}</span>
        <button type="button" autoFocus onClick={() => setConfirm(undefined)}>取消</button>
        <button type="button" onClick={() => confirm === "retry" ? void run(rows.filter(r => uncertain.has(r.id))) : void discard()}>{confirm === "retry" ? "重新发送" : "确认清除"}</button>
      </div>}
      {reviewState === "failed" ? <div className="tw-review-actions" role="alert">
        <span>{error.startsWith("本地草稿保存失败") ? error : "草稿未保存，请检查存储空间。"}</span>
        <button type="button" disabled={busy} onClick={() => void saveReview().catch(() => undefined)}>重试保存</button>
      </div> : occupied ? <span role="status" data-tw-occupied="">另一窗口正在编辑，关闭工作台后将自动接手。</span>
        : <span role="status">{progress || `仅补空白 · 全工程 ${groups.length} 批`}{notice && ` · ${notice}`}</span>}
      {error && !(reviewState === "failed" && error.startsWith("本地草稿保存失败")) && <span role="alert">{error}</span>}
      {ready && !busy && !!(drafts.size || uncertain.size || previous.length) && <button type="button" disabled={clearing} onClick={() => setConfirm("discard")}>清除本地候选</button>}
      {ready && !!uncertain.size && !busy && <button type="button" disabled={!canRequest} onClick={() => setConfirm("retry")}>重试待核实 · {uncertain.size}</button>}
      {stage !== "idle" && <><button type="button" disabled={stage === "stopping"} onClick={pause}>{stage === "paused" || stage === "pausing" ? <><Play size={16}/>继续</> : <><Pause size={16}/>暂停</>}</button>
        <button type="button" onClick={stop} disabled={stage === "stopping"}><Square size={15}/>{stage === "stopping" ? "等待本批返回" : "停止"}</button></>}
      {ready && !!candidateRows.length && <label className="tw-confirm-adoption"><input type="checkbox" checked={confirmAdoption}
        disabled={busy || clearing} onChange={e => setConfirmAdoption(e.currentTarget.checked)} />采用时确认译文</label>}
      <button type="button" className="tw-main" disabled={busy || !ready || !candidateRows.length || hasBlank} onClick={() => void finish("apply")}>{selection.size ? "采用所选" : hasFilter ? "采用当前结果" : "采用候选"} · {candidateRows.length}</button>
    </footer>
  </>;
}

function ReviewHistory({ items, row, blocked, onUse }: {
  items: ReviewReference[]; row: TranslationRow; blocked: boolean; onUse: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(4);
  return <section className="tw-history">
    <button type="button" className="tw-history-toggle" aria-expanded={open} aria-controls="tw-old-drafts"
      onClick={() => setOpen(value => !value)}>旧稿参考 · {items.length}<span aria-hidden="true">⌄</span></button>
    <div id="tw-old-drafts" className="tw-fold" data-open={open} ref={el => { if (el) el.inert = !open; }}>
      <div>{items.slice(0, limit).map((item, i) => <article key={i}>
        <small>{item.scene} · {item.position} · {item.speaker} · {item.source === row.text ? '同文' : '原文有改动'}</small>
        <p>{item.source}</p><p>{item.text}</p>
        {!blocked && <button type="button" onClick={() => onUse(item.text)}>带入候选</button>}
      </article>)}
      {items.length > limit && <button type="button" onClick={() => setLimit(n => n + 8)}>更多旧稿</button>}</div>
    </div>
  </section>;
}
