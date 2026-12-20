import { useEditorStore } from '../../store/editorStore';
import { openReceipts, recoverReview } from './translationReceipts';
import { TranslationRulesPanel } from './TranslationRulesPanel';
import { useProjectStore } from '../../store/projectStore';
import { useMemo } from 'react';
import { TranslationMemory } from './TranslationMemoryPanel';
import { memoryFor, type MemoryIndex } from './translationMemory';
import { nanoid } from 'nanoid';
import { useLayoutEffect, useRef, useState } from 'react';
import { LockKeyhole, LockKeyholeOpen, Sparkles } from 'lucide-react';
import { collectLines, translationLockName, toggleOmission, translateLines, translationProvider, useLineRequests } from './storyTranslation';
import { storyLanguages, type StoryLanguage, type StoryLine, type StoryTranslations } from '../../../../shared/cartridge/storyTranslations';

export function LineTranslation({ line, memory, source = line.text, language, label, speaker, actor, scene, onSelect, onEdit }: {
  memory?: MemoryIndex; line: StoryLine; language: StoryLanguage; label: string; onSelect: () => void;
  source?: string; actor?: string; speaker: string; scene: string;
  onEdit: (translations: StoryTranslations) => void;
}) {
  const [intent, setIntent] = useState('');
  const matches = useMemo(() => {
    const focus = memory?.byLine.get(line);
    return memory && focus ? memoryFor(memory.confirmed, focus) : [];
  }, [memory, line]);
  const entry = line.translations?.entries?.[language];
  const omitted = entry?.omitted === true;
  const locked = entry?.locked === true || omitted;
  const canOmit = 'type' in line && (line.type === 'dialog' || line.type === 'narration');
  const outdated = !!entry && entry.source !== source;
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [candidate, setCandidate] = useState("");
  const [error, setError] = useState("");
  const edit = useRef(onEdit);
  useLayoutEffect(() => { edit.current = onEdit; });
  useLayoutEffect(() => {
    setIntent('');
    setBusy(false);
    setCandidate("");
    setError("");
    return () => { request.current?.abort(); request.current = null; };
  }, [line, language, source, speaker, scene]);
  function toggleLock() {
    if (!entry || !line.translations || busy) return;
    const { locked: wasLocked, ...value } = entry;
    edit.current({ ...line.translations, entries: {
      ...line.translations.entries, [language]: wasLocked ? value : { ...value, locked: true },
    } });
  }
  function save(text: string, confirmed = false) {
    if (locked) return;
    const entries = { ...line.translations?.entries };
    if (text.length) entries[language] = { source, text, ...(confirmed ? { confirmed: true } : {}) };
    else delete entries[language];
    edit.current({ id: line.translations?.id || nanoid(), entries });
  }
  async function translate() {
    if (locked || request.current || !source.trim()) return;
    onSelect();
    const controller = new AbortController();
    request.current = controller;
    useLineRequests.setState(s => ({ count: s.count + 1 }));
    setBusy(true);
    setError("");
    try {
      const { projectId, settings: { translationRules } } = useProjectStore.getState();
      if (!navigator.locks) throw new Error('无法检查其他窗口的翻译任务，请使用新版编辑器。');
      // A queued click could become a second paid request after the other window finishes.
      await navigator.locks.request(translationLockName(projectId, language), { ifAvailable: true }, async lock => {
        if (controller.signal.aborted || useProjectStore.getState().projectId !== projectId) return;
        if (!lock) throw new Error('该语言正在翻译或由另一窗口编辑，请稍后再试。');
        const provider = translationProvider();
        const { nodes, projectLoadGeneration } = useEditorStore.getState();
        const rows = collectLines(nodes, useProjectStore.getState().settings.characterDisplayNames);
        // L1 is local to this request. Only the original object can identify
        // the corresponding row among equal lines in the project snapshot.
        const row = rows.find(item => item.original === line && item.text === source);
        if (!row) throw new Error('原文已变化，请重新选择这句。');
        const active = () => !controller.signal.aborted && useProjectStore.getState().projectId === projectId
          && useEditorStore.getState().projectLoadGeneration === projectLoadGeneration;
        const receipts = !entry ? await openReceipts(projectId, language, rows) : undefined;
        try {
          const token = 'inline:' + nanoid();
          if (receipts) {
            const { recovered, unknown } = recoverReview(await receipts.read(), rows, language);
            if (!active()) return;
            if (unknown.has(row.id)) throw new Error('这句有未核实的请求，请先在翻译工作台核对。');
            if (recovered.has(row.id)) {
              setCandidate(recovered.get(row.id)!);
              return;
            }
            await receipts.write(token, provider.model_id, [{ id: row.id }]);
            if (!active()) {
              await receipts.write(token, provider.model_id, []);
              return;
            }
          }
          const [result] = await translateLines(provider, language, scene,
            [{ id: 'L1', text: source, speaker, actor }], '', controller.signal, translationRules, new Map([['L1', intent]]));
          // Commit before releasing the language lock so another window can
          // plan against this result even when its graph is still unchanged.
          await receipts?.write(token, provider.model_id, [{ id: row.id, text: result.text }]);
          if (!active()) return;
          if (entry || useProjectStore.getState().settings.translationRules !== translationRules) setCandidate(result.text);
          else save(result.text);
        } finally { receipts?.close(); }
      });
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "翻译失败");
    } finally {
      useLineRequests.setState(s => ({ count: s.count - 1 }));
      if (request.current === controller) { request.current = null; setBusy(false); }
    }
  }
  return <div className="desk-translation">
    <div className="translation-source"><span>{source}</span>
      {canOmit && !entry?.locked && (omitted || !outdated) && !candidate &&
        <button type="button" disabled={busy || !source.trim()} aria-pressed={omitted}
          title={omitted ? '恢复此前的译稿' : '此语言播放时跳过本句，保留原稿'}
          onClick={() => edit.current(toggleOmission(line, language))}>
          {omitted ? '取消省略' : '省略本句'}
        </button>}
      {entry && !omitted && <button type="button" className="line-lock" aria-label={locked ? '解锁译文' : '锁定译文'}
        title={locked ? '解锁译文' : '锁定译文'} aria-pressed={locked} disabled={busy} onClick={toggleLock}>
        {locked ? <><LockKeyhole size={14}/>已锁定</> : <LockKeyholeOpen size={14}/>}
      </button>}
      {!locked && !outdated && entry?.text.trim() && <button type="button" aria-pressed={!!entry.confirmed}
        disabled={busy} onClick={() => save(entry.text, !entry.confirmed)}>
        {entry.confirmed ? "取消确认" : "确认译文"}
      </button>}
      {!locked && <button type="button" disabled={busy || !source.trim()} onClick={translate}
        aria-label={`${label}${entry ? "另译一版" : "翻译当前句"}`}>
        <Sparkles size={14}/>{busy ? "翻译中…" : entry ? "另译一版" : "翻译当前句"}
      </button>}
    </div>
    {outdated && <div className="desk-revision">
      <span>原文已改 · 旧文：{entry.source}</span>
      {!locked && <button type="button" onClick={() => save(entry.text)}>沿用译文</button>}
    </div>}
    {omitted ? <div className="desk-omission" role="status">{outdated ? '省略待复核，播放原文' : storyLanguages[language] + ' · 已省略'}</div> :
    <textarea readOnly={locked} rows={1} lang={language} aria-label={label + '译文'} placeholder={'输入' + storyLanguages[language] + '译文'}
      value={entry?.text ?? ''} onFocus={onSelect} onChange={event => save(event.currentTarget.value)} />}
    {!locked && <TranslationRulesPanel inline language={language} speaker={speaker} actor={actor} disabled={busy} intent={intent} onIntent={setIntent}/>}
    {!omitted && !!matches.length && <TranslationMemory inline matches={matches} language={language}
      blocked={locked || busy || !!candidate} onFill={setCandidate} />}
    {error && <span role="alert">{error}</span>}
    {!locked && candidate && <div className="translation-source"><span>{candidate}</span>
      <button type="button" onClick={() => save(candidate)}>采用</button>
      <button type="button" onClick={() => setCandidate("")}>舍弃</button>
    </div>}
  </div>;
}
