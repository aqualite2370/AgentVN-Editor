import { useCallback, useEffect, useRef } from "react";
import { assetResolver } from "../../engine/assetResolver";
import { useRuntimeStore } from "../../store/runtimeStore";
import { useSettingsStore } from "../../store/settingsStore";
import { reportFrontendError } from "../../../../shared/logging/frontendErrorLogger";
import { normalizeBgmCommandFields } from "../../../../shared/cartridge/bgmTransition";
import { focusVolume } from "./audioFocus";
import { createLoopAudio } from "./loopAudio";
import { BgmAudioController } from "./bgmAudioController";
import { SfxAudioController } from "./sfxAudioController";
import { resolvePlayableMediaUrl } from "../../utils/runtimeAssetUrl";
import { recordRuntimeAudio } from "../../utils/runtimeDiagnostics";

function clampVolume(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1));
}

export function RuntimeAudio({ muteStory = false }: { muteStory?: boolean } = {}) {
  const gameId = useRuntimeStore((state) => state.currentGame?.game_id);
  const installId = useRuntimeStore((state) => state.currentGame?.install_id);
  const bgmState = useRuntimeStore((state) => state.engineState.bgmState);
  const dialog = useRuntimeStore((state) => state.engineState.dialog);
  const dialogRestored = useRuntimeStore((state) => state.engineState.dialogRestored);
  const screen = useRuntimeStore((state) => state.screen);
  const setVoicePlaying = useRuntimeStore((state) => state.setVoicePlaying);
  const settings = useSettingsStore((state) => state.settings);
  const bgmControllerRef = useRef<BgmAudioController | null>(null);
  const sfxControllerRef = useRef<SfxAudioController | null>(null);
  const voiceRef = useRef<HTMLAudioElement | null>(null);
  const voiceSustainRef = useRef(settings.voiceSustain);
  const voicePlayingRef = useRef(false);
  const syncMixRef = useRef<() => void>(() => {});

  const masterVolume = settings.muteAll ? 0 : settings.volumeMaster;
  const bgmVolume = settings.muteBgm ? 0 : masterVolume * settings.volumeBgm;
  const sfxVolume = settings.muteSfx ? 0 : masterVolume * settings.volumeSfx;
  const voiceVolume = settings.muteVoice ? 0 : masterVolume * settings.volumeVoice;

  if (!sfxControllerRef.current) {
    sfxControllerRef.current = new SfxAudioController({
      createAudio: (url) => new Audio(url),
      resolveUrl: async (assetId) => {
        const source = assetResolver.resolveSfx(assetId);
        if (!source) throw new Error("找不到音效素材。");
        return resolvePlayableMediaUrl(source);
      },
      requestFrame: (callback) => window.requestAnimationFrame(callback),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
      now: () => performance.now(),
      onError: (error, assetId) => reportFrontendError("player.audio", error, { operation: "sfx", assetId }),
    });
  }

  if (!bgmControllerRef.current) {
    bgmControllerRef.current = new BgmAudioController({
      createAudio: (url) => createLoopAudio(new Audio(url)),
      requestFrame: (callback) => window.requestAnimationFrame(callback),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
      now: () => performance.now(),
      onPlayError: (error, audio) => {
        recordRuntimeAudio({ phase: "error", kind: "bgm", source: audio.src, error: String(error) });
        reportFrontendError("player.audio", error, { operation: "play", label: "BGM", source: audio.src });
      },
    });
  }

  useEffect(() => {
    return () => {
      bgmControllerRef.current?.dispose();
      sfxControllerRef.current?.dispose();
      voiceRef.current?.pause();
      setVoicePlaying(false);
    };
  }, [setVoicePlaying]);

  useEffect(() => {
    if (bgmState?.action !== "play") return;
    bgmControllerRef.current?.setCurrentVolume(bgmState.volume);
  }, [bgmState?.action, bgmState?.volume]);

  useEffect(() => {
    voiceSustainRef.current = settings.voiceSustain;
  }, [settings.voiceSustain]);

  useEffect(() => {
    const syncFocus = () => {
      // The preview title owns the mix. Keep the scene clock running so that
      // returning to the same line does not replay music, effects or voice.
      const focusGain = muteStory ? 0 : focusVolume(settings);
      const emphasis = settings.audioEmphasis && voicePlayingRef.current
        ? 0.35
        : settings.selfVoicing ? settings.selfVoicingVolumeDrop : 1;
      bgmControllerRef.current?.setMasterVolume(bgmVolume * emphasis * focusGain);
      sfxControllerRef.current?.setMasterVolume(sfxVolume * emphasis * focusGain);
      if (voiceRef.current) voiceRef.current.volume = clampVolume(voiceVolume * focusGain);
    };
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    document.addEventListener("visibilitychange", syncFocus);
    syncMixRef.current = syncFocus;
    syncFocus();
    return () => {
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      document.removeEventListener("visibilitychange", syncFocus);
    };
  }, [
    bgmVolume,
    muteStory,
    settings.audioEmphasis,
    settings.audioWhenMinimized,
    settings.audioWhenUnfocused,
    settings.selfVoicing,
    settings.selfVoicingVolumeDrop,
    voiceVolume,
    sfxVolume,
  ]);

  useEffect(() => () => bgmControllerRef.current?.dispose(), [gameId, installId]);

  useEffect(() => {
    if (!bgmState) {
      bgmControllerRef.current?.stop();
      return;
    }
    const command = normalizeBgmCommandFields(bgmState);
    if (command.action === "stop") {
      recordRuntimeAudio({ phase: "stop", kind: "bgm", assetId: bgmState.bgm_id, fadeMs: command.fade_ms });
      bgmControllerRef.current?.stop({ fadeMs: command.fade_ms });
      return;
    }

    const sourceUrl = assetResolver.resolveBgm(bgmState.bgm_id);
    if (!sourceUrl) {
      reportFrontendError("player.audio", "找不到背景音乐素材。", {
        operation: "resolve",
        label: "BGM",
        assetId: bgmState.bgm_id,
      });
      return;
    }
    let cancelled = false;
    void resolvePlayableMediaUrl(sourceUrl)
      .then((url) => {
        if (!cancelled && url) {
          recordRuntimeAudio({ phase: "play-request", kind: "bgm", assetId: bgmState.bgm_id, source: url, volume: bgmState.volume, fadeMs: command.fade_ms });
          bgmControllerRef.current?.play({ url, volume: bgmState.volume, fadeMs: command.fade_ms });
        }
      })
      .catch((error) => {
        reportFrontendError("player.audio", error, { operation: "prepare-bgm", source: sourceUrl });
      });
    return () => {
      cancelled = true;
    };
  }, [gameId, installId, bgmState?.action, bgmState?.bgm_id, bgmState?.fade_ms]);

  useEffect(() => {
    // Subscribe to the event stream: React may batch several consecutive commands.
    const consume = (state: ReturnType<typeof useRuntimeStore.getState>, previous?: ReturnType<typeof useRuntimeStore.getState>) => {
      const event = state.engineState.sfxEvent;
      if (!event || state.currentGame?.game_id !== previous?.currentGame?.game_id
        || state.engineState.playthroughId !== previous?.engineState.playthroughId) sfxControllerRef.current?.dispose();
      if (!event || (previous && event.id === previous.engineState.sfxEvent?.id)) return;
      recordRuntimeAudio({ phase: event.action === "stop" ? "stop" : "play-request",
        kind: "sfx", assetId: event.sfx_id, fadeMs: event.fade_ms });
      if (event.action === "stop") sfxControllerRef.current?.stop(event.sfx_id, event.fade_ms ?? 0);
      else void sfxControllerRef.current?.play(event.sfx_id, event.volume ?? 1);
    };
    consume(useRuntimeStore.getState());
    const unsubscribe = useRuntimeStore.subscribe(consume);
    return () => {
      unsubscribe();
      sfxControllerRef.current?.dispose();
    };
  }, []);

  // The owner is detached before pausing: a late media event from a previous
  // line must never mute a new speaker or restore gain on their behalf.
  const stopVoice = useCallback(() => {
    const audio = voiceRef.current;
    voiceRef.current = null;
    if (audio) {
      audio.onplay = audio.onended = audio.onerror = null;
      audio.pause();
    }
    if (voicePlayingRef.current) {
      voicePlayingRef.current = false;
      setVoicePlaying(false);
      syncMixRef.current();
    }
  }, [setVoicePlaying]);

  useEffect(() => {
    stopVoice();
    return stopVoice;
  }, [gameId, installId, stopVoice]);

  useEffect(() => {
    const voiceId = dialog?.voice;
    if (dialogRestored || !voiceId) {
      if (!dialogRestored && voiceSustainRef.current && voiceRef.current && !voiceRef.current.ended) return;
      stopVoice();
      return;
    }
    stopVoice();
    const sourceUrl = assetResolver.resolveVoice(voiceId);
    if (!sourceUrl) {
      reportFrontendError("player.audio", "找不到语音素材。", { operation: "resolve", label: "Voice", assetId: voiceId });
      return;
    }
    let cancelled = false;
    void resolvePlayableMediaUrl(sourceUrl).then((url) => {
      if (cancelled || !url) return;
      if (useRuntimeStore.getState().screen !== "playing" && !useSettingsStore.getState().settings.voiceAfterMenu) return;
      const audio = new Audio(url);
      voiceRef.current = audio;
      syncMixRef.current();
      audio.onplay = () => {
        if (voiceRef.current !== audio) return;
        voicePlayingRef.current = true;
        setVoicePlaying(true);
        syncMixRef.current();
      };
      audio.onended = audio.onerror = () => {
        if (voiceRef.current === audio) stopVoice();
      };
      void audio.play().catch((error) => {
        if (voiceRef.current !== audio) return;
        stopVoice();
        reportFrontendError("player.audio", error, { operation: "play", label: "Voice", source: url });
      });
    }).catch((error) => {
      if (!cancelled) reportFrontendError("player.audio", error, { operation: "prepare-voice", assetId: voiceId });
    });
    return () => {
      cancelled = true;
      if (!voiceSustainRef.current) stopVoice();
    };
  }, [gameId, installId, dialog?.text_key, dialog?.voice, dialogRestored, setVoicePlaying, stopVoice]);

  useEffect(() => {
    if (screen !== "playing" && !settings.voiceAfterMenu) stopVoice();
  }, [screen, settings.voiceAfterMenu, stopVoice]);

  return null;
}
