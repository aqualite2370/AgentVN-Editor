import { backendClient } from "../../api/backendClient";
import type { ProjectSummary } from "../../api/types";
import type { AssetRef } from "../../types/assets";
import type { EditorProjectFile } from "../../types/nodes";
import type { PackageAppearanceSettings } from "../../types/project";

// Mirrors project_state_service._safe_path_segment. Never pass an imported URL,
// filesystem path or another project's asset key directly to the image element.
function projectImage(projectId: string, path: unknown): string | undefined {
  if (typeof path !== "string" || path.length > 256) return;
  const owner = projectId.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 80) || "project";
  if (path.split("/")[0] !== owner || !/^[\w.-]+\/[\w-]+\/[\w.-]+\.(?:png|jpe?g|webp|avif)$/i.test(path)) return;
  return backendClient.resolveProjectAssetUrl(`/api/project/assets/${path}`);
}

export function projectCovers(record: ProjectSummary, project?: EditorProjectFile): string[] {
  const sources = new Set<string>();
  const catalogCover = projectImage(record.project_id, record.cover_asset_path);
  if (catalogCover) sources.add(catalogCover);
  if (project?.project_id === record.project_id && Array.isArray(project.asset_manifest)) {
    const appearance = project.editor_settings?.packageAppearance as PackageAppearanceSettings | undefined;
    for (const id of [appearance?.coverAssetId, appearance?.titleBackgroundAssetId]) {
      if (typeof id !== "string" || !id) continue;
      const asset = project.asset_manifest.find((item): item is AssetRef => (item as AssetRef | null)?.asset_id === id);
      const metadata = asset?.metadata;
      if (!metadata || metadata.placeholder) continue;
      const source = projectImage(record.project_id, metadata.backend_asset_path);
      if (source) sources.add(source);
      const inline = metadata.data_url;
      if (typeof inline === "string" && inline.length < 2_800_000 && /^data:image\/(?:png|jpeg|webp|avif);base64,/i.test(inline)) {
        sources.add(inline);
      }
    }
  }
  return [...sources];
}
