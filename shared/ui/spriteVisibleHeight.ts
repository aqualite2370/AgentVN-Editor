// A slot is taller than the usual 2:3 standee. Leave headroom for focus
// animations; the author's own scale is still applied around the feet.
const visibleSlotFraction = 0.85;
type Bounds = { height: number; bottom: number };
const cache = new Map<string, Bounds | null>();
let cachedChars = 0;

function measure(image: HTMLImageElement): Bounds | null {
  const { naturalWidth: w, naturalHeight: h } = image;
  if (!w || !h) return null;
  const canvas = document.createElement("canvas");
  canvas.width = Math.min(w, 512);
  canvas.height = Math.min(h, 1024);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const { width, height } = canvas;
  ctx.drawImage(image, 0, 0, width, height);
  const pixels = ctx.getImageData(0, 0, width, height).data;
  let first = height;
  let last = -1;
  let previous = false;
  for (let y = 0; y < height; y++) {
    let hits = 0;
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] > 32 && ++hits >= 2) break;
    }
    // Ignore isolated pixels / rows outside the silhouette.
    if (hits >= 2 && previous) {
      first = Math.min(first, y - 1);
      last = y;
    }
    previous = hits >= 2;
  }
  const fraction = (last + 1 - first) / height;
  // Avoid blowing up empty, tiny or panoramic artwork.
  if (fraction < 0.25 || w / (h * fraction) > 1.6) return null;
  return { height: fraction, bottom: (height - last - 1) / height };
}

function boundsFor(image: HTMLImageElement): Bounds | null {
  const key = image.currentSrc || image.src;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const bounds = measure(image);
  // Keep only measurements, with a separate budget for embedded data URLs.
  if (key.length <= 4_000_000) {
    while (cache.size >= 128 || cachedChars + key.length > 8_000_000) {
      const oldest = cache.keys().next().value!;
      cachedChars -= oldest.length;
      cache.delete(oldest);
    }
    cachedChars += key.length;
    cache.set(key, bounds);
  }
  return bounds;
}

export function spriteCrossOrigin(url: string): "anonymous" | undefined {
  // The editor serves project images from a separate loopback port.
  return /^(?:https?:\/\/(?:(?:agentvn-resource|asset)\.localhost\/|(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/project\/assets\/)|(?:asset|agentvn-resource):)/i.test(url)
    ? "anonymous" : undefined;
}

export function retrySpriteWithoutCors(image: HTMLImageElement): void {
  if (!image.hasAttribute("crossorigin")) return;
  image.removeAttribute("crossorigin");
  image.src = image.src;
}

/** Call on load on a fresh image for each source/mode. Percentage sizing
 * follows slot resizes without measuring layout or re-reading the bitmap. */
export function alignSpriteImage(image: HTMLImageElement, cameraAnchor?: string): void {
  let bounds: Bounds | null;
  try {
    bounds = boundsFor(image);
  } catch {
    // A non-readable canvas must not break normal image playback.
    return;
  }
  if (!bounds) return;
  const anchor = cameraAnchor === "left" ? 22 : cameraAnchor === "right" ? 78 : 50;
  const height = 100 * visibleSlotFraction * (cameraAnchor ? 0.92 : 1) / bounds.height;
  Object.assign(image.style, {
    position: "absolute",
    left: cameraAnchor ? `calc(${anchor}% + var(--sprite-offset-x, 0%))` : "50%",
    right: "auto",
    bottom: cameraAnchor ? "var(--sprite-offset-y, 0%)" : "0",
    width: "auto",
    height: `${height}%`,
    maxWidth: "none",
    maxHeight: "none",
    translate: `-50% ${bounds.bottom * 100}%`,
    transformOrigin: `50% ${(1 - bounds.bottom) * 100}%`,
  });
}
