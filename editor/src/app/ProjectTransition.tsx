import { Activity, Component, memo, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import "./ProjectTransition.css";

type Phase = "idle" | "expanding" | "loading" | "revealing" | "returning" | "rollback";
type Origin = {
  button: HTMLElement;
  projectId?: string;
  rect: DOMRect;
  scroll: { element: HTMLElement; top: number; left: number }[];
};

// Preserve the library's search and scroll containers, without updating the
// shelf for every graph change or running its effects while editing.
export const ProjectLibrary = memo(function ProjectLibrary({ hidden, frozen, returning, children }: {
  hidden: boolean; frozen: boolean; returning: boolean; children: ReactNode;
}) {
  return <Activity mode={hidden ? "hidden" : "visible"}>
    <div className={`app-view app-view-home ${hidden ? "is-parked" : frozen ? "is-exiting" : "is-active"}`} inert={frozen || returning}>
      {children}
    </div>
  </Activity>;
}, (before, after) => before.hidden === after.hidden && before.frozen && after.frozen);

function getOrigin(button: HTMLElement): Origin {
  const card = button.closest<HTMLElement>(".recent-project-item");
  const scroll: Origin["scroll"] = [];
  for (let element = button.parentElement; element && !element.matches(".app-view"); element = element.parentElement) {
    if (element.scrollTop || element.scrollLeft || element.matches(".recent-project-list, .project-home")) {
      scroll.push({ element, top: element.scrollTop, left: element.scrollLeft });
    }
  }
  return { button, projectId: card?.dataset.projectId, rect: (card ?? button).getBoundingClientRect(), scroll };
}

function restoreLibrary(origin: Origin, focus: boolean) {
  const { button, projectId, scroll } = origin;
  for (const { element, left, top } of scroll) {
    element.scrollTo({ top, left, behavior: "instant" });
  }
  const home = document.querySelector<HTMLElement>(".project-home");
  const trigger = button.isConnected ? button
    : projectId ? home?.querySelector<HTMLElement>(`.recent-project-item[data-project-id="${CSS.escape(projectId)}"] .recent-project-open`)
    : button.dataset.helpKey ? home?.querySelector<HTMLElement>(`[data-help-key="${CSS.escape(button.dataset.helpKey)}"]`)
    : null;
  if (focus) (trigger ?? home?.querySelector<HTMLElement>("h1, .home-action"))?.focus({ preventScroll: true });
  const rect = (trigger?.closest(".recent-project-item") ?? trigger)?.getBoundingClientRect();
  // Recently opened projects can move to the top, outside the restored viewport.
  const clip = trigger?.closest(".recent-project-list")?.getBoundingClientRect();
  return rect && rect.width && rect.height && rect.bottom > (clip?.top ?? 0) && rect.top < (clip?.bottom ?? innerHeight)
    ? rect : origin.rect;
}

export function useProjectTransition(onFailure: (error: Error) => void) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [screen, setScreen] = useState<"home" | "editor">("home");
  const origin = useRef<Origin | undefined>(undefined);
  const overlay = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const active = phase !== "idle";
  const returning = phase === "returning" || phase === "rollback";
  const entering = active && !returning;
  const failure = useRef(onFailure);
  useLayoutEffect(() => { failure.current = onFailure; });

  function capture(event: MouseEvent) {
    if (active || screen !== "home" || !(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLElement>(".recent-project-open, .home-action")
      ?? event.target.closest(".shelf-menu")?.closest(".recent-project-item")?.querySelector<HTMLElement>(".recent-project-open");
    // A browser picker dispatches a second click on the hidden file input.
    if (trigger?.closest(".project-home") && !trigger.matches(':disabled, [aria-disabled="true"]')) {
      origin.current = getOrigin(trigger);
    }
  }

  function begin() {
    setPhase("expanding");
    // Give the compositor a frame before parsing a cached project synchronously.
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }

  function rollback(error?: Error) {
    if (error) failure.current(error);
    setScreen("home");
    setPhase("rollback");
  }

  useLayoutEffect(() => {
    if (phase === "idle") {
      if (restoreFocus.current) {
        // Removing is-switching can restart the library's startup stagger.
        // Settle this handoff only, leaving subsequent search results animated.
        const home = document.querySelector(".app-view-home");
        for (const animation of home?.getAnimations({ subtree: true }) ?? []) {
          if (animation instanceof CSSAnimation && ["project-home-rise", "project-home-sheen", "recent-project-enter"].includes(animation.animationName)) {
            animation.finish();
          }
        }
        if (origin.current) restoreLibrary(origin.current, true);
        origin.current = undefined;
      }
      restoreFocus.current = false;
      return;
    }
    const root = overlay.current;
    if (!root || phase === "loading") return;
    const surface = root.querySelector<HTMLElement>(".project-card-surface")!;
    const scrim = root.querySelector<HTMLElement>(".project-card-scrim")!;
    const editor = root.parentElement?.querySelector<HTMLElement>(".app-view-editor");
    const rect = origin.current && (returning ? restoreLibrary(origin.current, false) : origin.current.rect);
    const { width, height } = root.getBoundingClientRect();
    const source = rect?.width && rect.height
      ? `translate(${rect.left}px, ${rect.top}px) scale(${rect.width / width}, ${rect.height / height})`
      : "translate(42%, 45%) scale(.16, .1)";
    const animations: Animation[] = [];
    const ease = "cubic-bezier(.22,.76,.2,1)";
    if (phase === "expanding") {
      animations.push(
        scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: 40, fill: "backwards" }),
        surface.animate([
          { transform: source, opacity: 0, borderRadius: "6%" },
          { transform: `${source} scale(.985)`, opacity: 1, borderRadius: "6%", offset: .13, easing: ease },
          { transform: "none", opacity: 1, borderRadius: "0" },
        ], { duration: 520, fill: "backwards" }),
      );
    } else if (returning) {
      // A fast failure can interrupt expansion. Sample the compositor's
      // current position before replacing the in-flight animation.
      const start = getComputedStyle(surface);
      const from = { transform: start.transform, borderRadius: start.borderRadius, opacity: start.opacity };
      const opacity = getComputedStyle(scrim).opacity;
      for (const animation of [...surface.getAnimations(), ...scrim.getAnimations()]) animation.cancel();
      const duration = phase === "rollback" ? 240 : 400;
      const delay = phase === "rollback" ? 0 : 140;
      animations.push(
        surface.animate([from, { transform: source, borderRadius: "6%", opacity: from.opacity, offset: .88 },
          { transform: source, borderRadius: "6%", opacity: 0 }], { duration, delay, easing: "cubic-bezier(.45,0,.32,1)", fill: "both" }),
        scrim.animate([{ opacity }, { opacity: 0 }], { duration, delay, fill: "both" }),
      );
    }
    if (editor && (phase === "revealing" || phase === "returning")) animations.push(...editor.getAnimations());
    let stale = false;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (stale) return;
      restoreFocus.current = returning;
      setPhase(phase === "expanding" ? "loading" : "idle");
    });
    return () => { stale = true; };
  }, [phase, returning]);

  useEffect(() => {
    if (screen !== "editor" || phase !== "loading") return;
    let frame = 0;
    const started = performance.now();
    function check() {
      const shell = document.querySelector(".app-view-editor .editor-shell");
      const ready = shell?.querySelector(".editor-toolbar") && shell.querySelector(
        '.is-scene-desk .desk-script, .flow-surface[data-editor-prerender-ready="true"]',
      );
      if (ready) {
        frame = requestAnimationFrame(() => setPhase("revealing"));
      } else if (performance.now() - started > 30000) {
        rollback(new Error("编辑台未能就绪，请重试。"));
      } else {
        frame = requestAnimationFrame(check);
      }
    }
    check();
    return () => cancelAnimationFrame(frame);
  }, [screen, phase]);

  return {
    screen, phase, active, entering, capture, begin, rollback,
    open: () => setScreen("editor"),
    back: () => { setScreen("home"); setPhase("returning"); },
    layer: active && (
      <div ref={overlay} className="project-entry-loading-overlay project-card-transition"
        data-overlay-kind="project-entry" data-phase={phase} role="status" aria-label={returning ? "正在返回项目主页" : "正在打开项目"}>
        <div className="project-card-scrim" />
        <div className="project-card-surface" />
        {phase === "loading" && <span className="project-card-progress" aria-hidden="true" />}
      </div>
    ),
  };
}

export class ProjectEntryBoundary extends Component<{
  children: ReactNode; onFailure?: (error: Error) => void;
}> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) {
    if (!this.props.onFailure) throw error;
    this.props.onFailure(error);
  }
  render() { return this.state.failed ? null : this.props.children; }
}
