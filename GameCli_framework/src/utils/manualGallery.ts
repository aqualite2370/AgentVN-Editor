// Fixed directory and packaged games have different install IDs for the same work.
// Preserve the v1 keys for older players. Only read the sibling; never rewrite it.
export function manualGalleryKeys(mode: string, gameId: string, installId: string): [string, string] {
  if (!gameId?.trim() || !installId || (mode !== 'fixed' && mode !== 'library')) return ['', ''];
  const key = (id: string) => 'agentvn.gallery.manual.v1:' + JSON.stringify([mode, gameId, id]);
  const other = installId === 'preview_gamecli' ? 'fixed_embedded_game'
    : installId === 'fixed_embedded_game' ? 'preview_gamecli' : '';
  return [key(installId), mode === 'fixed' && other ? key(other) : ''];
}

export function readManualGallery(storage: Pick<Storage, 'getItem'>, key: string, alternateKey: string) {
  const ids = new Set<string>();
  let unreadable = false;
  if (key) {
    for (const id of [key, alternateKey]) {
      if (!id) continue;
      try {
        const entries: unknown = JSON.parse(storage.getItem(id) ?? '[]');
        if (!Array.isArray(entries) || !entries.every(entry => typeof entry === 'string')) {
          unreadable = true;
          continue;
        }
        for (const entry of entries) ids.add(entry);
      } catch {
        // A damaged record must not hide valid progress from the other launcher.
        unreadable = true;
      }
    }
  }
  return { ids, unreadable };
}
