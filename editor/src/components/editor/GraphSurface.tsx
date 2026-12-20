import { applyNodeChanges, ReactFlow, type NodePositionChange, type ReactFlowProps } from "@xyflow/react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useEditorStore } from "../../store/editorStore";
import type { EditorEdge, EditorNode } from "../../types/nodes";

type Flow = ReactFlowProps<EditorNode, EditorEdge>;

// Keep the callbacks passed to memoized node and edge wrappers stable. Only
// committed handlers may observe the current selection and workspace.
function useFlowEvent<Args extends unknown[]>(handler: ((...args: Args) => void) | undefined) {
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; }, [handler]);
  const dispatch = useCallback((...args: Args) => latest.current?.(...args), []);
  return handler ? dispatch : undefined;
}

// Keep pointer samples inside the flow. The editor, autosave, minimap and route
// planner observe only the final position. React Flow updates moving ports live.
export function GraphSurface({ nodes = [], onNodesChange, onNodeDragStart, onNodeDragStop, onDragCancelled, active, ...props }:
  Flow & { active: boolean; onDragCancelled: () => void }) {
  const generation = useEditorStore(state => state.projectLoadGeneration);
  const phase = useRef<"idle" | "dragging" | "cancelled">("idle");
  const [draft, setDraft] = useState<NodePositionChange[]>([]);
  const cancelDrag = useRef(onDragCancelled);
  useLayoutEffect(() => { cancelDrag.current = onDragCancelled; });
  useLayoutEffect(() => {
    function cancel() {
      if (phase.current !== "dragging") return;
      phase.current = "cancelled";
      setDraft([]);
      cancelDrag.current();
    }
    window.addEventListener("blur", cancel);
    window.addEventListener("pointercancel", cancel);
    return () => {
      cancel();
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointercancel", cancel);
    };
  }, [generation, active]);
  // React Flow publishes each changed callback to its store. Keep the three
  // handlers stable across local samples so only the node array is published.
  const start = useCallback<NonNullable<Flow["onNodeDragStart"]>>((...args) => {
    phase.current = active ? "dragging" : "cancelled";
    onNodeDragStart?.(...args);
  }, [active, onNodeDragStart]);
  const change = useCallback<NonNullable<Flow["onNodesChange"]>>(changes => {
    if (phase.current === "idle") return onNodesChange?.(changes);
    const sampled: NodePositionChange[] = [];
    const other: typeof changes = [];
    for (const item of changes) {
      if (item.type === "position" && typeof item.dragging === "boolean") {
        // Stop supplies the authoritative final positions, even for a quick release.
        if (item.dragging) sampled.push(item);
      } else other.push(item);
    }
    if (other.length) onNodesChange?.(other);
    if (phase.current === "dragging" && sampled.length) setDraft(sampled);
  }, [onNodesChange]);
  const stop = useCallback<NonNullable<Flow["onNodeDragStop"]>>((event, node, moved) => {
    if (phase.current === "dragging") {
      setDraft([]);
      const positions = new Map(moved.map(n => [n.id, n.position]));
      const changes: NodePositionChange[] = [];
      for (const current of nodes) {
        const position = positions.get(current.id);
        if (position && (position.x !== current.position.x || position.y !== current.position.y)) {
          changes.push({ type: "position", id: current.id, position, dragging: false });
        }
      }
      if (changes.length) onNodesChange?.(changes);
    }
    phase.current = "idle";
    onNodeDragStop?.(event, node, moved);
  }, [nodes, onNodesChange, onNodeDragStop]);
  const onNodeClick = useFlowEvent(props.onNodeClick);
  return <ReactFlow<EditorNode, EditorEdge>
    {...props}
    onNodeClick={onNodeClick}
    nodes={draft.length ? applyNodeChanges(draft, nodes) : nodes}
    onNodeDragStart={start}
    onNodesChange={change}
    onNodeDragStop={stop}
  />;
}
