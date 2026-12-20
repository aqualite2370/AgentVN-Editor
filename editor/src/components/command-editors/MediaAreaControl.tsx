import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Frame, Maximize, Move, RotateCcw, Scan, X } from "lucide-react";
import { areaRect, insetArea, mediaAreaStyle, minimumSide, validMediaArea, type MediaArea, type MediaRect } from "../../../../shared/cartridge/mediaArea";
import { useProjectStore } from "../../store/projectStore";
import type { ShowImageCommand } from "../../types/commands";
import { NumberInput } from "../common/NumberInput";
import { backgroundFitOptions } from "../../utils/localizedOptions";
import "./author-fields.css";
import "./media-area.css";

type Fit = NonNullable<ShowImageCommand["image_fit"]>;
type Props = {
  assetId: string;
  area?: MediaArea;
  fit: Fit;
  onChange: (area: MediaArea, fit: Fit) => void;
};
const handles = ["nw","n","ne","e","se","s","sw","w"];
const limit = (n: number, min: number, max: number) => Math.round(Math.min(max,Math.max(min,n))*10)/10;
function adjust(rect: MediaRect, edge: string, dx: number, dy: number): MediaRect {
  const {x,y,width,height} = rect;
  if (!edge) return {...rect,x:limit(x+dx,0,100-width),y:limit(y+dy,0,100-height)};
  const left = edge.includes("w") ? limit(x+dx,0,x+width-minimumSide) : x;
  const top = edge.includes("n") ? limit(y+dy,0,y+height-minimumSide) : y;
  const right = edge.includes("e") ? limit(x+width+dx,x+minimumSide,100) : x+width;
  const bottom = edge.includes("s") ? limit(y+height+dy,y+minimumSide,100) : y+height;
  return {x:left,y:top,width:limit(right-left,minimumSide,100-left),height:limit(bottom-top,minimumSide,100-top)};
}

export function MediaAreaControl(props: Props) {
  const [open,setOpen] = useState(false);
  const {area,fit,onChange} = props;
  const custom = typeof area === "object" && !!area;
  const legacy = area == null;
  return <section className="media-area-control">
    <div className="author-field-head"><strong>展示区域</strong>
      <small>{custom ? `${area.width}% × ${area.height}%` : legacy ? "沿用原尺寸" : "相对游戏画面"}</small>
    </div>
    <div className="author-switch" role="group" aria-label="展示区域">
      <button type="button" aria-pressed={area==="fullscreen"} onClick={()=>onChange("fullscreen",fit)}>全屏</button>
      <button type="button" aria-pressed={area==="inset" || legacy}
        onClick={()=>{if(!legacy)onChange("inset",fit)}}>居中缩小</button>
      <button type="button" aria-pressed={custom} onClick={()=>setOpen(true)}><Frame size={15}/>自由摆放</button>
    </div>
    {open && <MediaAreaStudio {...props} close={()=>setOpen(false)}/>}
  </section>;
}

function MediaAreaStudio({assetId,area,fit,onChange,close}: Props & {close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{id:number; x:number; y:number; edge:string; start:MediaRect; previous?:MediaArea; bounds:DOMRect} | undefined>(undefined);
  const asset = useProjectStore(s=>s.assetManifest.find(a=>a.asset_id===assetId));
  const meta = asset?.metadata;
  const url = meta?.data_url ?? meta?.blob_url ?? meta?.url;
  const initial = validMediaArea(area) ? area : undefined;
  const [layout,setLayout] = useState<MediaArea | undefined>(initial);
  const rect = layout ? areaRect(layout) : insetArea;
  const [mode,setMode] = useState(fit);
  const [failed,setFailed] = useState(false);
  const [moving,setMoving] = useState(false);
  const [clean,setClean] = useState(false);
  const [playing,setPlaying] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  useLayoutEffect(()=>{
    const node=dialog.current!;
    node.showModal();
    return ()=>node.close();
  },[]);
  function begin(e:PointerEvent<HTMLDivElement>) {
    if (e.button!==0 || drag.current || clean) return;
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current={id:e.pointerId,x:e.clientX,y:e.clientY,edge:(e.target as HTMLElement).dataset.edge??"",
      start:rect,previous:layout,bounds:stage.current!.getBoundingClientRect()};
    setMoving(true);
  }
  function move(e:PointerEvent<HTMLDivElement>) {
    const d=drag.current;
    if (!d || d.id!==e.pointerId) return;
    const next=adjust(d.start,d.edge,(e.clientX-d.x)*100/d.bounds.width,(e.clientY-d.y)*100/d.bounds.height);
    const {x,y,width,height}=d.start;
    setLayout(next.x===x && next.y===y && next.width===width && next.height===height ? d.previous : next);
  }
  function finish(e:PointerEvent<HTMLDivElement>) {
    if (drag.current?.id!==e.pointerId) return;
    if (e.type==="pointercancel") setLayout(drag.current.previous);
    drag.current=undefined;
    setMoving(false);
  }
  const fields = [
    ["x","水平位置",0,100-rect.width],["y","垂直位置",0,100-rect.height],
    ["width","宽度",minimumSide,100-rect.x],["height","高度",minimumSide,100-rect.y],
  ] as const;
  const objectFit = mode==="stretch" ? "fill" : mode;
  return createPortal(<dialog ref={dialog} className="media-studio" aria-label="展示媒体工作台"
    onCancel={e=>{e.preventDefault();close()}} onKeyDown={e=>e.stopPropagation()}
    onPointerDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}>
    <header><Frame size={21}/><h2>展示媒体工作台</h2><span>{meta?.display_name || meta?.filename}</span>
      <button type="button" aria-label="关闭展示媒体工作台" onClick={close}><X size={18}/></button></header>
    <div className="media-studio-body">
      <section className="media-canvas">
        <div className="media-stage" ref={stage} data-clean={clean}>
          <div className="media-bounds" tabIndex={clean?-1:0} role="group" aria-label="拖动媒体位置"
            style={mediaAreaStyle(rect)} data-moving={moving} onPointerDown={begin}
            onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
            onKeyDown={e=>{
              const arrows:Record<string,number[]>={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
              const delta=arrows[e.key];
              if (!delta) return;
              e.preventDefault();
              const step=e.shiftKey?5:.1;
              setLayout(adjust(rect,"",delta[0]*step,delta[1]*step));
            }}>
            {!url || failed ? <span className="media-stage-empty">{assetId?"素材无法预览":"尚未选择素材"}</span>
              : asset?.asset_type==="video"
              ? <video src={url} ref={video} style={{objectFit}} muted loop playsInline preload="auto"
                  onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onError={()=>setFailed(true)}/>
              : <img src={url} alt="" draggable={false} style={{objectFit}} onError={()=>setFailed(true)}/>}
            {!clean && handles.map(edge=><i key={edge} data-edge={edge}/>)}
          </div>
          {moving && <div className="media-guides"/>}
        </div>
        <div className="media-canvas-bar"><span><Move size={16}/>拖动画面移动，拖动边角缩放</span>
          {asset?.asset_type==="video" && url && !failed && <button type="button" onClick={()=>{
            const v=video.current;
            if (v?.paused) void v.play().catch(()=>setFailed(true)); else v?.pause();
          }}>{playing?"暂停视频":"播放视频"}</button>}
          <button type="button" aria-pressed={clean} onClick={()=>setClean(!clean)}>{clean?"继续调整":"隐藏选框"}</button>
        </div>
      </section>
      <aside>
        <strong>快速布局</strong>
        <div className="media-presets">
          <button type="button" aria-pressed={layout==="fullscreen"} onClick={()=>setLayout("fullscreen")}><Maximize size={16}/>全屏</button>
          <button type="button" aria-pressed={layout==="inset"} onClick={()=>setLayout("inset")}><Scan size={16}/>居中缩小</button>
        </div>
        <strong>位置与大小 <small>百分比</small></strong>
        <div className="media-measures">{fields.map(([key,label,min,max])=>
          <label key={key}>{label}<NumberInput aria-label={label} type="number" step={.1} min={min} max={max}
            value={rect[key]} onChange={e=>setLayout({...rect,[key]:limit(Number(e.target.value),min,max)})}/></label>)}</div>
        <button type="button" onClick={()=>setLayout({...rect,x:limit((100-rect.width)/2,0,100),y:limit((100-rect.height)/2,0,100)})}>保持大小居中</button>
        <strong>画面适配</strong>
        <div className="author-switch" role="group" aria-label="画面适配">
          {backgroundFitOptions.map(({value,label})=><button key={value} type="button" aria-pressed={mode===value}
            onClick={()=>setMode(value)}>{label}</button>)}
        </div>
        <small>{backgroundFitOptions.find(option=>option.value===mode)?.description}</small>
      </aside>
    </div>
    <footer>
      <button type="button" onClick={()=>{setLayout(initial);setMode(fit);setClean(false)}}><RotateCcw size={16}/>还原</button>
      <button type="button" onClick={close}>取消</button>
      <button type="button" className="media-apply" onClick={()=>{
        if(layout!==initial || mode!==fit) onChange(layout??insetArea,mode);
        close();
      }}>应用布局</button>
    </footer>
  </dialog>,document.body);
}
