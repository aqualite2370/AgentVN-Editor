/** Absent on legacy images. Count is total plays, zero means continuous. */
export interface MediaPlayback {
  count: number;
  rate: number;
  volume: number;
  dim?: number;
  end?: "hold" | "close" | "poster";
  start?: number;
  to?: number;
}
export type VideoUse = "background" | "focus" | "cutscene" | "title";
export function playbackDefaults(use: VideoUse): MediaPlayback {
  return { count: use === "cutscene" || use === "focus" ? 1 : 0,
    rate: 1, volume: use === "cutscene" || use === "title" ? 1 : 0 };
}
export function validPlayback(value: unknown, use: VideoUse): value is MediaPlayback {
  if (!value || typeof value !== "object") return false;
  const { count, rate, volume, dim, end, start, to } = value as MediaPlayback;
  const within = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min && n <= max;
  return Number.isInteger(count) && within(count, use === "cutscene" ? 1 : 0, 99)
    && within(rate, .25, 4) && within(volume, 0, 1)
    && (dim == null || within(dim, 0, .9))
    && (start == null || within(start, 0, 86400))
    && (to == null || (within(to, 0, 86400) && to > (start ?? 0)))
    && (end == null || end === "hold" || (count > 0 && (
      (use === "focus" && end === "close") || (use === "title" && end === "poster"))));
}
