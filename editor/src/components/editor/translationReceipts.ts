import type { StoryLanguage } from '../../../../shared/cartridge/storyTranslations';
import type { TranslationRow } from "./storyTranslation";

export type ReviewReference = Pick<TranslationRow, 'nodeId' | 'scene' | 'position' | 'speaker'> & {
  source: string; text: string; saved: number;
};

type ReferenceBatch = { key: string; batch: string; snapshot: string; items: ReviewReference[] };

type Receipt = {
  key: string;
  batch: string;
  model: string;
  revision?: number;
  lines: { id: string; text?: string; base?: string }[];
};

// Batch IDs are local to an exact ordered source snapshot, never just the sentence text.
// The provider object (including its API key) must not enter this database.
export function translationBase(row: TranslationRow, language: string) {
  const entries = row.original.translations?.entries;
  const entry = entries?.[language as keyof typeof entries];
  return entry ? JSON.stringify([entry.source, entry.text, !!entry.confirmed, !!entry.locked, ...(entry.omitted ? ['omitted'] : [])]) : undefined;
}

export async function openReceipts(project: string, language: string, rows: TranslationRow[]) {
  const source = rows.map(r => [r.nodeId, r.position, r.scene, r.speaker, r.text, r.original.translations?.id]);
  const bytes = new TextEncoder().encode(JSON.stringify([project, language, source]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const key = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("agentvn-translation-receipts", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("batches", { keyPath: ["key", "batch"] }).createIndex("snapshot", "key");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  // The same transaction stores the original context for explicit comparison.
  // Records without context remain usable only by exact snapshot recovery.
  const archive = 'references:' + JSON.stringify([project, language]);
  const origins = new Map(rows.map(row => [row.id, row]));
  function put(store: IDBObjectStore, batch: string, model: string, lines: Receipt['lines']) {
    const bound = lines.map(line => {
      const row = origins.get(line.id);
      const base = row && translationBase(row, language);
      return base ? { ...line, base } : line;
    });
    // IDB serializes these transactions across tabs. A batch token is random,
    // so cursor order cannot distinguish a retry from an earlier answer.
    const counter = ['revision:' + key, 'next'];
    const read = store.get(counter);
    read.onsuccess = () => {
      const revision = (read.result?.revision ?? 0) + 1;
      try {
        store.put({ key: counter[0], batch: counter[1], revision });
        store.put({ key, batch, model, lines: bound, revision } satisfies Receipt);
      } catch {
        // A synchronous storage failure must also reject the transaction.
        try { store.transaction.abort(); } catch { /* already aborted */ }
      }
    };
    if (!project) return;
    if (!lines.some(line => line.text?.trim())) {
      if (batch === 'review:local') store.delete([archive, key + ':' + batch]);
      return;
    }
    const saved = Date.now();
    const items: ReviewReference[] = [];
    for (const line of lines) {
      const row = origins.get(line.id);
      if (!row || !line.text?.trim()) continue;
      const { nodeId, scene, position, speaker, text: source } = row;
      items.push({ nodeId, scene, position, speaker, source, text: line.text, saved });
    }
    store.put({ key: archive, batch: key + ':' + batch, snapshot: key, items } satisfies ReferenceBatch);
  }
  return {
    key,
    references: () => new Promise<ReviewReference[]>((resolve, reject) => {
      if (!project) { resolve([]); return; }
      const byContext = new Map<string, ReviewReference>();
      const cursor = db.transaction('batches').objectStore('batches').index('snapshot').openCursor(archive);
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        if (!cursor.result) { resolve([...byContext.values()].sort((a,b) => b.saved - a.saved)); return; }
        const previous = cursor.result.value as ReferenceBatch;
        if (previous.snapshot !== key) for (const item of previous.items) {
          const id = JSON.stringify([item.nodeId, item.scene, item.position, item.speaker, item.source, item.text]);
          if ((byContext.get(id)?.saved ?? -1) < item.saved) byContext.set(id, item);
        }
        cursor.result.continue();
      };
    }),
    close: () => db.close(),
    read: () => new Promise<Receipt[]>((resolve, reject) => {
      const request = db.transaction("batches").objectStore("batches").index("snapshot").getAll(key);
      request.onsuccess = () => {
        const records: Receipt[] = request.result;
        const order = (r: Receipt) => r.revision ?? (r.batch === 'review:local' ? 0 : -1);
        resolve(records.sort((a, b) => order(a) - order(b)));
      };
      request.onerror = () => reject(request.error);
    }),
    write: (batch: string, model: string, lines: Receipt["lines"]) => new Promise<void>((resolve, reject) => {
      const tx = db.transaction("batches", "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      put(tx.objectStore('batches'), batch, model, lines);
    }),
    checkpoint: (drafts: Receipt["lines"], uncertain: Receipt["lines"]) => new Promise<void>((resolve, reject) => {
      const tx = db.transaction("batches", "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const store = tx.objectStore("batches");
      put(store, 'review:local', '', drafts);
      put(store, 'review:unverified', '', uncertain);
    }),
    clear: () => new Promise<void>((resolve, reject) => {
      const tx = db.transaction("batches", "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const store = tx.objectStore('batches');
      store.delete(['revision:' + key, 'next']);
      const history = store.index('snapshot').openCursor(archive);
      history.onsuccess = () => { history.result?.delete(); history.result?.continue(); };
      const cursor = store.index('snapshot').openCursor(key);
      cursor.onsuccess = () => { cursor.result?.delete(); cursor.result?.continue(); };
    }),
  };
}

export function recoverReview(records: Receipt[], rows: TranslationRow[], language: StoryLanguage) {
  const recovered = new Map<string, string>(), unknown = new Set<string>();
  const origins = new Map(rows.map(row => [row.id, row]));
  // A versioned local review is a complete draft set, including deliberate
  // removals. Only newer machine responses can add candidates after it.
  for (const record of records) {
    const local = record.batch === 'review:local';
    if (local && record.revision) { recovered.clear(); unknown.clear(); }
    for (const line of record.lines) {
      const origin = origins.get(line.id);
      if (!origin || (origin.original.translations?.entries[language]?.locked || origin.original.translations?.entries[language]?.omitted) || line.base !== translationBase(origin, language)) continue;
      if (local || line.text) {
        recovered.set(line.id, line.text ?? '');
        unknown.delete(line.id);
      } else if (record.revision || !recovered.has(line.id)) {
        recovered.delete(line.id);
        unknown.add(line.id);
      }
    }
  }
  return { recovered, unknown };
}
