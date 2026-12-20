import { Layers, Palette, RotateCcw, Save, Users } from "lucide-react";
import { useId, useState, type CSSProperties, type ReactNode } from "react";
import { CharacterPicker } from "./CharacterPicker";
import { humanizeCharacterId } from "../../utils/exportScript";
import type { DialogCommand } from "../../types/commands";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { linePortraitAdjustment, portraitAdjustmentFields, portraitAnchor } from "../../../../shared/cartridge/dialogPortraitLayout";
import { NumberInput } from "../common/NumberInput";
import { backgroundFitOptions } from "../../utils/localizedOptions";
import { FieldHelp } from "../common/FieldHelp";
import { AssetPicker } from "../common/AssetPicker";
import { ColorPickerDialog } from "../common/ColorPickerDialog";
import { RichSelect } from "../common/RichSelect";
import { DialogTextLengthHint } from "./DialogTextLengthHint";
import { DialogTextStyleControls, pickDialogTextStyle } from "./DialogTextStyleControls";
import { DialogPresentationControls } from "./DialogPresentationControls";

type DialogStyle = NonNullable<DialogCommand["dialog_style"]>;

export function DeskSettings({ compact, title, children }: { compact?: boolean; title: string; children: ReactNode }) {
  if (!compact) return <>{children}</>;
  return <details className="desk-settings">
    <summary>{title}</summary>
    <div className="form-grid">{children}</div>
  </details>;
}

function PortraitControls({ command, onChange }: { command: DialogCommand; onChange: (value: DialogCommand) => void }) {
  const anchor = portraitAnchor(command.side);
  const values = linePortraitAdjustment(command.portrait_adjustment);
  const maxY = anchor === "center" ? 16 : portraitAdjustmentFields.y.max;
  values.y = Math.min(maxY, values.y);
  const rows = [["scale", "缩放", "%"], ["x", "水平", "px"], ["y", "垂直", "px"]] as const;
  return <section className="line-portrait" aria-label="本句头像">
    <div className="author-field-head">
      <strong>头像位置</strong>
      <button type="button" aria-label="重置本句头像微调" disabled={!command.portrait_adjustment}
        onClick={() => onChange({ ...command, portrait_adjustment: undefined })}><RotateCcw size={13}/>重置微调</button>
    </div>
    <div className="author-switch" role="group" aria-label="头像位置" data-help-key="command.dialog.side">
      {([[null, "默认"], ["left", "左侧"], ["center", "居中"]] as const).map(([value,label]) =>
        <button type="button" key={label} aria-pressed={anchor === value}
          onClick={() => onChange({ ...command, side: value,
            portrait_adjustment: value === "center" && values.y > 16
              ? { ...values, y: 16 } : command.portrait_adjustment })}>{label}</button>)}
    </div>
    {rows.map(([key, label, unit]) => {
      const { min, initial } = portraitAdjustmentFields[key];
      const max = key === "y" ? maxY : portraitAdjustmentFields[key].max;
      const update = (value: number) => {
        const next = linePortraitAdjustment({ ...values, [key]: Math.min(max, value) });
        if (next[key] === values[key]) return;
        onChange({ ...command, portrait_adjustment: next.x || next.y || next.scale !== 100 ? next : undefined });
      };
      return <div key={key} className="line-portrait-axis">
        <span>{label}</span>
        <input type="range" aria-label={`头像${label}滑杆`} min={min} max={max} step={1} value={values[key]}
          onChange={e => update(e.currentTarget.valueAsNumber)}/>
        <NumberInput aria-label={`头像${label}（${unit}）`} min={min} max={max} step={1} value={values[key]}
          emptyValue={initial} onChange={e => update(e.currentTarget.valueAsNumber)}/>
        <small>{unit}</small>
      </div>;
    })}
  </section>;
}

function cleanDialogStyle(style: DialogStyle | null | undefined): DialogStyle | null {
  const backgroundAssetId = style?.background_asset_id?.trim() || null;
  const backgroundFit = style?.background_fit === "stretch" || style?.background_fit === "contain" || style?.background_fit === "cover"
    ? style.background_fit
    : null;
  const themeColor = /^#[0-9a-f]{6}$/i.test(style?.theme_color ?? "") ? String(style?.theme_color).toLowerCase() : null;
  const textColor = /^#[0-9a-f]{6}$/i.test(style?.text_color ?? "") ? String(style?.text_color).toLowerCase() : null;
  const fontSize = typeof style?.font_size === "number" && Number.isFinite(style.font_size) ? Math.min(96, Math.max(10, Math.round(style.font_size))) : null;
  const fontWeight = typeof style?.font_weight === "number" && Number.isFinite(style.font_weight) ? Math.min(900, Math.max(100, Math.round(style.font_weight / 50) * 50)) : null;
  const fontStyle = style?.font_style === "normal" || style?.font_style === "italic" ? style.font_style : null;
  return backgroundAssetId || backgroundFit || themeColor || textColor || fontSize || fontWeight || fontStyle
    ? { background_asset_id: backgroundAssetId, background_fit: backgroundFit, theme_color: themeColor, text_color: textColor, font_size: fontSize, font_weight: fontWeight, font_style: fontStyle }
    : null;
}

export function DialogCommandEditor({ command, onChange, inlineText }: { command: DialogCommand; onChange: (command: DialogCommand) => void; inlineText?: boolean }) {
  const textLengthHintId = useId();
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const applyDialogPortraitToCharacter = useEditorStore((state) => state.applyDialogPortraitToCharacter);
  const applyDialogTextStyleToCharacter = useEditorStore((state) => state.applyDialogTextStyleToCharacter);
  const setNotice = useEditorStore((state) => state.setNotice);
  const characterDialogStyles = useProjectStore((state) => state.settings.characterDialogStyles);
  const setCharacterDialogStyle = useProjectStore((state) => state.setCharacterDialogStyle);
  const characterId = command.character_id.trim();
  const characterName = useProjectStore(s => s.settings.characterDisplayNames[characterId]) || humanizeCharacterId(characterId);
  const characterDefaultStyle = characterId ? characterDialogStyles[characterId] : undefined;
  const isManualStyle = command.dialog_style_mode === "manual" || Boolean(command.dialog_style);
  const effectiveStyle: DialogStyle = cleanDialogStyle(isManualStyle ? command.dialog_style : characterDefaultStyle) ?? {};

  function setManualStyle(partial: DialogStyle) {
    const nextStyle = cleanDialogStyle({ ...effectiveStyle, ...partial });
    onChange({
      ...command,
      dialog_style_mode: "manual",
      dialog_style: nextStyle,
    });
  }

  function saveAsCharacterDefault() {
    if (!characterId) return;
    setCharacterDialogStyle(characterId, cleanDialogStyle(effectiveStyle));
  }

  function clearCharacterDefault() {
    if (!characterId) return;
    setCharacterDialogStyle(characterId, null);
  }

  function applyPortraitToCharacterDialogs() {
    const portrait = command.portrait?.trim();
    if (!characterId || !portrait) return;
    const changedCount = applyDialogPortraitToCharacter(characterId, portrait);
    setNotice(
      changedCount > 0
        ? `已更新${characterName}的 ${changedCount} 条对白头像。`
        : `${characterName}的对白已使用此头像。`,
      changedCount > 0 ? "success" : "info",
    );
  }


  function applyTextStyleToCharacterDialogs() {
    if (!characterId) return;
    const textStyle = pickDialogTextStyle(effectiveStyle);
    const ok = window.confirm(`用当前文字大小和样式覆盖「${characterName}」的全部对白？`);
    if (!ok) return;
    const changedCount = applyDialogTextStyleToCharacter(characterId, textStyle);
    setNotice(
      changedCount > 0
        ? `已将当前文字样式应用到 ${characterName} 的 ${changedCount} 条对白。`
        : `${characterName} 没有可更新的对白。`,
      changedCount > 0 ? "success" : "info",
    );
  }
  return (
    <div className={`form-grid${inlineText ? " desk-voice" : ""}`}>
      <CharacterPicker value={characterId} onChange={character_id => onChange({...command,character_id})}/>
      {!inlineText && <label className="dialog-text-input">
        <span>台词文本 <FieldHelp field="text" helpKey="command.dialog.text" /></span>
        <textarea
          value={command.text}
          data-help-key="command.dialog.text"
          aria-describedby={textLengthHintId}
          onChange={(e) => onChange({ ...command, text: e.target.value })}
        />
        <DialogTextLengthHint id={textLengthHintId} text={command.text} />
      </label>}
      <section className="author-naming">
        <div className="author-field-head"><strong>玩家看到的名字</strong><small>仅本句</small></div>
        <div className="author-switch" role="group" aria-label="本句署名">
          {([["inherit","角色名"],["alias","化名"],["hidden","隐藏"]] as const).map(([mode,label]) =>
            <button key={mode} type="button" aria-pressed={(command.speaker_mode ?? "inherit") === mode}
              onClick={() => onChange({...command,speaker_mode:mode === "inherit" ? undefined : mode,
                speaker_alias:mode === "alias" ? command.speaker_alias ?? "陌生人" : undefined})}>{label}</button>)}
        </div>
        {command.speaker_mode === "alias" && <input aria-label="本句化名" maxLength={80} value={command.speaker_alias ?? ""}
          placeholder="未知" onChange={e=>onChange({...command,speaker_alias:e.target.value})}/>}
      </section>
      {!inlineText && <DialogPresentationControls compact command={command} onChange={patch => onChange({ ...command, ...patch })} />}
      <AssetPicker
        label="头像素材"
        field="portrait"
        value={command.portrait ?? ""}
        allowedTypes={["portrait"]}
        helpKey="command.dialog.portrait"
        onChange={(assetId) => onChange({ ...command, portrait: assetId || null })}
      />
      {command.portrait && <PortraitControls command={command} onChange={onChange}/>}
      {(!inlineText || command.portrait) && <div className="dialog-portrait-actions">
        <button
          type="button"
          data-help-key="command.dialog.portrait.applyAll"
          disabled={!characterId || !command.portrait?.trim()}
          onClick={applyPortraitToCharacterDialogs}
        >
          <Users size={15} />
          将头像素材应用到该角色全部对白
        </button>
      </div>}
      <AssetPicker
        label="语音素材"
        field="voice"
        value={command.voice ?? ""}
        allowedTypes={["voice"]}
        helpKey="command.dialog.voice"
        emptyLabel="暂无可用语音素材"
        onChange={(assetId) => onChange({ ...command, voice: assetId || null })}
      />
      {inlineText && <DialogPresentationControls compact command={command} onChange={patch => onChange({ ...command, ...patch })}/>}
      <DeskSettings compact={inlineText} title={`对白框与文字　${isManualStyle ? "本句覆盖" : characterDefaultStyle ? "角色默认" : "工程默认"}`}>
      <section className={`dialog-visual-style-panel${isManualStyle ? " is-manual" : " is-inherit"}`}>
        <header>
          <div>
            <strong><Palette size={16} /> 对白外观</strong>
            <span>{isManualStyle ? "本句手动覆盖" : characterDefaultStyle ? "继承角色默认" : "继承玩家端 UI skin"}</span>
          </div>
          <button
            type="button"
            data-help-key="command.dialog.style.restoreInherit"
            disabled={!isManualStyle}
            onClick={() => onChange({ ...command, dialog_style_mode: "inherit", dialog_style: null })}
          >
            <RotateCcw size={15} />
            恢复继承
          </button>
        </header>
        <div className="dialog-visual-grid">
          <AssetPicker
            label="对白框底图"
            field="dialog_style.background_asset_id"
            value={effectiveStyle.background_asset_id ?? ""}
            allowedTypes={["ui"]}
            helpKey="command.dialog.style.background"
            emptyLabel="暂无可用 UI 底图"
            onChange={(assetId) => setManualStyle({ ...effectiveStyle, background_asset_id: assetId || null })}
          />
          <label>
            对白框底图显示模式
            <RichSelect
              ariaLabel="对白框底图显示模式"
              value={effectiveStyle.background_fit ?? "cover"}
              options={backgroundFitOptions}
              helpKey="command.dialog.style.backgroundFit"
              variant="compact"
              onChange={(backgroundFit) => setManualStyle({ ...effectiveStyle, background_fit: backgroundFit })}
            />
          </label>
          <div className="dialog-theme-color-control">
            <span>主题色</span>
            <button
              type="button"
              className="dialog-color-button"
              data-help-key="command.dialog.style.color"
              style={{ "--dialog-style-color": effectiveStyle.theme_color ?? "#d58a72" } as CSSProperties}
              onClick={() => setColorPickerOpen(true)}
            >
              <span aria-hidden="true" />
              {effectiveStyle.theme_color ?? "未设置"}
            </button>
            <small>打开调色盘后会自动把本句设为手动覆盖；保存为角色默认不会覆盖已有手动句。</small>
          </div>
          <DialogTextStyleControls
            title="对白文字大小和样式"
            value={pickDialogTextStyle(effectiveStyle)}
            onChange={(nextTextStyle) => setManualStyle({ ...effectiveStyle, ...nextTextStyle })}
          />
        </div>
        <div className="dialog-visual-actions">
          <button type="button" data-help-key="command.dialog.style.manual" onClick={() => setManualStyle(effectiveStyle)}>
            <Layers size={15} />
            本句单独覆盖
          </button>
          <button type="button" data-help-key="command.dialog.style.saveDefault" disabled={!characterId} onClick={saveAsCharacterDefault}>
            <Save size={15} />
            设为角色默认
          </button>
          <button type="button" data-help-key="command.dialog.style.clearDefault" disabled={!characterId || !characterDefaultStyle} onClick={clearCharacterDefault}>
            清除角色默认
          </button>
          <button type="button" data-help-key="command.dialog.style.applyCharacter" disabled={!characterId} onClick={applyTextStyleToCharacterDialogs}>
            <Users size={15} />
            {"\u5e94\u7528\u6587\u5b57\u6837\u5f0f\u5230\u8be5\u89d2\u8272\u5168\u90e8\u5bf9\u767d"}
          </button>
        </div>
        <ColorPickerDialog
          open={colorPickerOpen}
          title={`${characterName || "角色"}对白主题色`}
          value={effectiveStyle.theme_color}
          onClose={() => setColorPickerOpen(false)}
          onApply={(nextColor) => {
            setColorPickerOpen(false);
            setManualStyle({ ...effectiveStyle, theme_color: nextColor });
          }}
        />
      </section>
      <AssetPicker
        label="文本字体覆写"
        field="font_asset_id"
        value={command.font_asset_id ?? ""}
        allowedTypes={["font"]}
        helpKey="command.dialog.font"
        emptyLabel="暂无可用字体"
        onChange={(assetId) => onChange({ ...command, font_asset_id: assetId || null })}
      />
      </DeskSettings>
    </div>
  );
}
