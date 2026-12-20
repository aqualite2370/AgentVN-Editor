import type { EditorEdge, EditorNode } from "../types/nodes";
import { choiceRuntimeText } from "./choiceText";

export interface SceneLink {
  source: EditorNode;
  target?: EditorNode;
  label: string;
  choiceId?: string;
  event?: number;
  fallback?: boolean;
  conditional?: boolean;
  missing?: string;
}

// Resolve one hop only. Loops and shared destinations stay finite, and the
// order of the directory never implies a connection.
export function sceneConnections(nodes: EditorNode[], edges: EditorEdge[]) {
  const incoming = new Map<string, SceneLink[]>();
  const outgoing = new Map<string, SceneLink[]>();
  const byId = new Map(nodes.map(n => [n.id, n]));
  const byScene = new Map(nodes.map(n => [n.data.scene?.scene_id ?? `${n.data.nodeKind}_${n.id}`, n]));
  const ports = new Map<string, Map<string, EditorNode>>();
  for (const edge of edges) {
    const target = byId.get(edge.target);
    if (!target) continue;
    const group = ports.get(edge.source) ?? new Map<string, EditorNode>();
    const handle = edge.sourceHandle || "default";
    // As in exportScript.patchTargets, the first wire on a port wins.
    if (!group.has(handle)) group.set(handle, target);
    ports.set(edge.source, group);
  }
  for (const source of nodes) {
    const { scene, choice, condition, loop, nodeKind } = source.data;
    const group = ports.get(source.id);
    const normal = scene?.is_ending ? undefined : group?.get("default");
    const links: SceneLink[] = [];
    let defaultUsed = false;
    function attach(handle: string, label: string, explicit?: string | null, event?: number,
      allowDefault = false, conditional = false) {
      const wired = group?.get(handle);
      const named = explicit ? byScene.get(explicit) : undefined;
      const fallback = !wired && !named && allowDefault && !!normal;
      if (handle === "default" || fallback) defaultUsed = true;
      links.push({ source, target: wired ?? named ?? (fallback ? normal : undefined), label, event, fallback, conditional,
        choiceId: allowDefault ? handle : undefined,
        missing: explicit && !wired && !named ? explicit : undefined });
    }
    const commands = scene?.commands ?? (choice ? [choice] : []);
    commands.forEach((command, index) => {
      if (command.type === "choice") {
        command.choices.forEach((item, i) => attach(item.choice_id, choiceRuntimeText(item, i),
          item.target_scene_id, index, true, !!item.conditions?.length));
      } else if (command.type === "conditional_jump") {
        attach("true", "条件成立", command.target_scene_id, index);
        if (command.else_target_scene_id || group?.has("false"))
          attach("false", "否则", command.else_target_scene_id, index);
      } else if (command.type === "jump") {
        attach("default", "跳转", command.target_scene_id, index);
      }
    });
    if (nodeKind === "condition") {
      attach("true", condition?.trueLabel || "条件成立");
      attach("false", condition?.falseLabel || "否则");
    } else if (nodeKind === "loop") {
      attach("loop", loop?.loopLabel || "继续循环");
      attach("exit", loop?.exitLabel || "退出循环");
    }
    if (normal && !defaultUsed) attach("default", links.length ? "默认后续" : "");
    outgoing.set(source.id, links);
    for (const link of links) {
      if (!link.target) continue;
      const id = link.target.id;
      const sources = incoming.get(id) ?? [];
      sources.push(link);
      incoming.set(id, sources);
    }
  }
  return { incoming, outgoing };
}
