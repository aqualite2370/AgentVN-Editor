export const projectZip32MaxValue = 0xffffffff;
export const projectZip32MaxEntryCount = 0xffff;

export type ProjectZip32EntrySize = {
  path: string;
  size: number;
};

function tooLarge(reason: string): never {
  throw new Error(`PROJECT_CONTAINER_TOO_LARGE: ${reason}`);
}

export function measureProjectZip32Archive(entries: readonly ProjectZip32EntrySize[]): number {
  if (entries.length >= projectZip32MaxEntryCount) {
    tooLarge("entry count exceeds ZIP32.");
  }

  const encoder = new TextEncoder();
  let localRecordsBytes = 0;
  let centralDirectoryBytes = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path).byteLength;
    if (nameBytes > 0xffff) {
      throw new Error(`PROJECT_ZIP_PATH_UNSAFE: ${entry.path}`);
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size >= projectZip32MaxValue) {
      tooLarge("entry size exceeds ZIP32.");
    }

    // Local header + stored data + signed data descriptor.
    localRecordsBytes += 30 + nameBytes + entry.size + 16;
    // Central-directory header.
    centralDirectoryBytes += 46 + nameBytes;

    if (
      !Number.isSafeInteger(localRecordsBytes)
      || !Number.isSafeInteger(centralDirectoryBytes)
      || localRecordsBytes >= projectZip32MaxValue
      || centralDirectoryBytes >= projectZip32MaxValue
    ) {
      tooLarge("ZIP64 is not supported.");
    }
  }

  // End-of-central-directory record.
  const archiveBytes = localRecordsBytes + centralDirectoryBytes + 22;
  if (!Number.isSafeInteger(archiveBytes) || archiveBytes > projectZip32MaxValue) {
    tooLarge("ZIP64 is not supported.");
  }
  return archiveBytes;
}
