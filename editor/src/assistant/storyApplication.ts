import { unstable_batchedUpdates } from "react-dom";
import { backendClient } from "../api/backendClient";
import { useEditorStore } from "../store/editorStore";
import { useProjectStore } from "../store/projectStore";
import type { EditorProjectFile } from "../types/nodes";
import { assertEditorProjectRevision, captureEditorProjectRevision, ownsEditorProject } from "../utils/editorProjectPersistence";
import { writeProjectBackup } from "../utils/projectTimeline";
import { projectStoryCatalog, type StoryDraft, type planStoryDraft } from "./storyCreation";
import { readRuntimeLayoutWorkspaceDraft } from "../utils/runtimeLayoutWorkspaceDraft.mjs";

const pending = new Map<string, {
  baseline: ReturnType<typeof captureEditorProjectRevision>;
  project: EditorProjectFile;
}>();

export function storyApplicationPending(projectId: string, id: string) {
  try { return localStorage.getItem(pendingKey(projectId, id)) === "pending"; }
  catch { return pending.has(pendingKey(projectId, id)); }
}

function pendingKey(projectId: string, id: string) {
  return `agentvn.story-application:${encodeURIComponent(projectId)}:${id}`;
}

function publish(project: EditorProjectFile) {
  unstable_batchedUpdates(() => {
    useEditorStore.setState({ nodes: project.nodes, dirty: false });
    useProjectStore.getState().loadProjectMetadata(project);
  });
}

function recordHistory(project: EditorProjectFile) {
  void writeProjectBackup(project, "save").catch(() => {
    // The application receipt and committed project are still available.
  });
}

export async function applyReviewedStory(plan: ReturnType<typeof planStoryDraft>, id: string) {
  const baseline = captureEditorProjectRevision();
  const project = plan.updated;
  const projectId = project.project_id;
  const key = pendingKey(projectId, id);
  if (storyApplicationPending(projectId, id)) throw new Error("请先查询上次保存结果。");
  if (baseline.owner.projectId !== projectId) throw new Error("当前工程已切换。");
  if (!backendClient.knownProjectRevision(projectId)) throw new Error("请先保存当前工程，再复检并应用。");
  const submit = () => backendClient.applyStoryApplication(projectId, id, () => {
    assertEditorProjectRevision(baseline);
    if ((["agentvn", "renpy"] as const).some(theme => readRuntimeLayoutWorkspaceDraft(projectId, theme, value => value)))
      throw new Error("客户端布局还有未保存的草稿。请先保存对应主题的布局，再复检剧情控件。");
    const revision = backendClient.knownProjectRevision(projectId);
    if (!revision) throw new Error("工程尚未保存。");
    localStorage.setItem(key, "pending");
    pending.set(key, { baseline, project });
    return { revision, project };
  }, () => {
    if (ownsEditorProject(baseline.owner)) {
      assertEditorProjectRevision(baseline);
      publish(project);
    }
    clearPending(key);
    recordHistory(project);
  });
  try { await submit(); }
  catch (error) {
    if (pending.has(key) && error instanceof Error && /^后端请求失败 (409|422)[：:]/.test(error.message)) {
      backendClient.resolveStoryWrite(projectId, id);
      clearPending(key);
    }
    throw error;
  }
  return `已保存 ${plan.newControls.length} 项剧情控件及相关场景事件。`;
}

export async function queryReviewedStory(draft: StoryDraft): Promise<{ applied: boolean; message: string }> {
  const projectId = draft.context.project.project_id;
  const key = pendingKey(projectId, draft.id);
  const owner = captureEditorProjectRevision().owner;
  const { receipt } = await backendClient.getStoryApplication(projectId, draft.id);
  if (!ownsEditorProject(owner) || owner.projectId !== projectId) throw new Error("工程已切换。");
  if (!receipt) {
    backendClient.resolveStoryWrite(projectId, draft.id);
    clearPending(key);
    return { applied: false, message: "原应用暂无提交回执。复检后仍用原应用编号保存。" };
  }
  const previous = pending.get(key);
  const alreadyLoaded = projectStoryCatalog({ ...draft.context.project, editor_settings: { ...useProjectStore.getState().settings } })
    .controls.some(control => control.id.startsWith(`created_${draft.id}_`));
  if (previous && !alreadyLoaded) {
    try {
      assertEditorProjectRevision(previous.baseline);
      const { revision } = await backendClient.storyProjectRevision(projectId);
      assertEditorProjectRevision(previous.baseline);
      if (revision !== receipt.revision) throw new Error("工程已有更新。");
      publish(previous.project);
      backendClient.resolveStoryWrite(projectId, draft.id, receipt.revision);
      recordHistory(previous.project);
    } catch {
      backendClient.resolveStoryWrite(projectId, draft.id);
      clearPending(key);
      return { applied: true, message: "原应用已保存。当前工作副本已有修改，请重新打开已保存工程后查看控件。" };
    }
  } else {
    backendClient.resolveStoryWrite(projectId, draft.id);
  }
  clearPending(key);
  return { applied: true, message: alreadyLoaded || previous ? "原应用已保存。" : "原应用已保存，请重新打开工程后查看控件。" };
}

function clearPending(key: string) {
  pending.delete(key);
  try { localStorage.removeItem(key); } catch { /* The database receipt remains authoritative. */ }
}
