import type { AnimationKeyframe, AnimationPreset, CompiledAnimation } from "./types";
import { webKeyframe } from "../../../shared/animation/webKeyframe";

export function compileKeyframe(keyframe: AnimationKeyframe): Keyframe {
  return webKeyframe(keyframe, "2d");
}

export function compileAnimationPreset(preset: Pick<AnimationPreset, "keyframes" | "duration_ms" | "easing" | "loop" | "direction">): CompiledAnimation {
  return {
    keyframes: preset.keyframes.map(compileKeyframe),
    options: {
      duration: preset.duration_ms,
      easing: preset.easing,
      iterations: preset.loop ? Infinity : 1,
      direction: preset.direction,
      fill: "both",
    },
  };
}
