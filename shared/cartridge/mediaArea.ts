/** Percentages of the story stage. Absence preserves the original bounded figure. */
export interface MediaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export type MediaArea = "fullscreen" | "inset" | MediaRect;
export const fullArea: MediaRect = {x:0,y:0,width:100,height:100};
export const insetArea: MediaRect = {x:15,y:15,width:70,height:70};
export const minimumSide = 5;

export function validMediaArea(value: unknown): value is MediaArea {
  if (value === "fullscreen" || value === "inset") return true;
  if (!value || typeof value !== "object") return false;
  const {x,y,width,height} = value as MediaRect;
  return [x,y,width,height].every(Number.isFinite) && x >= 0 && y >= 0
    && width >= minimumSide && height >= minimumSide
    && x + width <= 100 && y + height <= 100;
}

export function areaRect(area: MediaArea): MediaRect {
  return area === "fullscreen" ? fullArea : area === "inset" ? insetArea : area;
}

export function mediaAreaStyle(area?: MediaArea | null) {
  if (!validMediaArea(area)) return undefined;
  const {x,y,width,height} = areaRect(area);
  return {left:`${x}%`,top:`${y}%`,width:`${width}%`,height:`${height}%`};
}
