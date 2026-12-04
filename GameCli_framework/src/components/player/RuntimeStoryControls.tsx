import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { sampleStoryControl, storyControlGroupVisible, storyTextGlyphs, type StoryControlCue } from "../../../../shared/cartridge/storyControls";
import { activateRuntimeStoryControl, storyControlRuntimeClock, useRuntimeStore } from "../../store/runtimeStore";
import { useRuntimeUILayout, useUILayoutComponents } from "../../uiSkin/uiSkinRuntime";
import { assetResolver } from "../../engine/assetResolver";

function StoryControl({ id, cue, label, style, blocked }: {
  id: string; cue: StoryControlCue; label: string; style: CSSProperties; blocked: boolean;
}) {
  const clockRevision = useRuntimeStore(state => state.engineState.camera.revision);
  const [, refresh] = useState(0);
  const clock = storyControlRuntimeClock();
  const frame = sampleStoryControl(cue, clock.now);
  const glyphs = useMemo(() => cue.textEffect === "typewriter" ? storyTextGlyphs(cue.content.text ?? "") : [],
    [cue.content.text, cue.textEffect]);
  useEffect(() => {
    if (clock.paused || !frame.animating) return;
    let request = requestAnimationFrame(function tick() {
      const current = storyControlRuntimeClock();
      refresh(value => value + 1);
      if (!current.paused && sampleStoryControl(cue, current.now).animating) request = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(request);
  }, [cue, frame.animating, clock.paused, clockRevision]);

  if (!frame.visible) return null;
  const resolveImage = (id?: string | null) => assetResolver.resolveAsset(id);
  const background = resolveImage(cue.content.backgroundAssetId);
  const image = resolveImage(cue.content.imageAssetId);
  const text = cue.textEffect === "typewriter" ? glyphs.slice(0, Math.floor(glyphs.length * frame.textProgress)).join("") : cue.content.text;
  const interactive = cue.interactive && !frame.exiting && !blocked;
  const Tag = interactive ? "button" : "div";
  return <Tag className="runtime-story-control" data-testid={`story-control-${id}`} data-no-advance={interactive || undefined}
    style={{ ...style, borderStyle: style.borderWidth === undefined ? undefined : "solid",
      opacity: (Number(style.opacity ?? 1) || 0) * frame.opacity, display: undefined }}
    {...(interactive ? {
      type: "button" as const, "aria-label": label || undefined,
      onKeyDown: (event: React.KeyboardEvent) => { if (event.repeat && [" ", "Enter"].includes(event.key)) event.preventDefault(); },
      onClick: (event: React.MouseEvent) => { event.stopPropagation(); activateRuntimeStoryControl(id); },
    } : {})}>
    {background && <img className="runtime-story-control-background" src={background} alt="" draggable={false} style={{ opacity: frame.imageOpacity }} />}
    {image && <img className="runtime-story-control-image" src={image} alt="" draggable={false} style={{ opacity: frame.imageOpacity }} />}
    {cue.content.text && <span className="runtime-story-control-text" style={{ opacity: cue.textEffect === "fade" ? frame.textProgress : undefined }}>
      {cue.textEffect === "typewriter" ? <><span className="visually-hidden">{cue.content.text}</span><span aria-hidden="true">{text}</span></> : text}
    </span>}
  </Tag>;
}

export function RuntimeStoryControls() {
  const { storyControls } = useRuntimeUILayout();
  const placements = useUILayoutComponents("player", "story_control");
  const frame = useRuntimeStore(state => state.engineState.storyControls);
  const blocked = useRuntimeStore(state => Boolean(state.engineState.focusedImage || state.engineState.isEnded
    || state.isUiHidden || state.pendingScreenNavigation || state.launchTransition !== "idle"));
  if (!storyControls || !frame) return null;
  return <div className="runtime-story-controls">
    {placements.map(({ component, style }) => {
      const id = component.component_id;
      const definition = storyControls.controls.find(item => item.id === id);
      const cue = frame.cues[id];
      const group = storyControls.groups.find(group => group.id === definition?.groupId);
      if (!definition || !storyControlGroupVisible(group, frame.groupId) || !cue) return null;
      return <StoryControl key={id} id={id} cue={cue} style={style} blocked={blocked}
        label={definition.ariaLabel || definition.name} />;
    })}
  </div>;
}
