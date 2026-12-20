import { useEffect, useMemo, useState } from "react";
import type { StoryControlCommand, StoryControlContent } from "../../../../shared/cartridge/storyControls";
import { resolveStoryControlContent, sampleStoryControl, storyControlCommandError, storyControlEffects, storyTextGlyphs } from "../../../../shared/cartridge/storyControls";
import { useProjectStore } from "../../store/projectStore";
import { backendClient } from "../../api/backendClient";
import { AssetPicker } from "../common/AssetPicker";
import { RichSelect } from "../common/RichSelect";
import { NumberInput } from "../common/NumberInput";

const choices = (items: Array<[string, string]>) => items.map(([value, label]) => ({ value, label }));
export const storyImages = ["ui", "background", "sprite", "portrait", "other"] as const;

export function StoryControlImages({ content, onChange, inherit = false }: {
  content?: StoryControlContent;
  onChange: (content: StoryControlContent) => void;
  inherit?: boolean;
}) {
  return <>{(["imageAssetId", "backgroundAssetId"] as const).map((key) => {
    const foreground = key === "imageAssetId";
    const label = foreground ? "前景图片" : "背景图片";
    return <div key={key}>
      <AssetPicker label={label} field={key} value={content?.[key] || ""} allowedTypes={[...storyImages]}
        emptyLabel={inherit && content?.[key] === undefined ? "沿用布局" : "无图片"}
        helpKey={foreground ? "command.storyControl.foreground" : "command.storyControl.background"}
        onChange={id => onChange({ ...content, [key]: id || null })} />
      {inherit && <RichSelect ariaLabel={`${label}来源`} helpKey="command.storyControl.imageSource" value={content?.[key] === undefined ? "layout" : content[key] ? "custom" : "none"}
        options={choices([["layout", "沿用布局"], ["none", "清空图片"], ...(content?.[key] ? [["custom", "使用所选图片"] as [string, string]] : [])])}
        onChange={mode => {
          const next = { ...content };
          if (mode === "layout") delete next[key];
          if (mode === "none") next[key] = null;
          onChange(next);
        }} />}
    </div>;
  })}</>;
}

function Milliseconds({ label, helpKey, value, set, max = 10000, min = 0 }: {
  label: string; helpKey: string; value: number; set: (value: number) => void; max?: number; min?: number;
}) {
  return <label>{label}<NumberInput aria-label={label} data-help-key={helpKey} type="number" value={value} min={min} max={max} step={1}
    onChange={event => {
      const number = Number(event.target.value);
      if (Number.isFinite(number)) set(Math.min(max, Math.max(min, Math.round(number))));
    }} /></label>;
}

export function StoryControlCommandEditor({ command, onChange }: {
  command: StoryControlCommand; onChange: (command: StoryControlCommand) => void;
}) {
  const catalog = useProjectStore(state => state.settings.runtimeUILayout?.storyControls);
  const assets = useProjectStore(state => state.assetManifest);
  const active = command.action !== "switch_group" ? catalog?.controls.find(control => control.id === command.controlId) : undefined;
  const issue = storyControlCommandError(command, catalog, true);
  const [trial, setTrial] = useState<{ startedAt: number; reducedMotion: boolean }>();
  const [trialTime, setTrialTime] = useState(0);
  const show = command.action === "show" ? command : undefined;
  const content = resolveStoryControlContent(active?.content, show?.content);
  const text = show?.textSource === "current_bgm" ? "示例：当前播放的音乐" : content.text ?? "";
  const effects = show && storyControlEffects(show, { ...content, text }, trial?.reducedMotion ?? false);
  const trialEntry = effects ? Math.max(effects.textMs, effects.imageMs) : 0;
  const trialExit = effects?.holdMs === undefined ? undefined : trialEntry + effects.holdMs;
  const trialLength = trialExit === undefined ? trialEntry : trialExit + effects!.fadeOutMs;
  useEffect(() => {
    if (!trial) return;
    let handle: number;
    let exitTimer: number | undefined;
    const tick = (now: number) => {
      setTrialTime(now);
      const elapsed = now - trial.startedAt;
      if (elapsed >= trialLength) return;
      if (trialExit !== undefined && elapsed >= trialEntry && elapsed < trialExit) {
        exitTimer = window.setTimeout(() => { handle = requestAnimationFrame(tick); }, trialExit - elapsed);
      } else handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(handle); window.clearTimeout(exitTimer); };
  }, [trial, trialEntry, trialExit, trialLength]);
  const update = (next: StoryControlCommand) => { setTrial(undefined); onChange(next); };
  const source = textSourceValue(show);
  const imageUrl = (id?: string | null) => {
    const asset = assets.find(asset => asset.asset_id === id);
    const url = asset?.metadata.data_url ?? asset?.metadata.blob_url ?? asset?.metadata.url;
    return url ? backendClient.resolveProjectAssetUrl(url) : undefined;
  };
  const glyphs = useMemo(() => storyTextGlyphs(text), [text]);
  const frame = trial && effects ? sampleStoryControl({ ...effects, startedAt: trial.startedAt }, trialTime) : undefined;
  const backgroundUrl = imageUrl(content.backgroundAssetId);
  const foregroundUrl = imageUrl(content.imageAssetId);

  return <div className="form-grid story-control-command-form" data-testid="story-control-command">
    <label>控件操作<RichSelect ariaLabel="控件操作" helpKey="command.storyControl.action" value={command.action}
      options={choices([["show", "显示或更新控件"], ["hide", "隐藏控件"], ["switch_group", "切换控件组"]])}
      onChange={action => {
        if (action === "switch_group") update({ type: "story_control", action, groupId: catalog?.groups[0]?.id ?? "" });
        else update({ type: "story_control", action: action === "hide" ? "hide" : "show",
          controlId: command.action === "switch_group" ? catalog?.controls[0]?.id ?? "" : command.controlId });
      }} /></label>
    {command.action === "switch_group" ? <label>目标组<RichSelect ariaLabel="目标组" helpKey="command.storyControl.group" value={command.groupId}
      searchLabel="搜索目标组"
      options={(catalog?.groups ?? []).filter(group => group.mode !== "overlay").map(group => ({ value: group.id, label: group.name }))}
      onChange={groupId => update({ ...command, groupId })} /></label>
      : <label>目标控件<RichSelect helpKey="command.storyControl.target" ariaLabel="目标控件" value={command.controlId}
        searchLabel="搜索目标控件或分组"
        options={[{ value: "", label: "选择控件" }, ...(catalog?.controls ?? []).map(control => ({
          value: control.id, label: `${catalog?.groups.find(group => group.id === control.groupId)?.name ?? ""} / ${control.name}`,
        }))]} onChange={controlId => update({ ...command, controlId })} /></label>}
    {show && <>
      <label>文字来源<RichSelect ariaLabel="文字来源" helpKey="command.storyControl.textSource" value={source}
        options={choices([["layout", "沿用布局"], ["custom", "输入文字"], ["current_bgm", "当前播放音乐"], ["clear", "清空文字"]])}
        onChange={value => update({ ...show, textSource: value === "current_bgm" ? value : undefined,
          content: { ...show.content, text: value === "custom" ? show.content?.text ?? "" : value === "clear" ? null : undefined },
        })} /></label>
      {source === "custom" && <label className="story-control-command-text">控件文字<textarea data-help-key="command.storyControl.customText" aria-label="控件文字" rows={2} maxLength={4000} value={show.content?.text ?? ""}
        onChange={event => update({ ...show, content: { ...show.content, text: event.target.value } })} /></label>}
      <details className="story-control-command-media">
        <summary>前景与背景图片</summary>
        <div className="story-control-command-media-fields">
          <StoryControlImages content={show.content} inherit onChange={content => update({ ...show, content })} />
        </div>
      </details>
      <label>文字入场<RichSelect ariaLabel="文字入场" helpKey="command.storyControl.textEffect" value={show.textEffect ?? "instant"}
        options={choices([["instant", "立即"], ["typewriter", "打字机"], ["fade", "淡入"]])}
        onChange={value => update({ ...show, textEffect: value as typeof show.textEffect })} /></label>
      {show.textEffect && show.textEffect !== "instant" && <Milliseconds label="文字入场（毫秒）" helpKey="command.storyControl.textTiming" value={show.textDurationMs ?? 220}
        set={textDurationMs => update({ ...show, textDurationMs })} />}
      <label>图片入场<RichSelect helpKey="command.storyControl.imageEffect" ariaLabel="图片入场" value={show.imageEffect ?? "instant"}
        options={choices([["instant", "立即"], ["fade", "淡入"]])}
        onChange={value => update({ ...show, imageEffect: value as typeof show.imageEffect })} /></label>
      {show.imageEffect === "fade" && <Milliseconds label="图片入场（毫秒）" helpKey="command.storyControl.imageTiming" value={show.imageDurationMs ?? 220}
        set={imageDurationMs => update({ ...show, imageDurationMs })} />}
      <label>显示时长<RichSelect ariaLabel="显示时长" helpKey="command.storyControl.duration" value={show.durationMs === undefined ? "scene" : "timer"}
        options={choices([["scene", "直到场景结束"], ["timer", "定时显示"]])}
        onChange={value => update({ ...show, durationMs: value === "timer" ? 5000 : undefined })} /></label>
      {show.durationMs !== undefined && <Milliseconds label="完整显示时长（毫秒）" helpKey="command.storyControl.duration" value={show.durationMs}
        min={1} max={86400000} set={durationMs => update({ ...show, durationMs })} />}
      <label>点击交互<RichSelect ariaLabel="点击交互" helpKey="command.storyControl.interactive" value={show.interactive === undefined ? "inherit" : show.interactive ? "on" : "off"}
        options={choices([["inherit", "沿用布局"], ["off", "本次关闭"], ...(active?.click ? [["on", "本次开启"] as [string, string]] : [])])}
        onChange={value => update({ ...show, interactive: value === "inherit" ? undefined : value === "on" })} /></label>
    </>}
    {command.action !== "switch_group" && <Milliseconds label="离场淡出（毫秒）" helpKey="command.storyControl.fadeTiming" value={command.fadeOutMs ?? 0}
      set={fadeOutMs => update({ ...command, fadeOutMs })} />}
    {issue && <p className="field-note" role="status">{catalog ? issue : "请先在客户端布局的播放页添加控件。"}</p>}
    {show && active && <div className="story-control-trial">
      <button type="button" data-help-key="command.storyControl.trial" onClick={() => {
        const startedAt = performance.now();
        setTrialTime(startedAt);
        setTrial({ startedAt, reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches });
      }}>试播控件</button>
      {frame && <div className="story-control-sample" style={{ opacity: frame.visible ? frame.opacity : 0 }} aria-hidden={!frame.visible}>
        {backgroundUrl && <img className="story-control-sample-background" src={backgroundUrl} alt="" style={{ opacity: frame.imageOpacity }} />}
        {foregroundUrl && <img src={foregroundUrl} alt="" style={{ opacity: frame.imageOpacity }} />}
        <span style={{ opacity: effects?.textEffect === "fade" ? frame.textProgress : 1 }}>
          {effects?.textEffect === "typewriter" ? glyphs.slice(0, Math.floor(glyphs.length * frame.textProgress)).join("") : text}
        </span>
      </div>}
    </div>}
  </div>;
}

function textSourceValue(command?: Extract<StoryControlCommand, { action: "show" }>) {
  if (command?.textSource) return command.textSource;
  if (command?.content?.text === null) return "clear";
  return command?.content?.text === undefined ? "layout" : "custom";
}
