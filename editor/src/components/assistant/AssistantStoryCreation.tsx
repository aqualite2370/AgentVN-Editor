import { useEffect, useMemo, useRef, useState } from "react";
import { storyControlGroupLabel, type StoryControlGroup } from "../../../../shared/cartridge/storyControls";
import { previewStoryDraft } from "../../assistant/creationLocalTools";
import { findPreviewEntryPaths } from "../../utils/previewEntryPaths";
import { planStoryDraft, projectStoryCatalog, verifyStoryProposalImages, type StoryDraft, type StoryDraftContext, type StoryGroupMode, type StoryProposalScope } from "../../assistant/storyCreation";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { assertEditorProjectRevision, captureEditorProject, captureEditorProjectRevision, editorProjectOwner, ownsEditorProject } from "../../utils/editorProjectPersistence";
import { projectCreationAssetMime } from "../../assistant/projectAssetAuthorization";
import { stableSerialize } from "../../utils/stableSerialize";
import { storyApplicationPending } from "../../assistant/storyApplication";
import { readStoryProposal } from "../../assistant/storyCreation";

export interface StoryAuthorizationInput {
  context: StoryDraftContext;
  scope: StoryProposalScope;
  assetIds: string[];
  generation: number;
}

export function StoryCreationAuthorization({ disabled, onChange }: { disabled: boolean; onChange: (value?: StoryAuthorizationInput) => void }) {
  const nodes = useEditorStore(state => state.nodes);
  const assets = useProjectStore(state => state.assetManifest);
  const scenes = nodes.filter(node => node.data.scene);
  const [nodeId, setNodeId] = useState("");
  const [offsets, setOffsets] = useState<number[]>([]);
  const [destinations, setDestinations] = useState<string[]>([]);
  const [assetIds, setAssetIds] = useState<string[]>([]);
  const [variable, setVariable] = useState("");
  const [allowRead, setAllowRead] = useState(false);
  const [allowInitialize, setAllowInitialize] = useState(false);
  const [confirmationId, setConfirmationId] = useState("");
  const [status, setStatus] = useState("");
  const scene = scenes.find(node => node.id === nodeId)?.data.scene;
  const availableImages = assets.filter(asset => projectCreationAssetMime(asset));
  const confirmations = (scene?.commands ?? []).flatMap((command, commandIndex) => command.type === "choice"
    ? command.choices.flatMap(choice => {
      const targetEdge = useEditorStore.getState().edges.find(edge => edge.source === nodeId && edge.sourceHandle === choice.choice_id);
      const target = scenes.find(node => targetEdge ? node.id === targetEdge.target : node.data.scene?.scene_id === choice.target_scene_id);
      return target && target.id !== nodeId ? [{ id: `${commandIndex}:${choice.choice_id}`,
        nodeId: target.id, commandIndex, choiceId: choice.choice_id, label: `${choice.text} → ${target.data.scene?.title || target.data.label}` }] : [];
    }) : []);
  const invalidate = () => { onChange(undefined); setStatus(""); };
  const capture = () => {
    if (!scene || !offsets.length || offsets.length > 24 || destinations.length > 16 || assetIds.length > 16) {
      setStatus("请选择目标场景和 1–24 个插入点，目标场景和图片各最多 16 项。");
      return;
    }
    const variableKey = variable.trim();
    if (variableKey && (!/^[A-Za-z_][\w.]{0,119}$/.test(variableKey)
      || variableKey.split(".").some(part => !part || ["__proto__", "prototype", "constructor"].includes(part)))) {
      setStatus("变量名需要以字母或下划线开头，可使用点分隔。");
      return;
    }
    const anchors: StoryDraftContext["anchors"] = {};
    const scope: StoryProposalScope = { anchors: {}, destinations: {}, variable_write: Boolean(variableKey),
      variable_read: Boolean(variableKey && allowRead), variable_initialize: Boolean(variableKey && allowInitialize) };
    for (const [index, offset] of [...offsets].sort((a, b) => a - b).entries()) {
      const alias = `anchor-${index + 1}`;
      anchors[alias] = offset;
      const last = scene.commands[offset - 1];
      const next = scene.commands[offset];
      scope.anchors[alias] = `${last ? `在第 ${offset} 条 ${last.type}${last.type === "bgm" ? `（${last.action}）` : ""}之后` : "场景开头"}，${next ? `在 ${next.type} 之前` : "场景末尾"}`;
    }
    const destinationMap: Record<string, string> = {};
    for (const [index, id] of destinations.entries()) {
      const destination = scenes.find(node => node.data.scene?.scene_id === id)?.data.scene;
      if (!destination) continue;
      const alias = `scene-${index + 1}`;
      destinationMap[alias] = id;
      scope.destinations[alias] = `分支目标 ${index + 1}`;
    }
    const selectedConfirmation = allowRead && confirmations.find(item => item.id === confirmationId);
    const confirmation = selectedConfirmation ? {
      alias: `anchor-${offsets.length + 1}`, nodeId: selectedConfirmation.nodeId,
      commandIndex: selectedConfirmation.commandIndex, choiceId: selectedConfirmation.choiceId,
    } : undefined;
    if (confirmation) {
      if (offsets.length === 24) { setStatus("使用确认选项时，普通插入点最多 23 项。"); return; }
      anchors[confirmation.alias] = 0;
      scope.anchors[confirmation.alias] = "确认选项的目标场景开头，仅可插入判断跳转";
      scope.confirmation_anchor = confirmation.alias;
    }
    const snapshot = structuredClone(captureEditorProject());
    onChange({ scope, assetIds, generation: editorProjectOwner().generation, context: { project: snapshot, nodeId, anchors, destinations: destinationMap,
      assets: Object.fromEntries(assetIds.map((id, index) => [`project-asset-${index + 1}`, id])),
      variable: variableKey || undefined, allowRead: scope.variable_read, allowInitialize: scope.variable_initialize, confirmation } });
    setStatus("授权已确认。可发送剧情控件需求。");
  };
  return <fieldset className="assistant-story-auth" disabled={disabled}>
    <legend>本次剧情授权</legend>
    <label>目标场景<select data-help-key="assistant.story.scene" aria-label="目标场景" value={nodeId} onChange={event => {
      setNodeId(event.target.value); setOffsets([]); setConfirmationId(""); invalidate();
    }}><option value="">选择场景</option>{scenes.map(node => <option key={node.id} value={node.id}>{node.data.scene?.title || node.data.label}</option>)}</select></label>
    {scene && <label>插入点<select data-help-key="assistant.story.anchor" multiple aria-label="事件插入点" size={Math.min(6, scene.commands.length + 1)}
      value={offsets.map(String)} onChange={event => { setOffsets(Array.from(event.target.selectedOptions, item => Number(item.value))); invalidate(); }}>
      <option value="0">场景开头</option>{scene.commands.map((command, index) => <option key={index} value={String(index + 1)}>
        第 {index + 1} 条之后 · {command.type}{"text" in command && typeof command.text === "string" ? ` · ${command.text.slice(0, 36)}` : ""}
      </option>)}
    </select></label>}
    <details><summary>图片、变量与分支目标</summary>
      <label>工程图片<select data-help-key="assistant.story.images" multiple aria-label="授权剧情图片" value={assetIds} onChange={event => { setAssetIds(Array.from(event.target.selectedOptions, item => item.value)); invalidate(); }}>
        {availableImages.map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.metadata.display_name || asset.metadata.filename || "图片"}</option>)}
      </select></label>
      <label>允许写入的变量<input data-help-key="assistant.story.variable" aria-label="授权变量" value={variable} placeholder="例如 map.destination" onChange={event => { setVariable(event.target.value); invalidate(); }} /></label>
      <label><input data-help-key="assistant.story.allowRead" type="checkbox" checked={allowRead} disabled={!variable.trim()} onChange={event => { setAllowRead(event.target.checked); invalidate(); }} /> 允许条件读取</label>
      <label><input data-help-key="assistant.story.allowInitialize" type="checkbox" checked={allowInitialize} disabled={!variable.trim()} onChange={event => { setAllowInitialize(event.target.checked); invalidate(); }} /> 允许清空初始值</label>
      {allowRead && <label>分支目标<select data-help-key="assistant.story.destinations" multiple aria-label="授权分支目标" value={destinations} onChange={event => { setDestinations(Array.from(event.target.selectedOptions, item => item.value)); invalidate(); }}>
        {scenes.map(node => <option key={node.id} value={node.data.scene!.scene_id}>{node.data.scene!.title || node.data.label}</option>)}
      </select></label>}
      {allowRead && confirmations.length > 0 && <label>沿用现有确认选项<select data-help-key="assistant.story.confirmation" aria-label="授权确认选项" value={confirmationId}
        onChange={event => { setConfirmationId(event.target.value); invalidate(); }}>
        <option value="">继续时判定</option>
        {confirmations.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select></label>}
    </details>
    <button data-help-key="assistant.story.authorize" type="button" onClick={capture}>确认本次授权</button>
    {status && <p role="status">{status}</p>}
  </fieldset>;
}

export function StoryCreationReview({ draft, disabled, onApply, onQuery, onOpenLayout }: {
  draft: StoryDraft; disabled: boolean;
  onApply: (plan: ReturnType<typeof planStoryDraft>, key: string) => Promise<string>;
  onQuery: () => Promise<{ applied: boolean; message: string }>;
  onOpenLayout: (id: string) => void;
}) {
  const settings = useProjectStore(state => state.settings);
  const nodes = useEditorStore(state => state.nodes);
  const edges = useEditorStore(state => state.edges);
  const paths = useMemo(() => findPreviewEntryPaths(nodes, edges, draft.context.nodeId), [nodes, edges, draft.context.nodeId]);
  const catalog = useMemo(() => projectStoryCatalog({ ...draft.context.project, editor_settings: { ...settings } }), [draft, settings]);
  const reviewKey = `agentvn.story-review:${encodeURIComponent(draft.context.project.project_id)}:${draft.id}`;
  const [saved] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(reviewKey) ?? "null");
      if (!value) return undefined;
      readStoryProposal(value.controls, draft.context);
      return value as { included: number[]; assigned: Record<number, string>; groups: StoryControlGroup[]; controls: StoryDraft["controls"] };
    } catch { return undefined; }
  });
  const [included, setIncluded] = useState(() => saved?.included ?? draft.controls.map((_, index) => index));
  const [assigned, setAssigned] = useState<Record<number, string>>(saved?.assigned ?? {});
  const [newGroups, setNewGroups] = useState<StoryControlGroup[]>(saved?.groups ?? []);
  const [controls, setControls] = useState(saved?.controls ?? draft.controls);
  const [groupName, setGroupName] = useState("");
  const [groupMode, setGroupMode] = useState<StoryGroupMode>("overlay");
  const [theme, setTheme] = useState<"agentvn" | "renpy">("agentvn");
  const [focus, setFocus] = useState(0);
  const [showIndex, setShowIndex] = useState(0);
  const [pathId, setPathId] = useState("");
  const [status, setStatus] = useState("");
  const [provisional, setProvisional] = useState(false);
  const [checkedKey, setCheckedKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(false);
  const [waiting, setWaiting] = useState(() => storyApplicationPending(draft.context.project.project_id, draft.id));
  const host = useRef<HTMLDivElement>(null);
  const previewRevision = useRef(0);
  const groups = [...catalog.groups, ...newGroups.filter(group => !catalog.groups.some(item => item.id === group.id))];
  const isApplied = !waiting && (applied || catalog.controls.some(control => control.id.startsWith(`created_${draft.id}_`)));
  const choices = included.map(index => ({ index, group: groups.find(group => group.id === assigned[index]) }));
  const plan = (trial = false) => planStoryDraft({ ...draft, controls }, captureEditorProject(), choices, trial);
  const keyFor = (value: ReturnType<typeof plan>) => stableSerialize({ choices, pathId, profiles: value.profiles, script: value.script,
    assets: value.updated.asset_manifest });
  const invalidate = () => { ++previewRevision.current; setCheckedKey(""); host.current?.replaceChildren(); };
  useEffect(() => {
    try {
      localStorage.setItem(reviewKey, JSON.stringify({ included, assigned, groups: newGroups, controls }));
    } catch {
      setStatus("本机无法保存审核草稿。请保持工作台打开，避免丢失本次调整。");
    }
  }, [reviewKey, included, assigned, newGroups, controls]);
  const run = async (kind: "initial" | "inspect" | "check") => {
    if (kind !== "inspect") invalidate();
    else { ++previewRevision.current; host.current?.replaceChildren(); }
    const revision = previewRevision.current;
    const owner = editorProjectOwner();
    const owns = () => revision === previewRevision.current && host.current !== null
      && ownsEditorProject(owner) && owner.projectId === draft.context.project.project_id;
    setBusy(true);
    setStatus("正在播放隔离场景…");
    try {
      const candidate = plan(kind === "initial");
      const focused = included.includes(focus) ? focus : included[0];
      const result = await previewStoryDraft(candidate, owns, {
        host: kind === "inspect" ? host.current ?? undefined : undefined,
        themeFilter: kind === "inspect" ? theme : undefined,
        controlFilter: kind === "inspect" ? `created_${draft.id}_${focused}` : undefined,
        pathId, showIndex, allShows: kind === "check",
      });
      if (!owns()) return;
      const failed = result.filter(item => item.missing_images || item.clipped || item.blocked || !item.components);
      if (!result.length || failed.length) {
        const detail = failed.map(item => {
          const name = item.control === undefined ? "" : controls[item.control]?.name;
          const issue = item.blocked ? "按钮无法命中" : item.missing_images ? "缺图" : !item.components ? "控件未显示" : "内容裁切";
          return `${item.theme === "renpy" ? "Ren’Py" : "AgentVN"} · ${name} · ${issue}`;
        });
        setStatus(`预览未通过。${[...new Set(detail)].join("，")}。调整后再试。`);
        return;
      }
      const notes = [...candidate.warnings, ...(result.some(item => item.overflow) ? ["部分控件伸出画布，可在布局中调整。"] : []),
        ...(paths.length > 1 ? ["结果只适用于所选进入路线。"] : !paths.length && candidate.sceneId !== candidate.script.entry_scene_id
          ? ["本次从目标场景直接开始。实际进入路线未验证。"] : [])];
      if (kind === "initial") setProvisional(true);
      if (kind === "check") setCheckedKey(keyFor(candidate));
      setStatus([kind === "initial" ? "两套主题预览与检验通过。请选择所属组。" : "已检验实际 Runtime 画面。", ...notes].join(" "));
    } catch (error) { if (owns()) setStatus(error instanceof Error ? error.message : "预览未完成。"); }
    finally { if (owns()) setBusy(false); }
  };
  const apply = async () => {
    setBusy(true);
    let applyRequested = false;
    try {
      const baseline = captureEditorProjectRevision();
      const candidate = plan();
      if (keyFor(candidate) !== checkedKey) throw new Error("项目、分组或候选已变化。请重新检验后应用。");
      await verifyStoryProposalImages({ ...draft, controls }, candidate.updated.asset_manifest as Parameters<typeof verifyStoryProposalImages>[1], included);
      assertEditorProjectRevision(baseline);
      applyRequested = true;
      setStatus(await onApply(candidate, draft.id));
      setApplied(true);
    } catch (error) {
      if (!applyRequested) invalidate();
      setWaiting(storyApplicationPending(draft.context.project.project_id, draft.id));
      setStatus(error instanceof Error ? error.message : "保存结果未确认。请查询原应用记录。");
    }
    finally { setBusy(false); }
  };
  return <section className="assistant-story-review" aria-label="剧情控件审核" data-testid="assistant-story-review">
    <h4>剧情控件提案</h4>
    <div className="assistant-story-actions">
      {isApplied ? catalog.controls.some(control => control.id.startsWith(`created_${draft.id}_`))
        ? <button data-help-key="assistant.story.openLayout" type="button" onClick={() => onOpenLayout(catalog.controls.find(control => control.id.startsWith(`created_${draft.id}_`))!.id)}>在客户端布局中查看</button>
        : <p>原应用已保存。请重新打开当前工程查看控件。</p>
        : <><button data-help-key="assistant.story.preview" type="button" disabled={disabled || busy || waiting || !included.length} onClick={() => void run("initial")}>预览并检验候选</button>
          <button data-help-key="assistant.story.queryApplication" type="button" disabled={disabled || busy} onClick={() => {
            setBusy(true);
            void onQuery().then(result => {
              setApplied(result.applied); setWaiting(false); setStatus(result.message);
            }).catch(() => setStatus("未能查询原应用记录。")).finally(() => setBusy(false));
          }}>查询应用记录</button></>}
    </div>
    <div ref={host} className="assistant-story-preview-host" />
    <div className="assistant-story-candidates">
      {controls.map((control, index) => <article key={index}>
        <label><input data-help-key="assistant.creation.includeDraft" type="checkbox" checked={included.includes(index)} disabled={disabled || busy || waiting || isApplied} onChange={event => {
          invalidate(); setIncluded(values => event.target.checked ? [...values, index].sort((a, b) => a - b) : values.filter(value => value !== index));
        }} /> <strong>{control.name}</strong></label>
        <p>{control.text || "使用事件提供内容"}</p>
        {control.events.some(event => event.current_bgm) && <p>显示触发时的曲目，未播放时使用上述文字。</p>}
        <p>{control.click_value !== undefined ? `点击写入 ${draft.context.variable} = ${JSON.stringify(control.click_value)}` : "展示控件"}</p>
        <details><summary>事件与两套摆放</summary>
          <fieldset disabled={disabled || busy || waiting || isApplied}>
            {control.events.map((event, eventIndex) => {
              const updateEvent = (patch: Partial<typeof event>) => {
                invalidate();
                setControls(previous => previous.map((item, idx) => idx !== index ? item : {
                  ...item, events: item.events.map((entry, position) => position === eventIndex ? { ...entry, ...patch } : entry),
                }));
              };
              const action = { show: "显示", hide: "隐去", switch_group: "切组", branch: "条件跳转", initialize: "初始化变量" }[event.action];
              return <div className="assistant-story-event" key={eventIndex}>
                <label>{action}<select data-help-key="assistant.story.anchor" value={event.anchor} onChange={input => updateEvent({ anchor: input.target.value })}>
                  {Object.entries(draft.context.anchors).filter(([alias]) => alias !== draft.context.confirmation?.alias || event.action === "branch")
                    .map(([alias, offset]) => <option key={alias} value={alias}>
                    {alias === draft.context.confirmation?.alias ? "确认选项的目标场景开头" : offset ? `第 ${offset} 条后` : "场景开头"}
                  </option>)}
                </select></label>
                {event.action === "branch" && <p>点击后 → {draft.context.destinations[event.target!]} · 其他 → {event.fallback ? draft.context.destinations[event.fallback] : "继续"}</p>}
                {event.action === "show" && <>
                  <label>文字入场<select data-help-key="command.storyControl.textEffect" value={event.text_effect ?? "instant"} onChange={input => updateEvent({ text_effect: input.target.value as typeof event.text_effect })}>
                    <option value="instant">立即</option><option value="typewriter">打字机</option><option value="fade">渐显</option>
                  </select></label>
                  <label>文字时长（毫秒）<input data-help-key="command.storyControl.textTiming" type="number" min={0} max={10000} value={event.text_ms ?? 0}
                    onChange={input => updateEvent({ text_ms: Math.min(10000, Math.max(0, Math.round(Number(input.target.value)))) })} /></label>
                  {(control.image || control.background) && <label>图片渐显（毫秒）<input data-help-key="command.storyControl.imageTiming" type="number" min={0} max={10000} value={event.image_ms ?? 0}
                    onChange={input => updateEvent({ image_ms: Math.min(10000, Math.max(0, Math.round(Number(input.target.value)))) })} /></label>}
                  <label>停留（毫秒，留空为场景内常驻）<input data-help-key="command.storyControl.duration" type="number" min={1} max={86400000} value={event.hold_ms ?? ""}
                    onChange={input => updateEvent({ hold_ms: input.target.value ? Math.min(86400000, Math.max(1, Math.round(Number(input.target.value)))) : undefined })} /></label>
                </>}
                {(event.action === "show" || event.action === "hide") && <label>淡出（毫秒）<input data-help-key="command.storyControl.fadeTiming" type="number" min={0} max={10000} value={event.fade_ms ?? 0}
                  onChange={input => updateEvent({ fade_ms: Math.min(10000, Math.max(0, Math.round(Number(input.target.value)))) })} /></label>}
              </div>;
            })}
            {(["agentvn", "renpy"] as const).map(candidate => <div className="assistant-story-geometry" key={candidate}>
              <strong>{candidate === "agentvn" ? "AgentVN" : "Ren’Py"}</strong>
              {(["x", "y", "width", "height"] as const).map(field => <label key={field}>
                {{ x: "X", y: "Y", width: "宽", height: "高" }[field]} %
                <input type="number" min={field.length === 1 ? -20 : 2} max={120} step={0.1} value={control[candidate][field]}
                  onChange={event => {
                    const value = Math.min(120, Math.max(field.length === 1 ? -20 : 2, Number(event.target.value)));
                    invalidate();
                    setControls(previous => previous.map((item, idx) => idx === index
                      ? { ...item, [candidate]: { ...item[candidate], [field]: value } } : item));
                  }} />
              </label>)}
            </div>)}
          </fieldset>
        </details>
        {provisional && !isApplied && <label>所属组<select data-help-key="layout.storyControl.group" aria-label={`${control.name}所属组`} value={assigned[index] ?? ""} disabled={disabled || busy || waiting || !included.includes(index)}
          onChange={event => { invalidate(); setAssigned(previous => ({ ...previous, [index]: event.target.value })); }}>
          <option value="">选择所属组</option>{groups.map(group => <option key={group.id} value={group.id}>{storyControlGroupLabel(group)}</option>)}
        </select></label>}
      </article>)}
    </div>
    {provisional && !isApplied && !waiting && <>
      <div className="assistant-story-actions">
        <input aria-label="新组名称" value={groupName} maxLength={120} onChange={event => setGroupName(event.target.value)} placeholder="新组名称" />
        <select data-help-key="layout.storyControl.groupMode" aria-label="新组类型" value={groupMode} onChange={event => setGroupMode(event.target.value === "exclusive" ? "exclusive" : "overlay")}>
          <option value="overlay">同屏组</option><option value="exclusive">互斥组</option>
        </select>
        <button data-help-key="assistant.story.addDraftGroup" type="button" disabled={disabled || busy || !groupName.trim()} onClick={() => {
          invalidate(); setNewGroups(previous => [...previous, { id: `group_${crypto.randomUUID()}`, name: groupName.trim(), mode: groupMode }]); setGroupName("");
        }}>新建组</button>
      </div>
      <div className="assistant-story-actions">
        <select data-help-key="assistant.story.previewTheme" aria-label="试播主题" value={theme} onChange={event => { host.current?.replaceChildren(); setTheme(event.target.value === "renpy" ? "renpy" : "agentvn"); }}>
          <option value="agentvn">AgentVN</option><option value="renpy">Ren’Py</option>
        </select>
        <select aria-label="试播控件" value={included.includes(focus) ? focus : included[0]} onChange={event => {
          setFocus(Number(event.target.value));
          setShowIndex(0);
        }}>
          {included.map(index => <option key={index} value={index}>{draft.controls[index].name}</option>)}
        </select>
        {paths.length > 1 && <select data-help-key="assistant.story.previewRoute" aria-label="预览进入路线" value={pathId} disabled={busy} onChange={event => {
          invalidate(); setPathId(event.target.value);
        }}>
          <option value="">第一条进入路线</option>
          {paths.map(path => <option key={path.id} value={path.id}>{path.label}</option>)}
        </select>}
        {(controls[included.includes(focus) ? focus : included[0]]?.events.filter(event => event.action === "show").length ?? 0) > 1 &&
          <select data-help-key="assistant.story.previewEvent" aria-label="试播显示事件" value={showIndex} onChange={event => setShowIndex(Number(event.target.value))}>
            {controls[included.includes(focus) ? focus : included[0]].events.filter(event => event.action === "show").map((_, index) =>
              <option key={index} value={index}>第 {index + 1} 次显示</option>)}
          </select>}
        <button data-help-key="assistant.story.previewGroup" type="button" disabled={disabled || busy || !choices.length || choices.some(choice => !choice.group)} onClick={() => void run("inspect")}>试播所选组</button>
        <button data-help-key="assistant.story.recheck" type="button" disabled={disabled || busy || !choices.length || choices.some(choice => !choice.group)} onClick={() => void run("check")}>复检两套主题</button>
        <button data-help-key="assistant.story.apply" type="button" disabled={disabled || busy || !checkedKey} onClick={() => void apply()}>审核并应用 {included.length} 项</button>
      </div>
    </>}
    {status && <p role="status">{status}</p>}
    <p className="assistant-story-note">插入事件会改变后续序号。已发行工程需要用旧版存档核对读回位置。</p>
  </section>;
}
