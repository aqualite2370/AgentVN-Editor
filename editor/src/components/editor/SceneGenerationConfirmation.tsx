import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Sparkles } from "lucide-react";
import { useEditorStore } from "../../store/editorStore";
import { useProjectStore } from "../../store/projectStore";
import { OperationResultDialog } from "../common/OperationResultDialog";

type GenerationPrompt = { title: string; detail?: string; usesModel?: boolean };
const SceneGenerationConfirmationContext = createContext<(prompt: GenerationPrompt) => Promise<boolean>>(
  () => Promise.resolve(false),
);

export function useSceneGenerationConfirmation() {
  return useContext(SceneGenerationConfirmationContext);
}

export function SceneGenerationConfirmation({ active, children }: { active: boolean; children: ReactNode }) {
  const [prompt, setPrompt] = useState<GenerationPrompt>();
  const pending = useRef<{ resolve: (value: boolean) => void; confirmed: boolean } | undefined>(undefined);
  const projectId = useProjectStore((state) => state.projectId);
  const loadGeneration = useEditorStore((state) => state.projectLoadGeneration);
  const dismiss = useCallback((allowConfirmation = false) => {
    const request = pending.current;
    pending.current = undefined;
    setPrompt(undefined);
    request?.resolve(allowConfirmation && request.confirmed);
  }, []);
  useEffect(() => {
    dismiss();
    return () => {
      pending.current?.resolve(false);
      pending.current = undefined;
    };
  }, [active, projectId, loadGeneration, dismiss]);
  const request = useCallback((nextPrompt: GenerationPrompt) => {
    if (!active || pending.current || useEditorStore.getState().activeGeneration
      || document.querySelector('[role="dialog"][aria-modal="true"]')) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      pending.current = { resolve, confirmed: false };
      setPrompt(nextPrompt);
    });
  }, [active]);

  return (
    <SceneGenerationConfirmationContext.Provider value={request}>
      {children}
      <OperationResultDialog
        open={Boolean(prompt)}
        title={prompt?.title ?? "生成场景？"}
        message={`${prompt?.detail ?? ""}${prompt?.usesModel === false ? "" : "将调用所选模型，可能产生费用。"}`}
        tone="warning"
        label="场景生成"
        icon={<Sparkles size={20} />}
        testId="editor-scene-generation-confirmation"
        confirmLabel="取消"
        closeAriaLabel="取消生成"
        inertBackground
        reducedMotionDurationMs={120}
        contextAction={{
          label: "确认生成",
          dismissOnClick: true,
          onClick: () => {
            if (pending.current) pending.current.confirmed = true;
          },
        }}
        onDismiss={() => dismiss(true)}
      />
    </SceneGenerationConfirmationContext.Provider>
  );
}

export function captureGenerationTarget() {
  const projectId = useProjectStore.getState().projectId;
  const { projectLoadGeneration, graphHistory } = useEditorStore.getState();
  return () => {
    const state = useEditorStore.getState();
    return useProjectStore.getState().projectId === projectId
      && state.projectLoadGeneration === projectLoadGeneration
      && state.graphHistory === graphHistory;
  };
}
