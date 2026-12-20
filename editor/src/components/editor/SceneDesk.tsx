import { indexConfirmed } from './translationMemory';
import { activeEntry, isOmitted, type StoryLanguage } from '../../../../shared/cartridge/storyTranslations';
import { choiceRuntimeText } from '../../utils/choiceText';
import { LineTranslation } from './LineTranslation';
import { Clapperboard, GitBranch, MessageSquare, Play, Plus, Text } from "lucide-react";
import { RichSelect } from "../common/RichSelect";
import { collectLines, useWritingLanguage, writingOptions } from "./storyTranslation";
import { useMemo, useLayoutEffect, useRef, useState } from "react";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import type { SceneBeat } from "../../types/scene";
import { commandLabels, commandSummary, defaultCommand } from "../../utils/commandTools";
import { humanizeCharacterId } from "../../utils/exportScript";
import { InspectorPanel } from "./InspectorPanel";
import { SceneNodeRail } from "./SceneNodeRail";
import { DialogTextLengthHint } from "../command-editors/DialogTextLengthHint";
import { useSceneAnchor } from "../../animation/sceneAnchor";

export function SceneDesk({ nodeId, scene, onBack, onPreview }: {
  nodeId: string;
  scene: SceneBeat;
  onBack: () => void;
  onPreview: (index: number, anchor: HTMLButtonElement) => void;
}) {
  const generation = useEditorStore(state => state.projectLoadGeneration);
  const assets = useProjectStore(state => state.assetManifest);
  const names = useProjectStore(state => state.settings.characterDisplayNames);
  const { commands } = scene;
  const language = useWritingLanguage(state => state.generation === generation ? state.code : '');
  const memoryNodes = useEditorStore(s => language ? s.nodes : undefined);
  const memory = useMemo(() => {
    if (!language || !memoryNodes) return;
    const rows = collectLines(memoryNodes, names);
    return { byLine: new Map(rows.map(row => [row.original, row])), confirmed: indexConfirmed(rows, language) };
  }, [memoryNodes, names, language]);
  const setLanguage = (code: StoryLanguage | '') => useWritingLanguage.setState({ generation, code });
  const missing = language && commands.reduce((count, item) => {
    if (item.type === 'choice') return count + item.choices.filter((c, j) => !activeEntry({ ...c, text: choiceRuntimeText(c, j) }, language)).length;
    return count + Number((item.type === 'dialog' || item.type === 'narration') && !activeEntry(item, language) && !isOmitted(item, language));
  }, 0);
  const [workbenchSlot, setWorkbenchSlot] = useState<HTMLSpanElement | null>(null);
  const [selection, setSelection] = useState(() => ({
    index: Math.max(0, commands.findIndex(item => item.type === "dialog" || item.type === "narration")),
    revision: 0,
  }));
  const index = Math.min(selection.index, commands.length - 1);
  const active = commands[index];
  useLayoutEffect(() => {
    if (!active) return;
    const current = { generation, nodeId, scene, index };
    useSceneAnchor.setState({ current });
    return () => {
      if (useSceneAnchor.getState().current === current) useSceneAnchor.setState({ current: undefined });
    };
  }, [active, generation, nodeId, scene, index]);
  const list = useRef<HTMLDivElement>(null);
  const addedLine = useRef<number | null>(null);
  const typing = useRef<{
    line: number; caret: number; scene: SceneBeat; kind: string;
    history: ReturnType<typeof useEditorStore.getState>["graphHistory"];
  } | null>(null);

  function choose(next: number) {
    setSelection(previous => ({ index: next, revision: previous.revision + 1 }));
  }

  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-event="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  useLayoutEffect(() => {
    const line = addedLine.current;
    if (line === null) return;
    addedLine.current = null;
    const field = list.current?.querySelector<HTMLTextAreaElement>(`[data-event="${line}"] textarea`);
    field?.focus({ preventScroll: true });
    field?.select();
    field?.scrollIntoView({ block: "nearest" });
  }, [commands.length]);

  function commit(next: SceneBeat["commands"], edit?: { line: number; caret: number; kind: string }) {
    const editor = useEditorStore.getState();
    if (editor.projectLoadGeneration !== generation || editor.selectedNodeId !== nodeId
      || editor.nodes.find(node => node.id === nodeId)?.data.scene !== scene) return;
    // Editing text cannot remove choice handles or change connections.
    const previous = typing.current;
    const sameRun = edit && previous && previous.scene === scene && edit.line === previous.line
      && edit.kind === previous.kind && edit.caret === previous.caret + (edit.kind === "insertText" ? 1 : -1);
    const updated = { ...scene, commands: next };
    editor.updateNodeData(nodeId, { scene: updated }, sameRun ? previous.history : undefined);
    typing.current = edit ? { ...edit, scene: updated, history: useEditorStore.getState().graphHistory } : null;
  }

  function append(type: "dialog" | "narration") {
    const speaker = commands[index];
    const lastSpeaker = [...commands].reverse().find(item => item.type === "dialog");
    const command = defaultCommand(type, speaker?.type === "dialog" ? speaker.character_id
      : lastSpeaker?.type === "dialog" ? lastSpeaker.character_id : Object.keys(names)[0]);
    const last = commands[commands.length - 1];
    const at = last?.type === "choice" || last?.type === "jump" ? commands.length - 1 : commands.length;
    addedLine.current = at;
    choose(at);
    commit([...commands.slice(0, at), command, ...commands.slice(at)]);
  }

  return <>
    <SceneNodeRail nodeId={nodeId} onBack={onBack} onSelect={choose}/>
    <section className="desk-script" aria-label="场景剧本">
      <header>
        <h2>{scene.title || "未命名场景"}</h2>
        <RichSelect className="desk-language" variant="compact" ariaLabel="剧本语言"
          value={language} options={writingOptions} onChange={setLanguage} />
        {language ? <small role="status">{missing ? missing + ' 条待译' : '已译完'}</small> : (active?.type === "dialog" || active?.type === "narration") &&
          <DialogTextLengthHint id="active-line-length" text={active.text} />}
        <span className="command-workbench-launcher" ref={setWorkbenchSlot} />
        <button type="button" onClick={() => append("narration")}><Plus size={15} />旁白</button>
        <button type="button" onClick={() => append("dialog")}><Plus size={15} />对白</button>
      </header>
      <div ref={list} className="desk-lines">
        {commands.map((item, i) => {
          const text = item.type === "dialog" || item.type === "narration";
          const label = item.type === "dialog"
            ? names[item.character_id]?.trim() || humanizeCharacterId(item.character_id) || "角色"
            : commandLabels[item.type];
          const Icon = item.type === "dialog" ? MessageSquare : text ? Text
            : item.type === "choice" || item.type === "conditional_jump" ? GitBranch : Clapperboard;
          const mediaId = item.type === "background" ? item.background_id : item.type === "show_image"
            ? item.image_id : item.type === "video" ? item.video_id : undefined;
          const media = mediaId && assets.find(a => a.asset_id === mediaId);
          return <div key={`${i}:${item.type}`} className="desk-line" data-event={i} data-active={i === index}>
            <span className="desk-number">{String(i + 1).padStart(2, "0")}</span>
            <button type="button" className="desk-speaker" title={label} onClick={() => choose(i)}>
              <Icon size={16} /><span>{label}</span>
              {item.type === "dialog" && item.speaker_mode && <small title={item.speaker_mode === "hidden" ? "姓名已隐藏" : item.speaker_alias}>
                {item.speaker_mode === "hidden" ? "隐" : "化"}</small>}
            </button>
            {text ? <>
              {language ? <LineTranslation memory={memory} key={language} line={item} language={language} label={`第 ${i + 1} 条`}
                scene={scene.title} speaker={label} actor={item.type === 'dialog' ? item.character_id : undefined}
                onSelect={() => choose(i)} onEdit={translations => commit(commands.map((other, j) =>
                  i === j ? { ...item, translations } : other))} /> : <textarea aria-label={`第 ${i + 1} 条${item.type === "dialog" ? "对白" : "旁白"}`}
                data-help-key={item.type === "dialog" ? "command.dialog.text" : "command.narration.text"}
                aria-describedby={i === index ? "active-line-length" : undefined}
                rows={1} value={item.text} placeholder="输入正文" onFocus={() => choose(i)}
                onBlur={() => { typing.current = null; }}
                onChange={event => {
                  const { value, selectionStart } = event.currentTarget;
                  const { inputType, isComposing } = event.nativeEvent as InputEvent;
                  const delta = value.length - item.text.length;
                  const single = !isComposing && ((inputType === "insertText" && delta === 1)
                    || (inputType === "deleteContentBackward" && delta === -1));
                  commit(commands.map((other, j) => i === j ? { ...item, text: value } : other),
                    single ? { line: i, caret: selectionStart, kind: inputType } : undefined);
                }} />}
              <button type="button" className="desk-play" title="从这句预览" aria-label={`从第 ${i + 1} 条预览`}
                onClick={event => { choose(i); onPreview(i, event.currentTarget); }}><Play size={16} />{i === index && <span>从这句预览</span>}</button>
            </> : language && item.type === 'choice' ? <div className="desk-choice-translations">
              {item.choices.map((choice, j) => <LineTranslation memory={memory} key={`${language}:${choice.choice_id}`} language={language}
                label={`第 ${i + 1} 条选项 ${j + 1}`} line={choice} source={choiceRuntimeText(choice, j)}
                scene={scene.title} speaker="选项"
                onSelect={() => choose(i)} onEdit={translations => commit(commands.map((other, k) => i === k
                  ? { ...item, choices: item.choices.map((c, n) => j === n ? { ...c, translations } : c) } : other))} />)}
            </div> : <><button type="button" className="desk-event" onClick={() => choose(i)}>
              {media ? (item.type === "show_image" && item.image_display_name?.trim()) || media.metadata.display_name
                || media.metadata.filename || media.asset_id : commandSummary(item,
                  item.type === "sprite" ? names[item.character_id] || humanizeCharacterId(item.character_id) : undefined)}
            </button>
            {item.type === "show_image" && <button type="button" className="desk-play" title="预览展示媒体"
              aria-label={`从第 ${i+1} 条预览`} onClick={event=>{choose(i);onPreview(i,event.currentTarget)}}>
              <Play size={16}/>{i===index && <span>预览展示</span>}</button>}</>}
          </div>;
        })}
        {!commands.length && <p>添加旁白或对白，开始这个场景。</p>}
      </div>
    </section>
    <InspectorPanel desk={{ index, revision: selection.revision, onSelect: choose, workbenchSlot }} />
  </>;
}
