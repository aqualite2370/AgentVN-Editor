import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Redo2, Undo2 } from "lucide-react";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { OperationResultDialog } from "../common/OperationResultDialog";
import { describeGraphChange } from "../../utils/graphHistoryDescription";
import { backendClient } from "../../api/backendClient";
import type { SceneMemoryOperation } from "../../api/types";

type Direction = "undo" | "redo";
const HistoryRequest = createContext<(direction: Direction) => void>(() => {});

export function GraphHistoryButtons() {
  const request = useContext(HistoryRequest);
  const canUndo = useEditorStore((state) => state.graphHistory.past.length > 0 && !state.activeGeneration);
  const canRedo = useEditorStore((state) => state.graphHistory.future.length > 0 && !state.activeGeneration);
  return <div className="graph-history-buttons" role="group" aria-label="画布历史">
    <button type="button" aria-label="撤销" data-help-key="inspector.undoGraph" disabled={!canUndo}
      onClick={() => request("undo")}><Undo2 size={14} /></button>
    <button type="button" aria-label="重做" data-help-key="inspector.redoGraph" disabled={!canRedo}
      onClick={() => request("redo")}><Redo2 size={14} /></button>
  </div>;
}

export function GraphHistoryShortcuts({ active, children }: { active: boolean; children: ReactNode }) {
  const [dialog, setDialog] = useState<{ direction: Direction; description: string; scene: boolean; memory: boolean }>();
  const [busy, setBusy] = useState(false);
  const replayInFlight = useRef(false);
  const projectId = useProjectStore((state) => state.projectId);
  const loadGeneration = useEditorStore((state) => state.projectLoadGeneration);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const pending = useRef<{
    direction: Direction;
    projectId: string;
    generation: number;
    history: ReturnType<typeof useEditorStore.getState>["graphHistory"];
    confirmed: boolean;
    memory?: SceneMemoryOperation;
    completed?: boolean;
  } | undefined>(undefined);
  useEffect(() => {
    pending.current = undefined;
    setDialog(undefined);
  }, [active, projectId, loadGeneration]);
  const requestHistory = useCallback((direction: Direction, fromKeyboard = false) => {
    if (!active || pending.current || replayInFlight.current || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    const state = useEditorStore.getState();
    if (state.activeGeneration || state.graphHistory.activeBatch) return;
    const entry = direction === "undo"
      ? state.graphHistory.past[state.graphHistory.past.length - 1]
      : state.graphHistory.future[0];
    const action = direction === "undo" ? "撤销" : "重做";
    if (!entry) {
      if (fromKeyboard) state.setNotice(`没有可${action}的操作。`, "info");
      return;
    }
    if (direction === "redo" && !entry.sceneGeneration) {
      state.redoGraphChange();
      return;
    }
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pending.current = { direction, projectId: useProjectStore.getState().projectId,
      generation: state.projectLoadGeneration, history: state.graphHistory, confirmed: false, memory: entry.sceneMemory };
    const description = entry.sceneGeneration ?? ("positions" in entry
      ? `调整 ${entry.positions.size} 个节点的位置` : describeGraphChange(entry, state));
    setDialog({ direction, description,
      scene: Boolean(entry.sceneGeneration), memory: Boolean(entry.sceneMemory) });
  }, [active]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!active || event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey)) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input,textarea,select,[contenteditable],[role='textbox'],[inert]")) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const key = event.key.toLowerCase();
      const undo = key === "z" && !event.shiftKey;
      const redo = key === "y" || (key === "z" && event.shiftKey);
      if (!undo && !redo) return;
      event.preventDefault();
      if (!event.repeat) requestHistory(undo ? "undo" : "redo", true);
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [active, requestHistory]);
  const action = dialog?.direction === "redo" ? "重做" : "撤销";
  function sameHistory(request: NonNullable<typeof pending.current>) {
    const state = useEditorStore.getState();
    return useProjectStore.getState().projectId === request.projectId && state.projectLoadGeneration === request.generation
      && state.graphHistory === request.history && !state.activeGeneration;
  }
  const moveGraph = (direction: Direction, revision?: number) => {
    const state = useEditorStore.getState();
    return direction === "undo" ? state.undoGraphChange(revision) : state.redoGraphChange(revision);
  };
  const confirm = async () => {
    const request = pending.current;
    if (!request || request.confirmed || replayInFlight.current) return;
    request.confirmed = true;
    if (!request.memory || !sameHistory(request)) return;
    const memory = request.memory;
    replayInFlight.current = true;
    setBusy(true);
    const applied = request.direction === "redo";
    try {
      const revision = await backendClient.replaySceneMemory(memory, applied);
      if (pending.current === request && sameHistory(request) && moveGraph(request.direction, revision)) {
        request.completed = true;
        return;
      }
      // A session change during the request must not move the former project's memory by itself.
      const restoredRevision = await backendClient.replaySceneMemory({ ...memory, revision }, !applied);
      const state = useEditorStore.getState();
      if (useProjectStore.getState().projectId === request.projectId && state.projectLoadGeneration === request.generation) {
        const refresh = (entries: typeof state.graphHistory.past) => entries.map((entry) =>
          entry.sceneMemory?.operationId === memory.operationId
            ? { ...entry, sceneMemory: { ...entry.sceneMemory, revision: restoredRevision } }
            : entry);
        useEditorStore.setState({ graphHistory: {
          ...state.graphHistory, past: refresh(state.graphHistory.past), future: refresh(state.graphHistory.future),
        } });
      }
      if (pending.current === request) state.setNotice(`内容已变化，本次${action}未执行。`, "warning");
    } catch (error) {
      const state = useEditorStore.getState();
      const reason = error instanceof Error ? error.message : String(error);
      state.setNotice({
        message: `未能确认记忆${action}，画布未移动。`,
        detail: reason,
        action: "可再次确认同一操作。若相关记忆已被修改，请先检查冲突。",
        tone: "warning",
        reportable: false,
      });
    } finally {
      replayInFlight.current = false;
      setBusy(false);
    }
  };
  const dismiss = () => {
    const request = pending.current;
    pending.current = undefined;
    setDialog(undefined);
    if (!request?.confirmed || !active) return;
    if (!request.memory) {
      if (!sameHistory(request)) {
        useEditorStore.getState().setNotice(`内容已变化，本次${action}未执行。`, "warning");
        return;
      }
      moveGraph(request.direction);
    } else if (!request.completed) {
      return;
    }
    const focusedHistoryButton = returnFocusRef.current?.closest(".graph-history-buttons");
    if (focusedHistoryButton) {
      window.requestAnimationFrame(() => {
        if (returnFocusRef.current?.isConnected && !returnFocusRef.current.matches(":disabled")) return;
        document.querySelector<HTMLButtonElement>(".graph-history-buttons button:not(:disabled)")?.focus();
      });
    }
  };
  return <HistoryRequest.Provider value={requestHistory}>
    {children}
    <OperationResultDialog open={Boolean(dialog)} tone="warning" label={action}
      title={dialog?.scene ? `${action}场景生成？` : "撤销上一步操作？"}
      message={dialog?.scene
        ? `${busy ? `正在${action}场景记忆…` : action === "撤销"
          ? `恢复生成前的画布${dialog.memory ? "和本次自动应用的记忆" : ""}。${dialog.description}`
          : `恢复上次生成的内容${dialog.memory ? "和记忆" : ""}，无需再次调用模型。${dialog.description}`}`
        : `即将撤销：${dialog?.description ?? ""}。可按 Ctrl+Y 重做。`}
      icon={dialog?.direction === "redo" ? <Redo2 size={20} /> : <Undo2 size={20} />}
      testId={dialog?.direction === "redo" ? "editor-redo-confirmation" : "editor-undo-confirmation"}
      busy={busy} confirmLabel="取消" closeAriaLabel={`取消${action}`} inertBackground reducedMotionDurationMs={120}
      returnFocusRef={returnFocusRef}
      contextAction={{ label: `确认${action}`, dismissOnClick: true, onClick: confirm }} onDismiss={dismiss} />
  </HistoryRequest.Provider>;
}
