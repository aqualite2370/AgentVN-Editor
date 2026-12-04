import { useState } from "react";
import { useRuntimeStore } from "../../store/runtimeStore";
import { Button } from "../common/Button";
import { Modal } from "../common/Modal";
import { ConfirmationMessage, useConfirmationCopy } from "../common/confirmationCopy";
import { CONFIRMATION_SAFETY_COPY } from "../../../../shared/cartridge/confirmationLayout";

export function QuickLoadDialog() {
  const candidate = useRuntimeStore(state => state.quickLoadCandidate);
  const cancel = useRuntimeStore(state => state.cancelQuickLoad);
  const confirm = useRuntimeStore(state => state.confirmQuickLoad);
  const notice = useRuntimeStore(state => state.saveNotice);
  const [pending, setPending] = useState(false);
  const copy = useConfirmationCopy("quickLoad");
  if (!candidate) return null;
  async function load() {
    if (pending) return;
    setPending(true);
    try { await confirm(); } finally { setPending(false); }
  }
  return (
    <Modal title={copy.title} onClose={() => { if (!pending) cancel(); }}>
      <ConfirmationMessage body={copy.body} safety={CONFIRMATION_SAFETY_COPY.quickLoad} />
      <p>{new Date(candidate.created_at).toLocaleString()}</p>
      {notice?.status === "error" && <p role="alert">{notice.message}</p>}
      <div className="modal-actions">
        <Button variant="ghost" data-modal-cancel disabled={pending} onClick={cancel}>{copy.cancel}</Button>
        <Button data-testid="confirm-quick-load" loading={pending} onClick={() => void load()}>{copy.confirm}</Button>
      </div>
    </Modal>
  );
}
