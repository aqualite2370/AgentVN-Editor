// TG Motion header-menu tracks, sampled into WAAPI keyframes.
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;

function smoothstep(start: number, end: number, value: number) {
  const u = clamp((value - start) / (end - start));
  return u * u * (3 - 2 * u);
}

function spring(seconds: number, damping: number, period: number) {
  if (seconds <= 0) return 0;
  const frequency = 2 * Math.PI / period;
  const ratio = Math.sqrt(1 - damping ** 2);
  const angle = frequency * ratio * seconds;
  return 1 - Math.exp(-damping * frequency * seconds)
    * (Math.cos(angle) + damping / ratio * Math.sin(angle));
}

export function tgSurfaceFrames<T extends Keyframe>(closing: boolean, project: (
  horizontal: number, vertical: number, radiusProgress: number, opacityProgress: number, wobble: number, seconds: number,
) => T, vanish = false): T[] {
  return Array.from({ length: 71 }, (_, index) => {
    const offset = index / 70;
    const seconds = offset * (closing ? (vanish ? .24 : .65) : .70);
    const x = closing ? smoothstep(0, .17, seconds) : index === 70 ? 1 : spring(seconds, .78, .30);
    const y = closing ? smoothstep(0, .20, seconds) : index === 70 ? 1 : spring(seconds - .020, .80, .34);
    const visible = closing ? 1 - smoothstep(.50, .95, 1 - Math.min(x, y))
      : smoothstep(.25, .75, Math.max(x, y));
    const tail = Math.max(0, seconds - .20);
    const wobble = closing && !vanish && index < 70
      ? .07 * Math.exp(-tail / .11) * Math.sin(2 * Math.PI * tail / .17)
      : 0;
    return { ...project(x, y, clamp(y), visible, wobble, seconds), offset };
  });
}

export function tgToolbarSurfaceProgress(closing: boolean, horizontal: number, vertical: number, seconds: number) {
  const size = Math.max(horizontal, vertical);
  // Give the label back its background before the small outline finishes
  // settling. The outline itself follows the full contraction and squash.
  return closing ? {
    outline: smoothstep(.175, .42, seconds),
    fill: smoothstep(.11, .185, seconds),
  } : {
    outline: smoothstep(0, .28, size),
    fill: smoothstep(.02, .42, size),
  };
}

export function tgContentFrames(closing: boolean, fromOpacity: number, vanish = false): Keyframe[] {
  return tgSurfaceFrames(closing, (_x, _y, _radius, progress) => ({
    opacity: mix(fromOpacity, closing ? 0 : 1, progress),
  }), vanish);
}
