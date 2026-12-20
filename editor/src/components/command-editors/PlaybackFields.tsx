import { playbackDefaults, type MediaPlayback, type VideoUse } from "../../../../shared/cartridge/mediaPlayback";
import { NumberInput } from "../common/NumberInput";
import { RangeControl } from "../common/RangeControl";
import "./author-fields.css";

export function PlaybackFields({use, value, onChange, poster}: {
  use: VideoUse; value?: MediaPlayback; onChange: (next: MediaPlayback) => void; poster?: boolean;
}) {
  const data = value ?? playbackDefaults(use);
  const patch = (next: Partial<MediaPlayback>) => onChange({...data, ...next});
  const count = data.count;
  const options = use === "cutscene" ? [1,2] : [1,0,2];
  const numeric = (label:string, n:number, min:number, max:number, set:(n:number)=>void, step=1) =>
    <label>{label}<NumberInput type="number" aria-label={label} min={min} max={max} step={step} value={n}
      onChange={e=>set(Math.min(max,Math.max(min,Math.round(Number(e.target.value)/step)*step)))}/></label>;
  return <section className="author-playback" aria-label="视频播放设置">
    <strong>播放方式</strong>
    <div role="group" className="author-switch" aria-label="播放方式">
      {options.map(n=><button type="button" key={n} aria-pressed={Math.min(count,2)===n}
        onClick={()=>patch({count:n===2?Math.max(count,2):n,end:n===0?undefined:data.end})}>
        {n===0?"循环播放":n===1?"播放一次":"指定次数"}</button>)}
    </div>
    {count>1 && numeric("总播放次数",count,2,99,count=>patch({count}))}
    {count>0 && (use==="focus" || use==="title") && <label className="check-row">
      <input type="checkbox" checked={data.end===(use==="focus"?"close":"poster")}
        disabled={use==="title"&&!poster}
        onChange={e=>patch({end:e.target.checked?(use==="focus"?"close":"poster"):"hold"})}/>
      {use==="focus"?"播完自动关闭":poster?"播完切回静态背景":"先选择静态背景才能在播完后切回"}</label>}
    <div className="author-field-head"><span>播放速度</span><small>{data.rate}×</small></div>
    <div role="group" className="author-switch" aria-label="播放速度">
      {[.5,1,1.5,2].map(rate=><button type="button" key={rate} aria-pressed={data.rate===rate}
        onClick={()=>patch({rate})}>{rate}×</button>)}
    </div>
    <div className="author-field-head"><span>视频音量</span><small>{data.volume?`${Math.round(data.volume*100)}%`:"静音"}</small></div>
    <RangeControl ariaLabel="视频音量" min={0} max={1} step={.01} value={data.volume} onChange={volume=>patch({volume})}/>
    {use==="background" && <>
      <div className="author-field-head"><span>画面压暗</span><small>{Math.round((data.dim??0)*100)}%</small></div>
      <RangeControl ariaLabel="画面压暗" min={0} max={.9} step={.01} value={data.dim??0} onChange={dim=>patch({dim})}/>
    </>}
    <details><summary>播放区间</summary><div className="author-pair">
      {numeric("开始（秒）",data.start??0,0,86399,start=>patch({start,to:(data.to??0)>start?data.to:undefined}),.1)}
      {numeric("结束（秒）",data.to??0,0,86400,to=>patch({to:to>(data.start??0)?to:undefined}),.1)}
    </div><small>结束填 0 播放到片尾。</small></details>
  </section>;
}
