/**
 * A snapshot as a byte store that only reads. The key of a file is its path in the manifest.
 * Thus code that reads a byte store, for example a store of media files, opens a backup with no restore to a folder.
 */

import type { BlobStore } from "./blobs.ts";
import { assertStoreKey, type ByteStore, isStoreKey } from "./bytes.ts";
import { readChunks } from "./chunks.ts";
import { BackupError } from "./errors.ts";
import { type FileEntry, type Manifest, parseManifest } from "./manifest.ts";

/**
 * This function opens the files of a snapshot as a byte store that only reads.
 *
 * - `get` checks the SHA-256 of each chunk and of the whole file. A missing chunk causes a `BackupError` with the code `missing`.
 * - `has` and `keys` read only the manifest. They do not tell if the chunks are in the store: `verifyManifest` tells that.
 * - `put` and `delete` cause a `BackupError` with the code `read-only`.
 * - A path that is not a key of a byte store, for example a path with a space, is not in the view. `s3Bytes` has the
 *   same rule. `restoreFiles` gives such a file.
 *
 * @param store - The blob store that has the chunks of the snapshot.
 * @param manifest - The manifest of the snapshot, for example from `readManifest`.
 * @returns The byte store. Its label has the source and the time of the snapshot.
 */
export function snapshotBytes(store: BlobStore, manifest: Manifest): ByteStore {
  const { label: source, at, files } = parseManifest(manifest);
  const label = `snapshot:${source}@${at}:${store.label}`;
  // The last entry of a path wins, as in a restore
  const entries = new Map<string, FileEntry>(files.filter((file) => isStoreKey(file.path)).map((file) => [file.path, file]));
  const paths = [...entries.keys()].sort();
  const refuse = (key: string): never => {
    assertStoreKey(key);
    throw new BackupError("read-only", `${label} only reads: a snapshot does not change`);
  };
  return {
    label,
    async get(key) {
      assertStoreKey(key);
      const file = entries.get(key);
      if (file === undefined) return undefined;
      const parts: Uint8Array[] = [];
      for await (const chunk of readChunks(store, file)) parts.push(chunk);
      // The reader checked the count of bytes, so the parts fill the array
      const bytes = new Uint8Array(file.size);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
      return bytes;
    },
    async put(key) {
      refuse(key);
    },
    async has(key) {
      assertStoreKey(key);
      return entries.has(key);
    },
    async delete(key) {
      return refuse(key);
    },
    async *keys(prefix) {
      yield* paths.filter((path) => path.startsWith(prefix));
    },
  };
}
