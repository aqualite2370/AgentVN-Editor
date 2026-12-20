import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type AnimationEvent,
  type CSSProperties,
} from "react";
import { assetResolver } from "../../engine/assetResolver";
import { prepareImage } from "../../engine/progressiveAssetLoader";
import type { BackgroundFit } from "../../types/manifest";
import type { RuntimeAnimationEffect } from "../../types/settings";
import type { NormalizedVisualTransitionConfig } from "../../../../shared/animation/visualTransition";
import { useRuntimeUILayout, useUILayoutStyle } from "../../uiSkin/uiSkinRuntime";
import { PresentedControl } from "../../uiSkin/PresentedControl";
import { useRuntimeStore } from "../../store/runtimeStore";
import { backgroundFitStyle } from "../../utils/backgroundFit";
import { useGameText } from "../shell/gameText";
import { SceneVideo } from "./SceneVideo";
import type { MediaPlayback } from "../../../../shared/cartridge/mediaPlayback";
import { latestEffect, useRuntimeAnimation } from "./runtimeAnimation";

interface BackgroundFrame {
  playback?: MediaPlayback;
  background?: string;
  backgroundFit: BackgroundFit;
  transitionKey: number;
  url?: string;
  isPlaceholder: boolean;
}

interface BackgroundPresentation {
  current: BackgroundFrame;
  previous?: BackgroundFrame;
  transition?: NormalizedVisualTransitionConfig;
  generation: number;
  preparing?: boolean;
  transitionDeadline?: number;
  interrupted?: boolean;
}

type BackgroundTransitionStyle = CSSProperties & {
  "--visual-transition-duration"?: string;
  "--visual-transition-easing"?: string;
};

function resolveFrame(
  background: string | undefined,
  backgroundFit: BackgroundFit | undefined,
  transitionKey: number,
): BackgroundFrame {
  return {
    background,
    backgroundFit: backgroundFit ?? "stretch",
    transitionKey,
    url: assetResolver.resolveBackground(background),
    isPlaceholder: assetResolver.isPlaceholderAsset(background),
  };
}

function frameSignature(frame: BackgroundFrame): string {
  return [
    frame.transitionKey,
    frame.background ?? "",
    frame.backgroundFit,
    JSON.stringify(frame.playback),
    frame.url ?? "",
    frame.isPlaceholder ? "placeholder" : "asset",
  ].join("|");
}

function hasVisualContent(frame: BackgroundFrame): boolean {
  return Boolean(frame.background || frame.url || frame.isPlaceholder);
}

function presentBackground(
  current: BackgroundFrame,
  transition: NormalizedVisualTransitionConfig | undefined,
  prior?: BackgroundPresentation,
): BackgroundPresentation {
  const generation = prior ? prior.generation + 1 : 0;
  // A superseded image that was never visible cannot be the next backdrop.
  const last = prior?.preparing ? prior.previous : prior?.current;
  const previous = last && hasVisualContent(last) ? last : undefined;
  const fade = transition?.kind === "fade" || transition?.kind === "crossfade";
  if (!transition || transition.kind === "none" || transition.duration_ms <= 0
      || current.transitionKey <= 0 || (!previous && !(fade && current.url))) {
    return { current, generation };
  }
  const preparing = Boolean(fade && current.url && !current.playback);
  return {
    current, previous, transition, generation, preparing,
    interrupted: Boolean(prior?.transition),
    transitionDeadline: preparing ? undefined : Date.now() + transition.duration_ms,
  };
}

function BackgroundTransitionFrame({
  frame,
  role,
  transitionKind,
  onAnimationEnd,
}: {
  frame: BackgroundFrame;
  role: "previous" | "current";
  transitionKind?: NormalizedVisualTransitionConfig["kind"];
  onAnimationEnd?: (event: AnimationEvent<HTMLDivElement>) => void;
}) {
  const t = useGameText();
  const [failed,setFailed] = useState(false);
  const paused = useRuntimeStore(s => s.engineState.isPaused || !!s.engineState.activeVideo || s.screen !== "playing");
  const missing = !frame.url || failed;
  const className = [
    "background-transition-frame",
    `is-${role}`,
    missing ? "is-missing" : "",
    frame.isPlaceholder ? "is-placeholder" : "",
    transitionKind ? `transition-${transitionKind}` : "",
  ].filter(Boolean).join(" ");
  const style: CSSProperties = {
    ...backgroundFitStyle(frame.backgroundFit),
    ...(frame.url && !frame.playback ? { backgroundImage: `url(${frame.url})` } : {}),
  };

  return (
    <div
      className={className}
      data-transition-role={role}
      data-background-id={frame.background ?? ""}
      data-background-fit={frame.backgroundFit}
      data-transition-key={frame.transitionKey}
      aria-hidden={role === "previous" ? "true" : undefined}
      onAnimationEnd={onAnimationEnd}
      style={style}
    >
      {frame.playback && frame.url && !failed && <SceneVideo use="background" src={frame.url} playback={frame.playback}
        paused={paused || role==="previous"} onFailure={()=>setFailed(true)}
        style={{position:"absolute",inset:0,width:"100%",height:"100%",pointerEvents:"none",
          objectFit:frame.backgroundFit==="stretch"?"fill":frame.backgroundFit,
          filter:frame.playback.dim?`brightness(${1-frame.playback.dim})`:undefined}}/>}
      {failed ? <div className="background-placeholder-note" role="alert">{t("背景视频无法播放，请检查格式和播放区间。")}</div> : (missing || frame.isPlaceholder) && (
        <div className="background-placeholder-note">
          <strong>{t(frame.isPlaceholder ? "临时背景" : "缺少背景素材")}</strong>
          <span>{frame.background || t("当前场景没有设置背景")}</span>
          {frame.isPlaceholder && <small>{t("发布前请替换为正式背景。")}</small>}
        </div>
      )}
    </div>
  );
}

export function BackgroundLayer({
  background,
  playback,
  backgroundFit,
  transition,
  transitionKey,
  effects = [],
}: {
  background?: string;
  playback?: MediaPlayback;
  backgroundFit?: BackgroundFit;
  transition?: NormalizedVisualTransitionConfig;
  transitionKey: number;
  effects?: RuntimeAnimationEffect[];
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const layout = useUILayoutStyle("player", "stage_background");
  const skin = useRuntimeUILayout();
  const assetUrls = useRuntimeStore(state => state.currentGame?.assetUrls);
  const startingGame = useRuntimeStore(state => state.launchIntent?.kind === "new_game");
  const incomingFrame = resolveFrame(background, backgroundFit, transitionKey);
  incomingFrame.playback = playback;
  const incomingSignature = frameSignature(incomingFrame);
  const observedSignatureRef = useRef(incomingSignature);
  // Only a new game owns the initial fade. Menu remounts and restores show the settled frame.
  const [presentation, setPresentation] = useState<BackgroundPresentation>(() =>
    presentBackground(incomingFrame, startingGame ? transition : undefined));

  useRuntimeAnimation(ref, latestEffect(effects, (effect) => effect.target_kind === "background"));

  const clearPrevious = useCallback((activeGeneration: number) => {
    setPresentation((current) => {
      if (!current.transition || current.generation !== activeGeneration) return current;
      return {
        current: current.current,
        generation: current.generation,
      };
    });
  }, []);

  useLayoutEffect(() => {
    if (observedSignatureRef.current === incomingSignature) return;
    observedSignatureRef.current = incomingSignature;
    setPresentation(current => presentBackground(incomingFrame, transition, current));
  }, [
    incomingFrame.background,
    incomingFrame.backgroundFit,
    incomingFrame.isPlaceholder,
    incomingFrame.transitionKey,
    incomingFrame.url,
    incomingSignature,
    transition,
    transitionKey,
  ]);

  useEffect(() => {
    const { current, transition, preparing, generation } = presentation;
    if (!preparing || !current.url || !transition || startingGame) return;
    let cancelled = false;
    const begin = () => {
      if (cancelled) return;
      const transitionDeadline = Date.now() + transition.duration_ms;
      setPresentation(active => active.generation === generation
        ? { ...active, preparing: false, transitionDeadline } : active);
    };
    // Use the same bounded decode as preloading. A failed image must not hold the old scene.
    void prepareImage(current.url).then(begin, begin);
    return () => { cancelled = true; };
  }, [presentation, startingGame]);

  useEffect(() => {
    if (!presentation.transition || !presentation.transitionDeadline) return;
    const activeGeneration = presentation.generation;
    const finishIfExpired = () => {
      if (Date.now() >= presentation.transitionDeadline!) {
        clearPrevious(activeGeneration);
      }
    };
    const timer = window.setTimeout(
      () => clearPrevious(activeGeneration),
      Math.max(0, presentation.transitionDeadline + 180 - Date.now()),
    );
    document.addEventListener("visibilitychange", finishIfExpired);
    window.addEventListener("focus", finishIfExpired);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", finishIfExpired);
      window.removeEventListener("focus", finishIfExpired);
    };
  }, [
    clearPrevious,
    presentation.generation,
    presentation.previous,
    presentation.transition,
    presentation.transitionDeadline,
  ]);

  function handleCurrentAnimationEnd(event: AnimationEvent<HTMLDivElement>) {
    if (event.currentTarget !== event.target || !presentation.transition || presentation.preparing) return;
    clearPrevious(presentation.generation);
  }

  const currentMissing = !presentation.current.url;
  const transitionKind = presentation.preparing ? undefined : presentation.transition?.kind;
  const transitionStyle: BackgroundTransitionStyle = {
    ...layout.style,
    ...(presentation.transition
      ? {
          "--visual-transition-duration": `${presentation.transition.duration_ms}ms`,
          "--visual-transition-easing": presentation.transition.easing,
        }
      : {}),
  };
  const className = [
    "background-layer",
    "ui-layouted",
    currentMissing ? "is-missing" : "",
    presentation.current.isPlaceholder ? "is-placeholder" : "",
    transitionKind ? "is-transitioning" : "",
    transitionKind ? `transition-${transitionKind}` : "",
  ].filter(Boolean).join(" ");

  return (
    <PresentedControl layout={skin} component={layout.component} assetUrls={assetUrls} applyBaseStyle={false}>
    <div
      className={className}
      ref={ref}
      data-background-id={presentation.current.background ?? ""}
      data-background-fit={presentation.current.backgroundFit}
      data-transition-key={presentation.current.transitionKey}
      data-transition-kind={transitionKind ?? transition?.kind ?? ""}
      data-transition-duration={presentation.transition?.duration_ms ?? transition?.duration_ms ?? ""}
      data-transition-easing={presentation.transition?.easing ?? transition?.easing ?? ""}
      data-transition-phase={presentation.preparing ? "preparing" : transitionKind ? "active" : "idle"}
      data-transition-generation={presentation.generation}
      data-transition-interrupted={presentation.interrupted ? "true" : "false"}
      style={transitionStyle}
    >
      {presentation.previous && (
        <BackgroundTransitionFrame
          key={frameSignature(presentation.previous)}
          frame={presentation.previous}
          role="previous"
          transitionKind={transitionKind}
        />
      )}
      <BackgroundTransitionFrame
        key={frameSignature(presentation.current)}
        frame={presentation.current}
        role="current"
        transitionKind={transitionKind}
        onAnimationEnd={handleCurrentAnimationEnd}
      />
    </div>
    </PresentedControl>
  );
}
