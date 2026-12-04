import { cameraSafeCenterRange, isCameraPoseSafe, type CameraPoseV1, type StructuredCameraCommand } from "../../../shared/camera/cameraMotion";

export function firstShotPan(command: StructuredCameraCommand, freshFullFrame = false): StructuredCameraCommand {
  const motion = command.motion;
  if (motion.kind !== "sequence" && motion.kind !== "reframe") return command;
  const shots = motion.kind === "sequence" ? motion.shots : [];
  const first = motion.kind === "reframe" ? motion.to : shots[0].to;
  const start = { ...first, zoom: freshFullFrame ? 1.25 : first.zoom };
  const range = cameraSafeCenterRange(start.zoom);
  const low = motion.unsafe_overscan ? 0 : range?.min ?? 0;
  const high = motion.unsafe_overscan ? 1 : range?.max ?? 1;
  const step = Math.min(0.18 / start.zoom, (high - low) / 2);
  const nextX = start.center_x + step <= high ? start.center_x + step : start.center_x - step;
  const withinFrame = (value: number) => Math.min(high, Math.max(low, value));
  const end: CameraPoseV1 = {
    center_x: withinFrame(shots[1]?.to.center_x ?? nextX),
    center_y: withinFrame(shots[1]?.to.center_y ?? start.center_y),
    zoom: start.zoom,
  };
  const route = [
    { to: start, duration_ms: 0, easing: "linear" as const },
    { to: end, duration_ms: shots[1]?.duration_ms ?? 2000, easing: "linear" as const },
    ...shots.slice(2),
  ];
  return {
    type: "camera", blocking: true,
    motion: {
      schema_version: 1, kind: "sequence", shots: route,
      ...(route.some(shot => !isCameraPoseSafe(shot.to)) ? { unsafe_overscan: true } : {}),
    },
  };
}
