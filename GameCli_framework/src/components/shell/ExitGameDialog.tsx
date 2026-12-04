import { useState } from "react";
import { useRuntimeStore } from "../../store/runtimeStore";
import { closeStandaloneRuntimeWindow } from "../../utils/runtimeWindowClose";
import { closeAfterSave, closeWithoutSave } from "../../utils/runtimeExitFlow";
import { useSettingsStore } from "../../store/settingsStore";
import { Button } from "../common/Button";
import { Modal } from "../common/Modal";
import { ConfirmationMessage, useConfirmationCopy } from "../common/confirmationCopy";
import { CONFIRMATION_SAFETY_COPY } from "../../../../shared/cartridge/confirmationLayout";

/** All exit entry points share the same autosave and native-window boundary. */
export function ExitGameDialog() {
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  const [saveFailed, setSaveFailed] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const flushAutoSave = useRuntimeStore((state) => state.flushAutoSave);
  const closeExitConfirmation = useRuntimeStore((state) => state.closeExitConfirmation);
  const isPreview = useRuntimeStore((state) => state.runtimeMode === "preview");
  const autoSaveEnabled = useSettingsStore((state) => state.settings.autoSaveEnabled);
  const canAutoSaveOnExit = !isPreview && autoSaveEnabled;
  const copy = useConfirmationCopy("exit");
  const discardCopy = useConfirmationCopy("discardExit");

  function dismiss() {
    if (!pending) closeExitConfirmation();
  }

  function returnToGame() {
    if (pending) return;
    const runtime = useRuntimeStore.getState();
    closeExitConfirmation();
    if (runtime.screen !== "playing") void runtime.resumeActiveGame();
  }

  async function confirm() {
    if (pending) return;
    setPending(true);
    setStatus("");
    setSaveFailed(false);
    const result = await closeAfterSave(flushAutoSave, closeStandaloneRuntimeWindow);
    if (result.status === "save-failed") {
      setSaveFailed(true);
      setStatus(`保存失败：${result.message}。游戏仍保持打开。`);
    } else if (result.status === "preview") {
      setStatus("预览模式不会关闭编辑器。");
    } else if (result.status === "failed") {
      setStatus("无法关闭游戏窗口，请重试。");
    }
    setPending(false);
  }

  async function discardAndExit() {
    if (pending) return;
    setPending(true);
    setDiscardConfirmOpen(false);
    const result = await closeWithoutSave(closeStandaloneRuntimeWindow);
    if (result.status === "preview") setStatus("预览模式不会关闭编辑器。");
    if (result.status === "failed") setStatus("无法关闭游戏窗口，请重试。");
    setPending(false);
  }

  return <>
    <Modal title={copy.title} onClose={dismiss}>
    <ConfirmationMessage body={copy.body} safety={CONFIRMATION_SAFETY_COPY[
      isPreview ? "exitPreview" : canAutoSaveOnExit ? "exitAutoSave" : "exitWithoutAutoSave"
    ]} />
    {status && <p className="inline-error runtime-exit-status" role="status">{status}</p>}
    <div className="modal-actions">
      <Button data-modal-initial-focus onClick={dismiss} disabled={pending}>{copy.cancel}</Button>
      {saveFailed ? <>
        {canAutoSaveOnExit
          ? <Button data-testid="retry-exit-save" loading={pending} onClick={() => void confirm()}>{copy.retry}</Button>
          : <Button data-testid="return-to-save" disabled={pending} onClick={returnToGame}>{copy.returnToSave}</Button>}
        <Button className="exit-confirm-button" data-testid="discard-exit-save"
          disabled={pending} onClick={() => setDiscardConfirmOpen(true)}>{copy.discard}</Button>
      </> : <Button className="exit-confirm-button" data-testid="confirm-exit-game"
        loading={pending} onClick={() => void confirm()}>{copy.confirm}</Button>}
    </div>
    </Modal>
    {discardConfirmOpen && <Modal title={discardCopy.title} onClose={() => setDiscardConfirmOpen(false)}>
      <ConfirmationMessage body={discardCopy.body} safety={CONFIRMATION_SAFETY_COPY.discardExit} />
      <div className="modal-actions">
        <Button data-modal-initial-focus onClick={() => setDiscardConfirmOpen(false)}>{discardCopy.cancel}</Button>
        <Button className="exit-confirm-button" data-testid="confirm-discard-exit"
          loading={pending} onClick={() => void discardAndExit()}>{discardCopy.confirm}</Button>
      </div>
    </Modal>}
  </>;
}
