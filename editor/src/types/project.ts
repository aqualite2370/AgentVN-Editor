import type { AssetRef } from "./assets";
import type { MemoryMode } from "./memory";
import type { NovelPersistenceState } from "../novel-import/types";
import type { AboutPanelCopy, BackgroundFit, DialogPresentationMode, DialogVisualStyle, SpeakerFocusConfig } from "../../../shared/cartridge/types";
import type { UISkinLayout } from "../../../shared/cartridge/uiSkin";
import type { RuntimeUILayoutProfiles } from "../../../shared/cartridge/uiLayoutProfiles";
import type { SpriteAnimationDefaults } from "../utils/spriteAnimationDefaults";
import type { ProjectAnimation } from "../animation/projectAnimations";

export interface AssetLibraryFolder {
  folder_id: string;
  name: string;
  parent_folder_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface AssetLibraryAssetLocation {
  primaryFolderId: string | null;
  linkedFolderIds: string[];
}

export interface AssetLibrarySettings {
  folders: AssetLibraryFolder[];
  assetLocations: Record<string, AssetLibraryAssetLocation>;
}

export interface PackageAppearanceSettings {
  allowGalleryUnlock?: boolean;
  coverAssetId?: string;
  titleBackgroundAssetId?: string;
  titleBackgroundVideoAssetId?: string;
  titlePlayback?: import("../../../shared/cartridge/mediaPlayback").MediaPlayback;
  titleBackgroundFit?: BackgroundFit;
  titleBackgroundDimming?: number;
  iconAssetId?: string;
  standaloneIconAssetId?: string;
  androidApplicationId?: string;
  settingsPanelBackgroundAssetId?: string;
  settingsPanelBackgroundFit?: BackgroundFit;
  settingsPanelBackgroundDimming?: number;
  settingsEntryImageAssetId?: string;
  about?: AboutPanelCopy;
}

export interface AndroidPackageSettings {
  packageName?: string;
  versionCode?: number;
  publishTitle?: string;
  iconAssetId?: string;
  /** Fingerprint reference. The key itself is stored by the Android editor. */
  signingKeyRef?: string;
}

export interface EditorCanvasBackgroundImage {
  dataUrl?: string;
  url?: string;
  filePath?: string;
  backendAssetPath?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  updatedAt: string;
}

export interface EditorAppearanceSettings {
  /** @deprecated Older projects used a material-library asset id for editor canvas backgrounds. */
  canvasBackgroundAssetId?: string;
  canvasBackgroundImage?: EditorCanvasBackgroundImage;
  canvasBackgroundOpacity?: number;
  canvasBackgroundFit?: "cover" | "contain" | "tile";
}

export interface AssetStudioProjectSettings {
  version: 1;
  advancedOpen: boolean;
  leftWidth: number;
  rightWidth: number;
  customPresets: Array<{
    presetId: string;
    name: string;
    assetType: "background" | "sprite" | "portrait" | "cg" | "ui";
    stylePreset: string;
    aspectRatio: string;
    width: number;
    height: number;
    promptTemplate?: string;
  }>;
}

export interface ProjectMetadata {
  projectId: string;
  title: string;
  author: string;
  schemaVersion: string;
  editorVersion: string;
  createdAt: string;
  updatedAt: string;
}

export interface CharacterSpriteLayoutSettings {
  position?: string | null;
  offset_x: number;
  offset_y: number;
  align_visible_height?: boolean;
  scale: number;
}

export interface RollbackProjectSettings {
  enabled: boolean;
  hard_limit: number;
  log_length: number;
  pause_as_checkpoint: boolean;
  fixed_choice_mode: "selected_only" | "selected_marked";
}

export interface ProjectSettings {
  translationRules?: import('../utils/translationRules').TranslationRules;
  releaseStoryLanguages?: import('../../../shared/cartridge/storyTranslations').StoryLanguage[];
  defaultMemoryMode: MemoryMode;
  defaultSpriteScale: number;
  spriteAnimationDefaults?: SpriteAnimationDefaults;
  projectAnimations?: ProjectAnimation[];
  defaultDialogPresentation?: DialogPresentationMode;
  characterDialogPresentations?: Record<string, DialogPresentationMode>;
  speakerFocus: SpeakerFocusConfig;
  rollback: RollbackProjectSettings;
  packageAppearance: PackageAppearanceSettings;
  androidPackage?: AndroidPackageSettings;
  editorAppearance: EditorAppearanceSettings;
  runtimeUILayout?: UISkinLayout;
  runtimeUILayoutProfiles?: RuntimeUILayoutProfiles;
  characterDisplayNames: Record<string, string>;
  characterDialogStyles: Record<string, DialogVisualStyle>;
  characterSpriteLayouts: Record<string, CharacterSpriteLayoutSettings>;
  assetLibrary: AssetLibrarySettings;
  assetStudio: AssetStudioProjectSettings;
  novelPersistence?: NovelPersistenceState;
}

export interface ProjectState extends ProjectMetadata {
  assetManifest: AssetRef[];
  recentFiles: string[];
  settings: ProjectSettings;
}
