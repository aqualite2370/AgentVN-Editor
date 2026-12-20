import { create } from "zustand";
import type { SceneBeat } from "../types/scene";

// Valid only while the scene desk owns this exact selection, never persisted.
export const useSceneAnchor = create<{
  current?: { generation: number; nodeId: string; scene: SceneBeat; index: number };
}>(() => ({}));
