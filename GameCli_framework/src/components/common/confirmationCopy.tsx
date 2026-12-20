import { useGameText } from '../shell/gameText';
import { CONFIRMATION_SAFETY_COPY, resolveConfirmationCopy, type ConfirmationKind,
  type ConfirmationPreviewKind } from "../../../../shared/cartridge/confirmationLayout";
import { useRuntimeUILayout } from "../../uiSkin/uiSkinRuntime";
import { Button } from "./Button";
import { Modal } from "./Modal";

export function useConfirmationCopy<K extends ConfirmationKind>(kind: K) {
  const ui = useGameText();
  const overrides = useRuntimeUILayout().confirmationLayout?.copy;
  const copy = resolveConfirmationCopy(kind, overrides);
  const localized = { ...copy };
  for (const [key, value] of Object.entries(copy)) {
    if (typeof value === 'string' && !Object.prototype.hasOwnProperty.call(overrides?.[kind] ?? {}, key)) {
      Object.assign(localized, { [key]: ui(value) });
    }
  }
  return localized;
}

export function ConfirmationMessage({ body, safety }: { body: string; safety: string }) {
  const ui = useGameText();
  return <>
    {body && <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{body}</p>}
    <p>{ui(safety)}</p>
  </>;
}

export function ConfirmationPreviewDialog({ kind, onClose }: { kind: ConfirmationPreviewKind; onClose: () => void }) {
  const ui = useGameText();
  const automaticFailure = kind === "exitSaveFailed";
  const manualFailure = kind === "exitManualSaveFailed";
  const exitCopy = useConfirmationCopy("exit");
  const purpose = automaticFailure || manualFailure ? "exit" : kind;
  const copy = useConfirmationCopy(purpose);
  const safety = CONFIRMATION_SAFETY_COPY[automaticFailure ? "exitAutoSave" : manualFailure
    ? "exitWithoutAutoSave" : purpose === "exit" ? "exitPreview" : purpose];
  return <Modal title={copy.title} onClose={onClose}>
    <ConfirmationMessage body={copy.body} safety={safety} />
    {(automaticFailure || manualFailure) && <p className="inline-error runtime-exit-status" role="status">
      {ui("保存失败（预览）。游戏仍保持打开。")}
    </p>}
    <div className="modal-actions">
      <Button variant="ghost" data-modal-cancel onClick={onClose}>{copy.cancel}</Button>
      {automaticFailure || manualFailure ? <>
        <Button onClick={onClose}>{automaticFailure ? exitCopy.retry : exitCopy.returnToSave}</Button>
        <Button className="exit-confirm-button" onClick={onClose}>{exitCopy.discard}</Button>
      </> : <Button className={kind === "discardExit" ? "exit-confirm-button" : undefined} onClick={onClose}>{copy.confirm}</Button>}
    </div>
  </Modal>;
}
