import { useReactFlow } from "@xyflow/react";
import { BookOpen, ChevronDown, GitBranch } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EditorNode } from "../../types/nodes";

export function ChapterNavigator({ nodes }: { nodes: EditorNode[] }) {
  const flow = useReactFlow();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const chapters = useMemo(() => {
    const groups = new Map<number, { nodes: EditorNode[]; choices: number }>();
    for (const node of nodes) {
      const scene = node.data.scene;
      if (node.data.nodeKind !== "scene" || !scene) continue;
      const group = groups.get(scene.chapter) ?? { nodes: [], choices: 0 };
      group.nodes.push(node);
      for (const command of scene.commands) {
        if (command.type === "choice") group.choices += command.choices.length;
      }
      groups.set(scene.chapter, group);
    }
    return [...groups].sort(([a], [b]) => a - b);
  }, [nodes]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  if (chapters.length < 2) return null;
  return <div className="chapter-navigator" ref={root} onKeyDown={event => {
    if (event.key !== "Escape" || !open) return;
    event.stopPropagation();
    setOpen(false);
    toggle.current?.focus();
  }}>
    <button ref={toggle} type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <BookOpen size={16} />章节导航 · {chapters.length}<ChevronDown size={15} />
    </button>
    {open && <nav aria-label="章节导航">
      {chapters.map(([chapter, group]) => {
        const first = group.nodes[0];
        return <button type="button" key={chapter} onClick={() => {
          void flow.fitView({ nodes: group.nodes.map(({id}) => ({id})), padding: .14, maxZoom: 1, duration: 320 });
          setOpen(false);
          toggle.current?.focus();
        }}>
          <strong>第 {chapter} 章</strong>
          <span>{group.nodes.length} 场景</span>
          {group.choices > 0 && <b><GitBranch size={14}/>{group.choices} 条分支</b>}
          <small>{first.data.scene?.title || first.data.label}</small>
        </button>;
      })}
    </nav>}
  </div>;
}
