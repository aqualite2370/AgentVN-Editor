import { NumberInput } from "../common/NumberInput";
import type { ShowImageCommand } from "../../types/commands";
import { backgroundFitOptions } from "../../utils/localizedOptions";
import { AssetPicker } from "../common/AssetPicker";
import { RichSelect } from "../common/RichSelect";
import { PlaybackFields } from "./PlaybackFields";
import { MediaAreaControl } from "./MediaAreaControl";
import { playbackDefaults } from "../../../../shared/cartridge/mediaPlayback";
import { useProjectStore } from "../../store/projectStore";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

export function ShowImageCommandEditor({
  command,
  onChange,
}: {
  command: ShowImageCommand;
  onChange: (command: ShowImageCommand) => void;
}) {
  return (
    <div className="form-grid">
      <AssetPicker
        label="展示素材"
        field="image_id"
        value={command.image_id}
        allowedTypes={["background", "sprite", "portrait", "ui", "video"]}
        helpKey="command.showImage.imageId"
        emptyLabel="此分类暂无素材"
        onChange={(imageId) => onChange({ ...command, image_id: imageId,
          playback: useProjectStore.getState().assetManifest.some(a=>a.asset_id===imageId&&a.asset_type==="video")
            ? playbackDefaults("focus") : undefined })}
      />
      <MediaAreaControl assetId={command.image_id} area={command.display_area} fit={command.image_fit??"contain"}
        onChange={(display_area,image_fit)=>onChange({...command,display_area,image_fit})}/>
      {command.playback && <PlaybackFields use="focus" value={command.playback} onChange={playback=>onChange({...command,playback})}/>}
      <label>
        显示名称
        <input
          value={command.image_display_name ?? ""}
          data-help-key="command.showImage.displayName"
          placeholder="例如：沾血的钥匙"
          onChange={(event) => onChange({ ...command, image_display_name: event.target.value || null })}
        />
      </label>
      <label>
        画面适配
        <RichSelect
          ariaLabel="展示媒体显示模式"
          value={command.image_fit ?? "contain"}
          options={backgroundFitOptions}
          helpKey="command.showImage.fit"
          variant="compact"
          onChange={(imageFit) => onChange({ ...command, image_fit: imageFit })}
        />
      </label>
      <label>
        展示说明
        <textarea
          value={command.caption ?? ""}
          data-help-key="command.showImage.caption"
          placeholder="可选，显示在画面下方"
          onChange={(event) => onChange({ ...command, caption: event.target.value || null })}
        />
      </label>
      <label>
        无障碍描述
        <input
          value={command.alt ?? ""}
          data-help-key="command.showImage.alt"
          placeholder="描述画面中的关键内容"
          onChange={(event) => onChange({ ...command, alt: event.target.value || null })}
        />
      </label>
      <label>
        背景暗度
        <NumberInput aria-label="背景暗度"
          type="number"
          min="0"
          max="0.9"
          step="0.05"
          value={command.backdrop_opacity ?? 0.62}
          data-help-key="command.showImage.backdropOpacity"
          onChange={(event) => onChange({ ...command, backdrop_opacity: clamp(Number(event.target.value), 0, 0.9) })}
        />
      </label>
      <label>
        背景模糊（px）
        <NumberInput aria-label="背景模糊（px）"
          type="number"
          min="0"
          max="24"
          step="1"
          value={command.backdrop_blur_px ?? 12}
          data-help-key="command.showImage.backdropBlur"
          onChange={(event) => onChange({ ...command, backdrop_blur_px: clamp(Number(event.target.value), 0, 24) })}
        />
      </label>
    </div>
  );
}
