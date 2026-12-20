import type { CharacterAnimationKeyframe } from "./characterAnimation";

// WAAPI stringifies an explicitly present `undefined` CSS property. Omit
// missing channels so the browser interpolates between the authored samples.
export function webKeyframe(frame: Partial<CharacterAnimationKeyframe>, translation: "2d" | "3d"): Keyframe {
  const result: Keyframe = {};
  if (frame.offset !== undefined) result.offset = frame.offset;
  if (frame.opacity !== undefined) result.opacity = frame.opacity;
  if (frame.easing) result.easing = frame.easing;
  const transform: string[] = [];
  if (frame.x !== undefined || frame.y !== undefined) {
    const xy = `${frame.x ?? 0}px, ${frame.y ?? 0}px`;
    transform.push(translation === "3d" ? `translate3d(${xy}, 0)` : `translate(${xy})`);
  }
  if (frame.scale !== undefined) transform.push(`scale(${frame.scale})`);
  if (frame.rotate !== undefined) transform.push(`rotate(${frame.rotate}deg)`);
  if (transform.length) result.transform = transform.join(" ");
  const filter: string[] = [];
  if (frame.blur !== undefined) filter.push(`blur(${frame.blur}px)`);
  if (frame.brightness !== undefined) filter.push(`brightness(${frame.brightness})`);
  if (filter.length) result.filter = filter.join(" ");
  return result;
}
