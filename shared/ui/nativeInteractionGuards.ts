const SELECTABLE_TEXT_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='textbox']",
  "[data-selectable-text]",
].join(", ");

function targetElement(target: EventTarget | null, targetDocument: Document): Element | null {
  const view = targetDocument.defaultView;
  if (view && target instanceof view.Element) return target;
  if (view && target instanceof view.Node) return target.parentElement;
  return targetDocument.activeElement;
}

function allowsTextSelection(target: EventTarget | null, targetDocument: Document): boolean {
  return Boolean(targetElement(target, targetDocument)?.closest(SELECTABLE_TEXT_SELECTOR));
}

export function installNativeInteractionGuards(targetDocument: Document): () => void {
  let touchOnOrdinaryText = false;

  function preventContextMenu(event: Event) {
    if (!allowsTextSelection(event.target, targetDocument)) event.preventDefault();
  }

  function preventOrdinaryTextSelection(event: Event) {
    if (allowsTextSelection(event.target, targetDocument)) return;
    event.preventDefault();
  }

  function preventDoubleClickSelection(event: MouseEvent) {
    if (event.button === 0 && event.detail > 1 && !allowsTextSelection(event.target, targetDocument)) {
      // Only cancel the native selection default. Keep click and dblclick for the app.
      event.preventDefault();
    }
  }

  function rememberPointer(event: PointerEvent) {
    touchOnOrdinaryText = event.pointerType === "touch" && !allowsTextSelection(event.target, targetDocument);
  }

  // Some WebViews report a touch selection only after the range changes.
  function clearOrdinaryTouchSelection() {
    if (!touchOnOrdinaryText) return;
    const selection = targetDocument.getSelection();
    if (!selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode) return;
    if (!allowsTextSelection(selection.anchorNode, targetDocument) && !allowsTextSelection(selection.focusNode, targetDocument)) {
      selection.removeAllRanges();
    }
  }

  targetDocument.addEventListener("contextmenu", preventContextMenu, true);
  targetDocument.addEventListener("selectstart", preventOrdinaryTextSelection, true);
  targetDocument.addEventListener("mousedown", preventDoubleClickSelection, true);
  targetDocument.addEventListener("pointerdown", rememberPointer, true);
  targetDocument.addEventListener("selectionchange", clearOrdinaryTouchSelection);

  return () => {
    targetDocument.removeEventListener("contextmenu", preventContextMenu, true);
    targetDocument.removeEventListener("selectstart", preventOrdinaryTextSelection, true);
    targetDocument.removeEventListener("mousedown", preventDoubleClickSelection, true);
    targetDocument.removeEventListener("pointerdown", rememberPointer, true);
    targetDocument.removeEventListener("selectionchange", clearOrdinaryTouchSelection);
  };
}
