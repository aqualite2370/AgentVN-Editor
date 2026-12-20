import type { CharacterSide } from "./commands";
import type { BackgroundFit } from "./manifest";
import type { CharacterSpriteAnimationConfig } from "../../../shared/animation/characterAnimation";
import type { NormalizedVisualTransitionConfig } from "../../../shared/animation/visualTransition";
import type { BubblePositionConfig, DialogPresentationMode, DialogVisualStyle, PortraitAdjustment } from "../../../shared/cartridge/types";
import type { PlayerGameAspectRatio } from "../../../shared/cartridge/gameViewport";

export interface RuntimeSettings {
  schemaVersion: 8;
  textSpeed: number;
  autoSpeed: number;
  textSpeedCps: number;
  autoForwardTime: number;
  autoForwardAfterClick: boolean;
  waitForVoice: boolean;
  autoSaveEnabled: boolean;
  skipUnread: boolean;
  skipAfterChoices: boolean;
  transitions: "all" | "none";
  volumeMaster: number;
  volumeBgm: number;
  volumeSfx: number;
  volumeVoice: number;
  muteAll: boolean;
  muteBgm: boolean;
  muteSfx: boolean;
  muteVoice: boolean;
  audioEmphasis: boolean;
  voiceSustain: boolean;
  voiceAfterMenu: boolean;
  audioWhenUnfocused: boolean;
  audioWhenMinimized: boolean;
  fontScale: number;
  lineSpacing: number;
  highContrastText: boolean;
  gameAspectRatio: PlayerGameAspectRatio;
  selfVoicing: boolean;
  selfVoicingVolumeDrop: number;
  language: string;
}

export interface DialogState {
  translations?: import("../../../shared/cartridge/storyTranslations").StoryTranslations;
  presentation_mode?: DialogPresentationMode;
  bubble_position?: BubblePositionConfig;
  character_id?: string;
  speaker?: string;
  text: string;
  text_key?: string;
  emotion?: string | null;
  portrait?: string | null;
  portrait_adjustment?: PortraitAdjustment | null;
  side?: CharacterSide | null;
  voice?: string | null;
  font_asset_id?: string | null;
  dialog_style?: DialogVisualStyle | null;
  dialog_style_mode?: "inherit" | "manual";
  narration_style?: "dialog" | "centered";
  isNarration?: boolean;
}

export interface SpriteReplacementState {
  previous_sprite_id: string;
  previous_position?: CharacterSide | string | null;
  previous_offset_x?: number | null;
  previous_offset_y?: number | null;
  previous_scale?: number | null;
  previous_align_visible_height?: boolean | null;
  transition: NormalizedVisualTransitionConfig;
  key: number;
}

export interface SpriteState {
  character_id: string;
  sprite_id: string;
  position?: CharacterSide | string | null;
  offset_x?: number | null;
  offset_y?: number | null;
  align_visible_height?: boolean | null;
  layer?: number | null;
  animation?: string | null;
  animation_config?: CharacterSpriteAnimationConfig | null;
  scale?: number | null;
  visible: boolean;
  replacement?: SpriteReplacementState;
}

export interface FocusedImageState {
  display_area?: import("../../../shared/cartridge/mediaArea").MediaArea;
  image_id: string;
  playback?: import("../../../shared/cartridge/mediaPlayback").MediaPlayback;
  image_fit: BackgroundFit;
  image_display_name?: string | null;
  caption?: string | null;
  alt?: string | null;
  backdrop_opacity: number;
  backdrop_blur_px: number;
}

export interface ActiveVideoState {
  video_id: string;
  playback?: import("../../../shared/cartridge/mediaPlayback").MediaPlayback;
  video_fit: BackgroundFit;
  fade_in_ms: number;
  fade_out_ms: number;
}

export interface BgmState {
  bgm_id?: string | null;
  action: "play" | "stop";
  volume?: number | null;
  fade_ms?: number | null;
}

export interface SfxEvent {
  id: string;
  sfx_id: string;
  action?: "play" | "stop";
  fade_ms?: number | null;
  volume?: number | null;
}

export interface RuntimeAnimationEffect {
  speakerCue?: boolean;
  effect_id: string;
  playback_id?: string;
  animation_id: string;
  target: string;
  target_kind: "screen" | "background" | "sprite" | "dialog" | "ui" | "unknown";
  target_id?: string;
  params: Record<string, import("./commands").JsonValue>;
  started_at: number;
  duration_ms: number;
}
