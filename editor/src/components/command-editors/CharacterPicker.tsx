import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { nanoid } from "nanoid";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { humanizeCharacterId } from "../../utils/exportScript";
import { RichSelect } from "../common/RichSelect";
import "./author-fields.css";

export function CharacterPicker({ value, onChange, label = "发言角色" }: {
  value: string; onChange: (id: string) => void; label?: string;
}) {
  const nodes = useEditorStore(s => s.nodes);
  const generation = useEditorStore(s => s.projectLoadGeneration);
  const names = useProjectStore(s => s.settings.characterDisplayNames);
  const rename = useProjectStore(s => s.setCharacterDisplayName);
  const [edit, setEdit] = useState<"new" | "rename" | null>(null);
  const [draft, setDraft] = useState("");
  const newButton = useRef<HTMLButtonElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<typeof edit>(null);
  const input = useRef<HTMLInputElement>(null);
  const previousValue = useRef(value);
  const [recent, setRecent] = useState<{generation:number; ids:string[]}>({generation, ids:[]});
  function choose(id: string) {
    if (id === value) return;
    // The last line mentioning an unnamed character may be this very line.
    // Keep it selectable here without writing a synthetic name to the project.
    if (value && !names[value]) setRecent(old => ({
      generation, ids: [...new Set([...(old.generation === generation ? old.ids : []), value])],
    }));
    onChange(id);
  }
  useLayoutEffect(() => {
    if (previousValue.current !== value) {
      previousValue.current = value;
      if (edit) {
        setEdit(null);
        return;
      }
    }
    if (edit) {
      input.current?.focus();
      input.current?.select();
    } else if (returnTo.current) {
      const target = returnTo.current === "new" ? newButton : renameButton;
      target.current?.focus({preventScroll:true});
      returnTo.current = null;
    }
  }, [edit, value]);
  const options = useMemo(() => {
    const ids = new Set(Object.keys(names));
    if (recent.generation === generation) for (const id of recent.ids) ids.add(id);
    for (const node of nodes) for (const item of node.data.scene?.commands ?? []) {
      if ((item.type === "dialog" || item.type === "sprite") && item.character_id) ids.add(item.character_id);
    }
    if (value) ids.add(value);
    const counts = new Map<string, number>();
    const list = [...ids].map(id => {
      const name = names[id]?.trim() || humanizeCharacterId(id);
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return {value:id, label:name};
    });
    const duplicates = new Map<string, number>();
    return list.map(item => {
      if (counts.get(item.label) === 1) return item;
      const index = (duplicates.get(item.label) ?? 0) + 1;
      duplicates.set(item.label, index);
      return {...item, label:`${item.label}（${index}）`};
    });
  }, [nodes, names, value, recent, generation]);
  const compact = options.length === 1 || (options.length <= 3 && options.every(item =>
    item.label.replace(/[^\x00-\x7F]/g, "xx").length <= (options.length === 3 ? 8 : 12)));
  const finish = () => {
    returnTo.current = edit;
    setEdit(null);
  };
  const commit = () => {
    if (!draft.trim() || !edit) return;
    const id = edit === "new" ? `char_${nanoid(12)}` : value;
    rename(id, draft);
    if (edit === "new") choose(id);
    finish();
  };
  return <section className="author-character">
    <div className="author-field-head"><strong>{label}</strong>
      {!edit && <button ref={newButton} type="button" onClick={() => { setDraft(""); setEdit("new"); }}>新建角色</button>}
    </div>
    {edit ? <div key="edit" className="author-character-edit" onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === "Escape") {
        e.stopPropagation(); e.preventDefault(); finish();
      } else if (e.key === "Enter" && e.target === input.current) {
        e.stopPropagation(); e.preventDefault(); commit();
      }
    }}>
      <div className="author-field-row">
        <input ref={input} aria-label="角色显示名" placeholder="输入角色名" maxLength={80} value={draft}
          onChange={e => setDraft(e.target.value)} />
        <button type="button" disabled={!draft.trim()} onClick={commit}>{edit === "new" ? "创建" : "保存"}</button>
        <button type="button" onClick={finish}>取消</button>
      </div>
      {edit === "rename" && <small>全工程同步改名，单句化名和隐藏设置保留。</small>}
    </div> : options.length > 0 && <div key="read" className="author-field-row author-character-read">
      {options.length === 1 && value ? <span className="author-character-name">{options[0].label}</span>
        : compact ? <div className="author-switch" role="group" aria-label={label}>
          {options.map(item => <button key={item.value} type="button" aria-pressed={value === item.value}
            onClick={() => choose(item.value)}>
            {options.length === 1 ? `选用 ${item.label}` : item.label}
          </button>)}
        </div>
        : <RichSelect variant="compact" ariaLabel={label} options={options} value={value}
            placeholder="选择角色" searchLabel="搜索角色" onChange={choose}/>}
      {value && <button ref={renameButton} type="button" onClick={() => {
        setDraft(names[value]?.trim() || humanizeCharacterId(value)); setEdit("rename");
      }}>改名</button>}
    </div>}
    {value && !edit && <details className="author-id" key={value}><summary>角色信息</summary>内部编号　<code>{value}</code></details>}
  </section>;
}
