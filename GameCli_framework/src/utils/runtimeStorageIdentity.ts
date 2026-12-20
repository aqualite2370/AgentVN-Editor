import { sha256String } from "../../../shared/cartridge/checksum";
import type { RuntimeMode } from "../app/launchConfig";
import type { LibraryGame } from "../types/cartridge";

export const externalPreviewInstallId = async (gameId: string): Promise<string> =>
  `external_preview_${await sha256String(gameId)}`;

export async function persistentGalleryId(mode: RuntimeMode, game: LibraryGame): Promise<string> {
  const id = game.install_id;
  if (mode === "preview") return `preview_gallery_${await sha256String(game.game_id)}`;
  // Both standalone launchers share a save slot name across games. Only the
  // gallery is scoped here; old shared records carry no reliable owner.
  if (mode === "fixed" && (id === "preview_gamecli" || id === "fixed_embedded_game")) {
    return `embedded_gallery_${await sha256String(game.game_id)}`;
  }
  return id;
}
