import type { UILayoutComponentStyle, UILayoutRect, UISkinLayout } from "./uiSkin";
import type { ControlPresentationSource } from "./controlPresentation";

export const CONFIRMATION_COPY_DEFAULTS = {
  exit: { title: "退出游戏？", body: "", cancel: "取消", confirm: "退出游戏",
    retry: "重试保存", returnToSave: "返回游戏重新保存", discard: "放弃保存并退出" },
  quickLoad: { title: "读取最新快存？", body: "", cancel: "取消", confirm: "确认读取" },
  deleteSave: { title: "删除存档", body: "", cancel: "取消", confirm: "确认删除" },
  discardExit: { title: "确认放弃保存？", body: "", cancel: "继续游戏", confirm: "确认放弃并退出" },
} as const;
export type ConfirmationKind = keyof typeof CONFIRMATION_COPY_DEFAULTS;
export type ConfirmationPreviewKind = ConfirmationKind | "exitSaveFailed" | "exitManualSaveFailed";
export type ConfirmationCopy = Partial<{
  [K in ConfirmationKind]: Partial<Record<keyof typeof CONFIRMATION_COPY_DEFAULTS[K], string>>;
}>;

export const CONFIRMATION_SAFETY_COPY = {
  exitPreview: "预览不会新建自动存档；未保存的进度可能丢失。确认后继续退出。",
  exitAutoSave: "退出前会等待自动保存完成；尚未写入存档的进度仍可能丢失。",
  exitWithoutAutoSave: "自动保存已关闭，本次不会新建自动存档；未保存的进度可能丢失。确认后继续退出。",
  quickLoad: "读取快存会替换当前剧情进度，尚未保存的进度将丢失。",
  deleteSave: "确定要删除这个存档吗？删除后无法恢复。",
  discardExit: "本次游戏进度不会保存。此操作无法撤销，仍要退出吗？",
} as const;

export function isConfirmationKind(value: unknown): value is ConfirmationKind {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CONFIRMATION_COPY_DEFAULTS, value);
}

export function isConfirmationPreviewKind(value: unknown): value is ConfirmationPreviewKind {
  return value === "exitSaveFailed" || value === "exitManualSaveFailed" || isConfirmationKind(value);
}

export function confirmationCopyLimit(field: string): number {
  return field === "body" ? 2000 : field === "title" ? 120 : 64;
}

export function resolveConfirmationCopy<K extends ConfirmationKind>(kind: K, overrides?: ConfirmationCopy) {
  const defaults = CONFIRMATION_COPY_DEFAULTS[kind];
  const source = overrides?.[kind] as Record<string, unknown> | undefined;
  return Object.fromEntries(Object.entries(defaults).map(([field, fallback]) => {
    const value = source?.[field];
    return [field, typeof value === "string" && value.trim() && value.length <= confirmationCopyLimit(field) ? value : fallback];
  })) as Record<keyof typeof defaults, string>;
}

export interface ConfirmationLayout {
  rect?: UILayoutRect;
  panelStyle?: UILayoutComponentStyle;
  titleStyle?: UILayoutComponentStyle;
  textStyle?: UILayoutComponentStyle;
  panelPresentation?: ControlPresentationSource;
  titlePresentation?: ControlPresentationSource;
  textPresentation?: ControlPresentationSource;
  copy?: ConfirmationCopy;
}

export const CONFIRMATION_AUTHOR_RECT: UILayoutRect = {
  x: 27, y: 30, width: 46, height: 40, anchor: "top_left",
};

export function confirmationStyleGroups(layout: UISkinLayout): UILayoutComponentStyle[] {
  const config = layout.confirmationLayout;
  return [config?.panelStyle, config?.titleStyle, config?.textStyle]
    .filter((style): style is UILayoutComponentStyle => Boolean(style));
}

export function updateConfirmationLayout(layout: UISkinLayout, value?: ConfirmationLayout): UISkinLayout {
  const next = structuredClone(layout);
  if (value && Object.keys(value).length) next.confirmationLayout = structuredClone(value);
  else delete next.confirmationLayout;
  return next;
}

/** Reserve enough panel space for real controls; never rewrites imported data. */
export function constrainConfirmationRect(rect: UILayoutRect): UILayoutRect {
  const width = Math.max(25, Math.min(96, rect.width));
  const height = Math.max(25, Math.min(90, rect.height));
  return { x: Math.max(2, Math.min(98 - width, rect.x)),
    y: Math.max(2, Math.min(98 - height, rect.y)), width, height, anchor: "top_left" };
}
