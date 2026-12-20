import { Eye, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import "../../styles/asset-inspection.css";

export function signalAsset(target: HTMLElement) {
  target.getAnimations().find(a => a.id === "asset-receipt")?.cancel();
  target.animate([
    { outlineColor: "var(--accent)", outlineOffset: "0px" },
    { outlineColor: "transparent", outlineOffset: "4px" },
  ], { id: "asset-receipt", duration: 480, easing: "ease-out" });
}

export function AssetInspection({ name, source, video, onApply, disabled }: {
  name: string; source: string; video: boolean; onApply?: () => void; disabled?: boolean;
}) {
  // Import persistence can replace a data URL with its local server URL while
  // playback is underway. Pin the opened media only until this dialog closes.
  const [preview, setPreview] = useState<{ source: string; video: boolean } | null>(null);
  const open = preview !== null;
  const [failed, setFailed] = useState(false);
  const modal = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = modal.current;
    if (!dialog || !open) return;
    dialog.showModal();
    return () => dialog.close();
  }, [open]);
  function dismiss() {
    modal.current?.close();
    setPreview(null);
  }
  return <>
    <button type="button" className="asset-inspect" aria-label={"预览 " + name} title="预览" aria-haspopup="dialog"
      disabled={disabled} onClick={event => { event.stopPropagation(); setFailed(false); setPreview({ source, video }); }}><Eye size={16}/></button>
    {preview && <dialog ref={modal} className="asset-inspection" aria-label={"预览 " + name}
      onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) dismiss(); }}
      onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape" && !document.fullscreenElement) { e.preventDefault(); dismiss(); } }}
      onCancel={e => { e.preventDefault(); dismiss(); }}>
      <section>
        <header><strong>{name}</strong><button type="button" aria-label="关闭素材预览" onClick={dismiss}><X size={16}/></button></header>
        {failed ? <p role="alert">预览失败，请检查素材文件。</p> : preview.video
          ? <video src={preview.source} controls playsInline preload="metadata" onError={() => setFailed(true)}/>
          : <img src={preview.source} alt={name} onError={() => setFailed(true)}/>}
        {onApply && <footer><button type="button" disabled={disabled || failed} onClick={() => { dismiss(); onApply(); }}>使用此素材</button></footer>}
      </section>
    </dialog>}
  </>;
}
