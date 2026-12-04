export type DownloadChannel = "direct" | "fallback";

export interface EditorUpdate {
  version: string;
  assetId: number;
  direct: boolean;
  fallback: boolean;
}

const officialOrigin = "https://agentvn.space";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function stableVersion(value: unknown): number[] | undefined {
  if (typeof value !== "string") return;
  const match = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:\.(0|[1-9]\d{0,5}))?$/i.exec(value.trim());
  if (match) return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function compareStableVersions(version: number[], other: number[]): number {
  return version[0] - other[0] || version[1] - other[1] || version[2] - other[2];
}

export function isCoveredByIgnoredVersion(version: string, ignoredVersion: string | null): boolean {
  const candidate = stableVersion(version);
  const ignored = stableVersion(ignoredVersion);
  return Boolean(candidate && ignored && compareStableVersions(candidate, ignored) <= 0);
}

function validAssetId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

export function findEditorUpdate(feed: unknown, currentVersion: string): EditorUpdate | undefined {
  const current = stableVersion(currentVersion);
  const releases = record(feed)?.releases;
  if (!current || currentVersion.trim().split(".").length !== 3 || !Array.isArray(releases)) {
    throw new Error("无法比较当前版本与官网下载目录");
  }
  const candidates = releases.map(record);
  const release = candidates.find((item) => item?.is_latest === true) ?? candidates[0];
  const latest = stableVersion(release?.version);
  if (!latest || !Array.isArray(release?.assets)) throw new Error("官网没有有效的稳定版信息");
  if (compareStableVersions(latest, current) <= 0) return;

  const asset = release.assets.map(record).find((item) =>
    item?.platform === "windows" && item.architecture === "x64" && validAssetId(item.id)
    && (item.has_official === true || item.has_fallback === true),
  );
  if (!asset || !validAssetId(asset.id)) throw new Error("新版缺少可用的 Windows 下载");
  return { version: latest.join("."), assetId: asset.id, direct: asset.has_official === true, fallback: asset.has_fallback === true };
}

export function officialDownloadUrl(assetId: number, channel: DownloadChannel) {
  if (!validAssetId(assetId)) throw new Error("无效的下载项目");
  return `${officialOrigin}/download/${channel === "direct" ? "start" : "external"}/${assetId}`;
}
