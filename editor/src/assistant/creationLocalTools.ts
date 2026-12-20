import { parseAssistantCreationDraftBatchValue } from "./creationAgent";
import type { AssistantCreationPendingProcess } from "./creationRecovery";
import type { AssistantCreationProcess, AssistantCreationLocalToolResult } from "../api/types";
import { addPersonalComponentToProject } from "../renpy/customComponentProject";
import { planAssistantCreationElementEditBatch } from "./assistantCreationProjectMerge";
import type { AssetRef } from "../types/assets";
import { createEditorLivePreviewData } from "../cartridge/exportCartridge";
import { manifestAssetsFromProjectAssets } from "../utils/projectAssets";
import { LIVE_PREVIEW_PROTOCOL_VERSION, type LivePreviewRuntimeMessage, type PreviewPathStep } from "../../../shared/preview/livePreviewProtocol";
import { backendClient } from "../api/backendClient";
import { assistantCreationDefaultRect } from "./creationPlacement";
import { planStoryDraft, readStoryProposal, verifyStoryProposalImages, type StoryDraft, type StoryReviewChoice } from "./storyCreation";
import { findPreviewEntryPaths } from "../utils/previewEntryPaths";

const previewScreens = { title: "title_menu", player: "playing", game_menu: "settings", preferences: "settings",
  save_load: "save_load", history: "history", gallery: "gallery", about: "about", help: "help" } as const;

// The backend waits 40 seconds from request creation. Leave time to post the receipt.
const automaticStoryPreviewLimitMs = 35_000;
const reviewStoryPreviewLimitMs = 60_000;

class StoryPreviewTimeout extends Error {
  constructor(stage: string) {
    super(`剧情预览超时（${stage}）`);
  }
}

function waitForStoryPreview<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(run).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function executeAssistantCreationLocalTool(process: AssistantCreationProcess,
  pending: AssistantCreationPendingProcess, owns: () => boolean): Promise<AssistantCreationLocalToolResult | undefined> {
  const request = process.localToolRequest;
  if (!request || process.id !== pending.id || !owns()) return;
  if (pending.story) {
    let draft: StoryDraft;
    let choices: StoryReviewChoice[];
    try {
      const input = "story_controls" in request.draft ? request.draft.story_controls : undefined;
      draft = { id: process.id, context: pending.story, controls: readStoryProposal(input, pending.story) };
      choices = draft.controls.map((_, index) => ({ index }));
      planStoryDraft(draft, draft.context.project, choices, true);
    } catch {
      return { ok: false, status: "invalid", issues: ["剧情控件结构、授权或导出路线校验未通过。"], component_count: 0 };
    }
    if (request.action === "validate_assistant_draft")
      return { ok: true, status: "validated", issues: [], component_count: choices.length };
    try {
      const plan = planStoryDraft(draft, draft.context.project, choices, true);
      const remainingMs = automaticStoryPreviewLimitMs - Math.max(0, Date.now() - request.createdAt);
      const preview = await previewStoryDraft(plan, owns, { budgetMs: remainingMs });
      if (!owns()) return;
      const ok = preview.length === choices.length * 2 && preview.every(item => !item.missing_images && !item.clipped && !item.blocked);
      return { ok, status: ok ? "rendered" : "invalid", issues: ok ? [] : ["隔离 Runtime 中有图片缺失、内容裁切或控件不可见。"],
        component_count: choices.length, preview };
    } catch (error) {
      if (!owns()) return;
      return { ok: false, status: "unavailable", component_count: choices.length,
        issues: [error instanceof StoryPreviewTimeout ? error.message : "本机剧情控件预览未完成。"] };
    }
  }
  const parsed = parseAssistantCreationDraftBatchValue(request.draft, new Date().toISOString(), {
    authorizedAssets: pending.authorizedAssets, authorizedTargets: pending.targets,
  });
  const count = (parsed.drafts?.length ?? 0) + (parsed.edits?.length ?? 0);
  if (!parsed.ok) return { ok: false, status: "invalid", issues: parsed.issues.slice(0, 16).map(issue => issue.slice(0, 300)), component_count: 0 };
  if (request.action === "validate_assistant_draft") return { ok: true, status: "validated", issues: [], component_count: count };
  if (request.action !== "preview_assistant_draft" || !pending.previewLayout || !pending.baseline) {
    return { ok: false, status: "unavailable", issues: ["本次没有可用的本机布局预览快照。"], component_count: count };
  }
  let layout = structuredClone(pending.previewLayout);
  let assets: AssetRef[] = structuredClone(pending.previewAssets ?? []);
  const expected = new Map<keyof typeof previewScreens, Set<string>>();
  const expectControl = (page: keyof typeof previewScreens, id: string) => {
    const ids = expected.get(page) ?? new Set<string>();
    ids.add(id);
    expected.set(page, ids);
  };
  if (parsed.edits?.length) {
    const plan = planAssistantCreationElementEditBatch({ currentProjectId: pending.baseline.projectId,
      currentLayout: layout, baseline: pending.baseline, authorizedTargets: pending.targets, edits: parsed.edits });
    if (plan.status !== "ready") return { ok: false, status: "invalid", issues: [plan.reason.slice(0, 300)], component_count: count };
    layout = plan.layout;
    for (const edit of parsed.edits) {
      const target = pending.targets.find(item => item.targetId === edit.targetId);
      if (!target) return { ok: false, status: "invalid", issues: ["未找到本次提案的授权控件。"], component_count: count };
      expectControl(edit.screenId, target.componentId);
    }
  }
  try {
    for (const [index, draft] of (parsed.drafts ?? []).entries()) {
      const screenId = parsed.screenIds?.[index] ?? "title";
      const componentId = `agent-preview-component-${index}`;
      const merged = addPersonalComponentToProject(layout, screenId, draft, {
        componentId,
        rect: assistantCreationDefaultRect(index, parsed.drafts?.length ?? 1, screenId, draft.definition.quickPanelLabel),
      }, assets);
      layout = merged.layout; assets = merged.assets;
      expectControl(screenId, componentId);
    }
  } catch (error) {
    return { ok: false, status: "invalid", issues: [error instanceof Error ? error.message : "无法添加组件。"], component_count: count };
  }
  const diagnostics: NonNullable<AssistantCreationLocalToolResult["preview"]> = [];
  try {
    for (const [page, ids] of expected) {
      if (!owns()) return;
      diagnostics.push(await renderLocalRuntimePage(layout, assets, page, ids, owns));
    }
    if (!owns()) return;
    const ok = diagnostics.every(item => !item.missing_images && !item.overflow && !item.clipped);
    return { ok, status: ok ? "rendered" : "invalid", issues: ok ? [] : ["实际Runtime存在图片缺失、越界或内容裁切。"],
      component_count: count, preview: diagnostics };
  } catch {
    if (!owns()) return;
    return { ok: false, status: "unavailable", issues: ["本机Runtime未完成可验证渲染；没有把预览请求视为成功。"], component_count: count };
  }
}

type StoryPreviewRun = { script: Parameters<typeof createEditorLivePreviewData>[0]["script"]; sceneId: string; commandIndex: number;
  theme: "agentvn" | "renpy"; imageCount: number; interactive?: boolean; host?: HTMLElement;
  control: number; expectButton: boolean; confirmationChoice?: string; entryPath: PreviewPathStep[];
  signal: AbortSignal; setStage: (stage: string) => void };

type StoryPreviewOptions = {
  host?: HTMLElement;
  themeFilter?: "agentvn" | "renpy";
  controlFilter?: string;
  pathId?: string;
  showIndex?: number;
  allShows?: boolean;
  budgetMs?: number;
};

export async function previewStoryDraft(plan: ReturnType<typeof planStoryDraft>, owns: () => boolean, options: StoryPreviewOptions = {}) {
  const { host, themeFilter, controlFilter, pathId, showIndex = 0, allShows = false, budgetMs = reviewStoryPreviewLimitMs } = options;
  let stage = "读取授权图片";
  if (budgetMs <= 0) throw new StoryPreviewTimeout("等待编辑器");
  const signal = AbortSignal.timeout(budgetMs);
  try {
    return await waitForStoryPreview(signal, async () => {
      const setStage = (value: string) => { stage = value; };
      const ownsRun = () => !signal.aborted && owns();
      return await renderStoryPreviewBatch(plan, ownsRun, { host, themeFilter, controlFilter, pathId, showIndex, allShows }, signal, setStage);
    });
  } catch (error) {
    if (signal.aborted) throw new StoryPreviewTimeout(stage);
    throw error;
  }
}

async function renderStoryPreviewBatch(plan: ReturnType<typeof planStoryDraft>, owns: () => boolean,
  { host, themeFilter, controlFilter, pathId, showIndex = 0, allShows = false }: StoryPreviewOptions,
  signal: AbortSignal, setStage: (stage: string) => void) {
  const manifest = plan.updated.asset_manifest as AssetRef[];
  const verified = await verifyStoryProposalImages(plan.draft, manifest, plan.newControls.map(control => control.index), signal);
  if (!owns()) throw new Error("预览已更换。");
  setStage("准备图片快照");
  // Keep the exact verified bytes available through the whole interactive trial.
  const copies = new Map(await Promise.all(verified.map(({ id, blob }) => new Promise<readonly [string, string]>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve([id, String(reader.result)]);
    reader.onerror = () => reject(new Error("无法生成隔离图片副本。"));
    reader.readAsDataURL(blob);
  }))));
  const assets = manifest.map(asset => copies.has(asset.asset_id)
    ? { ...asset, metadata: { ...asset.metadata, data_url: copies.get(asset.asset_id) } } : asset);
  const entries = Object.entries(plan.profiles) as Array<["agentvn" | "renpy", (typeof plan.profiles)["agentvn"]]>;
  const scene = plan.script.scenes.find(item => item.scene_id === plan.sceneId)!;
  const paths = storyPreviewPaths(plan);
  const path = pathId ? paths.find(path => path.id === pathId) : paths[0];
  if (pathId && !path) throw new Error("所选进入路线已变化。请重新选择后复检。");
  const entryPath = path?.steps ?? [];
  const result = [];
  for (const [theme, layout] of entries) {
    if (themeFilter && themeFilter !== theme) continue;
    for (const control of plan.newControls) {
      if (controlFilter && control.id !== controlFilter) continue;
      const indexes = scene.commands.flatMap((command, index) =>
        command.type === "story_control" && command.action === "show" && command.controlId === control.id ? [index] : []);
      if (indexes.length === 0) throw new Error("实际导出没有保留显示事件。");
      if (!owns()) throw new Error("预览已更换。");
      // The automated agent needs one bounded render per control and theme.
      // Human review may inspect the visible player at the first show.
      const selectedIndexes = allShows ? indexes : [indexes[showIndex] ?? indexes[0]];
      for (const commandIndex of selectedIndexes) {
        if (!owns()) throw new Error("预览已更换。");
        const position = `${theme === "renpy" ? "Ren’Py" : "AgentVN"} · 控件 ${control.index + 1}`;
        const reportStage = (phase: string) => setStage(`${position} · ${phase}`);
        reportStage("准备隔离场景");
        result.push(await renderLocalRuntimePage(layout, assets, "player", new Set([control.id]), owns, {
          script: { ...plan.script, game_id: "assistant-isolated-tool", title: "隔离剧情预览" }, sceneId: plan.sceneId, commandIndex, theme,
          imageCount: Number(Boolean(control.input.image)) + Number(Boolean(control.input.background)), interactive: Boolean(host), host,
          control: control.index, expectButton: control.input.click_value !== undefined,
          confirmationChoice: control.input.events.some(event => event.action === "branch" && event.anchor === plan.confirmationAnchor)
            ? plan.confirmationChoice : undefined,
          entryPath, signal, setStage: reportStage,
        }));
      }
    }
  }
  return result;
}

export function storyPreviewPaths(plan: ReturnType<typeof planStoryDraft>) {
  const node = plan.updated.nodes.find(item => item.data.scene?.scene_id === plan.sceneId);
  return node ? findPreviewEntryPaths(plan.updated.nodes, plan.updated.edges, node.id) : [];
}

async function renderLocalRuntimePage(layout: NonNullable<AssistantCreationPendingProcess["previewLayout"]>,
  assets: AssetRef[], page: keyof typeof previewScreens, expected: ReadonlySet<string>, owns: () => boolean, story?: StoryPreviewRun) {
  const width = 1920; const height = 1080;
  const data = await createEditorLivePreviewData({ script: story?.script ?? { schema_version: "1.1.0", game_id: "assistant-isolated-tool",
    title: "隔离草稿预览", entry_scene_id: "preview", scenes: [{ scene_id: "preview", title: "隔离预览", summary: "",
      chapter: 0, tags: [], commands: [{ type: "narration", text: "只读草稿预览，不操作工程剧情。" }] }] },
    gameId: "assistant-isolated-tool", title: "隔离草稿预览", author: "", version: "0.1.0", language: "zh-CN",
    description: "", includeGallery: false, includeMetadata: false, uiSkin: layout,
    projectAssetRefs: assets, projectAssets: manifestAssetsFromProjectAssets(assets) });
  if (!owns()) throw new Error("Stale preview");
  const panel = document.createElement("section");
  panel.dataset.testid = "assistant-agent-runtime-tool-preview";
  panel.setAttribute("aria-label", "Agent 正在预览隔离草稿（只读）");
  panel.style.cssText = "position:absolute;right:12px;bottom:12px;width:min(900px,calc(100% - 24px));padding:12px;z-index:4;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--ink);pointer-events:none;box-sizing:border-box";
  panel.inert = !story?.interactive;
  if (story?.host) panel.style.cssText = "position:relative;width:100%;pointer-events:auto";
  const label = document.createElement("p"); label.textContent = page === "game_menu"
    ? "Agent 共享游戏菜单预览 · 以设置页展示 · 只读隔离草稿" : "Agent 实际 Runtime 预览 · 只读隔离草稿";
  const viewport = document.createElement("div"); viewport.style.cssText = "position:relative;width:100%;aspect-ratio:16/9;overflow:hidden";
  const frame = document.createElement("iframe"); frame.title = "Agent 隔离Runtime工具预览"; frame.inert = !story?.interactive;
  frame.style.cssText = `position:absolute;top:0;left:0;border:0;transform-origin:top left;pointer-events:${story?.interactive ? "auto" : "none"}`;
  frame.width = String(width); frame.height = String(height);
  const host = story?.host ?? document.querySelector('[data-testid="assistant-creation-workbench-window"]');
  if (!host) throw new Error("Owning workbench absent");
  viewport.append(frame); panel.append(label, viewport); host.append(panel);
  if (story?.host) panel.scrollIntoView({ block: "nearest" });
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const duration = reducedMotion ? 160 : 240;
  const entrance = panel.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration, easing: "cubic-bezier(0.23,1,0.32,1)", fill: "both" });
  const scaleFrame = () => { frame.style.transform = `scale(${viewport.clientWidth / width})`; };
  const observer = new ResizeObserver(scaleFrame);
  scaleFrame();
  observer.observe(viewport);
  const sessionId = crypto.randomUUID();
  const identity = { protocolVersion: LIVE_PREVIEW_PROTOCOL_VERSION, sessionId, revision: 1, requestId: sessionId, runId: sessionId };
  const url = new URL("./gamecli-preview/?preview=1&embedded=1", location.href);
  let keepPanel = false;
  try {
    story?.setStage("启动 Runtime");
    await new Promise<void>((resolve, reject) => {
      let runtimeStage = "启动 Runtime";
      const timeout = window.setTimeout(() => finish(story
        ? new StoryPreviewTimeout(`${story.theme === "renpy" ? "Ren’Py" : "AgentVN"} · 控件 ${story.control + 1} · ${runtimeStage}`)
        : new Error("Runtime tool timeout")), 20000);
      const ownership = window.setInterval(() => { if (!owns()) finish(new Error("Preview ownership changed")); }, 100);
      const onAbort = () => finish(new Error("Story preview expired"));
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        clearInterval(ownership);
        window.removeEventListener("message", receive);
        story?.signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const receive = (event: MessageEvent<LivePreviewRuntimeMessage>) => {
        if (event.origin !== url.origin || event.source !== frame.contentWindow) return;
        if (event.data?.type === "agentvn.live-preview.ready" && event.data.sessionId === "runtime-boot") {
          runtimeStage = "等待 Runtime 回执";
          story?.setStage(runtimeStage);
          initialize();
          return;
        }
        if (event.data?.sessionId !== sessionId
          || event.data.requestId !== sessionId || event.data.runId !== sessionId || event.data.revision !== 1) return;
        if (event.data.type === "agentvn.live-preview.ready") finish();
        else if (event.data.type === "agentvn.live-preview.error") finish(new Error("Runtime reported error"));
      };
      const initialize = () => frame.contentWindow?.postMessage({ type: "agentvn.live-preview.init", ...identity, ...data,
        assetUrls: Object.fromEntries(assets.flatMap(asset => {
          const source = asset.metadata.data_url ?? asset.metadata.blob_url ?? asset.metadata.url;
          return source ? [[asset.asset_id, backendClient.resolveProjectAssetUrl(source)]] : [];
        })), screen: previewScreens[page],
        start: { requestId: sessionId, target: { sceneId: story?.sceneId ?? "preview", commandIndex: story?.commandIndex ?? 0 }, entryPath: story?.entryPath ?? [],
          mode: story ? "play_target_event" : "stable_frame", playbackRate: 1, reducedMotion: !story } }, url.origin);
      if (story?.signal.aborted) onAbort();
      else {
        story?.signal.addEventListener("abort", onAbort, { once: true });
        window.addEventListener("message", receive);
        frame.src = url.href;
      }
    });
    story?.setStage("等待画面");
    const doc = frame.contentDocument;
    if (!doc || (story && (frame.contentWindow!.innerWidth < width || frame.contentWindow!.innerHeight < height)))
      throw new Error("隔离 Runtime 的实际内容视口未达到 1920×1080。");
    const observedControls = () => [...doc.querySelectorAll<HTMLElement>("[data-ui-component-id], [data-component-id], .runtime-story-control")]
      .filter(node => (expected.has(node.dataset.uiComponentId ?? "") || expected.has(node.dataset.componentId ?? "")
        || expected.has(node.dataset.testid?.replace(/^story-control-/, "") ?? ""))
        && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden");
    const hasEveryControl = (nodes: HTMLElement[]) => {
      const ids = new Set(nodes.flatMap(node => [node.dataset.uiComponentId, node.dataset.componentId,
        node.dataset.testid?.replace(/^story-control-/, "")]));
      return [...expected].every(id => ids.has(id));
    };
    const confirmationButton = () => story?.confirmationChoice
      ? doc.querySelector<HTMLButtonElement>(`button[data-choice-id="${CSS.escape(story.confirmationChoice)}"]`) : undefined;
    const hasHit = (node: Element) => {
      const rect = node.getBoundingClientRect();
      const left = Math.max(0, rect.left), right = Math.min(width, rect.right);
      const top = Math.max(0, rect.top), bottom = Math.min(height, rect.bottom);
      return right > left && bottom > top && node.contains(doc.elementFromPoint((left + right) / 2, (top + bottom) / 2));
    };
    const deadline = performance.now() + (story ? 3000 : 10000);
    let settled = false;
    while (performance.now() < deadline) {
      if (!owns()) throw new Error("Stale preview");
      const loading = doc.querySelector('.loading-screen,.boot-overlay');
      const visible = observedControls();
      const images = visible.flatMap(node => [...node.querySelectorAll("img")]);
      const navigationReady = doc.querySelector('[data-runtime-screen-transition]')?.getAttribute("data-runtime-screen-transition") === "idle"
        && !doc.querySelector('[data-testid="game-launch-blackout"]');
      const confirmation = confirmationButton();
      if (hasEveryControl(visible)
        && (!story?.confirmationChoice || (confirmation && !confirmation.disabled && hasHit(confirmation)))
        && (!loading || getComputedStyle(loading).display === "none" || Number(getComputedStyle(loading).opacity) < 0.01)
        && navigationReady && images.every(image => image.complete)) { settled = true; break; }
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    if (!settled) {
      if (!story) throw new Error("Runtime did not reach a rendered final state");
      keepPanel = Boolean(story.host);
      return { screen: page, theme: story.theme, control: story.control, width, height, components: 0, images: 0,
        missing_images: story.imageCount, overflow: false, clipped: true, blocked: story.expectButton };
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const nodes = observedControls();
    if (!hasEveryControl(nodes)) throw new Error("Expected proposal nodes absent");
    let panelClipped = false, panelOverflow = false;
    const panelImages: HTMLImageElement[] = [];
    const frameTick = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    for (const trigger of nodes.filter(node => node.matches("button[data-quick-panel-trigger]"))) {
      if (!owns() || !hasHit(trigger) || trigger.matches(":disabled")) throw new Error("Panel trigger unavailable");
      trigger.click();
      const selector = 'dialog[open][data-quick-panel="' + CSS.escape(trigger.dataset.componentId!) + '"]';
      const until = performance.now() + 2500;
      while (!doc.querySelector(selector) && owns() && performance.now() < until) await frameTick();
      const modal = doc.querySelector(selector);
      const content = modal?.querySelector<HTMLElement>(".runtime-custom-component");
      const close = modal?.querySelector<HTMLButtonElement>("button[data-quick-panel-close]");
      if (!content || !close || !owns()) throw new Error("Panel failed to open");
      const pictures = [...content.querySelectorAll("img")];
      while (pictures.some(img => !img.complete) && owns() && performance.now() < until) await frameTick();
      await Promise.allSettled(content.parentElement!.getAnimations().map(a => a.finished));
      if (!owns() || !hasHit(close) || !content.getClientRects().length) throw new Error("Panel is inaccessible");
      panelImages.push(...pictures);
      const rect = content.getBoundingClientRect();
      panelOverflow ||= rect.left < -1 || rect.top < -1 || rect.right > width + 1 || rect.bottom > height + 1;
      panelClipped ||= [content, ...content.querySelectorAll<HTMLElement>("div, p")].some(n =>
        n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1);
      close.click();
      await frameTick();
      if (doc.querySelector(selector) || !hasHit(trigger)) throw new Error("Panel failed to return");
    }
    const images = [...panelImages, ...new Set(nodes.flatMap(node => [...node.querySelectorAll("img")]))];
    keepPanel = Boolean(story?.host);
    const blocked = story?.expectButton && nodes.some(node => node.tagName !== "BUTTON" || !hasHit(node));
    return { screen: page, ...(story ? { theme: story.theme, control: story.control, blocked: Boolean(blocked) } : {}), width, height, components: expected.size, images: images.length,
      missing_images: Math.max(0, (story?.imageCount ?? 0) - images.length)
        + images.filter(image => !image.complete || !image.naturalWidth || image.dataset.assetMissing === "true").length,
      overflow: panelOverflow || nodes.some(node => { const r = node.getBoundingClientRect(); return r.left < -1 || r.top < -1 || r.right > width + 1 || r.bottom > height + 1; }),
      clipped: panelClipped || nodes.some(node => node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1) };
  } finally {
    observer.disconnect();
    frame.onload = null;
    if (keepPanel && story?.host) {
      const visibleObserver = new ResizeObserver(scaleFrame);
      visibleObserver.observe(viewport);
      const cleanup = new MutationObserver(() => {
        if (panel.isConnected) return;
        visibleObserver.disconnect();
        cleanup.disconnect();
      });
      cleanup.observe(document.body, { childList: true, subtree: true });
    }
    if (!keepPanel) {
      if (story?.signal.aborted) frame.remove();
      const opacity = getComputedStyle(panel).opacity;
      entrance.cancel();
      await panel.animate([{ opacity }, { opacity: 0 }], { duration: reducedMotion ? 100 : 160,
        easing: "cubic-bezier(0.23,1,0.32,1)", fill: "both" }).finished.catch(() => undefined);
      panel.remove();
    }
  }
}
