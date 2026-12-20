import { useEffect, useRef, useState, type CSSProperties } from "react";
import { detectRuntimePlatform } from "../../uiSkin/runtimeViewport";
import { acquirePlayableMediaUrl, isNativeMediaUrl } from "../../utils/runtimeAssetUrl";
import { validPlayback, type MediaPlayback, type VideoUse } from "../../../../shared/cartridge/mediaPlayback";
import { reportFrontendError } from "../../../../shared/logging/frontendErrorLogger";

type Props = {
  src: string; use: VideoUse; playback: MediaPlayback; paused?: boolean;
  style?: CSSProperties; className?: string; label?: string;
  poster?: string; onFirstFrame?: () => void;
  onFinish?: () => void; onFailure: () => void; onRemaining?: (milliseconds: number) => void;
};

export function SceneVideo(props: Props) {
  // WebView can repeatedly request the same range from the packaged resource
  // protocol. Don't mount a video with that URL while preparing the local blob.
  if (props.use === "title" && isNativeMediaUrl(props.src) && detectRuntimePlatform() === "android") {
    return <AndroidTitleVideo key={props.src} {...props} />;
  }
  return <VideoElement {...props} />;
}

function AndroidTitleVideo(props: Props) {
  const [url, setUrl] = useState<string>();
  const failure = useRef(props.onFailure);
  failure.current = props.onFailure;
  const { src } = props;
  useEffect(() => {
    const controller = new AbortController();
    let release: (() => void) | undefined;
    const timeout = window.setTimeout(() => controller.abort(), 60_000);
    let disposed = false;
    void acquirePlayableMediaUrl(src, controller.signal).then(source => {
      if (disposed) { source.release(); return; }
      release = source.release;
      setUrl(source.url);
    }, () => {
      if (disposed) return;
      reportFrontendError("player.scene-video", "标题页视频读取失败。", { operation: "title" });
      failure.current();
    }).finally(() => window.clearTimeout(timeout));
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      controller.abort();
      release?.();
    };
  }, [src]);
  return url ? <VideoElement {...props} src={url} /> : null;
}

// A dialogue change can replace the engine state while keeping the same scene video.
// Only a new source or a changed playback configuration starts a new cycle.
function VideoElement(props: Props) {
  const {src, use, playback, paused, className, style, label} = props;
  const ref = useRef<HTMLVideoElement>(null);
  const callbacks = useRef(props);
  callbacks.current = props;
  const control = useRef<() => void>();
  const {count,rate,volume,start=0,to,dim,end} = playback;
  useEffect(() => {
    const video = ref.current!;
    let disposed = false, finished = false, round = 1, frame = 0;
    function fail() {
      if (disposed || finished) return;
      finished = true;
      video.pause();
      reportFrontendError("player.scene-video", "视频无法播放，请检查格式和播放区间。",
        {operation:use,mediaErrorCode:video.error?.code});
      callbacks.current.onFailure();
    }
    if (!validPlayback({count,rate,volume,start,to,dim,end},use)) { fail(); return; }
    const nativeLoop = count === 0 && !start && !to;
    video.loop = nativeLoop;
    video.volume = volume;
    video.muted = volume === 0;
    video.playbackRate = rate;
    // Android WebView may draw its own play symbol until a decoded frame is available.
    // Keep the authored cover visible while the decoder is waiting for data.
    let firstFrame: number | undefined;
    let revealed = false;
    function reveal() {
      if (disposed || revealed || video.readyState < 2 || video.seeking) return;
      revealed = true;
      callbacks.current.onFirstFrame?.();
    }
    function revealAfterProgress() {
      if (video.currentTime > start) reveal();
    }
    if (callbacks.current.onFirstFrame) {
      if (typeof video.requestVideoFrameCallback === "function") {
        firstFrame = video.requestVideoFrameCallback(reveal);
      } else {
        video.addEventListener("playing", reveal);
      }
      video.addEventListener("timeupdate", revealAfterProgress);
    }
    function sync() {
      if (disposed || finished || !video.readyState) return;
      if (callbacks.current.paused || document.hidden) { video.pause(); return; }
      void video.play().catch(error => {
        if (disposed || finished || error.name === "AbortError") return;
        if (error.name === "NotAllowedError" && use !== "cutscene" && !video.muted) {
          video.muted = true;
          void video.play().catch(e => { if (e.name !== "AbortError") fail(); });
        } else fail();
      });
    }
    function metadata() {
      if (start >= video.duration) { fail(); return; }
      video.currentTime = start;
      sync();
    }
    function boundary() {
      if (finished || disposed || video.seeking) return;
      if (count && round >= count) {
        reveal();
        finished = true;
        video.pause();
        callbacks.current.onFinish?.();
      } else {
        round++;
        video.currentTime = start;
        sync();
      }
    }
    function tick() {
      if (disposed || finished || video.paused || video.seeking) return;
      const remaining = Math.min(to ?? Infinity, video.duration) - video.currentTime;
      if (count && round >= count && Number.isFinite(remaining)) callbacks.current.onRemaining?.(remaining*1000/rate);
      if (to && video.currentTime >= to) boundary();
    }
    function step() {
      tick();
      if (!disposed && !finished && !video.paused) frame = requestAnimationFrame(step);
    }
    function playing() {
      if (!to && !callbacks.current.onRemaining) return;
      cancelAnimationFrame(frame); step();
    }
    control.current = sync;
    video.addEventListener("error",fail);
    video.addEventListener("loadedmetadata",metadata);
    video.addEventListener("ended",boundary);
    video.addEventListener("playing",playing);
    document.addEventListener("visibilitychange",sync);
    if (video.error) fail();
    else if (video.readyState) metadata();
    return () => {
      disposed = true;
      control.current = undefined;
      cancelAnimationFrame(frame);
      if (firstFrame !== undefined) video.cancelVideoFrameCallback(firstFrame);
      video.removeEventListener("playing", reveal);
      video.removeEventListener("timeupdate", revealAfterProgress);
      video.removeEventListener("error",fail);
      video.removeEventListener("loadedmetadata",metadata);
      video.removeEventListener("ended",boundary);
      video.removeEventListener("playing",playing);
      document.removeEventListener("visibilitychange",sync);
      video.pause();
    };
  },[src,use,count,rate,volume,start,to,dim,end]);
  useEffect(()=>control.current?.(),[paused]);
  return <video ref={ref} poster={props.poster} src={src} playsInline preload="auto" data-scene-video={use}
    className={className} aria-label={label} aria-hidden={label ? undefined : true} style={style}/>;
}
