import { ArrowDownToLine, ArrowUpRight, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { officialDownloadUrl, type DownloadChannel, type EditorUpdate } from "./officialRelease";
import { ignoreStartupUpdate, openEditorDownload } from "./startupUpdate";
import { animateUpdateParticles, captureUpdateButton, type UpdateOrigin } from "./updateParticles";
import "./editorUpdate.css";

type Stage = "offer" | DownloadChannel | "returning";
type DownloadStatus = "opening" | "opened" | "failed";

export function EditorUpdateDialog({ update, origin, dock, onDismiss }: {
  update: EditorUpdate;
  origin: UpdateOrigin;
  dock: () => HTMLButtonElement | null;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const panel = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const dots = useRef(origin);
  const painted = useRef<UpdateOrigin>([]);
  const dismissed = useRef(false);
  const [stage, setStage] = useState<Stage>("offer");
  const [revealed, setRevealed] = useState(false);
  const [download, setDownload] = useState<DownloadStatus>("opening");

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    element?.focus({ preventScroll: true });
    return () => element?.close();
  }, []);

  useLayoutEffect(() => {
    if (!canvas.current) return;
    return animateUpdateParticles({
      canvas: canvas.current,
      source: dots.current,
      dock: stage === "returning" ? () => dock()?.getBoundingClientRect() : undefined,
      onFrame: (positions) => { painted.current = positions; },
      onArrive: () => {
        if (stage === "returning") onDismiss();
        else setRevealed(true);
      },
    });
  }, [stage, dock, onDismiss]);

  useLayoutEffect(() => {
    if (revealed && stage !== "returning") close.current?.focus({ preventScroll: true });
  }, [revealed, stage]);

  useEffect(() => {
    if (stage !== "fallback" || !revealed || !panel.current) return;
    let active = true;
    let timer = 0;
    const element = panel.current;
    // This reveal completes before the short, cancellable mirror handoff.
    getComputedStyle(element).opacity;
    const reveal = element.getAnimations().find((animation) =>
      animation instanceof CSSAnimation && animation.animationName === "editor-update-reveal");
    void (reveal?.finished.catch(() => undefined) ?? Promise.resolve()).then(() => {
      if (!active || dismissed.current) return;
      timer = window.setTimeout(() => {
        if (dismissed.current) return;
        void openEditorDownload(update, "fallback").then(
          () => { if (active) setDownload("opened"); },
          () => { if (active) setDownload("failed"); },
        );
      }, 500);
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [stage, revealed, update]);

  function dismiss() {
    if (dismissed.current) return;
    dismissed.current = true;
    dots.current = painted.current;
    setRevealed(false);
    setStage("returning");
  }

  function beginDownload(channel: DownloadChannel, button: HTMLButtonElement) {
    if (stage !== "offer" || !revealed) return;
    dots.current = captureUpdateButton(button);
    dialog.current?.focus({ preventScroll: true });
    setDownload("opening");
    setRevealed(false);
    setStage(channel);
    if (channel === "direct") {
      // Keep the direct action in the original click, just as on the reference download page.
      void openEditorDownload(update, channel).then(
        () => { if (!dismissed.current) setDownload("opened"); },
        () => { if (!dismissed.current) setDownload("failed"); },
      );
    }
  }

  const downloading = stage === "direct" || stage === "fallback";
  const heading = stage === "offer" ? `发现新版本 v${update.version}`
    : download === "failed" ? "没能打开下载" : stage === "fallback" ? "备用下载" : "立即下载";

  return (
    <dialog
      ref={dialog}
      className="editor-update-dialog"
      data-stage={stage}
      data-revealed={revealed}
      aria-labelledby="editor-update-title"
      tabIndex={-1}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      onClick={(event) => { if (event.target === event.currentTarget && revealed) dismiss(); }}
    >
      <canvas ref={canvas} aria-hidden="true" />
      <section ref={panel} key={stage} className="editor-update-panel" inert={!revealed} hidden={stage === "returning"}>
        <button
          ref={close}
          className="editor-update-close"
          type="button"
          aria-label={stage === "offer" ? "关闭更新提示" : "关闭下载提示"}
          onClick={dismiss}
        ><X size={18} /></button>
        <h2 id="editor-update-title">{heading}</h2>
        {stage === "offer" && (
          <div className="editor-update-choices">
            <button data-help-key="home.update.ignore" className="editor-update-later" type="button" onClick={() => {
              ignoreStartupUpdate(update);
              dismiss();
            }}>忽略更新</button>
            {update.fallback && <button data-help-key="home.update.fallback" type="button" onClick={(event) => beginDownload("fallback", event.currentTarget)}>
              <ArrowUpRight size={16} data-particle-icon="" /><span data-particle-text="">备用下载</span>
            </button>}
            {update.direct && <button data-help-key="home.update.download" type="button" className="editor-update-primary" onClick={(event) => beginDownload("direct", event.currentTarget)}>
              <ArrowDownToLine size={17} data-particle-icon="" /><span data-particle-text="">立即下载</span>
            </button>}
          </div>
        )}
        {downloading && (
          <div role="status">
            <p>{download === "failed" ? "可手动打开官方下载入口。"
              : stage === "fallback"
                ? download === "opened" ? "已打开备用下载页。" : "即将打开备用下载页。"
                : download === "opened" ? "可在系统浏览器的下载列表中查看。" : "正在打开系统浏览器…"}</p>
            {download === "failed" && (
              <a href={officialDownloadUrl(update.assetId, stage)} target="_blank" rel="noopener noreferrer">
                打开下载入口 <ArrowUpRight size={14} />
              </a>
            )}
          </div>
        )}
      </section>
    </dialog>
  );
}
