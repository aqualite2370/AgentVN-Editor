export const DEFAULT_SPRITE_OFFSET_X = 0;
export const DEFAULT_SPRITE_OFFSET_Y = 0;
export const MIN_SPRITE_OFFSET_X = -40;
export const MAX_SPRITE_OFFSET_X = 40;
export const MIN_SPRITE_OFFSET_Y = -30;
export const MAX_SPRITE_OFFSET_Y = 30;
export const SPRITE_OFFSET_STEP = 0.5;

export function isValidSpriteOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function sanitizeOffset(value: unknown, fallback: number): number {
  const numeric = typeof value === "string" && value.trim() ? Number(value) : value;
  return isValidSpriteOffset(numeric) ? numeric : fallback;
}

export function sanitizeSpriteOffsetX(value: unknown, fallback = DEFAULT_SPRITE_OFFSET_X): number {
  return sanitizeOffset(value, fallback);
}

export function sanitizeSpriteOffsetY(value: unknown, fallback = DEFAULT_SPRITE_OFFSET_Y): number {
  return sanitizeOffset(value, fallback);
}

export function nullableSpriteOffsetX(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  return sanitizeSpriteOffsetX(value);
}

export function nullableSpriteOffsetY(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  return sanitizeSpriteOffsetY(value);
}

// Structured novel generation still follows its original bounded offset contract.
export function isValidSpriteOffsetX(value: unknown): value is number {
  return isValidSpriteOffset(value)
    && value >= MIN_SPRITE_OFFSET_X
    && value <= MAX_SPRITE_OFFSET_X
    && Math.abs(value / SPRITE_OFFSET_STEP - Math.round(value / SPRITE_OFFSET_STEP)) < 1e-8;
}

export function isValidSpriteOffsetY(value: unknown): value is number {
  return isValidSpriteOffset(value)
    && value >= MIN_SPRITE_OFFSET_Y
    && value <= MAX_SPRITE_OFFSET_Y
    && Math.abs(value / SPRITE_OFFSET_STEP - Math.round(value / SPRITE_OFFSET_STEP)) < 1e-8;
}
