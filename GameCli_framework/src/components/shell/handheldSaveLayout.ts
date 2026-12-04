import { useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";

const dateFormat = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" });
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
export function saveTimestamp(value: Date) {
  return Number.isFinite(value.getTime())
    ? { date: dateFormat.format(value), clock: clockFormat.format(value) }
    : { date: value.toLocaleDateString(), clock: "" };
}

const sixSlots = { capacity: 6, style: {} as CSSProperties, arrangement: undefined as string | undefined };
const dateSamples = [11, 23].map(hour => saveTimestamp(new Date(2026, 10, 28, hour, 58, 58)));
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

function measureLayout(grid: HTMLElement, columns: number, chapter: string) {
  const css = getComputedStyle(grid);
  const numeric = (value: string) => parseFloat(value) || 0;
  const width = grid.clientWidth - numeric(css.paddingLeft) - numeric(css.paddingRight);
  const height = grid.clientHeight - numeric(css.paddingTop) - numeric(css.paddingBottom);
  if (width <= 0 || height <= 0) return sixSlots;
  const cardWidth = (width - numeric(css.columnGap) * (columns - 1)) / columns - 2;
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return sixSlots;
  const sample = grid.querySelector(".save-card-copy > span") ?? grid.querySelector(".save-card-copy");
  const textFamily = sample ? getComputedStyle(sample).fontFamily : css.fontFamily;
  const clockFamily = 'ui-monospace, "Cascadia Mono", monospace';
  // Calculate against the whole project's caption budget. Empty pages and deletes
  // retain the same tracks and absolute slot boundaries.
  for (let rows = Math.ceil(6 / columns); rows >= 1; rows--) {
    const cardHeight = (height - numeric(css.rowGap) * (rows - 1)) / rows - 2;
    const arrangements = cardHeight <= 82 && cardWidth >= 1.5 * cardHeight ? ["side", "stack"] : ["stack", "side"];
    for (const arrangement of arrangements) {
      const side = arrangement === "side";
      const pictureWidth = side ? Math.min(cardWidth * .48, cardHeight * 16 / 9) : cardWidth;
      const copyWidth = (side ? cardWidth - pictureWidth : cardWidth) - 8;
      const font = clamp(Math.min(cardHeight * .095, cardWidth * .065), side ? 10 : 9, 16);
      const heading = clamp(Math.min(cardHeight * .12, copyWidth * .12), side ? 12 : 10, 22);
      context.font = `${font}px ${clockFamily}`;
      const date = Math.ceil(Math.max(...dateSamples.map(s => context.measureText(s.date).width)));
      const clock = Math.ceil(Math.max(...dateSamples.map(s => context.measureText(s.clock).width)));
      if (Math.max(date, clock) + 1 > copyWidth) continue;
      const split = date + clock + 5 > copyWidth;
      context.font = `${font}px ${textFamily}`;
      const chapterRows = context.measureText(chapter).width + 1 > copyWidth ? 2 : 1;
      const line = font * 1.35;
      const textHeight = 2 + heading * 1.3 + line * (chapterRows + (split ? 2 : 1));
      const copyHeight = Math.max(cardHeight * .44, textHeight);
      const pictureHeight = Math.min(pictureWidth * 9 / 16, side ? cardHeight : cardHeight - copyHeight);
      if (textHeight > cardHeight || pictureHeight < 36) continue;
      return {
        capacity: Math.min(6, rows * columns), arrangement,
        style: {
          "--save-heading": `${heading}px`, "--save-font": `${font}px`,
          "--save-picture-width": `${pictureWidth}px`, "--save-copy-height": `${copyHeight}px`,
        } as CSSProperties,
      };
    }
  }
  // A constrained authored rectangle may be smaller than a single readable row.
  // Keep the authored columns in a scrollable grid with readable minimum tracks.
  return { capacity: Math.min(6, columns), arrangement: "scroll", style: {} as CSSProperties };
}

export function useHandheldSaveLayout(region: RefObject<HTMLDivElement | null>, handheld: boolean,
  columns: number, chapter: string, layout: unknown, gameId: string | undefined) {
  const [budget, setBudget] = useState(sixSlots);
  useLayoutEffect(() => {
    const grid = region.current?.querySelector<HTMLElement>(".save-page-current .save-grid");
    if (!handheld || !grid) return;
    let active = true;
    const update = () => {
      if (!active) return;
      const next = measureLayout(grid, columns, chapter);
      setBudget(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(grid);
    document.fonts?.ready.then(update);
    document.fonts?.addEventListener("loadingdone", update);
    return () => {
      active = false;
      observer.disconnect();
      document.fonts?.removeEventListener("loadingdone", update);
    };
  }, [region, handheld, columns, chapter, layout, gameId]);
  return handheld ? budget : sixSlots;
}
