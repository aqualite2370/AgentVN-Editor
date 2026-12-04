import { NumberInput } from "../common/NumberInput";
import { useState } from "react";
import type { UILayoutComponentStyle, UISkinLayout } from "../../../../shared/cartridge/uiSkin";
import {
  CONFIRMATION_AUTHOR_RECT, CONFIRMATION_COPY_DEFAULTS, confirmationCopyLimit, constrainConfirmationRect, updateConfirmationLayout,
  type ConfirmationKind, type ConfirmationLayout, type ConfirmationPreviewKind,
} from "../../../../shared/cartridge/confirmationLayout";
import type { AssetRef } from "../../types/assets";
import { RenpyRuntimePreview } from "./RenpyRuntimePreview";
import { RenpyButtonRoleEditor } from "./RenpyButtonRoleEditor";
import { RichSelect } from "../common/RichSelect";
import "./confirmation-layout-editor.css";
import { ControlPresentationEditor } from "./ControlPresentationEditor";
import { RenpyControlAppearanceEditor } from "./RenpyControlAppearanceEditor";
import type { ControlPresentationSource } from "../../../../shared/cartridge/controlPresentation";

type Region = "panelStyle" | "titleStyle" | "textStyle";
const copyLabels: Record<string, string> = {
  title: "标题", body: "正文", cancel: "取消按钮", confirm: "确认按钮",
  retry: "重试保存按钮", returnToSave: "返回重存按钮", discard: "放弃保存按钮",
};
const confirmationChoices: Array<{ value: ConfirmationKind; label: string }> = [
  { value: "exit", label: "退出游戏" }, { value: "quickLoad", label: "快读" },
  { value: "deleteSave", label: "删除存档" }, { value: "discardExit", label: "二次放弃保存" },
];

export function ConfirmationLayoutEditor({ draft, previewDraft = draft, assets, mobile, onChange, onAssets, onPages }: {
  draft: UISkinLayout; assets: AssetRef[]; mobile: boolean;
  previewDraft?: UISkinLayout; onAssets?: (assets: AssetRef[]) => void;
  onChange: (layout: UISkinLayout) => void; onPages: () => void;
}) {
  const [region, setRegion] = useState<Region>("panelStyle");
  const [kind, setKind] = useState<ConfirmationKind>("exit");
  const [exitPreview, setExitPreview] = useState<ConfirmationPreviewKind>("exit");
  const [resetPending, setResetPending] = useState(false);
  const config = draft.confirmationLayout ?? {};
  const rect = config.rect ?? CONFIRMATION_AUTHOR_RECT;
  const style = config[region] ?? {};
  const presentationKey = ({ panelStyle: "panelPresentation", titleStyle: "titlePresentation", textStyle: "textPresentation" } as const)[region];
  const control = { component_id: `confirmation_${region}`, component_type: "about_panel" as const,
    style, presentation: config[presentationKey] };
  const setPresentation = (source?: ControlPresentationSource) => {
    const next = { ...config };
    if (source) next[presentationKey] = source; else delete next[presentationKey];
    update(next);
  };
  const patchStyle = (patch: Partial<UILayoutComponentStyle>) => {
    const nextStyle = Object.fromEntries(Object.entries({ ...style, ...patch }).filter(([, value]) => value !== undefined));
    const next = { ...config };
    if (Object.keys(nextStyle).length) next[region] = nextStyle;
    else delete next[region];
    update(next);
  };
  const update = (value: ConfirmationLayout) => onChange(updateConfirmationLayout(draft, value));
  const copyFields: Record<string, string> = config.copy?.[kind] ?? {};
  function updateCopy(field: string, value: string) {
    const fields = { ...copyFields };
    if (value.trim()) fields[field] = value;
    else delete fields[field];
    const copy = { ...config.copy };
    if (Object.keys(fields).length) copy[kind] = fields;
    else delete copy[kind];
    const next = { ...config };
    if (Object.keys(copy).length) next.copy = copy;
    else delete next.copy;
    update(next);
  }
  const setStyle = (key: keyof UILayoutComponentStyle, value: string | number | undefined) => {
    const nextStyle = { ...style, [key]: value };
    if (value === undefined) delete nextStyle[key];
    const next = { ...config };
    if (Object.keys(nextStyle).length) next[region] = nextStyle;
    else delete next[region];
    update(next);
  };
  return <div className="runtime-layout-grid confirmation-layout-editor" data-testid="confirmation-layout-editor">
    <aside className="runtime-layout-sidebar renpy-editor-fields">
      <h4>确认提示</h4>
      <button type="button" onClick={onPages}>页面导航</button>
      <RichSelect helpKey="layout.confirmation.purpose" ariaLabel="确认用途" value={kind} onChange={setKind} options={confirmationChoices} />
      {kind === "exit" && <RichSelect<ConfirmationPreviewKind> helpKey="layout.confirmation.previewState" ariaLabel="退出预览状态"
        value={exitPreview} onChange={setExitPreview} options={[
          { value: "exit", label: "正常退出" },
          { value: "exitSaveFailed", label: "自动保存失败" },
          { value: "exitManualSaveFailed", label: "手动保存失败" },
        ]} />}
      <details>
        <summary>文案</summary>
        {Object.entries(CONFIRMATION_COPY_DEFAULTS[kind]).map(([field, fallback]) => <label key={field}>
          {copyLabels[field]}
          {field === "body"
            ? <textarea data-help-key="layout.confirmation.body" value={copyFields[field] ?? ""} maxLength={confirmationCopyLimit(field)}
              onChange={event => updateCopy(field, event.currentTarget.value)} />
            : <input value={copyFields[field] ?? ""} placeholder={fallback} maxLength={confirmationCopyLimit(field)}
              onChange={event => updateCopy(field, event.currentTarget.value)} />}
        </label>)}
      </details>
      <RichSelect helpKey="layout.confirmation.region" ariaLabel="确认提示区域" value={region} onChange={value => setRegion(value as Region)}
        options={[{ value: "panelStyle", label: "面板外框" },
          { value: "titleStyle", label: "标题" }, { value: "textStyle", label: "正文" }]} />
      <button data-help-key="layout.confirmation.reset" type="button" onClick={() => setResetPending(true)}>恢复确认提示默认</button>
      {resetPending && <div role="group" aria-label="确认恢复确认提示布局">
        <p>清除此布局的确认文案、面板和按钮覆盖。</p>
        <button type="button" onClick={() => setResetPending(false)}>取消</button>
        <button type="button" onClick={() => {
          const next = updateConfirmationLayout(draft);
          if (next.renpy) delete next.renpy.confirmation;
          onChange(next); setResetPending(false);
        }}>确认恢复</button>
      </div>}
    </aside>
    <div className="runtime-layout-center">
      <RenpyRuntimePreview draft={previewDraft} page="title" mobile={mobile} assetManifest={assets}
        confirmationPreview={kind === "exit" ? exitPreview : kind} fitToStage onSelectControl={id => {
          const selected = (["panelStyle", "titleStyle", "textStyle"] as const).find(key => id === `confirmation_${key}`);
          if (selected) setRegion(selected);
        }} />
      <p>真实 Runtime 确认框 · 预览操作不会关闭编辑器或修改剧情。</p>
    </div>
    <aside className="runtime-layout-inspector renpy-editor-fields">
      <h4>{region === "panelStyle" ? "面板外框" : region === "titleStyle" ? "标题" : "正文"}</h4>
      <output data-testid="confirmation-layout-source">{Object.keys(style).length ? "局部覆盖" : "继承主题"}</output>
      {draft.layout_type === "renpy" && <RenpyControlAppearanceEditor key={region} component={control}
        assets={assets} advancedEnabled={draft.advancedPresentationEnabled} onStyle={patchStyle}
        onFont={region === "panelStyle" ? undefined : fontAssetId => patchStyle({ fontAssetId })}
        onImport={(asset, patch) => { onAssets?.([asset, ...assets]); patchStyle(patch); }} />}
      {draft.layout_type === "renpy" && draft.advancedPresentationEnabled && <ControlPresentationEditor
        component={control} onChange={setPresentation} />}
      {region === "panelStyle" && <section aria-label="确认提示几何">
        <p>位置和尺寸为画面百分比；正文超出时在面板内滚动，不裁掉操作入口。</p>
        {(["x", "y", "width", "height"] as const).map(key => <label key={key}>区域 {key}
          <NumberInput data-help-key="layout.confirmation.rect" emptyValue="" type="number" aria-label={`确认区域${key}`} value={rect[key]}
            onChange={event => {
              if (event.currentTarget.value !== "" && Number.isFinite(event.currentTarget.valueAsNumber))
                update({ ...config, rect: constrainConfirmationRect({ ...rect, [key]: event.currentTarget.valueAsNumber }) });
            }} />
        </label>)}
        {config.rect && <button data-help-key="layout.confirmation.resetRect" type="button" onClick={() => {
          const next = { ...config }; delete next.rect; update(next);
        }}>恢复默认位置与尺寸</button>}
      </section>}
      {draft.layout_type !== "renpy" && (region === "panelStyle" ? [
        ["backgroundColor", "背景色", "#18202c"], ["borderColor", "边框色", "#ffffff"],
      ] : [["color", "文字色", "#ffffff"]]).map(([key, label, fallback]) =>
        <label key={key}>{label}
          <input aria-label={`确认${label}`} value={String(style[key as keyof UILayoutComponentStyle] ?? fallback)}
            onChange={event => setStyle(key as keyof UILayoutComponentStyle, event.currentTarget.value)} />
          {style[key as keyof UILayoutComponentStyle] !== undefined && <button data-help-key="layout.restoreProperty" type="button"
            aria-label={`恢复确认${label}继承`} onClick={() => setStyle(key as keyof UILayoutComponentStyle, undefined)}>恢复继承</button>}
        </label>)}
      {draft.layout_type !== "renpy" && (region === "panelStyle" ? [
        ["borderWidth", "边框宽度", 1, 0, 24], ["borderRadius", "圆角", 8, 0, 64],
        ["padding", "内边距", 18, 0, 96], ["gap", "间距", 16, 0, 60],
      ] : [["fontSize", "字号", 20, 8, 96], ["fontWeight", "字重", 500, 100, 900]])
        .map(([key, label, fallback, min, max]) => <label key={key}> {label}
          <NumberInput emptyValue="" aria-label={`确认${label}`} type="number" min={min} max={max}
            value={Number(style[key as keyof UILayoutComponentStyle] ?? fallback)}
            onChange={event => {
              if (event.currentTarget.value !== "" && Number.isFinite(event.currentTarget.valueAsNumber))
                setStyle(key as keyof UILayoutComponentStyle,
                  Math.max(Number(min), Math.min(Number(max), event.currentTarget.valueAsNumber)));
            }} />
          {style[key as keyof UILayoutComponentStyle] !== undefined && <button data-help-key="layout.restoreProperty" type="button"
            aria-label={`恢复确认${label}继承`} onClick={() => setStyle(key as keyof UILayoutComponentStyle, undefined)}>恢复继承</button>}
        </label>)}
      {draft.layout_type === "renpy" && <RenpyButtonRoleEditor draft={draft} page="confirmation"
        roles={["modal_action"]} onChange={onChange} />}
    </aside>
  </div>;
}
