import { toSvg } from "html-to-image";
import { assetResolver } from "./assetResolver";
import { alignSpriteImage, retrySpriteWithoutCors, spriteCrossOrigin } from "../../../shared/ui/spriteVisibleHeight";
import { mediaAreaStyle } from "../../../shared/cartridge/mediaArea";
import type { SaveData } from "../types/save";
import { DEFAULT_SPRITE_SCALE, sanitizeSpritePlacementScale } from "../../../shared/cartridge/spriteScale";
import { sanitizeSpriteOffsetX, sanitizeSpriteOffsetY } from "../../../shared/cartridge/spritePlacement";
import { orderedVisibleSprites, resolveSpriteStageLayouts } from "./spriteStageLayout";

export const SAVE_PREVIEW_VERSION = 2;

const PREVIEW_WIDTH = 480;
const PREVIEW_HEIGHT = 270;
const FALLBACK_STAGE_WIDTH = 1280;
const FALLBACK_STAGE_HEIGHT = 720;
const MAX_PREVIEW_BYTES = 120 * 1024;
const PREVIEW_EXCLUDED_SELECTOR = [
  ".playback-controls",
  ".save-status-toast",
  ".animation-hint",
  "[data-save-preview-exclude='true']",
].join(",");

interface PreviewIdentity {
  scene_id: string;
  command_index: number;
}

interface CachedLivePreview extends PreviewIdentity {
  image: string;
}

let cachedLivePreview: CachedLivePreview | undefined;

function previewIdentity(save: PreviewIdentity): string {
  return `${save.scene_id}:${save.command_index}`;
}

function playerIdentity(player: HTMLElement): PreviewIdentity | undefined {
  const sceneId = player.dataset.currentSceneId;
  const commandIndex = Number(player.dataset.currentCommandIndex);
  if (!sceneId || !Number.isInteger(commandIndex)) return undefined;
  return { scene_id: sceneId, command_index: commandIndex };
}

function identityMatches(expected: PreviewIdentity, actual: PreviewIdentity | undefined): boolean {
  return Boolean(actual && previewIdentity(expected) === previewIdentity(actual));
}

function appendImage(
  parent: HTMLElement,
  src: string | undefined,
  style: Partial<CSSStyleDeclaration>,
  alt = "",
  alignVisibleHeight = false,
) {
  if (!src) return;
  const image = document.createElement("img");
  if (alignVisibleHeight) {
    image.crossOrigin = spriteCrossOrigin(src) ?? null;
    image.onload = () => alignSpriteImage(image);
    image.onerror = () => retrySpriteWithoutCors(image);
  }
  image.src = src;
  image.alt = alt;
  Object.assign(image.style, style);
  parent.append(image);
}

function videoPreviewFrame(src: string | undefined, use: "background" | "focus"): string | undefined {
  if (!src) return;
  const video = Array.from(document.querySelectorAll<HTMLVideoElement>(`video[data-scene-video="${use}"]`))
    .find(v => v.src === src && !v.closest('[data-transition-role="previous"]') && v.readyState >= 2);
  if (!video?.videoWidth || !video.videoHeight) return;
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, PREVIEW_WIDTH/video.videoWidth, PREVIEW_HEIGHT/video.videoHeight);
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.filter = video.style.filter || "none";
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", .85);
  } catch {
    // A video that cannot be sampled must not prevent saving progress.
    return;
  }
}

function backgroundObjectFit(fit?: SaveData["background_fit"]): CSSStyleDeclaration["objectFit"] {
  if (fit === "contain" || fit === "cover") return fit;
  return "fill";
}

function createFallbackPreviewStage(save: SaveData): HTMLElement {
  const stage = document.createElement("section");
  stage.setAttribute("aria-hidden", "true");
  Object.assign(stage.style, {
    position: "fixed",
    left: "0",
    top: "0",
    width: `${FALLBACK_STAGE_WIDTH}px`,
    height: `${FALLBACK_STAGE_HEIGHT}px`,
    overflow: "hidden",
    background: "#090d14",
    color: "#f6f8ff",
    fontFamily: 'Inter, "Segoe UI", sans-serif',
    zIndex: "-9999",
    pointerEvents: "none",
  } satisfies Partial<CSSStyleDeclaration>);

  const impulse = document.createElement("div");
  const pose = document.createElement("div");
  const frame = save.camera?.visual_frame;
  const cameraPose = frame?.pose ?? { center_x: 0.5, center_y: 0.5, zoom: 1 };
  const cameraImpulse = frame?.impulse ?? { offset_x: 0, offset_y: 0, zoom_delta: 0 };
  const translateX = (0.5 - cameraPose.zoom * cameraPose.center_x) * FALLBACK_STAGE_WIDTH;
  const translateY = (0.5 - cameraPose.zoom * cameraPose.center_y) * FALLBACK_STAGE_HEIGHT;
  Object.assign(impulse.style, {
    position: "absolute",
    inset: "0",
    transformOrigin: "50% 50%",
    transform: [
      `translate3d(${cameraImpulse.offset_x * FALLBACK_STAGE_WIDTH}px, ${cameraImpulse.offset_y * FALLBACK_STAGE_HEIGHT}px, 0)`,
      `scale(${1 + cameraImpulse.zoom_delta})`,
    ].join(" "),
  } satisfies Partial<CSSStyleDeclaration>);
  Object.assign(pose.style, {
    position: "absolute",
    inset: "0",
    transformOrigin: "0 0",
    transform: `matrix(${cameraPose.zoom}, 0, 0, ${cameraPose.zoom}, ${translateX}, ${translateY})`,
  } satisfies Partial<CSSStyleDeclaration>);
  impulse.append(pose);
  stage.append(impulse);

  const background = assetResolver.resolveBackground(save.background);
  appendImage(pose, save.background_playback ? videoPreviewFrame(background, "background") : background, {
    position: "absolute",
    inset: "0",
    width: "100%",
    height: "100%",
    objectFit: backgroundObjectFit(save.background_fit),
  });

  const sprites = orderedVisibleSprites(save.sprites, save.sprite_order);
  const layouts = resolveSpriteStageLayouts({
    width: FALLBACK_STAGE_WIDTH,
    height: FALLBACK_STAGE_HEIGHT,
    uiScale: 1,
  }, sprites);
  sprites.forEach((sprite) => {
    const layout = layouts.get(sprite.character_id)!;
    const offsetX = FALLBACK_STAGE_WIDTH * sanitizeSpriteOffsetX(sprite.offset_x) / 100;
    const offsetY = FALLBACK_STAGE_HEIGHT * sanitizeSpriteOffsetY(sprite.offset_y) / 100;
    const slot = document.createElement("div");
    Object.assign(slot.style, {
      position: "absolute",
      left: `${layout.left}px`,
      bottom: `${layout.bottom}px`,
      width: `${layout.width}px`,
      height: `${layout.height}px`,
      display: "grid",
      placeItems: "end center",
      transform: `translate3d(${offsetX}px, ${-offsetY}px, 0)`,
      transformOrigin: "center bottom",
      overflow: "visible",
    } satisfies Partial<CSSStyleDeclaration>);
    appendImage(slot, assetResolver.resolveSprite(sprite.sprite_id), {
      display: "block",
      width: "auto",
      maxWidth: "100%",
      height: "auto",
      maxHeight: "100%",
      objectFit: "contain",
      objectPosition: "center bottom",
      transform: `scale(${sanitizeSpritePlacementScale(sprite.scale, DEFAULT_SPRITE_SCALE)})`,
      transformOrigin: "center bottom",
    }, "", sprite.align_visible_height === true);
    pose.append(slot);
  });

  if (save.focused_image) {
    const backdrop = document.createElement("div");
    Object.assign(backdrop.style, {
      position: "absolute",
      inset: "0",
      display: "grid",
      placeItems: "center",
      background: `rgba(0, 0, 0, ${save.focused_image.backdrop_opacity})`,
    });
    const media = assetResolver.resolveAsset(save.focused_image.image_id);
    const area = mediaAreaStyle(save.focused_image.display_area);
    appendImage(backdrop, save.focused_image.playback ? videoPreviewFrame(media, "focus") : media, {
      width: "78%",
      height: "78%",
      ...(area && {position:"absolute", ...area}),
      objectFit: backgroundObjectFit(save.focused_image.image_fit),
    });
    stage.append(backdrop);
  }

  if (save.preview_choices?.length) {
    const choices = document.createElement("div");
    Object.assign(choices.style, {
      position: "absolute",
      left: "50%",
      top: "44%",
      width: "58%",
      display: "grid",
      gap: "12px",
      transform: "translate(-50%, -50%)",
    });
    save.preview_choices.slice(0, 4).forEach((label) => {
      const choice = document.createElement("div");
      choice.textContent = label;
      Object.assign(choice.style, {
        padding: "16px 24px",
        border: "1px solid rgba(255,255,255,.38)",
        borderRadius: "7px",
        background: "rgba(12,17,27,.82)",
        fontSize: "24px",
        textAlign: "center",
      });
      choices.append(choice);
    });
    stage.append(choices);
  }

  if (save.dialog?.text) {
    const dialog = document.createElement("div");
    Object.assign(dialog.style, {
      position: "absolute",
      left: "5%",
      right: "5%",
      bottom: "5%",
      minHeight: "22%",
      padding: "24px 34px",
      boxSizing: "border-box",
      border: "1px solid rgba(210,220,234,.38)",
      borderRadius: "10px",
      background: "rgba(8,13,22,.88)",
      boxShadow: "0 12px 30px rgba(0,0,0,.28)",
    });
    if (save.dialog.speaker) {
      const speaker = document.createElement("strong");
      speaker.textContent = save.dialog.speaker;
      Object.assign(speaker.style, {
        display: "block",
        marginBottom: "8px",
        color: "#d9b86c",
        fontSize: "25px",
      });
      dialog.append(speaker);
    }
    const text = document.createElement("span");
    text.textContent = save.dialog.text;
    Object.assign(text.style, {
      display: "-webkit-box",
      overflow: "hidden",
      fontSize: "25px",
      lineHeight: "1.45",
      webkitLineClamp: "2",
      webkitBoxOrient: "vertical",
    });
    dialog.append(text);
    stage.append(dialog);
  }

  return stage;
}

async function waitForImages(stage: HTMLElement): Promise<void> {
  const images = Array.from(stage.querySelectorAll("img"));
  await Promise.all(images.map((image) => {
    if (image.complete) return image.decode?.().catch(() => undefined) ?? Promise.resolve();
    return new Promise<void>((resolve) => {
      image.addEventListener("load", () => resolve(), { once: true });
      image.addEventListener("error", () => resolve(), { once: true });
      window.setTimeout(resolve, 1800);
    });
  }));
}

async function encodePreview(canvas: HTMLCanvasElement): Promise<string | undefined> {
  for (const quality of [0.82, 0.74, 0.64, 0.54, 0.44, 0.36]) {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/webp", quality));
    if (!blob || blob.size > MAX_PREVIEW_BYTES) continue;
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }
}

async function snapshotCanvas(node: HTMLElement, width: number, height: number, excludeControls = false) {
  const svg = await toSvg(node, { width, height, backgroundColor: "#090d14",
    filter: excludeControls ? child => !(child instanceof Element && child.matches(PREVIEW_EXCLUDED_SELECTOR)) : undefined });
  const image = new Image();
  image.src = svg;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = PREVIEW_WIDTH;
  canvas.height = PREVIEW_HEIGHT;
  // The only consumer reads the pixels back for a save thumbnail.
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Cannot create save preview canvas");
  context.fillStyle = "#090d14";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export function getCachedSavePreview(save: PreviewIdentity): string | undefined {
  return cachedLivePreview && identityMatches(save, cachedLivePreview)
    ? cachedLivePreview.image
    : undefined;
}

export function clearCachedSavePreview(): void {
  cachedLivePreview = undefined;
}

async function matchingStoryPlayer(save: PreviewIdentity): Promise<HTMLElement | undefined> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const player = document.querySelector<HTMLElement>(".story-player[data-runtime-screen='playing']");
    if (player && identityMatches(save, playerIdentity(player))) return player;
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
  }
  return undefined;
}

export async function captureCurrentSavePreview(save: PreviewIdentity): Promise<string | undefined> {
  const player = await matchingStoryPlayer(save);
  if (!player) return undefined;
  const rect = player.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return undefined;
  try {
    await waitForImages(player);
    if (!player.isConnected || !identityMatches(save, playerIdentity(player))) return undefined;
    const canvas = await snapshotCanvas(player, rect.width, rect.height, true);
    const activePlayer = document.querySelector<HTMLElement>(".story-player[data-runtime-screen='playing']");
    if (activePlayer !== player || !identityMatches(save, playerIdentity(activePlayer))) return undefined;
    return await encodePreview(canvas);
  } catch (error) {
    console.warn("Live save preview capture failed.", error);
    return undefined;
  }
}

export async function cacheCurrentSavePreview(save: PreviewIdentity): Promise<string | undefined> {
  const image = await captureCurrentSavePreview(save);
  if (image) cachedLivePreview = { ...save, image };
  return image;
}

export async function renderSavePreviewFromState(save: SaveData): Promise<string | undefined> {
  const stage = createFallbackPreviewStage(save);
  document.body.append(stage);
  try {
    await waitForImages(stage);
    const canvas = await snapshotCanvas(stage, FALLBACK_STAGE_WIDTH, FALLBACK_STAGE_HEIGHT);
    return await encodePreview(canvas);
  } catch (error) {
    console.warn("Save preview fallback render failed.", error);
    return undefined;
  } finally {
    stage.remove();
  }
}

export async function captureSavePreview(
  save: SaveData,
  preferredPreview?: string,
): Promise<string | undefined> {
  return preferredPreview
    ?? getCachedSavePreview(save)
    ?? await captureCurrentSavePreview(save)
    ?? await renderSavePreviewFromState(save);
}
