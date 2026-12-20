import { quickMenuIsTransparent } from "../../../../shared/cartridge/quickMenuDefaults";
import type { UILayoutComponent, UILayoutComponentStyle } from "../../../../shared/cartridge/uiSkin";

export function QuickBarSurfaceSettings({ component, onChange, editBackgroundColor = false }: {
  component: UILayoutComponent;
  onChange: (patch: Partial<UILayoutComponentStyle>) => void;
  editBackgroundColor?: boolean;
}) {
  if (component.component_type !== "quick_menu") return null;
  return <section className="renpy-property" aria-label="快捷栏背景" data-testid="quick-bar-surface-settings">
    {editBackgroundColor && <label>
      背景颜色
      <input data-help-key="layout.quickBar.background" aria-label="快捷栏背景颜色" value={component.style?.backgroundColor ?? ""} disabled={component.locked}
        onChange={event => onChange({ backgroundColor: event.currentTarget.value || undefined })} />
    </label>}
    <label className="checkbox-row">
      <input data-help-key="layout.quickBar.transparent" type="checkbox" aria-label="快捷栏背景透明" disabled={component.locked}
        checked={quickMenuIsTransparent(component.style)}
        onChange={event => onChange({ quickMenuTransparent: event.currentTarget.checked })} />
      背景透明
    </label>
  </section>;
}
