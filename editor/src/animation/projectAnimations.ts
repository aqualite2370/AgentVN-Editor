import { z } from "zod";
import type { AnimationPresetTweakValues } from "./presetLibrary";
import type { AnimationPreset } from "./types";

// Editor-only working copies. Inserted story commands own their own keyframes.
export interface ProjectAnimation {
  templateId: string;
  preset: AnimationPreset;
  tweaks: AnimationPresetTweakValues;
  target: string;
  blocking: boolean;
}

const number = z.number().finite();
const frame = z.object({
  offset: number.min(0).max(1),
  opacity: number.optional(), x: number.optional(), y: number.optional(),
  scale: number.optional(), rotate: number.optional(), blur: number.optional(),
  brightness: number.optional(), custom_css: z.string().optional(),
});

export const projectAnimationSchema: z.ZodType<ProjectAnimation> = z.object({
  templateId: z.string().min(1),
  target: z.string(),
  blocking: z.boolean(),
  tweaks: z.object({
    duration_ms: number.positive(), intensity: number, softness: number,
    direction: z.enum(["left", "right"]), loop: z.boolean(),
  }),
  preset: z.object({
    name: z.string().trim().min(1, "请填写动画名称。"),
    preset_id: z.string().trim().min(1, "请在高级定制中填写动画编号。"),
    description: z.string(),
    target_type: z.enum(["sprite", "background", "camera", "dialog", "screen", "ui"]),
    duration_ms: number.positive(),
    easing: z.string(),
    direction: z.enum(["normal", "reverse", "alternate", "alternate-reverse"]),
    loop: z.boolean(),
    keyframes: z.array(frame).min(2, "请至少保留两个关键帧。").refine(
      frames => frames.every((item, index) => !index || item.offset >= frames[index - 1].offset),
      "请按进度从小到大排列关键帧。",
    ),
  }),
});

export function readProjectAnimations(value: unknown): ProjectAnimation[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: ProjectAnimation[] = [];
  const names = new Set<string>();
  for (const item of value) {
    const result = projectAnimationSchema.safeParse(item);
    if (!result.success || names.has(result.data.preset.name)) continue;
    names.add(result.data.preset.name);
    entries.push(result.data);
  }
  return entries;
}
