import type { NovelProcessJobResultsResponse } from "../api/backendClient";

// Share the exact admission rule between the reader and the graph writer.
export function completedChapters(result: NovelProcessJobResultsResponse) {
  return (result.completedChapterResults ?? []).filter(
    (chapter): chapter is typeof chapter & { scene: NonNullable<typeof chapter.scene> } =>
      chapter.status === "completed" && !!chapter.scene,
  );
}

// Reading results rebuilds updatedAt even if nothing has changed. Keep only
// the material the writer consumes, without retaining all source chunks.
export function chapterEdition(result: NovelProcessJobResultsResponse) {
  return {
    jobId: result.jobId,
    chapters: completedChapters(result).map(({ chapterIndex, chapterTitle, summary, scene, sourceChunkIds, qualityWarnings }) =>
      ({ chapterIndex, chapterTitle, summary, scene, sourceChunkIds, qualityWarnings })),
    chunks: result.completedResults.map(({ chunkId, characterCandidates, warnings }) =>
      ({ chunkId, characterCandidates, warnings })),
  };
}

export type ChapterEdition = ReturnType<typeof chapterEdition>;

export function sameChapterEdition(previous: ChapterEdition, result: NovelProcessJobResultsResponse) {
  const next = chapterEdition(result);
  const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((row, i) =>
    JSON.stringify(row) === JSON.stringify(b[i]));
  return previous.jobId === next.jobId && same(previous.chapters, next.chapters) && same(previous.chunks, next.chunks);
}

// Compare by source chapter, never by title or position in a partial result.
export function chapterUpdates(previous: ChapterEdition, next: ChapterEdition) {
  const before = new Map(previous.chapters.map(row => [row.chapterIndex, row]));
  const chunks = new Map(previous.chunks.map(row => [row.chunkId, row]));
  const changedChunks = new Set<string>();
  for (const row of next.chunks) {
    if (JSON.stringify(chunks.get(row.chunkId)) !== JSON.stringify(row)) changedChunks.add(row.chunkId);
    chunks.delete(row.chunkId);
  }
  for (const id of chunks.keys()) changedChunks.add(id);
  const updated = new Set<number>();
  for (const row of next.chapters) {
    const old = before.get(row.chapterIndex);
    if (!old || JSON.stringify(old) !== JSON.stringify(row) || row.sourceChunkIds.some(id => changedChunks.has(id))) {
      updated.add(row.chapterIndex);
    }
    before.delete(row.chapterIndex);
  }
  return { updated, removed: [...before.keys()] };
}

export class ChapterEditionChanged extends Error {
  constructor() {
    super("校读后章节有更新，尚未写入蓝图。请重新读取并核对。");
  }
}
