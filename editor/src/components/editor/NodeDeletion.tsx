import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { OperationResultDialog } from "../common/OperationResultDialog";

export const NodeDeletion = createContext<(ids: string[]) => void>(() => {});

export function useDeleteNode() {
  const request = useContext(NodeDeletion);
  return (id: string) => request([id]);
}

export function useNodeDeletion(active: boolean) {
  const generation = useEditorStore(state => state.projectLoadGeneration);
  const project = useProjectStore(state => state.projectId);
  const [prompt, setPrompt] = useState<{ title: string; count: number; edges: number }>();
  const pending = useRef<{ confirmed: boolean; commit: () => void } | undefined>(undefined);
  useLayoutEffect(() => {
    pending.current = undefined;
    setPrompt(undefined);
  }, [active, project, generation]);
  const request = useCallback((ids: string[]) => {
    if (!active || pending.current || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    const state = useEditorStore.getState();
    const selected = new Set(ids);
    const targets = state.nodes.filter(n => selected.has(n.id) && n.data.nodeKind !== "start");
    if (!targets.length) return;
    const removing = new Set(targets.map(n => n.id));
    const edges = state.edges.filter(e => removing.has(e.source) || removing.has(e.target)).length;
    const title = targets[0].data.scene?.title || targets[0].data.label || "未命名节点";
    pending.current = {
      confirmed: false,
      commit() {
        const latest = useEditorStore.getState();
        if (latest.projectLoadGeneration !== generation || useProjectStore.getState().projectId !== project) return;
        if (latest.graphHistory !== state.graphHistory || latest.graphHistory.activeBatch) {
          latest.setNotice("画布已变化，请重新选择要删除的节点。", "warning");
          return;
        }
        // One transaction also clears affected branch targets and records one undo.
        latest.onNodesChange(targets.map(({id}) => ({ type: "remove", id })));
      },
    };
    setPrompt({ title, count: targets.length, edges });
  }, [active, generation, project]);
  const dialog = <OperationResultDialog open={!!prompt} testId="node-delete-confirmation"
    title={prompt?.count === 1 ? `删除「${prompt.title}」？` : `删除选中的 ${prompt?.count} 个节点？`}
    message={prompt?.edges ? `将同时移除 ${prompt.edges} 条关联连线。` : "删除后可按 Ctrl+Z 撤销。"}
    tone="warning" icon={<Trash2 size={20} />} confirmLabel="取消" closeAriaLabel="取消删除"
    suppressHoverHelp inertBackground
    contextAction={{ label: "删除节点", dismissOnClick: true, onClick: () => {
      if (pending.current) pending.current.confirmed = true;
    } }}
    onDismiss={() => {
      const action = pending.current;
      pending.current = undefined;
      setPrompt(undefined);
      if (action?.confirmed) action.commit();
    }}
  />;
  return { request, dialog };
}
