import { tgSurfaceFrames, tgToolbarSurfaceProgress } from "../animation/tgSurfaceMotion";

/** Editor-only presentation. The envelope never scales text or live controls. */
let morphGeneration = 0;

export function createEditorContainerMorph(node: HTMLElement, from: DOMRect, to: DOMRect,
  duration: number, options?: {
    liveRect: DOMRect; triggerRadius?: string; fromRadius?: string; direction: "enter" | "exit";
    vanish?: boolean; handoffToTrigger?: boolean; fromOpacity?: number; fromFillOpacity?: number;
  }) {
  const style = getComputedStyle(node);
  const owner = String(++morphGeneration);
  const closing = options?.direction === "exit";
  const vanish = options?.vanish === true;
  const shell = document.createElement("div");
  shell.className = "editor-container-morph-shell";
  shell.inert = true; shell.setAttribute("aria-hidden", "true");
  Object.assign(shell.style, {
    position: "fixed", left: `${to.left}px`, top: `${to.top}px`, width: `${from.width}px`, height: `${from.height}px`,
    zIndex: String((Number(style.zIndex) || 50) - 1), pointerEvents: "none",
    boxSizing: "border-box", borderRadius: style.borderRadius,
  });
  const fill = document.createElement("div");
  fill.className = "editor-container-morph-fill";
  Object.assign(fill.style, { background: style.background, border: style.border, borderColor: "transparent" });
  const outline = document.createElement("div");
  Object.assign(outline.style, { border: style.border, boxShadow: style.boxShadow });
  shell.append(fill, outline);
  // Paint the actual moving border box. Clipping a border on a larger
  // rectangle cuts off its far edges and shadow until the live panel returns.
  // Remain in the live panel's stacking context. A body-level opaque shell can
  // otherwise cover the entire live editor, even with a numerically lower z.
  node.before(shell);
  const placed = shell.getBoundingClientRect();
  shell.style.left = `${to.left + (to.left - placed.left)}px`;
  shell.style.top = `${to.top + (to.top - placed.top)}px`;
  const timing: KeyframeAnimationOptions = { duration, fill: "both" };
  const startRadius = parseFloat(options?.fromRadius
    ?? (closing ? style.borderRadius : options?.triggerRadius ?? style.borderRadius)) || 0;
  const endRadius = parseFloat(closing ? options?.triggerRadius ?? style.borderRadius : style.borderRadius) || 0;
  const interpolate = (start: number, end: number, value: number) => start + (end - start) * value;
  const frameRect = (x: number, y: number, wobble: number) => {
    const width = interpolate(from.width, to.width, x);
    const height = interpolate(from.height, to.height, y);
    const stretchWidth = width * wobble * .5;
    const stretchHeight = -height * wobble;
    return new DOMRect(interpolate(from.left, to.left, x) - stretchWidth / 2,
      interpolate(from.top, to.top, y) - stretchHeight / 2,
      width + stretchWidth, height + stretchHeight);
  };
  const endOpacity = closing ? 0 : 1;
  const startOpacity = options?.fromOpacity ?? (closing ? 1 : 0);
  const startFillOpacity = options?.fromFillOpacity ?? (closing ? 1 : 0);
  const animation = shell.animate(tgSurfaceFrames(closing, (x, y, radius, _visibility, wobble, seconds) => {
    const rect = frameRect(x, y, wobble);
    const opacity = vanish
      ? interpolate(options?.fromOpacity ?? 1, endOpacity, Math.min(1, Math.max(0, Math.min(x, y) / .95)))
      : options?.handoffToTrigger
        ? interpolate(startOpacity, endOpacity, tgToolbarSurfaceProgress(closing, x, y, seconds).outline)
        : 1;
    return {
      transform: `translate3d(${rect.left - to.left}px,${rect.top - to.top}px,0)`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      borderRadius: `${interpolate(startRadius, endRadius, radius)}px`,
      opacity,
    };
  }, vanish), timing);
  const fillAnimation = options?.handoffToTrigger ? fill.animate(
    tgSurfaceFrames(closing, (x, y, _radius, _visibility, _wobble, seconds) => ({
      opacity: interpolate(startFillOpacity, endOpacity, tgToolbarSurfaceProgress(closing, x, y, seconds).fill),
    })), timing) : undefined;
  node.classList.add("has-container-morph");
  node.dataset.editorMorphOwner = owner;
  const live = options?.liveRect ?? to;
  const clipGeometry = tgSurfaceFrames(closing, (x, y, radius, _visible, wobble) => {
    const rect = frameRect(x, y, options?.handoffToTrigger ? wobble : 0);
    return {
      top: rect.top - live.top, right: live.right - rect.right,
      bottom: live.bottom - rect.bottom, left: rect.left - live.left,
      radius: interpolate(startRadius, endRadius, radius),
    };
  }, vanish);
  const clipFrames: Keyframe[] = [];
  const sides = ["top", "right", "bottom", "left"] as const;
  const tracksMovingRadius = options?.handoffToTrigger || vanish;
  for (const [index, pose] of clipGeometry.entries()) {
    const previous = clipGeometry[index - 1];
    // The clamp changes slope where the shell crosses an edge of the live box.
    // Include that crossing so WAAPI can interpolate the exact intersection.
    const fractions = previous
      ? [...new Set(sides.filter(side => previous[side] * pose[side] < 0)
        .map(side => previous[side] / (previous[side] - pose[side])))].sort((a, b) => a - b)
      : [];
    for (const fraction of [...fractions, 1]) {
      const insets = sides.map(side => `${Math.max(0, previous
        ? interpolate(previous[side], pose[side], fraction)
        : pose[side])}px`).join(" ");
      const radius = tracksMovingRadius
        ? `${previous ? interpolate(previous.radius, pose.radius, fraction) : pose.radius}px`
        : style.borderRadius;
      clipFrames.push({
        offset: (index - 1 + fraction) / (clipGeometry.length - 1),
        clipPath: `inset(${insets} round ${radius})`,
      });
    }
  }
  const content = node.animate(clipFrames, timing);
  const startTime = document.timeline.currentTime;
  if (startTime !== null) {
    animation.startTime = startTime;
    content.startTime = startTime;
    if (fillAnimation) fillAnimation.startTime = startTime;
  }
  const onResize = () => animation.finish();
  window.addEventListener("resize", onResize, { once: true });
  let cleaned = false;
  return { shell, fill, animation, cleanup() {
    if (cleaned) return;
    cleaned = true;
    window.removeEventListener("resize", onResize);
    fillAnimation?.cancel();
    content.cancel();
    shell.remove();
    if (node.dataset.editorMorphOwner === owner) {
      delete node.dataset.editorMorphOwner;
      node.classList.remove("has-container-morph");
    }
  } };
}
