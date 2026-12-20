import { ArrowLeft, ArrowRight, ChevronRight, Clapperboard, Flag, GitBranch, GitMerge, Link2, List, MapPin, Network, Play, Plus, Search, X } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import type { EditorNode } from "../../types/nodes";
import { sceneDisplayLabel } from "../../utils/displayNames";
import { sceneConnections, type SceneLink } from "../../utils/sceneConnections";

function titleOf(node: EditorNode) {
  return node.data.scene ? sceneDisplayLabel(node.data.scene) : node.data.label;
}

function excerpt(node: EditorNode) {
  const scene = node.data.scene;
  if (!scene) return node.data.description;
  const commands = scene.commands ?? [];
  const line = commands.find(c => (c.type === "dialog" || c.type === "narration") && c.text?.trim());
  return scene.summary?.trim() || (line && "text" in line ? line.text : "") || (commands.length ? `${commands.length} 个事件` : "空场景");
}

function ExtendScene({ nodeId, onSelect, count }: {
  nodeId: string; onSelect: (index: number) => void; count: number;
}) {
  const [mode, setMode] = useState<"next" | "branch">();
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const busy = useEditorStore(state => !!state.activeGeneration);
  const branch = mode === "branch";
  const cancel = () => { setMode(undefined); setFirst(""); setSecond(""); };
  if (!mode) return <div className="rail-extend">
    <button type="button" disabled={busy} onClick={() => setMode("next")}><Plus size={16} />后续场景</button>
    <button type="button" disabled={busy} onClick={() => setMode("branch")}><GitBranch size={16} />添加分支</button>
  </div>;
  return <form className="rail-create" onKeyDown={event => {
    if (event.key === "Escape") { event.stopPropagation(); cancel(); }
  }} onSubmit={event => {
    event.preventDefault();
    const editor = useEditorStore.getState();
    if (!editor.extendScene(nodeId, branch ? [first, second] : [first])) {
      editor.setNotice("无法新增，请检查当前节点的出口。", "warning");
      return;
    }
    if (branch) onSelect(count);
    cancel();
  }}>
    <strong>{branch ? "为两个选项各建一个场景" : "新建后续场景"}</strong>
    <input autoFocus required aria-label={branch ? "分支选项一" : "后续场景名称"} placeholder={branch ? "选项一" : "场景名称"}
      value={first} onChange={e => setFirst(e.target.value)} />
    {branch && <input required aria-label="分支选项二" placeholder="选项二" value={second} onChange={e => setSecond(e.target.value)} />}
    <div>
      <button type="button" onClick={cancel}>取消</button>
      <button type="submit" disabled={busy || !first.trim() || (branch && !second.trim())}>创建并连接</button>
    </div>
  </form>;
}

export function SceneNodeRail({ nodeId, onBack, onSelect }: {
  nodeId: string; onBack: () => void; onSelect: (index: number) => void;
}) {
  const nodes = useEditorStore(state => state.nodes);
  const edges = useEditorStore(state => state.edges);
  const select = useEditorStore(state => state.selectNode);
  const assets = useProjectStore(state => state.assetManifest);
  const graph = useMemo(() => sceneConnections(nodes, edges), [nodes, edges]);
  const [query, setQuery] = useState("");
  const [directory, setDirectory] = useState(false);
  const [connecting, setConnecting] = useState<SceneLink>();
  const busy = useEditorStore(state => !!state.activeGeneration);
  const filter = useRef<HTMLInputElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const node = nodes.find(n => n.id === nodeId)!;
  const scene = node.data.scene!;
  const incoming = graph.incoming.get(nodeId) ?? [];
  const direct = graph.outgoing.get(nodeId) ?? [];
  const next = direct.length === 1 && !direct[0].label ? direct[0].target : undefined;
  const gateway = next && ["choice", "condition", "loop"].includes(next.data.nodeKind) ? next : undefined;
  const outgoing = gateway ? graph.outgoing.get(gateway.id) ?? [] : direct;
  const branch = outgoing.length > 1 || !!gateway || scene.commands.some(c => c.type === "choice" || c.type === "conditional_jump");
  const background = scene.commands.find(c => c.type === "background" && c.background_id);
  const meta = background?.type === "background"
    ? assets.find(a => a.asset_type === (background.playback ? "video" : "background") && a.asset_id === background.background_id)?.metadata : undefined;
  const image = meta?.data_url ?? meta?.blob_url ?? meta?.url;
  const text = scene.commands.filter(c => c.type === "dialog" || c.type === "narration");
  const search = query.trim().toLocaleLowerCase();
  const pending = connecting && outgoing.find(link => link.source.id === connecting.source.id
    && link.choiceId === connecting.choiceId && !link.target);
  const showDirectory = directory || !!search || !!pending;
  const scenes = showDirectory ? nodes.filter(n => n.data.nodeKind === "scene" && n.data.scene &&
    `${n.data.scene.title} ${sceneDisplayLabel(n.data.scene)}`.toLocaleLowerCase().includes(search)) : [];
  useLayoutEffect(() => {
    if (!connecting && !search) current.current?.scrollIntoView({ block: "nearest" });
  }, [showDirectory, search, connecting]);
  useLayoutEffect(() => {
    if (connecting) filter.current?.focus();
  }, [connecting]);
  useLayoutEffect(() => {
    if (connecting && !pending) { setQuery(""); setConnecting(undefined); }
  }, [connecting, pending]);
  useLayoutEffect(() => {
    if (!showDirectory) main.current?.scrollIntoView({ block: "nearest" });
  }, [showDirectory]);

  function closeDirectory() {
    setDirectory(false);
    setQuery("");
    setConnecting(undefined);
  }
  function go(target: EditorNode) {
    if (pending?.choiceId) {
      const editor = useEditorStore.getState();
      if (editor.activeGeneration || editor.selectedNodeId !== nodeId || editor.nodes !== nodes || editor.edges !== edges) return;
      editor.connectNodes({ source: pending.source.id, sourceHandle: pending.choiceId, target: target.id, targetHandle: "default" });
      closeDirectory();
      return;
    }
    if (target.id === nodeId) { closeDirectory(); return; }
    select(target.id);
    if (target.data.nodeKind !== "scene") onBack();
  }
  function linkCard(link: SceneLink, i: number, previous: boolean) {
    const target = previous ? link.source : link.target;
    const label = target ? titleOf(target) : link.missing ? "目标已失效" : "未连接";
    const isScene = target?.data.nodeKind === "scene";
    const same = target?.id === nodeId;
    const summary = target && isScene ? excerpt(target) : "";
    const tags = [link.conditional && "有条件", link.fallback && (link.missing ? "目标已失效，沿用默认" : "沿用默认"), same && "回到本场景"].filter(Boolean);
    const caption = [link.label, ...tags].filter(Boolean).join(" · ");
    const name = [previous ? "来自" : "前往", caption, link.label !== label ? label : ""].filter(Boolean).join(" ");
    return <div key={i} className="rail-arm">
      <button type="button" className="rail-link" data-destination={target?.id} data-unlinked={!target} aria-label={name}
        title={[caption, label, summary].filter(Boolean).join("\n")} disabled={same || (!target && !gateway && link.event === undefined)}
        onClick={() => {
          if (target) go(target);
          else if (gateway) go(gateway);
          else if (link.event !== undefined) onSelect(link.event);
        }}>
        <span className="rail-link-copy">
          {caption && <span className="rail-path">{caption}</span>}
          {link.label !== label && <strong>{label}</strong>}
          {summary && <small>{summary}</small>}
        </span>
        {target && !same && <ChevronRight size={16} />}
        {!target && <span className="rail-missing">!</span>}
      </button>
      {!target && link.choiceId && link.choiceId !== "default" &&
        <button type="button" className="rail-connect" aria-label={`为${link.label}连接场景`} disabled={busy}
          onClick={() => setConnecting(link)}><Link2 size={14}/>连接场景</button>}
    </div>;
  }

  return <aside className="desk-scenes" aria-label="剧情节点" onKeyDown={e => {
    if (e.key === "Escape" && (showDirectory || query)) { e.stopPropagation(); closeDirectory(); }
  }}>
    <div className="rail-head">
      <button type="button" className="desk-back" onClick={onBack}><ArrowLeft size={17} />剧情总览</button>
      <button type="button" onClick={() => { if (showDirectory) closeDirectory(); else setDirectory(true); }}>
        {showDirectory ? <Network size={16}/> : <List size={16}/>}{showDirectory ? "节点" : "目录"}
      </button>
    </div>
    {pending && <strong className="rail-pick">为「{pending.label}」选择去向</strong>}
    <label className="desk-search"><Search size={16} />
      <input type="search" ref={filter} aria-label="搜索场景" placeholder="搜索场景" value={query}
        onChange={e => setQuery(e.target.value)} />
      {showDirectory && <button type="button" aria-label="回到当前节点" onClick={closeDirectory}><X size={15}/></button>}
    </label>
    {showDirectory ? <div className="desk-directory">
      {scenes.map((item, i) => {
        const chapter = item.data.scene!.chapter;
        const exits = graph.outgoing.get(item.id) ?? [];
        const via = exits.length === 1 ? exits[0].target : undefined;
        const routes = via && ["choice", "condition", "loop"].includes(via.data.nodeKind) ? graph.outgoing.get(via.id) ?? [] : exits;
        return <div key={item.id}>
          {(i === 0 || scenes[i - 1].data.scene?.chapter !== chapter) && <h3>{chapter == null ? "未分章" : `第 ${chapter} 章`}</h3>}
          <button type="button" aria-label={pending ? `连接到${titleOf(item)}` : titleOf(item)}
            disabled={!!pending && busy} title={`${titleOf(item)}\n${excerpt(item)}\n${item.data.scene!.scene_id}`}
            aria-current={item.id === nodeId ? "true" : undefined}
            ref={item.id === nodeId ? current : undefined} onClick={() => go(item)}>
            <Clapperboard size={16}/><span>{titleOf(item)}</span>
            {pending ? <small><Link2 size={14}/>连接</small> : routes.length > 1 && <small><GitBranch size={14}/>{routes.length}</small>}
          </button>
        </div>;
      })}
      {!scenes.length && <p>没有匹配的场景</p>}
    </div> : <div className="rail-map">
      {incoming.length === 1 && incoming[0].source.data.nodeKind === "start"
        ? <span className="rail-terminal"><Play size={13}/>入口</span>
        : incoming.length > 0 && <>
          <div className="rail-arms rail-in">{incoming.map((link, i) => linkCard(link, i, true))}</div>
          {incoming.length > 1 && <span className="rail-terminal"><GitMerge size={15}/>{incoming.length} 路汇合</span>}
        </>}
      {incoming.length > 0 && <div className="rail-stem" />}
      <article className="rail-current" aria-current="true" ref={main}>
        {image && !meta?.placeholder && (background?.type === "background" && background.playback
          ? <video src={image} muted playsInline preload="metadata" aria-hidden="true"
              onLoadedMetadata={e => {
                const video = e.currentTarget;
                video.hidden = false;
                video.currentTime = Math.min(background.playback?.start || 0, video.duration);
              }} onError={e => { e.currentTarget.hidden = true; }} />
          : <img src={image} alt="" onLoad={e => { e.currentTarget.hidden = false; }}
              onError={e => { e.currentTarget.hidden = true; }} />)}
        <div className="rail-detail">
          <div><span><MapPin size={13}/>{scene.chapter == null ? "未分章" : `第 ${scene.chapter} 章`}</span><span>{scene.commands.length} 个事件</span></div>
          <strong>{sceneDisplayLabel(scene)}</strong>
          {scene.summary && <p title={scene.summary}>{scene.summary}</p>}
          {text.length > 0 && <div className="rail-excerpt">{text.slice(0, 2).map((c, i) =>
            <span key={i}>{c.type === "dialog" ? `“${c.text}”` : c.text}</span>)}</div>}
        </div>
      </article>
      <div className="rail-stem" />
      {scene.is_ending && <span className="rail-terminal"><Flag size={15}/>结局</span>}
      {outgoing.length || gateway ? <>
          {gateway && <button type="button" className="rail-gateway" onClick={() => go(gateway)}>
            <GitBranch size={16}/>{titleOf(gateway)}<ArrowRight size={14}/></button>}
          {branch && <div className="rail-fork"><GitBranch size={16}/>{outgoing.length ? `${outgoing.length} 条分支` : "未设置选项"}</div>}
          <div className="rail-arms rail-out">{outgoing.map((link, i) => linkCard(link, i, false))}</div>
        </> : scene.commands.some(c => c.type === "choice")
          ? <button type="button" className="rail-gateway" onClick={() => onSelect(scene.commands.findIndex(c => c.type === "choice"))}>填写分支选项</button>
          : !scene.is_ending && <ExtendScene nodeId={nodeId} onSelect={onSelect} count={scene.commands.length}/>}
    </div>}
  </aside>;
}
