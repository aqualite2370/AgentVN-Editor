type Dot = { x: number; y: number; color: string; size: number; alpha: number };
export type UpdateOrigin = Dot[];

const count = 416;
const orbitCount = count * 2;
const turn = Math.PI * 2;
const particleColors = ["rose", "warm", "edge", "accent", "soft"];
const unit = (value: number) => Math.max(0, Math.min(1, value));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const settle = (t: number) => t ** 3 * (10 + t * (-15 + 6 * t));
const noise = (i: number, seed: number) => {
  const value = Math.sin((i + 1) * 127.1 + seed * 311.7) * 43758.5453;
  return value - Math.floor(value);
};

export function captureStartupRose(rose: SVGSVGElement | undefined): UpdateOrigin {
  if (!rose) return [];
  const trace = rose.querySelector("path");
  const matrix = trace?.getScreenCTM();
  if (!trace || !matrix) return [];
  const length = trace.getTotalLength();
  if (length <= 0) return [];

  const color = getComputedStyle(trace).color;
  const brightDots = Array.from(rose.querySelectorAll("circle")).flatMap((circle) => {
    const center = circle.getScreenCTM();
    if (!center) return [];
    const point = new DOMPoint(circle.cx.baseVal.value, circle.cy.baseVal.value).matrixTransform(center);
    const size = circle.r.baseVal.value * Math.hypot(center.a, center.b);
    return [{ x: point.x, y: point.y, color, size, alpha: Number(circle.getAttribute("opacity")) }];
  });
  const traceDots = Array.from({ length: count - brightDots.length }, (_, i) => {
    const point = trace.getPointAtLength(length * i / count).matrixTransform(matrix);
    return {
      x: point.x + (noise(i, 1) - .5) * 3,
      y: point.y + (noise(i, 2) - .5) * 3,
      color, size: 1.3 + noise(i, 3) * 1.3, alpha: .16 + noise(i, 4) * .22,
    };
  });
  return [...brightDots, ...traceDots];
}

export function captureUpdateButton(button: HTMLElement): UpdateOrigin {
  const bounds = button.getBoundingClientRect();
  const sample = document.createElement("canvas");
  sample.width = Math.ceil(bounds.width);
  sample.height = Math.ceil(bounds.height);
  if (!sample.width || !sample.height) return [];
  const context = sample.getContext("2d", { willReadFrequently: true });
  if (!context) return [];
  const style = getComputedStyle(button);
  context.beginPath();
  context.roundRect(.5, .5, bounds.width - 1, bounds.height - 1, parseFloat(style.borderRadius) || 0);
  context.fillStyle = style.backgroundColor;
  context.fill();
  context.lineWidth = 1;
  context.strokeStyle = style.borderTopColor;
  context.stroke();
  for (const label of button.querySelectorAll<HTMLElement>("[data-particle-text]")) {
    const rect = label.getBoundingClientRect();
    const font = getComputedStyle(label);
    context.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
    context.textBaseline = "middle";
    context.fillStyle = font.color;
    context.fillText(label.textContent ?? "", rect.left - bounds.left, rect.top - bounds.top + rect.height / 2);
  }
  const icon = button.querySelector("[data-particle-icon]");
  if (icon) {
    const rect = icon.getBoundingClientRect();
    const x = rect.left - bounds.left + rect.width / 2;
    const y = rect.top - bounds.top + rect.height / 2;
    context.beginPath();
    context.moveTo(x, y - 5);
    context.lineTo(x, y + 3);
    context.moveTo(x - 4, y);
    context.lineTo(x, y + 4);
    context.lineTo(x + 4, y);
    context.moveTo(x - 5, y + 6);
    context.lineTo(x + 5, y + 6);
    context.strokeStyle = style.color;
    context.lineWidth = 1.6;
    context.stroke();
  }
  const { data } = context.getImageData(0, 0, sample.width, sample.height);
  const columns = Math.ceil(Math.sqrt(count * sample.width / sample.height));
  const rows = Math.floor(count / columns);
  const pitchX = sample.width / columns;
  const pitchY = sample.height / rows;
  const dots: Dot[] = [];
  for (let i = 0; i < rows * columns; i++) {
    const x = (i % columns + noise(i, 1)) * pitchX;
    const y = (Math.floor(i / columns) + noise(i, 2)) * pitchY;
    const pixel = (Math.floor(y) * sample.width + Math.floor(x)) * 4;
    if (data[pixel + 3] < 50) continue;
    dots.push({
      x: bounds.left + x, y: bounds.top + y, size: Math.min(pitchX, pitchY) * 1.1,
      color: `rgb(${data[pixel]}, ${data[pixel + 1]}, ${data[pixel + 2]})`, alpha: .94,
    });
  }
  return dots;
}

function orbitPoint(i: number, age: number, width: number, height: number, length: number, color: string): Dot {
  const angle = turn * (i / length + (noise(i, 5) - .5) * .12) + age * (.20 + noise(i, 6) * .24);
  const pulse = Math.sin(age * 1.8 + noise(i, 7) * turn);
  const radius = Math.min(232, width * .36, height * .37)
    + (noise(i, 8) + noise(i, 9) - 1) * 24 + 4 * pulse + 5 * Math.sin(angle * 3 - age);
  return {
    x: width / 2 + Math.cos(angle) * radius, y: height / 2 + Math.sin(angle) * radius,
    color, size: .85 + noise(i, 10) ** 2 * 2,
    alpha: (.46 + noise(i, 11) * .52) * (.8 + .2 * pulse),
  };
}

type ParticleMotion = {
  canvas: HTMLCanvasElement;
  source: UpdateOrigin;
  dock?: () => DOMRect | undefined;
  onFrame: (dots: UpdateOrigin) => void;
  onArrive: () => void;
};

export function animateUpdateParticles({ canvas, source, dock, onFrame, onArrive }: ParticleMotion) {
  const context = canvas.getContext("2d");
  const style = getComputedStyle(canvas);
  const palette = particleColors.map((color) => style.getPropertyValue(`--update-particle-${color}`).trim());
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0;
  let arrived = false;
  let age = 0;
  let lastTime = performance.now();
  const duration = dock ? 620 : 945;
  // Split the existing samples on takeoff so the denser ring still starts
  // from the same silhouette. On return, use every particle exactly once.
  const particles = !dock && source.length ? Array.from({ length: orbitCount }, (_, index) => {
    const sampleIndex = index % source.length;
    const point = source[sampleIndex];
    const copies = 1 + Math.floor((orbitCount - 1 - sampleIndex) / source.length);
    return { ...point, alpha: 1 - (1 - point.alpha) ** (1 / copies) };
  }) : source;
  const clear = () => {
    cancelAnimationFrame(frame);
    if (canvas.width || canvas.height) canvas.width = canvas.height = 0;
  };
  const arrive = () => {
    if (arrived) return;
    arrived = true;
    onArrive();
  };

  function render(now: number) {
    if (!context) return;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    const canvasWidth = Math.round(width * ratio);
    const canvasHeight = Math.round(height * ratio);
    if (canvas.width !== canvasWidth || canvas.height !== canvasHeight) {
      canvas.width = canvasWidth;
      canvas.height = canvasHeight;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    }
    // A suspended tab resumes from the last visible position.
    age += Math.min(50, Math.max(0, now - lastTime));
    lastTime = now;
    const seconds = age / 1000;
    const target = dock?.();
    context.clearRect(0, 0, width, height);
    const dots = particles.map((point, i) => {
      const delay = noise(i, 12) * (dock ? 90 : 145);
      const progress = age >= duration ? 1 : settle(unit((age - delay) / (duration - delay)));
      const orbit = orbitPoint(i, seconds, width, height, particles.length, palette[i % palette.length]);
      const goal = target ? {
        x: target.left + target.width * (.2 + noise(i, 13) * .6),
        y: target.top + target.height * (.2 + noise(i, 14) * .6),
        color: orbit.color, size: 1.2, alpha: .75,
      } : orbit;
      const bend = progress * (1 - progress) * (dock ? .42 : .28 + noise(i, 15) * .3);
      const kick = dock ? 0 : settle(unit(age / 190)) * (1 - progress);
      const result = {
        x: mix(point.x, goal.x, progress) - (goal.y - point.y) * bend + (noise(i, 16) - .5) * 56 * kick,
        y: mix(point.y, goal.y, progress) + (goal.x - point.x) * bend + (noise(i, 17) - .5) * 56 * kick,
        color: progress < .27 ? point.color : goal.color,
        size: mix(point.size, goal.size, progress),
        alpha: mix(point.alpha, goal.alpha, progress),
      };
      context.globalAlpha = result.alpha;
      context.fillStyle = result.color;
      context.beginPath();
      context.arc(result.x, result.y, result.size / 2, 0, turn);
      context.fill();
      return result;
    });
    context.globalAlpha = 1;
    onFrame(dots);
    if (age >= duration) arrive();
    if (dock && arrived) return;
    frame = requestAnimationFrame(render);
  }

  function onMotionChange(event: MediaQueryListEvent) {
    if (!event.matches) return;
    clear();
    arrive();
  }

  media.addEventListener("change", onMotionChange);
  if (!context || media.matches || !source.length) arrive();
  else render(lastTime);
  return () => {
    media.removeEventListener("change", onMotionChange);
    clear();
  };
}
