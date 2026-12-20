import { flushSync } from "react-dom";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

type WindowRange = { start: number; end: number; before: number; after: number };

// Keep the parent grid (including its native keyboard, focus and drop handling).
// Only whole rows are replaced by spacers. Row size comes from the actual cards,
// so panel resizing and font changes don't require a second copy of the CSS.
export function AssetRows<T>({ items, render, host, resetKey }: {
  items: readonly T[];
  render: (item: T) => ReactNode;
  host: "library" | "picker";
  resetKey: string;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  const [range, setRange] = useState<WindowRange>({ start: 0, end: 18, before: 0, after: 0 });
  const large = items.length > 64;
  const lastKey = useRef(resetKey);
  useLayoutEffect(() => {
    const grid = marker.current?.parentElement;
    if (!grid) return;
    const view = host === "picker" ? grid : grid.closest<HTMLElement>(".advanced-tab-scroll");
    if (!view) return;
    if (lastKey.current !== resetKey) {
      lastKey.current = resetKey;
      if (view === grid) view.scrollTop = 0;
      else if (grid.getBoundingClientRect().top < view.getBoundingClientRect().top) view.scrollTop = 0;
    }
    if (!large) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const card = grid.querySelector<HTMLElement>(host === "picker" ? ".asset-picker-card" : ".asset-library-card");
      if (!card || !card.offsetHeight || !view.clientHeight) return;
      const css = getComputedStyle(grid);
      const columns = Math.max(1, css.gridTemplateColumns.split(" ").length);
      const gap = parseFloat(css.rowGap) || 0;
      const pitch = card.offsetHeight + gap;
      const rows = Math.ceil(items.length / columns);
      // While switching tabs the sizing layer is temporarily as tall as its
      // contents. Only the part inside the window can display cards.
      const bounds = view.getBoundingClientRect();
      const viewport = Math.min(view.clientHeight, window.innerHeight);
      const offset = view === grid ? grid.scrollTop : bounds.top - grid.getBoundingClientRect().top;
      const top = Math.min(rows - 1, Math.max(0, Math.floor(offset / pitch) - 3));
      const bottom = Math.min(rows, Math.max(top + 4, Math.ceil((offset + viewport) / pitch) + 3));
      const start = top * columns, end = Math.min(items.length, bottom * columns);
      const before = Math.max(0, top * pitch - gap), after = Math.max(0, (rows - bottom) * pitch - gap);
      setRange(old => old.start === start && old.end === end && old.before === before && old.after === after
        ? old : { start, end, before, after });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    const observer = new ResizeObserver(schedule);
    observer.observe(view);
    if (grid !== view) observer.observe(grid);
    window.addEventListener("resize", schedule);
    view.addEventListener("scroll", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      view.removeEventListener("scroll", schedule);
    };
  }, [host, large, items.length, resetKey]);
  const windowed = large && range.start < items.length;
  // Jump to an unmounted row before moving focus. A pending frame would lose
  // the next keypress if the user holds a key or reverses direction.
  useLayoutEffect(() => {
    const grid = marker.current?.parentElement;
    if (!grid) return;
    const view = host === "picker" ? grid : grid.closest<HTMLElement>(".advanced-tab-scroll");
    if (!view) return;
    const target = host === "picker" ? ".asset-picker-card-main" : ".asset-library-card";
    const move = (event: KeyboardEvent) => {
      const origin = event.target;
      if (!(origin instanceof HTMLElement) || !origin.matches(target) || event.defaultPrevented
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
      if (!["Home", "End", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      const cards = Array.from(grid.querySelectorAll<HTMLElement>(target));
      const index = cards.indexOf(origin);
      if (index < 0) return;
      const css = getComputedStyle(grid);
      const columns = Math.max(1, css.gridTemplateColumns.split(" ").length);
      const from = (windowed ? range.start : 0) + index;
      const last = items.length - 1;
      const delta = event.key === "ArrowDown" ? columns : event.key === "ArrowUp" ? -columns
        : event.key === "ArrowRight" ? 1 : -1;
      const to = event.key === "Home" ? 0 : event.key === "End" ? last
        : Math.min(last, Math.max(0, from + delta));
      event.preventDefault();
      event.stopPropagation();
      if (from === to) return;
      let next = cards[index + to - from];
      if (!next && windowed) {
        const card = origin.closest<HTMLElement>(".asset-picker-card, .asset-library-card");
        if (!card) return;
        const gap = parseFloat(css.rowGap) || 0;
        const pitch = card.offsetHeight + gap;
        const row = Math.floor(to / columns);
        const rows = Math.ceil(items.length / columns);
        const visible = Math.ceil(Math.min(view.clientHeight, window.innerHeight) / pitch);
        const top = Math.max(0, row - visible - 3);
        const bottom = Math.min(rows, row + visible + 4);
        const start = top * columns;
        flushSync(() => setRange({ start, end: Math.min(items.length, bottom * columns),
          before: Math.max(0, top * pitch - gap), after: Math.max(0, (rows - bottom) * pitch - gap) }));
        next = grid.querySelectorAll<HTMLElement>(target)[to - start];
      }
      if (!next?.isConnected) return;
      next.focus({ preventScroll: true });
      const box = (next.closest(".asset-picker-card") ?? next).getBoundingClientRect();
      const bounds = view.getBoundingClientRect();
      const top = bounds.top + view.clientTop;
      const bottom = top + view.clientHeight;
      if (box.top < top) view.scrollTop += box.top - top - 4;
      else if (box.bottom > bottom) view.scrollTop += box.bottom - bottom + 4;
    };
    grid.addEventListener("keydown", move);
    return () => grid.removeEventListener("keydown", move);
  }, [host, items.length, range.start, windowed]);
  return <>
    <span ref={marker} hidden aria-hidden="true" style={{ display: "none" }} />
    {windowed && range.before > 0 && <div aria-hidden="true" style={{ gridColumn: "1 / -1", height: range.before }} />}
    {(windowed ? items.slice(range.start, range.end) : items).map(render)}
    {windowed && range.after > 0 && <div aria-hidden="true" style={{ gridColumn: "1 / -1", height: range.after }} />}
  </>;
}
