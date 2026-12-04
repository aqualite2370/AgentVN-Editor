import {
  DEFAULT_STORY_GROUP, resolveStoryControlContent, sampleStoryControl, storyControlEffects, type StoryControlCue,
  isStoryVariableAction, storyControlCommandError, storyControlGroupVisible, type StoryControlCatalog, type StoryControlCommand,
  type StoryVariableAction,
} from "../../../shared/cartridge/storyControls";
import type { RuntimeScheduler } from "./runtimeClock";

export interface StoryControlFrame {
  groupId: string;
  cues: Readonly<Record<string, StoryControlCue>>;
}

export interface StoryControlSaveState {
  groupId: string;
  cues: Array<Omit<StoryControlCue, "startedAt"> & { id: string; elapsedMs: number }>;
}

export const emptyStoryControlFrame: StoryControlFrame = { groupId: DEFAULT_STORY_GROUP, cues: {} };

export class StoryControlPlayback {
  private catalog?: StoryControlCatalog;
  frame = emptyStoryControlFrame;

  constructor(private scheduler: RuntimeScheduler, private changed: () => void) {}

  configure(catalog?: StoryControlCatalog) {
    this.catalog = catalog;
  }

  reset() {
    this.scheduler.cancelMatching(owner => owner.startsWith("story-control:"));
    this.frame = emptyStoryControlFrame;
  }

  leaveScene() {
    for (const [id, cue] of Object.entries(this.frame.cues)) {
      if (cue.holdMs === undefined) this.remove(id);
    }
  }

  apply(command: StoryControlCommand, sceneId: string, bgmName: string | undefined, reducedMotion: boolean) {
    if (storyControlCommandError(command, this.catalog, true)) return;
    if (command.action === "switch_group") {
      this.frame = { ...this.frame, groupId: command.groupId };
      return;
    }
    const id = command.controlId;
    const now = this.scheduler.clock.now();
    if (command.action === "hide") {
      const previous = this.frame.cues[id];
      if (!previous) return;
      const fade = reducedMotion ? 0 : command.fadeOutMs ?? previous.fadeOutMs;
      if (!fade) {
        this.remove(id);
        return;
      }
      const current = sampleStoryControl(previous, now);
      const cue = { ...previous, exitAt: now - previous.startedAt, fadeOutMs: fade, exitOpacity: current.opacity };
      this.set(id, cue);
      return;
    }
    const definition = this.catalog!.controls.find(control => control.id === id)!;
    const content = resolveStoryControlContent(definition.content, command.content);
    if (command.textSource === "current_bgm") content.text = bgmName ?? content.text;
    const cue: StoryControlCue = {
      ...storyControlEffects(command, content, reducedMotion),
      content, sceneId, startedAt: now,
      interactive: Boolean(definition.click && command.interactive !== false),
    };
    this.set(id, cue);
  }

  click(id: string): StoryVariableAction | undefined {
    const cue = this.frame.cues[id];
    if (!cue?.interactive || sampleStoryControl(cue, this.scheduler.clock.now()).exiting) return;
    const control = this.catalog?.controls.find(control => control.id === id);
    const group = this.catalog?.groups.find(group => group.id === control?.groupId);
    if (storyControlGroupVisible(group, this.frame.groupId) && isStoryVariableAction(control?.click)) return control?.click;
  }

  snapshot(): StoryControlSaveState | undefined {
    if (!this.catalog) return;
    const now = this.scheduler.clock.now();
    return {
      groupId: this.frame.groupId,
      cues: Object.entries(this.frame.cues).flatMap(([id, cue]) => {
        if (!sampleStoryControl(cue, now).visible) return [];
        const { startedAt, ...rest } = cue;
        return [{ ...rest, content: { ...rest.content }, id, elapsedMs: Math.max(0, now - startedAt) }];
      }),
    };
  }

  restore(snapshot: StoryControlSaveState | undefined, sceneId: string) {
    this.reset();
    if (!this.catalog || !snapshot || !Array.isArray(snapshot.cues)) return;
    if (this.catalog.groups.some(group => group.id === snapshot.groupId && group.mode !== "overlay"))
      this.frame = { ...this.frame, groupId: snapshot.groupId };
    const now = this.scheduler.clock.now();
    for (const saved of snapshot.cues.slice(0, 256)) {
      if (!saved || !this.catalog.controls.some(control => control.id === saved.id)) continue;
      const { id, elapsedMs, ...rest } = saved;
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || (rest.holdMs === undefined && rest.sceneId !== sceneId)
        || !Number.isInteger(rest.textMs) || !Number.isInteger(rest.imageMs) || !Number.isInteger(rest.fadeOutMs)
        || typeof rest.interactive !== "boolean"
        || (rest.exitAt !== undefined && (!Number.isFinite(rest.exitAt) || rest.exitAt < 0))
        || (rest.exitOpacity !== undefined && (!Number.isFinite(rest.exitOpacity) || rest.exitOpacity < 0 || rest.exitOpacity > 1))
        || storyControlCommandError({
          type: "story_control", action: "show", controlId: id, content: rest.content,
          interactive: rest.interactive, durationMs: rest.holdMs, textEffect: rest.textEffect,
          textDurationMs: rest.textMs, imageDurationMs: rest.imageMs, fadeOutMs: rest.fadeOutMs,
        })) continue;
      const cue = { ...rest, content: { ...rest.content }, startedAt: now - elapsedMs };
      if (sampleStoryControl(cue, now).visible) this.set(id, cue);
    }
  }

  private set(id: string, cue: StoryControlCue) {
    this.frame = { ...this.frame, cues: { ...this.frame.cues, [id]: cue } };
    const owner = `story-control:${id}`;
    this.scheduler.cancel(owner);
    const exitAt = cue.exitAt ?? (cue.holdMs === undefined ? undefined : Math.max(cue.textMs, cue.imageMs) + cue.holdMs);
    if (exitAt === undefined) return;
    const exit = cue.startedAt + exitAt;
    const end = exit + cue.fadeOutMs;
    const finish = () => {
      this.remove(id);
      this.changed();
    };
    if (cue.fadeOutMs && exit > this.scheduler.clock.now()) {
      this.scheduler.schedule(owner, exit, () => {
        this.scheduler.schedule(owner, end, finish);
        this.changed();
      });
    } else this.scheduler.schedule(owner, end, finish);
  }

  private remove(id: string) {
    this.scheduler.cancel(`story-control:${id}`);
    const cues = { ...this.frame.cues };
    delete cues[id];
    this.frame = { ...this.frame, cues };
  }
}
