import JSZip from "jszip";
import type { EditorProjectFile } from "../types/nodes";
import type { AssetRef } from "../types/assets";
import type { EditorAppearanceSettings } from "../types/project";
import { backendClient } from "../api/backendClient";
import {
  measureProjectZip32Archive,
  projectZip32MaxValue,
} from "./projectBundleZip32";

const zipMagic = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

async function sha256Blob(blob: Blob): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())));
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    throw new Error(`PROJECT_CONTAINER_INVALID: ${label} 不是严格 UTF-8。`);
  }
}

function isTauriRuntime(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

function safeZipPath(value: string): string {
  if (
    !value
    || value.includes("\0")
    || value.includes("\\")
    || value.startsWith("/")
    || /^[A-Za-z]:/.test(value)
    || value.split("/").some((part) => part === "..")
  ) {
    throw new Error(`PROJECT_ZIP_PATH_UNSAFE: ${value || "<empty>"}`);
  }
  const normalized = value.replace(/^\/+/, "");
  if (!normalized.startsWith("assets/")) throw new Error(`PROJECT_ZIP_PATH_UNSAFE: ${value}`);
  return normalized;
}

function defaultProjectPath(asset: AssetRef): string {
  const safe = (value: string) => value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
  const filename = safe(asset.metadata?.filename || `${asset.asset_id}.bin`);
  return `assets/${safe(asset.asset_type)}/${safe(asset.asset_id)}-${filename}`;
}

async function readAssetBlob(asset: AssetRef, signal?: AbortSignal): Promise<Blob> {
  const metadata = asset.metadata ?? {};
  const sources = [
    metadata.data_url?.startsWith("data:") ? metadata.data_url : undefined,
    metadata.blob_url?.startsWith("blob:") ? metadata.blob_url : undefined,
    metadata.url || undefined,
  ].filter((value): value is string => Boolean(value));
  const failures: string[] = [];
  for (const source of sources) {
    try {
      const response = await fetch(source, { cache: "no-store", signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.blob();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (metadata.filePath && isTauriRuntime()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const bytes = await invoke<number[]>("read_project_asset_file_bytes", { filePath: metadata.filePath });
      return new Blob([new Uint8Array(bytes)], { type: metadata.mime_type || "application/octet-stream" });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`没有可读取的素材来源${failures.length ? `：${failures.join("；")}` : ""}`);
}

const canvasBackgroundTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]);
const inlineImageType = /^data:(image\/(?:png|jpeg|webp|svg\+xml))(?:;[^,]*)?,/i;

async function withPortableCanvasBackground(project: EditorProjectFile): Promise<EditorProjectFile> {
  const appearance = project.editor_settings.editorAppearance as EditorAppearanceSettings | undefined;
  const image = appearance?.canvasBackgroundImage;
  if (!image) return project;
  let dataUrl = image.dataUrl;
  let mimeType = dataUrl?.match(inlineImageType)?.[1].toLowerCase();
  let sizeBytes = image.sizeBytes;
  if (!mimeType) {
    try {
      const matchingAsset = (Array.isArray(project.asset_manifest) ? project.asset_manifest as AssetRef[] : []).find(
        asset => image.filePath && asset.metadata?.filePath === image.filePath,
      );
      const blob = await readAssetBlob({
        asset_id: "editor-canvas-background",
        asset_type: "background",
        metadata: {
          url: image.url ? backendClient.resolveProjectAssetUrl(image.url) : undefined,
          // A setting from an imported project cannot grant native file access.
          filePath: matchingAsset?.metadata.filePath,
          mime_type: image.mimeType,
        },
      }, AbortSignal.timeout(10_000));
      mimeType = blob.type.split(";")[0].toLowerCase();
      if (!mimeType || mimeType === "application/octet-stream") mimeType = image.mimeType;
      if (!canvasBackgroundTypes.has(mimeType) || blob.size === 0 || blob.size > 16 * 1024 * 1024) {
        throw new Error("背景图片的格式或大小不受支持。");
      }
      sizeBytes = blob.size;
      dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(new Blob([blob], { type: mimeType }));
      });
      // Ensure the legacy reference actually resolved to a displayable image.
      const testImage = new Image();
      testImage.src = dataUrl;
      await testImage.decode();
    } catch {
      throw new Error(`无法读取画布背景「${image.fileName}」。请在项目设置中重新选择图片后，再导出工程包。`);
    }
  }
  return {
    ...project,
    editor_settings: {
      ...project.editor_settings,
      editorAppearance: {
        ...appearance,
        canvasBackgroundImage: {
          ...image, dataUrl, sizeBytes, mimeType,
          url: undefined, filePath: undefined, backendAssetPath: undefined,
        },
      },
    },
  };
}

function portableAsset(
  asset: AssetRef,
  projectPath: string,
  integrity?: { sizeBytes: number; hashSha256: string; mimeType?: string },
): AssetRef {
  return {
    ...asset,
    metadata: {
      ...asset.metadata,
      project_path: projectPath,
      path: projectPath,
      size_bytes: integrity?.sizeBytes ?? asset.metadata?.size_bytes,
      hash_sha256: integrity?.hashSha256 ?? asset.metadata?.hash_sha256,
      mime_type: integrity?.mimeType || asset.metadata?.mime_type,
      data_url: undefined,
      blob_url: undefined,
      filePath: undefined,
      url: undefined,
      backend_asset_path: undefined,
    },
  };
}

export function isProjectZipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && zipMagic.every((value, index) => bytes[index] === value);
}

export async function writeNativeProjectBundle(
  project: EditorProjectFile,
  fileName: string,
  outputDirectory?: string,
): Promise<string | undefined> {
  if (!isTauriRuntime()) return undefined;
  project = await withPortableCanvasBackground(project);
  const assets = Array.isArray(project.asset_manifest) ? project.asset_manifest as AssetRef[] : [];
  const seen = new Set<string>();
  const { invoke } = await import("@tauri-apps/api/core");
  const stagedUploadIds: string[] = [];
  try {
    const portableAssets = [];
    for (const asset of assets) {
      const projectPath = safeZipPath(asset.metadata?.project_path || defaultProjectPath(asset));
      if (seen.has(projectPath)) throw new Error(`PROJECT_ZIP_PATH_UNSAFE: duplicate entry ${projectPath}`);
      seen.add(projectPath);
      const filePathReadable = asset.metadata?.filePath
        ? await invoke<boolean>("project_asset_file_is_readable", { filePath: asset.metadata.filePath })
        : false;
      if (asset.metadata?.filePath && filePathReadable) {
        portableAssets.push({
          zipPath: projectPath,
          filePath: asset.metadata.filePath,
          temporary: false,
          asset,
          projectPath,
        });
        continue;
      }
      const blob = await readAssetBlob(asset);
      const upload = await invoke<{ uploadId: string; path: string }>("begin_project_bundle_asset_upload", {
        fileName: asset.metadata?.filename || `${asset.asset_id}.bin`,
      });
      stagedUploadIds.push(upload.uploadId);
      const chunkSize = 4 * 1024 * 1024;
      let offset = 0;
      while (offset < blob.size) {
        const chunk = new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer());
        offset = await invoke<number>("append_project_bundle_asset_chunk", {
          uploadId: upload.uploadId,
          offset,
          chunkBytes: Array.from(chunk),
        });
      }
      portableAssets.push({
        zipPath: projectPath,
        filePath: upload.path,
        temporary: true,
        asset,
        projectPath,
      });
    }
    const portableProject: EditorProjectFile = {
      ...project,
      asset_manifest: portableAssets.map(({ asset, projectPath }) => portableAsset(asset, projectPath)),
    };
    const result = await invoke<{ outputPath: string }>("write_project_bundle", {
      fileName,
      outputDirectory: outputDirectory || null,
      projectJson: JSON.stringify(portableProject, null, 2),
      assets: portableAssets.map(({ zipPath, filePath, temporary }) => ({ zipPath, filePath, temporary })),
    });
    return result.outputPath;
  } finally {
    await Promise.all(stagedUploadIds.map(async (uploadId) => {
      try {
        await invoke("cleanup_project_bundle_asset_upload", { uploadId });
      } catch {
        // The Rust writer removes successful staging files itself.
      }
    }));
  }
}

export async function buildProjectBundle(
  project: EditorProjectFile,
  onProgress?: (message: string, completed: number, total: number) => void,
): Promise<Blob> {
  const { entries, assetCount } = await preparePortableBundleEntries(project, onProgress);
  const zip = new JSZip();
  for (const entry of entries) {
    const isAsset = entry.path.startsWith("assets/");
    zip.file(entry.path, entry.data, {
      binary: isAsset,
      compression: isAsset ? "STORE" : undefined,
      createFolders: true,
    });
  }
  const reportProgress = createThrottledProgress(onProgress, 500);
  return await zip.generateAsync(
    { type: "blob", compression: "DEFLATE", compressionOptions: { level: 3 }, streamFiles: true },
    metadata => reportProgress(
      `正在写入工程包：${Math.floor(metadata.percent)}%`,
      assetCount,
      assetCount + 1,
    ),
  );
}

export interface ProjectBundleWritable {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface ProjectBundleFileWritable extends ProjectBundleWritable {
  abort?: (reason?: unknown) => Promise<void>;
}

export type ProjectBundleFileHandle = {
  createWritable: () => Promise<ProjectBundleFileWritable>;
};

type PortableBundleEntry = {
  path: string;
  data: Blob | string;
};

type PortableBundleEntryMetadata = {
  crc32: number;
  size: number;
  localHeaderOffset: number;
};

const zip32Limit = projectZip32MaxValue;
const zipWriteBatchBytes = 1024 * 1024;
const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32Update(current: number, bytes: Uint8Array): number {
  let value = current;
  for (let index = 0; index < bytes.length; index += 1) {
    value = crc32Table[(value ^ bytes[index]) & 0xff] ^ (value >>> 8);
  }
  return value >>> 0;
}

function createZipLocalHeader(
  name: Uint8Array,
  dosTime: number,
  dosDate: number,
): Uint8Array {
  const header = new Uint8Array(30 + name.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0808, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint16(26, name.length, true);
  header.set(name, 30);
  return header;
}

function createZipCentralHeader(
  name: Uint8Array,
  dosTime: number,
  dosDate: number,
  metadata: PortableBundleEntryMetadata,
): Uint8Array {
  const header = new Uint8Array(46 + name.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0808, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, dosTime, true);
  view.setUint16(14, dosDate, true);
  view.setUint32(16, metadata.crc32, true);
  view.setUint32(20, metadata.size, true);
  view.setUint32(24, metadata.size, true);
  view.setUint16(28, name.length, true);
  view.setUint32(42, metadata.localHeaderOffset, true);
  header.set(name, 46);
  return header;
}

function createZipDataDescriptor(crc32: number, size: number): Uint8Array {
  const descriptor = new Uint8Array(16);
  const view = new DataView(descriptor.buffer);
  view.setUint32(0, 0x08074b50, true);
  view.setUint32(4, crc32, true);
  view.setUint32(8, size, true);
  view.setUint32(12, size, true);
  return descriptor;
}

function createZipEndRecord(entryCount: number, directorySize: number, directoryOffset: number): Uint8Array {
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, entryCount, true);
  view.setUint16(10, entryCount, true);
  view.setUint32(12, directorySize, true);
  view.setUint32(16, directoryOffset, true);
  return end;
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getUTCFullYear());
  return {
    dosTime: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

function createThrottledProgress(
  onProgress?: (message: string, completed: number, total: number) => void,
  minimumIntervalMs = 250,
) {
  let lastAt = 0;
  let lastRatio = -1;
  return (message: string, completed: number, total: number, force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    const ratio = total > 0 ? completed / total : 1;
    if (!force && now - lastAt < minimumIntervalMs && ratio - lastRatio < 0.01) return;
    lastAt = now;
    lastRatio = ratio;
    onProgress(message, completed, total);
  };
}

async function preparePortableBundleEntries(
  project: EditorProjectFile,
  onProgress?: (message: string, completed: number, total: number) => void,
): Promise<{ entries: PortableBundleEntry[]; assetCount: number }> {
  project = await withPortableCanvasBackground(project);
  const assets = Array.isArray(project.asset_manifest) ? project.asset_manifest as AssetRef[] : [];
  const entries: PortableBundleEntry[] = [];
  const portableAssets: AssetRef[] = [];
  const integrity: Array<{ path: string; sizeBytes: number; hashSha256: string }> = [];
  const seen = new Set<string>();
  const reportProgress = createThrottledProgress(onProgress);
  let completed = 0;

  for (const asset of assets) {
    const projectPath = safeZipPath(asset.metadata?.project_path || defaultProjectPath(asset));
    if (seen.has(projectPath)) throw new Error(`PROJECT_ZIP_PATH_UNSAFE: duplicate entry ${projectPath}`);
    seen.add(projectPath);
    reportProgress(`准备素材：${asset.asset_id}`, completed, assets.length);
    const blob = await readAssetBlob(asset);
    const hashSha256 = await sha256Blob(blob);
    entries.push({ path: projectPath, data: blob });
    portableAssets.push(portableAsset(asset, projectPath, {
      sizeBytes: blob.size,
      hashSha256,
      mimeType: blob.type || asset.metadata?.mime_type,
    }));
    integrity.push({ path: projectPath, sizeBytes: blob.size, hashSha256 });
    completed += 1;
    reportProgress(`已加入素材：${asset.asset_id}`, completed, assets.length);
  }

  const projectJson: EditorProjectFile = {
    ...project,
    asset_manifest: portableAssets,
  };
  const projectText = JSON.stringify(projectJson, null, 2);
  const projectHashSha256 = bytesToHex(new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(projectText),
  )));
  entries.push({ path: "project.json", data: projectText });
  entries.push({
    path: "format.json",
    data: JSON.stringify({
      format: "agentvn-vnproj-zip",
      version: 1,
      assetCount: portableAssets.length,
      totalAssetBytes: integrity.reduce((total, item) => total + item.sizeBytes, 0),
      projectHashSha256,
      assets: integrity,
      createdAt: new Date().toISOString(),
    }, null, 2),
  });
  reportProgress("素材校验完成", assets.length, assets.length, true);
  return { entries, assetCount: assets.length };
}

async function writePortableZip(
  entries: PortableBundleEntry[],
  write: (chunk: Uint8Array) => Promise<void>,
  onProgress?: (message: string, completed: number, total: number) => void,
  batch?: { write(chunk: Uint8Array): Promise<void>; flush(): Promise<void> },
  expectedArchiveBytes?: number,
): Promise<number> {
  const encoder = new TextEncoder();
  const expectedBytes = expectedArchiveBytes ?? measurePortableZipEntries(entries);
  const { dosTime, dosDate } = dosDateTime(new Date());
  const directory: Array<{ name: Uint8Array; metadata: PortableBundleEntryMetadata }> = [];
  const reportProgress = createThrottledProgress(onProgress, 500);
  let offset = 0;
  const emit = async (bytes: Uint8Array) => {
    if (offset + bytes.length > zip32Limit) throw new Error("PROJECT_CONTAINER_TOO_LARGE: ZIP64 is not supported.");
    await write(bytes);
    offset += bytes.length;
  };

  for (const [index, entry] of entries.entries()) {
    const name = encoder.encode(entry.path);
    if (name.length > 0xffff) throw new Error(`PROJECT_ZIP_PATH_UNSAFE: ${entry.path}`);
    const localHeaderOffset = offset;
    await emit(createZipLocalHeader(name, dosTime, dosDate));
    let size = 0;
    let crc = 0xffffffff;
    const updateEntryProgress = (entryBytes: number) => {
      const dataSize = entry.data instanceof Blob ? entry.data.size : encoder.encode(entry.data).length;
      const ratio = dataSize > 0 ? entryBytes / dataSize : 1;
      reportProgress(
        `正在写入工程包：${Math.min(100, Math.floor(ratio * 100))}%`,
        index + ratio,
        entries.length,
      );
    };

    if (entry.data instanceof Blob) {
      const reader = entry.data.stream().getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (size + value.length > zip32Limit) throw new Error("PROJECT_CONTAINER_TOO_LARGE: asset exceeds ZIP32.");
          crc = crc32Update(crc, value);
          size += value.length;
          await emit(value);
          updateEntryProgress(size);
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const bytes = encoder.encode(entry.data);
      if (bytes.length > zip32Limit) throw new Error("PROJECT_CONTAINER_TOO_LARGE: entry exceeds ZIP32.");
      crc = crc32Update(crc, bytes);
      size = bytes.length;
      await emit(bytes);
    }

    const finalCrc = (crc ^ 0xffffffff) >>> 0;
    await emit(createZipDataDescriptor(finalCrc, size));
    directory.push({
      name,
      metadata: { crc32: finalCrc, size, localHeaderOffset },
    });
    reportProgress(`已写入工程条目：${entry.path}`, index + 1, entries.length);
  }

  const directoryOffset = offset;
  for (const entry of directory) {
    await emit(createZipCentralHeader(entry.name, dosTime, dosDate, entry.metadata));
  }
  const directorySize = offset - directoryOffset;
  await emit(createZipEndRecord(directory.length, directorySize, directoryOffset));
  if (offset !== expectedBytes) {
    throw new Error(`PROJECT_CONTAINER_INVALID: ZIP32 size mismatch (${offset} !== ${expectedBytes}).`);
  }
  await batch?.flush();
  reportProgress("工程包写入完成", entries.length, entries.length, true);
  return offset;
}

function measurePortableZipEntries(entries: PortableBundleEntry[]): number {
  const encoder = new TextEncoder();
  return measureProjectZip32Archive(entries.map(entry => ({
    path: entry.path,
    size: entry.data instanceof Blob ? entry.data.size : encoder.encode(entry.data).byteLength,
  })));
}

function createBatchedWritable(writable: ProjectBundleWritable) {
  let buffer = new Uint8Array(zipWriteBatchBytes);
  let bufferedBytes = 0;
  return {
    async write(chunk: Uint8Array) {
      let offset = 0;
      while (offset < chunk.length) {
        const count = Math.min(buffer.length - bufferedBytes, chunk.length - offset);
        buffer.set(chunk.subarray(offset, offset + count), bufferedBytes);
        bufferedBytes += count;
        offset += count;
        if (bufferedBytes === buffer.length) {
          await writable.write(buffer);
          buffer = new Uint8Array(zipWriteBatchBytes);
          bufferedBytes = 0;
        }
      }
    },
    async flush() {
      if (bufferedBytes === 0) return;
      await writable.write(buffer.slice(0, bufferedBytes));
      buffer = new Uint8Array(zipWriteBatchBytes);
      bufferedBytes = 0;
    },
  };
}

export async function writeProjectBundleToWritable(
  project: EditorProjectFile,
  writable: ProjectBundleWritable,
  onProgress?: (message: string, completed: number, total: number) => void,
): Promise<number> {
  const { entries } = await preparePortableBundleEntries(project, onProgress);
  const batched = createBatchedWritable(writable);
  const bytesWritten = await writePortableZip(entries, chunk => batched.write(chunk), onProgress, batched);
  await writable.close();
  return bytesWritten;
}

export async function writeProjectBundleToFileHandle(
  project: EditorProjectFile,
  fileHandle: ProjectBundleFileHandle,
  onProgress?: (message: string, completed: number, total: number) => void,
): Promise<number> {
  const { entries } = await preparePortableBundleEntries(project, onProgress);
  // Validate the archive before opening the write transaction.
  const expectedArchiveBytes = measurePortableZipEntries(entries);
  const writable = await fileHandle.createWritable();
  try {
    const batched = createBatchedWritable(writable);
    const bytesWritten = await writePortableZip(
      entries,
      chunk => batched.write(chunk),
      onProgress,
      batched,
      expectedArchiveBytes,
    );
    await writable.close();
    return bytesWritten;
  } catch (error) {
    await writable.abort?.(error).catch(() => undefined);
    throw error;
  }
}

export async function readProjectJsonFromBundle(file: File): Promise<EditorProjectFile> {
  const zip = await JSZip.loadAsync(await file.arrayBuffer(), { checkCRC32: true });
  for (const [name, zipEntry] of Object.entries(zip.files)) {
    if (
      name.includes("\\")
      || name.startsWith("/")
      || /^[A-Za-z]:/.test(name)
      || name.split("/").some((part) => part === "..")
      || (typeof zipEntry.unixPermissions === "number" && (zipEntry.unixPermissions & 0o170000) === 0o120000)
    ) {
      throw new Error(`PROJECT_ZIP_PATH_UNSAFE: ${name}`);
    }
  }
  const entry = zip.file("project.json");
  if (!entry) throw new Error("PROJECT_CONTAINER_INVALID: missing project.json");
  const project = JSON.parse(decodeUtf8(await entry.async("uint8array"), "project.json")) as EditorProjectFile;
  const formatEntry = zip.file("format.json");
  if (formatEntry) {
    JSON.parse(decodeUtf8(await formatEntry.async("uint8array"), "format.json"));
  }
  const assets = Array.isArray(project.asset_manifest) ? project.asset_manifest as AssetRef[] : [];
  const seen = new Set<string>();
  for (const asset of assets) {
    const projectPath = asset.metadata?.project_path;
    if (!projectPath) throw new Error(`PROJECT_ASSET_MISSING: ${asset.asset_id}`);
    safeZipPath(projectPath);
    if (seen.has(projectPath)) throw new Error(`PROJECT_ZIP_PATH_UNSAFE: duplicate entry ${projectPath}`);
    seen.add(projectPath);
    const assetEntry = zip.file(projectPath);
    if (!assetEntry) throw new Error(`PROJECT_ASSET_MISSING: ${projectPath}`);
    const bytes = await assetEntry.async("uint8array");
    const hashInput = Uint8Array.from(bytes).buffer;
    const actualHash = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", hashInput)));
    if (asset.metadata?.size_bytes !== undefined && asset.metadata.size_bytes !== bytes.byteLength) {
      throw new Error(`PROJECT_ASSET_HASH_MISMATCH: ${projectPath} size`);
    }
    if (asset.metadata?.hash_sha256 && asset.metadata.hash_sha256.toLowerCase() !== actualHash) {
      throw new Error(`PROJECT_ASSET_HASH_MISMATCH: ${projectPath}`);
    }
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    const base64 = btoa(binary);
    const mime = asset.metadata?.mime_type || "application/octet-stream";
    asset.metadata = {
      ...asset.metadata,
      size_bytes: bytes.byteLength,
      hash_sha256: actualHash,
      data_url: `data:${mime};base64,${base64}`,
      blob_url: undefined,
      filePath: undefined,
      url: undefined,
      backend_asset_path: undefined,
    };
  }
  return project;
}
