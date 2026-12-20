import type { EditorProjectFile } from "../types/nodes";

export const embeddedProjectPayloadImportLimitBytes = 512 * 1024 * 1024;
// Keep this below the file guard, but high enough for large complete projects
// that intentionally embed generated backgrounds, UI art, and transparent
// sprites. Smaller timeline backups still strip payloads before writing.
export const embeddedProjectPayloadInlineLimitChars = 448 * 1024 * 1024;

export interface EmbeddedAssetPayloadStats {
  count: number;
  totalChars: number;
}

export function isEmbeddedAssetPayload(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("data:");
}

export function countEmbeddedAssetPayloads(value: unknown): EmbeddedAssetPayloadStats {
  const seen = new WeakSet<object>();
  const stats: EmbeddedAssetPayloadStats = { count: 0, totalChars: 0 };

  function visit(item: unknown): void {
    if (isEmbeddedAssetPayload(item)) {
      stats.count += 1;
      stats.totalChars += item.length;
      return;
    }
    if (!item || typeof item !== "object") return;
    if (seen.has(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    Object.values(item as Record<string, unknown>).forEach(visit);
  }

  visit(value);
  return stats;
}

export function stripEmbeddedAssetPayloads<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if ((key === "data_url" || key === "blob_url" || key === "dataUrl") && isEmbeddedAssetPayload(item)) return undefined;
    return item;
  })) as T;
}

export function stripEmbeddedAssetPayloadsFromProject(project: EditorProjectFile): EditorProjectFile {
  return stripEmbeddedAssetPayloads(project);
}

// One immutable store revision per mounted editor. Never reuse raw asset data
// in a browser draft, even when React batches a content edit with a move.
export function createBrowserDraftBuilder() {
  let cache: { generation: number; source: EditorProjectFile; draft: EditorProjectFile } | undefined;
  return (source: EditorProjectFile, generation: number): EditorProjectFile => {
    const prior = cache;
    let draft: EditorProjectFile;
    if (!prior || prior.generation !== generation || prior.source.project_id !== source.project_id) {
      draft = stripEmbeddedAssetPayloadsFromProject(source);
    } else {
      const previous = prior.source;
      const safe = prior.draft;
      const nodes = source.nodes === previous.nodes ? safe.nodes : source.nodes.map((node, index) => {
        const old = previous.nodes[index];
        if (node === old) return safe.nodes[index];
        if (node.id !== old?.id || node.data !== old.data) return stripEmbeddedAssetPayloads(node);
        // Position, measurement and dragging flags can change independently of the story.
        const shell = stripEmbeddedAssetPayloads({ ...node, data: null });
        return { ...shell, data: safe.nodes[index].data };
      });
      draft = {
        ...source, nodes,
        viewport: { ...source.viewport },
        edges: source.edges === previous.edges ? safe.edges : stripEmbeddedAssetPayloads(source.edges),
        asset_manifest: source.asset_manifest === previous.asset_manifest
          ? safe.asset_manifest : stripEmbeddedAssetPayloads(source.asset_manifest),
        editor_settings: source.editor_settings === previous.editor_settings
          ? safe.editor_settings : stripEmbeddedAssetPayloads(source.editor_settings),
      };
    }
    cache = { generation, source, draft };
    return draft;
  };
}
