import { Handle, Position, type NodeProps } from "@xyflow/react";
import { GitBranch, Sparkles } from "lucide-react";
import { memo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { backendClient } from "../../api/backendClient";
import { requestAdvancedTools } from "../advanced/advancedToolsBridge";
import { getProviderSelectionPayload } from "../../providers/providerRegistry";
import type { ProviderSelectionPayload } from "../../providers/types";
import { createSceneGenerationDraft, useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { nanoid } from "nanoid";
import type { SceneMemoryOperation, SceneMemoryUpdate } from "../../api/types";
import { captureGenerationTarget, useSceneGenerationConfirmation } from "../editor/SceneGenerationConfirmation";
import type { Choice } from "../../types/commands";
import type { EditorEdge, EditorNode } from "../../types/nodes";
import type { SceneBeat } from "../../types/scene";
import { buildPreviousSummary } from "../../utils/graphTraversal";
import { buildEditorGenerationContextPackage } from "../../utils/generationContext";
import { commandsToText } from "../../utils/commandPreview";
import { choiceRuntimeText } from "../../utils/choiceText";
import type { MemoryMode } from "../../types/memory";
import { choiceDisplayLabel, sceneDisplayLabel } from "../../utils/displayNames";
import {
  sanitizeGeneratedSceneAssetReferences,
  type RemovedGeneratedAssetReference,
} from "../../utils/generatedAssetReferences";
import { reportFrontendError } from "../../../../shared/logging/frontendErrorLogger";

const memoryModeLabels: Record<MemoryMode, string> = {
  none: "不启用记忆",
  chronicle_graph_only: "客观记忆",
  emotion_trace_only: "情感记忆",
  hybrid: "混合记忆",
};

const blankSceneTitles = new Set(["", "新场景", "鏂板満鏅?"]);
const blankSceneSummaries = new Set(["", "描述这个场景的剧情目的。", "在右侧检查器编辑场景标题、摘要、章节和剧情指令。"]);

function isBlankScene(scene: SceneBeat): boolean {
  return scene.commands.length === 0 && blankSceneTitles.has(scene.title.trim()) && blankSceneSummaries.has(scene.summary.trim());
}

function findIncomingSceneContext(nodeId: string, nodes: EditorNode[], edges: EditorEdge[]): { nodeId: string; scene: SceneBeat } | undefined {
  const incoming = edges.find((edge) => edge.target === nodeId && (!edge.targetHandle || edge.targetHandle === "default"));
  if (!incoming) return undefined;
  const source = nodes.find((node) => node.id === incoming.source);
  if (source?.data.nodeKind !== "scene" || !source.data.scene) return undefined;
  return { nodeId: source.id, scene: source.data.scene };
}

function sceneIdsFromNodes(nodes: EditorNode[]): Set<string> {
  return new Set(nodes.map((node) => node.data.scene?.scene_id).filter((sceneId): sceneId is string => Boolean(sceneId)));
}

function sceneIdForTargetNode(node: EditorNode | undefined): string {
  return node?.data.scene?.scene_id ?? "";
}

function isChoiceLinked(sourceNodeId: string, choice: Choice, nodes: EditorNode[], edges: EditorEdge[]): boolean {
  const sceneIds = sceneIdsFromNodes(nodes);
  if (choice.target_scene_id && sceneIds.has(choice.target_scene_id)) return true;
  const edge = edges.find((item) => item.source === sourceNodeId && item.sourceHandle === choice.choice_id);
  return Boolean(edge && sceneIdForTargetNode(nodes.find((node) => node.id === edge.target)));
}

function choicesFromScene(scene: SceneBeat): Choice[] {
  return scene.commands
    .filter((command) => command.type === "choice")
    .flatMap((command) => command.choices);
}

function collectUnlinkedBranchChoices(sourceNodeId: string, choices: Choice[], nodes: EditorNode[], edges: EditorEdge[]): Choice[] {
  return choices
    .filter((choice) => choice.choice_id.trim() && !isChoiceLinked(sourceNodeId, choice, nodes, edges));
}

function defaultSuccessorNode(sourceNodeId: string, nodes: EditorNode[], edges: EditorEdge[]): EditorNode | undefined {
  const edge = edges.find((item) => item.source === sourceNodeId && (!item.sourceHandle || item.sourceHandle === "default"));
  return edge ? nodes.find((node) => node.id === edge.target) : undefined;
}

function findBranchEntryPoint(sourceNodeId: string, scene: SceneBeat, nodes: EditorNode[], edges: EditorEdge[]): {
  sourceNodeId: string;
  choices: Choice[];
  sourceLabel: string;
  viaChoiceNode: boolean;
} {
  const sceneChoices = choicesFromScene(scene);
  if (sceneChoices.length > 0) {
    return {
      sourceNodeId,
      choices: sceneChoices,
      sourceLabel: sceneDisplayLabel(scene),
      viaChoiceNode: false,
    };
  }

  const successor = defaultSuccessorNode(sourceNodeId, nodes, edges);
  const choiceNodeChoices = successor?.data.nodeKind === "choice" ? successor.data.choice?.choices ?? [] : [];
  if (successor && choiceNodeChoices.length > 0) {
    return {
      sourceNodeId: successor.id,
      choices: choiceNodeChoices,
      sourceLabel: successor.data.label,
      viaChoiceNode: true,
    };
  }

  return { sourceNodeId, choices: [], sourceLabel: sceneDisplayLabel(scene), viaChoiceNode: false };
}

function safeIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+/, "").slice(0, 40) || "branch";
}

function buildBranchTargetStub(sourceScene: SceneBeat, choice: Choice): SceneBeat {
  const label = choiceDisplayLabel(choice);
  return {
    ...sourceScene,
    scene_id: `${sourceScene.scene_id}_${safeIdPart(choice.choice_id)}_next`,
    scene_display_name: `${label} 后续`,
    title: `${label} 后续`,
    summary: `玩家选择“${label}”后的直接后续场景。`,
    commands: [],
    tags: Array.from(new Set([...sourceScene.tags, "branch"])),
  };
}

function buildBranchAuthorGoal(authorGoal: string, choice: Choice, allChoices: Choice[]): string {
  const label = choiceDisplayLabel(choice);
  return [
    authorGoal,
    `当前场景出现选项分支。本次只生成选项“${label}”对应的直接后续场景。`,
    "请把玩家的选择文本当作剧情因果：先承接选择动机，再写角色反应、短期后果和新的可延展冲突。",
    "不要生成其它选项的后续，不要把多个分支混在同一个场景里。",
    `同一分支点的其它选项仅作对照：${allChoices.map(choiceDisplayLabel).join(" / ")}`,
  ].filter(Boolean).join("\n");
}

function buildBranchOutline(generationOutline: string | null, choice: Choice): string {
  const label = choiceDisplayLabel(choice);
  return [
    generationOutline ? `作者下一步大纲：${generationOutline}` : "",
    `剧情联想分支：玩家选择“${label}”。围绕这个选择推演下一段场景，保留当前角色动机和世界事实，并让该分支具备继续发展的明确钩子。`,
  ].filter(Boolean).join("\n");
}

function appendBranchContext(editorContext: string, sourceNodeId: string, sourceScene: SceneBeat, choice: Choice, allChoices: Choice[]): string {
  return [
    editorContext,
    "[Active branch generation JSON]",
    JSON.stringify({
      source_node_id: sourceNodeId,
      source_scene_id: sourceScene.scene_id,
      active_choice: {
        choice_id: choice.choice_id,
        choice_display_name: choice.choice_display_name ?? null,
        text: choice.text,
        conditions: choice.conditions,
      },
      sibling_choices: allChoices.map((item) => ({
        choice_id: item.choice_id,
        choice_display_name: item.choice_display_name ?? null,
        text: item.text,
      })),
      instruction: "Generate only the direct successor SceneBeat for active_choice, then the editor will link it through sourceHandle=choice_id.",
    }),
  ].join("\n");
}

function memoryExtractionSelection(selection: ProviderSelectionPayload): ProviderSelectionPayload {
  if (selection.parameters?.thinking_mode !== true) return selection;
  return {
    ...selection,
    parameters: {
      ...selection.parameters,
      structured_mode: "json_object",
    },
  };
}

function filteredVisualAssetDetail(references: RemovedGeneratedAssetReference[]): string {
  const assetIds = [...new Set(references.map((reference) => reference.asset_id))];
  return `模型引用了素材库中不存在或不可用的视觉素材：${assetIds.join("、")}。剧情、对白和其他合法命令已保留。`;
}

// React Flow positions the wrapper. Moving a card need not rebuild the story
// summary or its generation controls. Store and context updates still render.
export const SceneNode = memo(SceneNodeContent, (before, after) =>
  before.id === after.id && before.data === after.data && before.selected === after.selected);

function SceneNodeContent({ id, data, selected }: NodeProps<EditorNode>) {
  const globalMemoryMode = useEditorStore((state) => state.memoryMode);
  const confirmGeneration = useSceneGenerationConfirmation();
  const activeGeneration = useEditorStore((state) => state.activeGeneration);
  const beginGeneration = useEditorStore((state) => state.beginGeneration);
  const endGeneration = useEditorStore((state) => state.endGeneration);
  const selectNode = useEditorStore((state) => state.selectNode);
  const setGenerationDebugStatus = useEditorStore((state) => state.setGenerationDebugStatus);
  const appendGenerationDecisionDelta = useEditorStore((state) => state.appendGenerationDecisionDelta);
  const addGenerationTrace = useEditorStore((state) => state.addGenerationTrace);
  const setNotice = useEditorStore((state) => state.setNotice);
  const [runningToken, setRunningToken] = useState<string>();
  const [streamText, setStreamText] = useState("");
  const [streamStatus, setStreamStatus] = useState("");
  const clickStartRef = useRef<{ x: number; y: number; valid: boolean } | null>(null);
  const pointerMovedRef = useRef(false);
  const scene = data.scene;
  const source = data.editorMeta?.source;
  const isAiGenerated = source === "ai_generated";
  const isAiEdited = source === "ai_edited";
  const isImported = source === "imported";
  const isGenerating = !!runningToken && activeGeneration?.token === runningToken;
  const isThisNodeGenerating = activeGeneration?.nodeId === id;
  const choices = scene?.commands.filter((command) => command.type === "choice").flatMap((command) => command.choices) ?? [];
  const shouldShowChoiceHandles = choices.length > 0;

  function isInteractiveTarget(target: EventTarget | null): boolean {
    return target instanceof HTMLElement && Boolean(target.closest("button,input,textarea,select,[role='button'],.react-flow__handle"));
  }

  function recordNodePointerDown(event: PointerEvent<HTMLElement>) {
    clickStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      valid: !isInteractiveTarget(event.target),
    };
    pointerMovedRef.current = false;
  }

  function trackNodePointerMove(event: PointerEvent<HTMLElement>) {
    const start = clickStartRef.current;
    if (!start?.valid) return;
    const distance = Math.hypot(event.clientX - start.x, event.clientY - start.y);
    if (distance > 8) pointerMovedRef.current = true;
  }

  function finishNodePointer(event: PointerEvent<HTMLElement>) {
    trackNodePointerMove(event);
  }

  function notifyNodeCardClick(event: MouseEvent<HTMLElement>) {
    const start = clickStartRef.current;
    clickStartRef.current = null;
    if (!start?.valid || pointerMovedRef.current || isInteractiveTarget(event.target)) {
      pointerMovedRef.current = false;
      return;
    }
    pointerMovedRef.current = false;
    selectNode(id);
    window.dispatchEvent(new CustomEvent("agentvn:node-card-click", { detail: { nodeId: id } }));
  }

  async function generateNext(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (!scene) return;
    if (activeGeneration?.nodeId === id) {
      setNotice("当前节点正在生成后续，请等待这次生成完成后再点击。", "warning");
      return;
    }
    if (activeGeneration) {
      setNotice("已有场景正在生成后续，请等待当前生成完成后再点击。", "warning");
      return;
    }

    const providerSelection = getProviderSelectionPayload("text_generation");
    if (!providerSelection) {
      requestAdvancedTools({
        tab: "providers",
        title: "请先添加模型",
        message: "还没有可用于文本生成的模型。先在“模型/连接”里添加连接、模型并保存 Token，再回来生成后续剧情。",
      });
      setNotice({
        tone: "warning",
        source: "AI Generation",
        message: "还没有可用于文本生成的模型，请先完成模型配置。",
        action: "打开“工具/设置”的“模型/连接”，添加连接、模型并保存 Token。",
        reportable: false,
      });
      return;
    }
    const initial = useEditorStore.getState();
    const projectId = useProjectStore.getState().projectId;
    const memoryBackendUrl = backendClient.getBaseUrl();
    const targetIsCurrent = captureGenerationTarget();
    const shouldReplaceCurrentNode = isBlankScene(scene);
    const incomingContext = shouldReplaceCurrentNode ? findIncomingSceneContext(id, initial.nodes, initial.edges) : undefined;
    const contextScene = incomingContext?.scene ?? scene;
    const contextNodeId = incomingContext?.nodeId ?? id;
    const branchEntry = shouldReplaceCurrentNode ? undefined : findBranchEntryPoint(id, scene, initial.nodes, initial.edges);
    const allBranchChoices = branchEntry?.choices ?? [];
    const branchChoices = collectUnlinkedBranchChoices(branchEntry?.sourceNodeId ?? id, allBranchChoices, initial.nodes, initial.edges);
    const usesModel = allBranchChoices.length === 0 || branchChoices.length > 0;
    if (!await confirmGeneration({
      title: shouldReplaceCurrentNode ? "生成当前场景？"
        : branchChoices.length ? `生成 ${branchChoices.length} 条分支后续？`
        : usesModel ? "生成后续场景？" : "补连已有分支？",
      detail: shouldReplaceCurrentNode ? "生成结果将填入当前场景。" : usesModel ? undefined : "将补全指向已有目标的连线。",
      usesModel,
    })) return;
    const currentProvider = getProviderSelectionPayload("text_generation");
    if (!targetIsCurrent() || !currentProvider
      || currentProvider.connection_id !== providerSelection.connection_id
      || currentProvider.model_id !== providerSelection.model_id) {
      setNotice("场景或模型已变化，请重新发起生成。", "warning");
      return;
    }
    const selectedProvider: ProviderSelectionPayload = currentProvider;
    selectNode(id);
    if (selectedProvider.parameters?.thinking_mode === true) {
      setNotice({
        tone: "warning",
        reportable: false,
        source: "AI Generation",
        message: "已启用思考模式：模型可能返回长推理或非结构化内容，存在无法完全写入项目的风险。",
        detail: "本次生成会继续执行。AgentVN 仍会用后端 schema 校验最终结果；如果模型输出无法稳定转成 SceneBeat 或 MemoryUpdate，剧情可能生成成功但记忆抽取或部分结构化写入会以 warning 形式失败。",
        action: "如果频繁出现结构化失败，建议把结构化输出模式切为“自动兼容”或关闭思考模式。",
        context: {
          connection_id: selectedProvider.connection_id,
          model_id: selectedProvider.model_id,
          thinking_mode: true,
          structured_mode: selectedProvider.parameters?.structured_mode ?? "auto",
        },
      });
    }

    const generationLock = beginGeneration(id);
    if (!generationLock.ok) {
      setNotice(generationLock.activeNodeId === id ? "当前节点正在生成后续，请等待这次生成完成后再点击。" : "已有场景正在生成后续，请等待当前生成完成后再点击。", "warning");
      return;
    }
    const protectedIds = [id, contextNodeId, ...(branchEntry ? [branchEntry.sourceNodeId] : [])];
    const draft = createSceneGenerationDraft(generationLock.token, protectedIds);
    const sessionMatches = () => draft.currentSession() && useProjectStore.getState().projectId === projectId;
    function canContinue() {
      if (!sessionMatches()) return false;
      if (draft.isCurrent()) return true;
      setNotice("生成期间场景已变化，结果未写入。", "warning");
      return false;
    }
    const setActiveDebugStatus = (status: string) => { if (sessionMatches()) setGenerationDebugStatus(status); };
    const appendActiveDelta = (delta: string) => { if (sessionMatches()) appendGenerationDecisionDelta(delta); };
    const addActiveTrace: typeof addGenerationTrace = (trace) => { if (sessionMatches()) addGenerationTrace(trace); };
    const commitDraft = (description: string, memory?: SceneMemoryOperation) => {
      const result = draft.commit(description, memory);
      if (result === "conflict") setNotice("生成期间画布已变化，结果未写入。", "warning");
      return result;
    };

    setRunningToken(generationLock.token);
    setStreamText("");
    setStreamStatus("准备连接模型...");
    try {
      const memoryMode = data.memoryMode ?? globalMemoryMode;
      const generationAssetManifest = useProjectStore.getState().assetManifest;
      const generationOutline = data.aiSettings.generationOutline?.trim() || null;
      const editorContextPackage = buildEditorGenerationContextPackage({
        currentNodeId: id,
        contextNodeId,
        nodes: initial.nodes,
        edges: initial.edges,
        assetManifest: generationAssetManifest,
        memoryMode,
        providerSelection: selectedProvider,
      });
      addGenerationTrace({
        id: `context_budget_${Date.now()}`,
        time: new Date().toISOString(),
        phase: "context_budget",
        level: editorContextPackage.report.compression_triggered ? "warning" : "info",
        title: "Context budget prepared",
        message: editorContextPackage.report.compression_triggered
          ? "Editor blueprint context exceeded the model budget and was compressed before generation."
          : "Editor blueprint context fits inside the current model budget.",
        details: editorContextPackage.report as unknown as Record<string, unknown>,
      });
      if (editorContextPackage.report.compression_triggered) {
        const remoteCount = editorContextPackage.report.priority_counts?.P2 ?? 0;
        setStreamStatus(`上下文超过预算，已压缩 ${remoteCount} 组远端资料并保留当前节点。`);
        setGenerationDebugStatus("上下文超过预算，已优先保留当前节点并压缩远端场景。");
      }

      async function extractGeneratedMemory(generatedScene: SceneBeat): Promise<SceneMemoryUpdate | undefined> {
        const memoryProviderSelection = memoryExtractionSelection(selectedProvider);
        try {
          setStreamStatus("正在流式抽取记忆...");
          setGenerationDebugStatus("正在流式抽取记忆...");
          const update = await backendClient.extractMemoryStream(
            {
              scene: generatedScene,
              memory_mode: memoryMode,
              chapter: generatedScene.chapter,
              provider_selection: memoryProviderSelection,
            },
            {
              onStatus: (status) => {
                if (sessionMatches()) setStreamStatus(status);
                setActiveDebugStatus(status);
              },
              onTrace: addActiveTrace,
            },
          );
          if (!sessionMatches()) return undefined;
          return { chapter: generatedScene.chapter, update };
        } catch (error) {
          if (!sessionMatches()) return undefined;
          reportFrontendError("editor.scene-generation", error, {
            operation: "extract-memory",
            sceneId: scene?.scene_id ?? generatedScene.scene_id,
          });
          return undefined;
        }
      }

      async function publishGeneratedScenes(description: string, scenes: SceneBeat[]) {
        const updates: SceneMemoryUpdate[] = [];
        let extractionFailures = 0;
        if (data.aiSettings.autoExtractMemory) {
          for (const generatedScene of scenes) {
            if (!canContinue()) return undefined;
            const extracted = await extractGeneratedMemory(generatedScene);
            if (!extracted) extractionFailures++;
            else if (data.aiSettings.autoApplyMemory && (extracted.update.invalidated_relations.length
              || extracted.update.new_relations.length || extracted.update.emotion_snapshots.length)) updates.push(extracted);
          }
        }
        if (!canContinue()) return undefined;
        const operation = updates.length
          ? { projectId, operationId: nanoid(), backendUrl: memoryBackendUrl, revision: 0 } : undefined;
        if (commitDraft(description, operation) !== "applied") return undefined;
        let writeError: string | undefined;
        if (operation) {
          try {
            setStreamStatus("正在保存场景记忆...");
            await backendClient.applySceneMemory(operation, updates);
          } catch (error) {
            // The request may have committed despite losing its response. Keep the operation ID in history.
            writeError = error instanceof Error ? error.message : String(error);
          }
        }
        return sessionMatches() ? { extractionFailures, writeError } : undefined;
      }

      function showMemoryWarning(result: { extractionFailures: number; writeError?: string }, branchWarning?: string) {
        if (!result.extractionFailures && !result.writeError) return false;
        setNotice({
          tone: "warning",
          reportable: false,
          source: "AI Generation / Memory",
          message: branchWarning ?? "剧情已写入，部分记忆未完成。",
          detail: [
            result.extractionFailures ? `${result.extractionFailures} 个场景的记忆抽取失败。` : "",
            result.writeError ? `未确认记忆保存结果。${result.writeError}` : "",
          ].filter(Boolean).join("\n"),
        });
        return true;
      }

      const connectedTargetCount = branchEntry && allBranchChoices.length
        ? draft.read().connectChoiceTargetsFromSceneIds(branchEntry.sourceNodeId) : 0;
      if (!shouldReplaceCurrentNode && allBranchChoices.length > 0 && branchChoices.length === 0) {
        if (connectedTargetCount && canContinue()) {
          const result = commitDraft(`补连了 ${connectedTargetCount} 条已有分支。`);
          if (result === "applied") setNotice(`已补连 ${connectedTargetCount} 条已有分支。`, "success");
          return;
        }
        setNotice("当前场景的选项分支都已有目标场景或连线，未生成新的默认后续。", "info");
        return;
      }
      if (branchChoices.length > 0) {
        const completedScenes: SceneBeat[] = [];
        const removedAssetReferences: RemovedGeneratedAssetReference[] = [];
        let failedBranch: string | undefined;
        for (const [branchIndex, choice] of branchChoices.entries()) {
          if (!canContinue()) return;
          const branchLabel = choiceDisplayLabel(choice);
          const latestState = draft.read();
          const branchContextPackage = buildEditorGenerationContextPackage({
            currentNodeId: branchEntry?.sourceNodeId ?? id,
            contextNodeId,
            nodes: latestState.nodes,
            edges: latestState.edges,
            assetManifest: generationAssetManifest,
            memoryMode,
            providerSelection: selectedProvider,
          });
          addGenerationTrace({
            id: `branch_context_budget_${choice.choice_id}_${Date.now()}`,
            time: new Date().toISOString(),
            phase: "context_budget",
            level: branchContextPackage.report.compression_triggered ? "warning" : "info",
            title: `Branch context prepared: ${branchLabel}`,
            message: branchContextPackage.report.compression_triggered
              ? "Branch generation context exceeded the model budget and was compressed before generation."
              : "Branch generation context fits inside the current model budget.",
            details: branchContextPackage.report as unknown as Record<string, unknown>,
          });
          setStreamStatus(`正在生成分支 ${branchIndex + 1}/${branchChoices.length}：${branchLabel}`);
          setGenerationDebugStatus(`正在生成分支 ${branchIndex + 1}/${branchChoices.length}：${branchLabel}`);
          let branchGenerated: SceneBeat;
          try {
            branchGenerated = await backendClient.generateSceneStream(
              {
                project_id: projectId,
                current_scene: JSON.stringify(contextScene),
                target_scene_stub: JSON.stringify(buildBranchTargetStub(scene, choice)),
                previous_summary: [
                  buildPreviousSummary(contextNodeId, latestState.nodes, latestState.edges),
                  `当前分支选择：${branchLabel} / ${choice.text}`,
                ].filter(Boolean).join("\n"),
                author_goal: buildBranchAuthorGoal(data.aiSettings.authorGoal, choice, allBranchChoices),
                generation_outline: buildBranchOutline(generationOutline, choice),
                editor_context: appendBranchContext(branchContextPackage.context, branchEntry?.sourceNodeId ?? id, scene, choice, allBranchChoices),
                memory_mode: memoryMode,
                chapter: scene.chapter,
                provider_selection: selectedProvider,
              },
              {
                onStatus: (status) => {
                  const message = `分支 ${branchIndex + 1}/${branchChoices.length}：${status}`;
                  if (sessionMatches()) setStreamStatus(message);
                  setActiveDebugStatus(message);
                },
                onDelta: (delta) => {
                  if (sessionMatches()) setStreamText((current) => `${current}${delta}`);
                  appendActiveDelta(delta);
                },
                onTrace: addActiveTrace,
              },
            );
          } catch (error) {
            if (!sessionMatches()) return;
            reportFrontendError("editor.scene-generation", error, {
              operation: "generate-branch",
              sceneId: scene.scene_id,
              branch: branchLabel,
            });
            setNotice({
              tone: "error",
              source: "AI Generation",
              message: `生成分支“${branchLabel}”失败：${error instanceof Error ? error.message : "AI 生成失败"}`,
              error,
              action: "检查模型连接、Token、Base URL 与后端日志后重试。",
              context: { nodeId: id, sceneId: scene.scene_id, branchSourceNodeId: branchEntry?.sourceNodeId ?? id, choiceId: choice.choice_id, choiceText: choice.text },
            });
            failedBranch = branchLabel;
            break;
          }

          if (!canContinue()) return;
          const sanitizedBranch = sanitizeGeneratedSceneAssetReferences(branchGenerated, generationAssetManifest);
          branchGenerated = sanitizedBranch.scene;
          removedAssetReferences.push(...sanitizedBranch.removed);
          const appliedBranch = draft.read().applyGeneratedBranchScene(branchEntry?.sourceNodeId ?? id, choice.choice_id, branchGenerated, {
            branchIndex,
            branchCount: branchChoices.length,
          });
          if (appliedBranch.node?.data.scene) completedScenes.push(appliedBranch.node.data.scene);
        }
        if (!completedScenes.length && failedBranch) return;
        if (!canContinue()) return;
        const published = await publishGeneratedScenes(
          `涉及 ${completedScenes.length} 条新分支${connectedTargetCount ? `和 ${connectedTargetCount} 条补连` : ""}。`,
          completedScenes,
        );
        if (!published) return;
        const createdScenes = completedScenes.map((item) => item.scene_id);
        const branchWarning = failedBranch ? `已保存 ${createdScenes.length} 条分支。「${failedBranch}」生成失败。` : undefined;
        if (showMemoryWarning(published, branchWarning)) return;
        if (branchWarning) {
          setNotice(branchWarning, "warning");
          return;
        }
        if (removedAssetReferences.length > 0) {
          setNotice({
            tone: "warning",
            reportable: false,
            source: "AI Generation / Asset Guard",
            message: `已生成并链接 ${createdScenes.length} 条分支后续；已忽略 ${removedAssetReferences.length} 处不存在的视觉素材引用。`,
            detail: filteredVisualAssetDetail(removedAssetReferences),
            action: "如需对应画面，请先把素材导入素材库，再重新选择或生成该视觉命令。",
            context: {
              nodeId: id,
              sceneId: scene.scene_id,
              generatedSceneIds: createdScenes,
              ignoredVisualAssetReferences: removedAssetReferences,
            },
          });
          return;
        }
        setNotice(`已生成并链接 ${createdScenes.length} 条分支后续：${createdScenes.join("、")}`, "success");
        return;
      }

      let generated: SceneBeat;
      try {
        generated = await backendClient.generateSceneStream(
          {
            project_id: projectId,
            current_scene: JSON.stringify(contextScene),
            target_scene_stub: shouldReplaceCurrentNode ? JSON.stringify(scene) : null,
            previous_summary: buildPreviousSummary(contextNodeId, initial.nodes, initial.edges),
            author_goal: data.aiSettings.authorGoal,
            generation_outline: generationOutline,
            editor_context: editorContextPackage.context,
            memory_mode: memoryMode,
            chapter: scene.chapter,
            provider_selection: selectedProvider,
          },
          {
            onStatus: (status) => {
              if (sessionMatches()) setStreamStatus(status);
              setActiveDebugStatus(status);
            },
            onDelta: (delta) => {
              if (sessionMatches()) setStreamText((current) => `${current}${delta}`);
              appendActiveDelta(delta);
            },
            onTrace: addActiveTrace,
          },
        );
      } catch (error) {
        if (!sessionMatches()) return;
        reportFrontendError("editor.scene-generation", error, {
          operation: "generate-next",
          sceneId: scene.scene_id,
        });
        setNotice({
          tone: "error",
          source: "AI Generation",
          message: `生成后续失败：${error instanceof Error ? error.message : "AI 生成失败"}`,
          error,
          action: "检查模型连接、Token、Base URL 与后端日志后重试。",
          context: { nodeId: id, sceneId: scene.scene_id },
        });
        return;
      }

      if (!canContinue()) return;
      const sanitizedGenerated = sanitizeGeneratedSceneAssetReferences(generated, generationAssetManifest);
      generated = sanitizedGenerated.scene;
      const applied = shouldReplaceCurrentNode
        ? draft.read().applyGeneratedSceneToNode(id, generated, { preserveSceneId: true, preserveChapter: true, generatedFromNodeId: contextNodeId })
        : draft.read().applyGeneratedScene(id, generated);
      const generatedScene = applied.node?.data.scene ?? generated;
      const published = await publishGeneratedScenes(
        shouldReplaceCurrentNode ? `场景「${scene.title}」。` : `后续场景「${generated.title}」。`, [generatedScene],
      );
      if (!published || showMemoryWarning(published)) return;

      if (sanitizedGenerated.removed.length > 0) {
        setNotice({
          tone: "warning",
          reportable: false,
          source: "AI Generation / Asset Guard",
          message: `剧情生成完成；已忽略 ${sanitizedGenerated.removed.length} 处不存在的视觉素材引用。`,
          detail: filteredVisualAssetDetail(sanitizedGenerated.removed),
          action: "如需对应画面，请先把素材导入素材库，再重新选择或生成该视觉命令。",
          context: {
            nodeId: id,
            sceneId: generatedScene.scene_id,
            ignoredVisualAssetReferences: sanitizedGenerated.removed,
          },
        });
        return;
      }

      if ("replaced" in applied) {
        setNotice(applied.replaced ? "已填充当前空白场景节点" : "生成完成，但未能写入当前节点，请检查节点状态。", applied.replaced ? "success" : "warning");
      } else {
        setNotice(applied.linked ? "生成后续完成" : "源场景已有后续，新生成卡片已放在旁边但未自动连线，请手动选择要接哪条剧情。", applied.linked ? "success" : "warning");
      }
    } catch (error) {
      if (!sessionMatches()) return;
      reportFrontendError("editor.scene-generation", error, {
        operation: "generate",
        sceneId: scene.scene_id,
      });
      setNotice({
        tone: "error",
        source: "AI Generation",
        message: error instanceof Error ? error.message : "AI 生成失败",
        error,
        action: "检查模型连接和当前场景数据后重试。",
        context: { nodeId: id, sceneId: scene.scene_id },
      });
    } finally {
      if (sessionMatches()) setStreamStatus("");
      endGeneration(generationLock.token);
      setRunningToken((token) => token === generationLock.token ? undefined : token);
    }
  }

  return (
    <article
      className={`vn-node scene-node ${shouldShowChoiceHandles ? "has-choice-handles" : ""} ${isAiGenerated ? "is-ai-generated ai-glow-surface ai-flow-border" : ""} ${isAiEdited ? "is-ai-edited" : ""} ${isImported ? "is-imported" : ""} ${selected ? "is-selected" : ""}`}
      onPointerDown={recordNodePointerDown}
      onPointerMove={trackNodePointerMove}
      onPointerUp={finishNodePointer}
      onClick={notifyNodeCardClick}
    >
      <Handle id="default" type="target" position={Position.Top} />
      {scene && <div className="map-summary">
        <span>第 {scene.chapter} 章</span>
        <strong>{sceneDisplayLabel(scene)}</strong>
        {shouldShowChoiceHandles ? <>
          <b><GitBranch size={22}/>{choices.length} 条分支</b>
          <p className="map-choice-labels">{choices.slice(0, 2).map(choiceRuntimeText).join(" / ")}{choices.length > 2 && ` +${choices.length - 2}`}</p>
        </> : <p>{scene.summary || commandsToText(scene.commands, 1)[0]}</p>}
        {scene.is_ending && <b>结局</b>}
      </div>}
      <header>
        <span className="node-kicker">场景 / 第 {scene?.chapter ?? "-"} 章
          {shouldShowChoiceHandles && <span className="scene-branch-count"><GitBranch size={13}/>{choices.length} 条分支</span>}
        </span>
        <strong>{scene ? sceneDisplayLabel(scene) : data.label}</strong>
        {(isAiGenerated || isAiEdited || isImported) && (
          <span className={`ai-source-badge ${isAiEdited ? "is-edited" : ""} ${isImported ? "is-imported" : ""}`}>
            <Sparkles size={12} />
            {isImported ? "来源于解析小说" : isAiEdited ? "AI 生成后已编辑" : "AI 生成"}
          </span>
        )}
      </header>
      <p>{scene?.summary || data.description}</p>
      <div className={"node-preview" + (isGenerating ? " is-streaming ai-glow-surface ai-flow-border ai-flow-active" : "")} aria-live={isGenerating ? "polite" : undefined}>
        {isGenerating ? (
          <>
            <strong>{streamStatus || "生成中..."}</strong>
            <pre>{streamText || "正在等待模型返回公开创作过程..."}</pre>
          </>
        ) : (
          scene ? <>
            {commandsToText(shouldShowChoiceHandles ? scene.commands.filter(c => c.type !== "choice") : scene.commands,
              shouldShowChoiceHandles ? 2 : 3).map((line, index) => <span key={index}>{line}</span>)}
            {shouldShowChoiceHandles && <span className="scene-exit-names" title={choices.map(choiceRuntimeText).join(" / ")}>
              {choices.slice(0, 3).map((choice, i) => <span key={i}>{choiceRuntimeText(choice, i)}</span>)}
              {choices.length > 3 && <b>+{choices.length - 3}</b>}
            </span>}
          </> : <span>无场景数据</span>
        )}
      </div>
      <footer>
        <span className="memory-pill">{data.memoryMode ? memoryModeLabels[data.memoryMode] : "继承全局"}</span>
        <button
          type="button"
          className={`ai-node-button ai-glow-button nodrag nopan${isThisNodeGenerating ? " is-generating ai-flow-active" : ""}`}
          aria-busy={isThisNodeGenerating}
          data-state={isThisNodeGenerating ? "generating" : "idle"}
          data-help-key="scene.generateNext"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={generateNext}
        >
          <Sparkles size={14} /> {isThisNodeGenerating ? "生成中..." : "辅助生成后续"}
        </button>
      </footer>
      <Handle id="default" type="source" position={Position.Bottom} aria-label="默认后续" />
      {shouldShowChoiceHandles && choices.map((choice, index) => (
        <Handle
          key={choice.choice_id}
          id={choice.choice_id}
          type="source"
          position={Position.Bottom}
          className="scene-choice-handle"
          style={{ left: `${choices.length === 1 ? 50 : 18 + (64 * index) / Math.max(1, choices.length - 1)}%` }}
          aria-label={choiceDisplayLabel(choice)}
        />
      ))}
    </article>
  );
}
