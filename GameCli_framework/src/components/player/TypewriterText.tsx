import { useEffect, useLayoutEffect, useRef, useState } from "react";

type TypewriterVariant = "dialog" | "narration";

const punctuationPauses: Record<TypewriterVariant, Array<[RegExp, number]>> = {
  dialog: [
    [/[\r\n]/, 3.3],
    [/[，、；：]/, 1.9],
    [/[。！？!?]/, 3.9],
    [/[—…]/, 2.8],
  ],
  narration: [
    [/[\r\n]/, 4.1],
    [/[，、；：]/, 2.3],
    [/[。！？!?]/, 4.8],
    [/[—…]/, 3.5],
  ],
};

function stepDelayMs(text: string, count: number, charactersPerSecond: number, variant: TypewriterVariant): number {
  const baseDelay = 1000 / charactersPerSecond;
  if (baseDelay === 0 || count <= 0) return baseDelay;
  const previousChar = text[count - 1];
  const multiplier = punctuationPauses[variant].find(([pattern]) => pattern.test(previousChar))?.[1] ?? 1;
  const variantBias = variant === "narration" ? 1.12 : 1;
  const delay = baseDelay * multiplier * variantBias;
  return Math.min(variant === "narration" ? 560 : 440, Math.max(baseDelay, delay));
}

interface TypewriterProps {
  text: string;
  textKey?: string;
  charactersPerSecond: number;
  instantReveal: boolean;
  onDone?: () => void;
  variant?: TypewriterVariant;
}

export function TypewriterText(props: TypewriterProps) {
  return <TypingRun key={JSON.stringify([props.textKey, props.text])} {...props} />;
}

function TypingRun({ text, charactersPerSecond, instantReveal, onDone, variant = "dialog" }: TypewriterProps) {
  const instant = instantReveal || charactersPerSecond <= 0;
  const [count, setCount] = useState(instant ? text.length : 0);
  const cursor = useRef(count);
  const done = useRef(false);
  const onComplete = useRef(onDone);
  useLayoutEffect(() => { onComplete.current = onDone; }, [onDone]);

  useEffect(() => {
    if (instant) {
      cursor.current = text.length;
      setCount(text.length);
      return;
    }
    if (cursor.current >= text.length) return;
    let deadline = performance.now() + stepDelayMs(text, cursor.current, charactersPerSecond, variant);
    let frame: number;
    function tick(now: number) {
      let position = cursor.current;
      while (position < text.length && now >= deadline) {
        position += text.codePointAt(position)! > 0xffff ? 2 : 1;
        deadline += stepDelayMs(text, position, charactersPerSecond, variant);
      }
      if (position !== cursor.current) {
        cursor.current = position;
        setCount(position);
      }
      if (position < text.length) frame = window.requestAnimationFrame(tick);
    }
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [text, charactersPerSecond, instant, variant]);

  useEffect(() => {
    if ((instant || count === text.length) && !done.current) {
      done.current = true;
      onComplete.current?.();
    }
  }, [instant, count, text]);

  return <span>{instant ? text : text.slice(0, count)}</span>;
}
