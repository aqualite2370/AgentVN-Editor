import type { SpeakerAnimation, SpeakerFocusConfig } from "./types";
import { parseNativeAnimationAsset } from "../animation/nativeAnimationAsset";

export function readSpeakerAnimation(value: unknown): SpeakerAnimation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { template, intensity, name, preset_id, duration_ms, keyframes, direction, loop, easing } = value as SpeakerAnimation;
  if (typeof name !== "string" || !name.trim() || typeof preset_id !== "string" || !preset_id.trim()
    || typeof template !== "string" || !template.trim() || !Number.isFinite(intensity)
    || typeof loop !== "boolean" || typeof direction !== "string" || typeof easing !== "string"
    || !Array.isArray(keyframes) || keyframes.some(frame => !frame || Object.values(frame).some(v => v !== undefined && typeof v !== "number"))) return;
  try {
    const parsed = parseNativeAnimationAsset(JSON.stringify({ name, preset_id, duration_ms, keyframes, direction, loop, easing }), "发言动效");
    return { template, intensity, name, preset_id, duration_ms, direction, loop, easing,
      keyframes: parsed.params.keyframes as SpeakerAnimation["keyframes"] };
  } catch { return; }
}

export const DEFAULT_SPEAKER_FOCUS: SpeakerFocusConfig = {
  enabled: true,
  scale: 1.05,
  duration_ms: 220,
};

export const MIN_SPEAKER_FOCUS_SCALE = 1;
export const MAX_SPEAKER_FOCUS_SCALE = 1.15;
export const MIN_SPEAKER_FOCUS_DURATION_MS = 80;
export const MAX_SPEAKER_FOCUS_DURATION_MS = 1000;

export function sanitizeSpeakerFocus(value: unknown): SpeakerFocusConfig {
  const source = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const scale = typeof source.scale === "number" && Number.isFinite(source.scale)
    ? Math.min(MAX_SPEAKER_FOCUS_SCALE, Math.max(MIN_SPEAKER_FOCUS_SCALE, source.scale))
    : DEFAULT_SPEAKER_FOCUS.scale;
  const duration = typeof source.duration_ms === "number" && Number.isFinite(source.duration_ms)
    ? Math.min(MAX_SPEAKER_FOCUS_DURATION_MS, Math.max(MIN_SPEAKER_FOCUS_DURATION_MS, Math.round(source.duration_ms)))
    : DEFAULT_SPEAKER_FOCUS.duration_ms;
  const animation = readSpeakerAnimation(source.animation);
  return {
    ...(animation && { animation }),
    enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_SPEAKER_FOCUS.enabled,
    scale,
    duration_ms: duration,
  };
}
