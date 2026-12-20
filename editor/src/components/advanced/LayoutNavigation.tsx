import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { listPersonalComponents, type PersonalComponentRecord } from "../../renpy/personalComponentLibrary";
import { Layers, Plus } from "lucide-react";
import type { UILayoutScreenId } from "../../../../shared/cartridge/uiSkin";
import { RichSelect } from "../common/RichSelect";
import "../../styles/layout-navigation.css";

export const pageNames: Record<UILayoutScreenId, string> = {
  title: "标题主页", player: "播放页", game_menu: "游戏菜单", save_load: "存档/读档",
  preferences: "选项", history: "历史", gallery: "画廊", about: "关于", help: "帮助",
};
const pages = ["title", "player", "game_menu", "save_load", "preferences", "history", "gallery", "about"] as const;

export function LayoutNavigation({ page, onPage, sharedMenu, onConfirm, children }: {
  page: UILayoutScreenId; onPage: (page: UILayoutScreenId) => void; sharedMenu: boolean;
  onConfirm?: () => void; children?: ReactNode;
}) {
  const options = pages.filter(id => id !== "game_menu" || sharedMenu).map(id => ({value: id as UILayoutScreenId | "confirm", label: pageNames[id]}));
  if (onConfirm) options.push({ value: "confirm", label: "确认提示" });
  return <div className="layout-navigation">
    <RichSelect<UILayoutScreenId | "confirm"> ariaLabel="布局页面" helpKey="layout.screen" value={page}
      options={options} onChange={id => id === "confirm" ? onConfirm?.() : onPage(id)} />
    {children}
  </div>;
}

/** Load only on demand; the personal library can include large image dependencies. */
export function PlayerPanelPicker({ onAdd }: { onAdd: (record: PersonalComponentRecord) => void }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PersonalComponentRecord[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let current = true;
    setError("");
    listPersonalComponents().then(records => {
      if (current) setItems(records.filter(record => record.definition.quickPanelLabel));
    }).catch(() => { if (current) setError("读取个人组件库失败，请重新展开。"); });
    return () => { current = false; };
  }, [open]);
  return <details className="layout-panel-picker" open={open} onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) setItems(undefined);
  }}>
    <summary>从个人库添加底栏面板</summary>
    {error && <p role="alert">{error}</p>}
    {!error && !items?.length && <small>{items ? "个人库中暂无底栏面板" : "正在读取…"}</small>}
    {items?.map(record => <button key={record.id} type="button" onClick={event => {
      try { onAdd(record); setOpen(false); setError(""); }
      catch (reason) { event.stopPropagation(); setError(reason instanceof Error ? reason.message : "添加失败。"); }
    }}><Plus size={14}/>{record.name}</button>)}
  </details>;
}

export function ComponentActions({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open]);
  return <div className="layout-create" ref={root} onKeyDownCapture={event => {
    if (event.key !== "Escape" || !open) return;
    event.stopPropagation(); event.preventDefault(); setOpen(false); trigger.current?.focus();
  }}>
    <div className="runtime-layout-component-heading">
      <strong className="runtime-layout-side-heading"><Layers size={15}/> 组件</strong>
      <button type="button" ref={trigger} aria-label="添加组件" aria-expanded={open} aria-controls={id}
        onClick={() => setOpen(value => !value)}><Plus size={15}/>添加</button>
    </div>
    <div className="layout-create-tray" id={id} data-open={open} ref={el => { if (el) el.inert = !open; }}
      onClick={e => { if ((e.target as Element).closest("button:enabled")) setOpen(false); }}>
      <div>{children}</div>
    </div>
  </div>;
}
