export function focusVolume(settings: { audioWhenMinimized: boolean; audioWhenUnfocused: boolean }): number {
  if (document.visibilityState !== "visible") return settings.audioWhenMinimized ? 1 : 0;
  return document.hasFocus() || settings.audioWhenUnfocused ? 1 : 0;
}
