import { useGameText } from '../shell/gameText';
import { quickMenuIsTransparent } from "../../../../shared/cartridge/quickMenuDefaults";
import { RuntimeCustomComponentLayer } from "../../uiSkin/RuntimeCustomComponentLayer";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useRuntimeStore } from "../../store/runtimeStore";
import { useRenpyButtonRoleStyle, useRenpyButtonStateStyle, useRuntimeUILayout, useUILayoutFrameSize, useUILayoutSafeBounds, useUILayoutStyle } from "../../uiSkin/uiSkinRuntime";
import { PresentedControl } from "../../uiSkin/PresentedControl";
import { quickPanelSlots, quickPanels, resolveRenpyQuickBar } from "../../../../shared/cartridge/renpyQuickBar";
import { authoredQuickMenuLabel } from "../../../../shared/cartridge/quickMenuDefaults";
import "./renpy-quick-bar.css";

export function RenpyQuickBar() {
  const ui = useGameText();
  const skin = useRuntimeUILayout();
  const frame = useUILayoutFrameSize();
  const safe = useUILayoutSafeBounds();
  const dialog = useUILayoutStyle("player", "dialog_panel");
  const menu = useUILayoutStyle("player", "quick_menu");
  const components = skin.screens.find(screen => screen.screen_id === "player")?.components ?? [];
  const panels = quickPanels(components);
  const [panelId, setPanelId] = useState<string>();
  const activePanel = panels.find(item => item.component_id === panelId);
  const roleStyle = useRenpyButtonRoleStyle("quick_bar", "player", "var(--renpy-quick-scale)");
  const geometry = resolveRenpyQuickBar(frame, safe, roleStyle.enabled
    ? roleStyle.geometry
    : { width: 62, height: 32 },
    menu.component?.style?.quickMenuPlacement === "custom" ? menu.component.rect : undefined, panels.reduce((count, item) => count + quickPanelSlots(item), 0));
  const buttonStyle = useRenpyButtonStateStyle(undefined, undefined, geometry.scale);
  const runtime = useRuntimeStore();
  const disabled = runtime.launchTransition !== "idle";
  useLayoutEffect(() => {
    if (panelId && (!activePanel || disabled || runtime.screen !== "playing")) setPanelId(undefined);
  }, [panelId, activePanel, disabled, runtime.screen]);
  const actions = [
    { id: "rollback", label: "回退", run: runtime.rollback, disabled: disabled || !runtime.engineState.canRollback },
    { id: "history", label: "历史", run: runtime.openHistory },
    { id: "skip", label: "快进", run: runtime.toggleSkip, active: runtime.engineState.isSkipMode },
    { id: "auto", label: "自动", run: runtime.toggleAuto, active: runtime.engineState.isAutoMode },
    { id: "save-load", label: "存档", run: runtime.openSaveLoad, disabled: disabled || runtime.galleryReplayActive },
    { id: "save", label: "快存", run: () => { void runtime.quickSave().catch(() => undefined); },
      disabled: disabled || runtime.quickSavePending || runtime.galleryReplayActive },
    { id: "load", label: "快读", run: runtime.requestQuickLoad,
      disabled: disabled || runtime.quickSavePending || runtime.galleryReplayActive },
    { id: "settings", label: "设置", run: runtime.openSettings },
    { id: "hide", label: "隐藏", run: () => runtime.setUiHidden(true) },
  ];
  return (
    <>
    <PresentedControl layout={skin} component={skin.screens.find(screen => screen.screen_id === "player")?.components.find(component => component.component_type === "quick_menu")}
      assetUrls={runtime.currentGame?.assetUrls} scale={geometry.scale} applyBaseStyle={false}>
    <nav className="playback-controls renpy-quick-bar" data-testid="renpy-quick-bar"
      aria-label={ui("播放快捷菜单")} data-no-advance="true" data-save-preview-exclude="true"
      data-quick-menu-transparent={quickMenuIsTransparent(menu.component?.style) ? "true" : undefined}
      data-quick-menu-placement={menu.component?.style?.quickMenuPlacement ?? "bottom"}
      data-uniform-scale={geometry.scale}
      style={{
        backgroundColor: menu.style.backgroundColor, backgroundImage: menu.style.backgroundImage,
        backgroundSize: menu.style.backgroundSize, backgroundPosition: menu.style.backgroundPosition,
        backgroundRepeat: menu.style.backgroundRepeat, borderColor: menu.style.borderColor,
        borderWidth: menu.style.borderWidth, borderRadius: menu.style.borderRadius,
        borderStyle: menu.style.borderWidth ? "solid" : undefined,
        boxShadow: menu.style.boxShadow, backdropFilter: menu.style.backdropFilter,
        ...(quickMenuIsTransparent(menu.component?.style) ? {
          backgroundColor: "transparent", backgroundImage: "none", borderColor: "transparent",
          borderWidth: 0, boxShadow: "none", backdropFilter: "none",
        } : {}),
        left: geometry.x, top: geometry.y, width: geometry.width, height: geometry.height,
        zIndex: Math.max(30, Number(dialog.style.zIndex) || 30) + 1,
        "--renpy-quick-font": `${geometry.fontSize}px`, "--renpy-quick-gap": `${geometry.gap}px`,
        "--renpy-quick-button-width": `${geometry.buttonWidth}px`, "--renpy-quick-scale": geometry.scale,
      } as CSSProperties}>
      {actions.map(action => {
        const component = components.find(component => component.component_id === ({
          rollback: "quick_rollback_button", history: "quick_history_button", skip: "quick_skip_button",
          auto: "quick_auto_button", "save-load": "quick_save_load_button",
          save: "quick_save_button", load: "quick_load_button", settings: "quick_settings_button",
          hide: "quick_hide_ui_button",
        }[action.id]));
        const customLabel = component && authoredQuickMenuLabel(component.component_id, component.label);
        const label = customLabel && customLabel !== action.label ? customLabel : ui(action.label);
        // A base text color belongs to normal appearance, not every native
        // state. Keep CSS hover/selected/disabled feedback and explicit local
        // state/code overrides while preserving the author's normal color.
        const normalColor = component?.style?.color;
        const presentedComponent = normalColor ? { ...component!, style: { ...component!.style, color: undefined } } : component;
        return (
        <PresentedControl key={action.id} layout={skin}
          component={presentedComponent} assetUrls={runtime.currentGame?.assetUrls} scale={geometry.scale}>
        <button key={action.id} type="button"
          data-testid={`renpy-quick-${action.id}`}
          className={`renpy-quick-action${roleStyle.enabled ? " renpy-role-custom-control" : ""}`}
          data-renpy-role-custom={roleStyle.enabled ? "true" : undefined}
          data-renpy-role-styled={roleStyle.styled ? "true" : undefined}
          data-renpy-role-bordered={roleStyle.bordered ? "true" : undefined}
          data-renpy-role-opacity={roleStyle.opacityConfigured ? "true" : undefined}
          data-renpy-role-state={action.disabled ?? disabled ? "disabled" : action.active ? "selected" : "normal"}
          style={{ ...buttonStyle, ...(roleStyle.enabled ? roleStyle.style : {}),
            ...(normalColor ? { "--renpy-button-text-normal": normalColor,
              "--renpy-role-normal-text": normalColor } : {}) } as CSSProperties}
          aria-pressed={action.active} aria-busy={action.id === "save" && runtime.quickSavePending || undefined}
          disabled={action.disabled ?? disabled} onClick={action.run}>
          {label}
        </button>
        </PresentedControl>
      ); })}
      {panels.map(panel => (
        <button type="button" key={panel.component_id} data-component-id={panel.component_id}
          data-quick-panel-trigger="true" aria-haspopup="dialog" aria-expanded={activePanel === panel}
          className={roleStyle.enabled ? "renpy-quick-action renpy-role-custom-control" : "renpy-quick-action"}
          style={{ ...buttonStyle, ...(roleStyle.enabled ? roleStyle.style : {}),
            flexBasis: (geometry.buttonWidth + geometry.gap) * quickPanelSlots(panel) - geometry.gap }}
          title={panel.customComponent!.quickPanelLabel} disabled={disabled}
          onClick={event => {
            event.stopPropagation();
            if (runtime.engineState.isAutoMode) runtime.toggleAuto();
            if (runtime.engineState.isSkipMode) runtime.toggleSkip();
            setPanelId(panel.component_id);
          }}>{panel.customComponent!.quickPanelLabel}</button>
      ))}
    </nav>
    </PresentedControl>
    {activePanel && <QuickPanel id={activePanel.component_id} label={activePanel.customComponent!.quickPanelLabel!}
      closeLabel={ui("关闭")} onClose={() => setPanelId(undefined)} />}
    </>
  );
}

function QuickPanel({ id, label, closeLabel, onClose }: {
  id: string; label: string; closeLabel: string; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current!;
    panel.showModal();
    return () => panel.close();
  }, []);
  return <dialog ref={ref} aria-label={label} className="renpy-quick-panel" data-runtime-modal="true"
    data-no-advance="true" data-save-preview-exclude="true" data-quick-panel={id}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}
    onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
    <button type="button" aria-label={closeLabel} data-quick-panel-close="true" onClick={onClose}>×</button>
    <RuntimeCustomComponentLayer screen="player" panelId={id} onClose={onClose} />
  </dialog>;
}
