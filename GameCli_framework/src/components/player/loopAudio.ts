import { recordRuntimeAudio } from "../../utils/runtimeDiagnostics";

// Share the former two 96 MiB slots. A solo track may borrow unused capacity,
// while simultaneous decodes and playing buffers compete for the same pool.
const MAX_INPUT = 32 * 1024 * 1024;
const MAX_PCM = 192 * 1024 * 1024;
let reservedPcm = 0;
let context: AudioContext | undefined;
let owners = 0;
const waiting = new Set<() => void>();

function notifyCapacity() {
  for (const retry of waiting) retry();
}

class PoolBusy extends Error {
  constructor(readonly bytes: number) { super("busy"); }
}

function leaseContext() {
  if (owners >= 2 || typeof AudioContext === "undefined") return;
  const ctx = context ??= new AudioContext();
  owners++;
  let bytes = 0;
  return {
    ctx,
    reserve(next: number) {
      if (!Number.isSafeInteger(next) || next <= 0 || reservedPcm - bytes + next > MAX_PCM) return false;
      if (next < bytes) queueMicrotask(notifyCapacity);
      reservedPcm += next - bytes;
      bytes = next;
      return true;
    },
    clearReservation() {
      reservedPcm -= bytes;
      bytes = 0;
      queueMicrotask(notifyCapacity);
    },
    release() {
      reservedPcm -= bytes;
      queueMicrotask(notifyCapacity);
      if (--owners === 0) {
        context = undefined;
        void ctx.close().catch(() => {});
      }
    },
  };
}

// Only use the explicit end granule of a complete, single-stream Vorbis file.
// Never guess at loop points from silence or a rounded media element duration.
function vorbisEnd(bytes: ArrayBuffer) {
  const data = new DataView(bytes);
  if (data.byteLength < 58 || data.getUint32(0) !== 0x4f676753 || data.getUint8(26) !== 1 || data.getUint8(27) !== 30
    || data.getUint32(28) !== 0x01766f72 || data.getUint32(32) >>> 8 !== 0x626973) return;
  const rate = data.getUint32(40, true);
  const serial = data.getUint32(14, true);
  if (!rate) return;
  for (let at = 0, page = 0; at + 27 <= data.byteLength; page++) {
    if (data.getUint32(at) !== 0x4f676753 || data.getUint32(at + 14, true) !== serial) return;
    const headerEnd = at + 27 + data.getUint8(at + 26);
    if (headerEnd > data.byteLength) return;
    let next = headerEnd;
    for (let i = at + 27; i < headerEnd; i++) next += data.getUint8(i);
    if (data.getUint8(at + 5) & 4) {
      if (next !== data.byteLength || data.getUint32(at + 10, true)) return;
      const samples = data.getUint32(at + 6, true);
      const block = data.getUint8(56) & 15;
      // Only the conventional three-page layout: identification, both
      // headers, then all audio packets on a single, complete EOS page.
      const single = page === 2 && data.getUint8(at + 5) === 4 && data.getUint32(at + 18, true) === 2
        && data.getUint32(64, true) === 0 && data.getUint32(68, true) === 0
        && block >= 6 && block <= 13 && samples > 0 && samples <= rate * 10;
      return { seconds: samples / rate, rate, samples, at, halfBlock: single ? 1 << (block - 1) : 0 };
    }
    at = next;
  }
}

// Ogg page CRC, with the checksum bytes themselves treated as zero.
function pageCrc(bytes: Uint8Array, at: number) {
  let crc = 0;
  for (let i = at; i < bytes.length; i++) {
    if (i < at + 22 || i >= at + 26) crc ^= bytes[i] << 24;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  }
  return crc >>> 0;
}

// Some WebView2 decoders deduct the initial overlap twice for short Vorbis
// loops. Ask for the remaining encoded samples on a private copy only. Never
// insert silence, time-stretch, or change the author's actual loop point.
async function recoverTail(ctx: AudioContext, copy: ArrayBuffer, end: NonNullable<ReturnType<typeof vorbisEnd>>,
  first: AudioBuffer, frames: number) {
  const { at, samples, halfBlock, rate } = end;
  const view = new DataView(copy);
  const bytes = new Uint8Array(copy);
  if (frames - first.length > Math.ceil(halfBlock * first.sampleRate / rate) + 1 ||
    frames * first.numberOfChannels * 8 > MAX_PCM || samples + halfBlock > 0xffffffff ||
    view.getUint32(at + 22, true) !== pageCrc(bytes, at)) return;
  view.setUint32(at + 6, samples + halfBlock, true);
  view.setUint32(at + 22, pageCrc(bytes, at), true);
  const full = await ctx.decodeAudioData(copy);
  if (full.length !== frames || full.sampleRate !== first.sampleRate || full.numberOfChannels !== first.numberOfChannels) return;
  // Resampling a longer buffer can affect the final filter window only.
  const compare = first.length - (rate === first.sampleRate ? 0 : 256);
  if (compare <= 0) return;
  for (let channel = 0; channel < first.numberOfChannels; channel++) {
    const a = first.getChannelData(channel), b = full.getChannelData(channel);
    for (let i = 0; i < compare; i++) if (Math.abs(a[i] - b[i]) > 1e-6) return;
  }
  return full;
}

function metadata(audio: HTMLAudioElement, signal: AbortSignal) {
  if (audio.readyState >= 1) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = (event: Event) => {
      audio.removeEventListener("loadedmetadata", finish);
      audio.removeEventListener("error", finish);
      signal.removeEventListener("abort", finish);
      if (event.type === "loadedmetadata") resolve();
      else reject(new Error("metadata"));
    };
    audio.addEventListener("loadedmetadata", finish);
    audio.addEventListener("error", finish);
    signal.addEventListener("abort", finish);
  });
}

async function decode(audio: HTMLAudioElement, lease: NonNullable<ReturnType<typeof leaseContext>>, signal: AbortSignal) {
  const { ctx, reserve } = lease;
  await metadata(audio, signal);
  const estimate = Math.ceil(audio.duration * ctx.sampleRate) * 8;
  if (signal.aborted || !Number.isSafeInteger(estimate) || estimate <= 0 || estimate > MAX_PCM) {
    throw new Error("duration");
  }
  if (!reserve(estimate)) throw new PoolBusy(estimate);
  const response = await fetch(audio.src, { signal });
  const size = Number(response.headers.get("Content-Length"));
  if (!response.ok || size > MAX_INPUT || !response.body) throw new Error("input");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_INPUT) {
      void reader.cancel().catch(() => {});
      throw new Error("input");
    }
    parts.push(value);
  }
  const data = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  // Drop references to the original chunks before the PCM allocation.
  parts.length = 0;
  const end = vorbisEnd(data.buffer);
  if (signal.aborted) throw new Error("cancelled");
  // decodeAudioData detaches its input. Keep only small, eligible packets.
  const copy = end?.halfBlock ? data.buffer.slice(0) : undefined;
  const buffer = await ctx.decodeAudioData(data.buffer);
  const bytes = buffer.length * buffer.numberOfChannels * 4;
  if (!reserve(bytes)) {
    if (bytes > 0 && bytes <= MAX_PCM) throw new PoolBusy(bytes);
    throw new Error("pcm");
  }
  const frames = end ? Math.round(end.seconds * buffer.sampleRate) : buffer.length;
  if (end && copy && frames > buffer.length && !signal.aborted) {
    // Both the original and recovered buffers are live during the comparison.
    const fullBytes = frames * buffer.numberOfChannels * 4;
    if (reserve(bytes + fullBytes)) {
      const full = await recoverTail(ctx, copy, end, buffer, frames).catch(() => undefined);
      reserve(full ? fullBytes : bytes);
      if (full) return { buffer: full, loopFrames: frames };
    }
    recordRuntimeAudio({ phase: "loop-short", frames, decoded: buffer.length });
  }
  // Reject implausible metadata instead of cutting real music.
  const padding = buffer.length - frames;
  const loopFrames = frames > 0 && padding > 0 && padding <= buffer.sampleRate * 0.12 ? frames : buffer.length;
  return { buffer, loopFrames };
}

/** One instance per track. pause() is terminal for the BGM and opening owners. */
export function createLoopAudio(audio: HTMLAudioElement, onPlaying?: () => void) {
  let source: AudioBufferSourceNode | undefined;
  let stream: MediaElementAudioSourceNode | undefined;
  let streamGain: GainNode | undefined;
  let cancelWait: (() => void) | undefined;
  let cleanupTimer: number | undefined;
  let volume = audio.volume;
  let startTime = 0;
  let startOffset = 0;
  let gain: GainNode | undefined;
  let pending: AbortController | undefined;
  let preparing: ReturnType<typeof decode> | undefined;
  let lease: ReturnType<typeof leaseContext>;
  let ready: (() => void) | undefined;
  let stopped = false;
  let started = false;
  let native = false;
  let retryBuffer = false;
  audio.preload = "metadata";

  function detachStream() {
    window.clearTimeout(cleanupTimer);
    stream?.disconnect();
    streamGain?.disconnect();
    stream = undefined;
    streamGain = undefined;
  }

  function release() {
    cancelWait?.();
    cancelWait = undefined;
    detachStream();
    pending?.abort();
    pending = undefined;
    source?.stop();
    source?.disconnect();
    gain?.disconnect();
    source = undefined;
    gain = undefined;
    const owner = lease;
    lease = undefined;
    // Aborting fetch cannot cancel decodeAudioData. Keep this slot occupied
    // until the actual decode settles, even if playback already timed out.
    if (owner && preparing) void preparing.then(owner.release, owner.release);
    else owner?.release();
  }

  function notifyReady() {
    started = true;
    ready?.();
    ready = undefined;
  }

  // Route a temporary stream before play(), not in the middle of a phrase.
  // A cross-origin element without CORS would be silenced by Web Audio.
  function routeStream(ctx: AudioContext) {
    const url = new URL(audio.src, document.baseURI);
    if (ctx.state !== "running" || (url.origin !== location.origin && url.protocol !== "data:")) return;
    const level = ctx.createGain();
    const output = ctx.createGain();
    output.gain.value = audio.volume;
    const input = ctx.createMediaElementSource(audio);
    input.connect(level).connect(output).connect(ctx.destination);
    stream = input;
    streamGain = level;
    gain = output;
    audio.volume = 1;
  }

  function finishHandoff(ctx: AudioContext, end: number) {
    if (stopped || !stream) return;
    if (ctx.currentTime < end) {
      cleanupTimer = window.setTimeout(() => finishHandoff(ctx, end), 25);
      return;
    }
    audio.pause();
    detachStream();
  }

  function waitForRoom(bytes: number) {
    const retry = () => {
      if (stopped || audio.paused || reservedPcm + bytes > MAX_PCM || (!lease && owners >= 2)) return;
      waiting.delete(retry);
      cancelWait = undefined;
      void prepare(true);
    };
    waiting.add(retry);
    cancelWait = () => waiting.delete(retry);
    retry(); // the previous track may have ended while audio.play() was pending
  }

  async function prepare(promoting: boolean) {
    const controller = pending = new AbortController();
    let timeout: number | undefined;
    let retaining = false;
    try {
      lease ??= leaseContext();
      if (!lease) {
        if (owners >= 2) throw new PoolBusy(0);
        throw new Error("unavailable");
      }
      const { ctx } = lease;
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
      const deadline = new Promise<never>((_, reject) => {
        timeout = window.setTimeout(() => reject(new Error("timeout")), 5000);
      });
      preparing = decode(audio, lease, controller.signal);
      const { buffer, loopFrames } = await Promise.race([preparing, deadline]);
      if (stopped) return;
      if (ctx.state !== "running") throw new Error("suspended");
      if (promoting && (audio.paused || audio.seeking || audio.readyState < 2)) throw new Error("inactive");
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.loop = true;
      node.loopEnd = loopFrames / buffer.sampleRate;
      if (!gain) {
        gain = ctx.createGain();
        gain.gain.value = audio.volume;
        gain.connect(ctx.destination);
      }
      startTime = ctx.currentTime;
      startOffset = promoting ? audio.currentTime % node.loopEnd : 0;
      if (streamGain) {
        // Complementary envelopes live on the audio clock. The controller's
        // volume and mute remain independent on the shared output gain.
        const level = ctx.createGain();
        level.gain.value = 0;
        node.connect(level).connect(gain);
        const end = startTime + 0.012;
        node.start(startTime, startOffset);
        level.gain.setValueAtTime(0, startTime).linearRampToValueAtTime(1, end);
        streamGain.gain.setValueAtTime(1, startTime).linearRampToValueAtTime(0, end);
        finishHandoff(ctx, end);
      } else {
        node.connect(gain);
        if (promoting) {
          node.start(startTime, startOffset);
          audio.pause();
        } else node.start();
      }
      source = node;
      native = false;
      recordRuntimeAudio({ phase: "loop-buffer", frames: loopFrames, decoded: buffer.length, rate: buffer.sampleRate, offset: startOffset });
    } catch (error) {
      if (stopped) return;
      const busy = !promoting && error instanceof PoolBusy;
      if (busy && lease) {
        try { routeStream(lease.ctx); } catch { /* keep the original media element */ }
      }
      if (stream && lease) {
        controller.abort();
        // A failed handoff must leave the audible stream connected. Late
        // decoder output still counts against the pool until it settles.
        const owner = lease;
        const clear = () => { if (lease === owner) owner.clearReservation(); };
        if (preparing) {
          retaining = true;
          const settled = () => { clear(); preparing = undefined; };
          void preparing.then(settled, settled);
        } else clear();
      } else release();
      native = true;
      retryBuffer = error instanceof Error && error.message === "suspended";
      recordRuntimeAudio({ phase: "loop-native", reason: error instanceof Error ? error.name + ":" + error.message.slice(0, 48) : "unknown" });
      if (busy) return error.bytes;
    } finally {
      window.clearTimeout(timeout);
      if (!retaining) preparing = undefined;
      pending = undefined;
    }
  }

  async function play() {
    if (stopped || pending || source) return;
    const waitingFor = native ? undefined : await prepare(false);
    if (stopped) return;
    if (native) {
      try { await audio.play(); } catch (error) {
        if (retryBuffer && error instanceof DOMException && error.name === "NotAllowedError") native = false;
        if (!stopped) throw error;
        return;
      }
    }
    if (stopped) return;
    notifyReady();
    if (!native) onPlaying?.();
    else if (!stopped && waitingFor !== undefined) waitForRoom(waitingFor);
  }

  return {
    get src() { return audio.src; },
    get loop() { return audio.loop; },
    set loop(value: boolean) { audio.loop = value; },
    get paused() { return !pending && !source && audio.paused; },
    get currentTime() {
      return source ? (startOffset + source.context.currentTime - startTime) % source.loopEnd : audio.currentTime;
    },
    set currentTime(value: number) { if (native) audio.currentTime = value; },
    get volume() { return volume; },
    set volume(value: number) {
      volume = value;
      if (!stream) audio.volume = value;
      if (gain) gain.gain.value = value;
    },
    whenReady(start: () => void) { if (started) start(); else ready = start; },
    play,
    pause() {
      stopped = true;
      ready = undefined;
      release();
      audio.pause();
    },
  };
}
