import { getVersion } from "@tauri-apps/api/app";
import { invoke, isTauri } from "@tauri-apps/api/core";
import editorConfig from "../../src-tauri/tauri.conf.json";
import { findEditorUpdate, isCoveredByIgnoredVersion, officialDownloadUrl, type DownloadChannel, type EditorUpdate } from "./officialRelease";

// Allow a slow connection to populate the launchpad without extending startup past this budget.
export const startupUpdateBudgetMs = 1800;
const requestTimeoutMs = 4200;
const ignoredVersionKey = "agentvn.editor.ignoredUpdateVersion";
type UpdateCheck = { status: "checked"; update: EditorUpdate | undefined } | { status: "failed" };
let startupCheck: Promise<UpdateCheck> | undefined;
let ignoredVersionInSession: string | null = null;

export function isStartupUpdateIgnored(update: EditorUpdate): boolean {
  if (isCoveredByIgnoredVersion(update.version, ignoredVersionInSession)) return true;
  try {
    return isCoveredByIgnoredVersion(update.version, window.localStorage.getItem(ignoredVersionKey));
  } catch {
    return false;
  }
}

export function ignoreStartupUpdate(update: EditorUpdate): void {
  if (isStartupUpdateIgnored(update)) return;
  ignoredVersionInSession = update.version;
  try {
    window.localStorage.setItem(ignoredVersionKey, update.version);
  } catch {
    // Keep the choice for the session when storage is unavailable.
  }
}

export async function checkForEditorUpdate(): Promise<UpdateCheck> {
  try {
    const native = isTauri();
    const readFeed = native
      ? invoke<string>("read_official_editor_releases").then((body) => JSON.parse(body) as unknown)
      : fetch("/__agentvn/official-releases", {
        cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(requestTimeoutMs),
      }).then((response) => {
        if (!response.ok) throw new Error("官网下载目录暂不可用");
        return response.json() as Promise<unknown>;
      });
    const [feed, current] = await Promise.all([readFeed, native ? getVersion() : editorConfig.version]);
    return { status: "checked", update: findEditorUpdate(feed, current) };
  } catch {
    return { status: "failed" };
  }
}

export function checkForStartupUpdate() {
  return startupCheck ??= checkForEditorUpdate();
}

export async function openEditorDownload(update: EditorUpdate, channel: DownloadChannel) {
  if (isTauri()) {
    await invoke("open_official_editor_download", { assetId: update.assetId, fallback: channel === "fallback" });
    return;
  }
  const url = officialDownloadUrl(update.assetId, channel);
  const browser = window.open("about:blank", "_blank");
  if (!browser) throw new Error("浏览器拦截了下载页面");
  browser.opener = null;
  browser.location.replace(url);
}
