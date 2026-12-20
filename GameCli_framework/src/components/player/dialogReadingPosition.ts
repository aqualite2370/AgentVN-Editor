import type { DialogState } from "../../types/settings";

type ReadingLayout = {
  text: string;
  pageStarts: number[];
  fontScale: number;
  lineSpacing: number;
  selectedPage: number;
  anchor?: number;
};

// Use the engine-owned dialogue, which survives screen changes and is
// replaced for a new command or an explicit save restore.
const readingLayouts = new WeakMap<DialogState, ReadingLayout>();

export function pageAfterReadingPreferenceChange(
  dialog: DialogState,
  pages: readonly string[],
  currentPage: number,
  fontScale: number,
  lineSpacing: number,
  displayedText = dialog.text,
): number {
  const fallback = Math.min(currentPage, Math.max(0, pages.length - 1));
  if (pages.join("") !== displayedText) {
    readingLayouts.delete(dialog);
    return fallback;
  }
  let offset = 0;
  const pageStarts = pages.map(page => {
    const start = offset;
    offset += page.length;
    return start;
  });
  const last = readingLayouts.get(dialog);
  const previous = last?.text === displayedText ? last : undefined;
  const preferenceChanged = previous?.fontScale !== fontScale || previous?.lineSpacing !== lineSpacing;
  const anchor = preferenceChanged
    ? previous?.pageStarts[currentPage]
    : previous?.selectedPage === currentPage ? previous.anchor : undefined;
  let selectedPage = fallback;
  if (anchor !== undefined) {
    selectedPage = 0;
    while (selectedPage + 1 < pageStarts.length && pageStarts[selectedPage + 1] <= anchor) selectedPage++;
  }
  readingLayouts.set(dialog, { text: displayedText, pageStarts, fontScale, lineSpacing, selectedPage, anchor });
  return selectedPage;
}
