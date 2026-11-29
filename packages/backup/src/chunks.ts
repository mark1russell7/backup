/**
 * Files as chunks. A file goes to a blob store as blobs of a fixed size, and the last blob is shorter.
 * Thus each blob is small, and a large file needs little memory.
 * When a large file changes, the store keeps again only the chunks that changed.
 * The id of the file is the SHA-256 of all its bytes, as for a media document. Thus a reader checks each chunk and the whole file.
 */

import { createSha256 } from "@mark1russell7/rigor-generators";
import type { BlobStore } from "./blobs.ts";
import { BackupError } from "./errors.ts";

/** The default size of a chunk: 8 MiB. */
export const DEFAULT_CHUNK_BYTES: number = 8 * 1024 * 1024;

/** One chunk of a file: its blob id and its count of bytes. */
export interface ChunkRef {
  readonly id: string;
  readonly size: number;
}

/** The record of the bytes of one file: the SHA-256 of all the bytes, the count of bytes and the chunks in their order. */
export interface StoredBytes {
  readonly id: string;
  readonly size: number;
  readonly chunks: readonly ChunkRef[];
}

/** The result of `putChunks`: the record, and the counts of the chunks that the store did not have. */
export interface PutResult extends StoredBytes {
  readonly addedChunks: number;
  readonly addedBytes: number;
}

/** This function cuts parts of any size into chunks of `size` bytes. The last chunk is shorter. An empty source gives no chunk. */
export async function* fixedChunks(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, size: number): AsyncGenerator<Uint8Array> {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`the size of a chunk is a positive integer, not ${size}`);
  let buffer = new Uint8Array(size);
  let filled = 0;
  for await (const part of source) {
    let offset = 0;
    while (offset < part.length) {
      const take = Math.min(size - filled, part.length - offset);
      buffer.set(part.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === size) {
        yield buffer;
        buffer = new Uint8Array(size);
        filled = 0;
      }
    }
  }
  if (filled > 0) yield buffer.slice(0, filled);
}

/** This function keeps the bytes of the source in the store as chunks, and gives the record of the bytes. */
export async function putChunks(store: BlobStore, source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, chunkBytes: number = DEFAULT_CHUNK_BYTES): Promise<PutResult> {
  const whole = createSha256();
  const chunks: ChunkRef[] = [];
  let size = 0;
  let addedChunks = 0;
  let addedBytes = 0;
  for await (const chunk of fixedChunks(source, chunkBytes)) {
    whole.update(chunk);
    const { id, added } = await store.put(chunk);
    chunks.push({ id, size: chunk.length });
    size += chunk.length;
    if (added) {
      addedChunks += 1;
      addedBytes += chunk.length;
    }
  }
  return { id: whole.digest(), size, chunks, addedChunks, addedBytes };
}

/**
 * This function gives the bytes of a record, chunk by chunk. It checks each chunk (the store does) and, after the last chunk,
 * the count of bytes and the SHA-256 of all the bytes. A missing chunk causes a `BackupError` with the code `missing`.
 */
export async function* readChunks(store: BlobStore, record: StoredBytes): AsyncGenerator<Uint8Array> {
  const whole = createSha256();
  let size = 0;
  for (const chunk of record.chunks) {
    const bytes = await store.get(chunk.id);
    if (bytes === undefined) throw new BackupError("missing", `the chunk ${chunk.id} of ${record.id} is not in ${store.label}`);
    whole.update(bytes);
    size += bytes.length;
    yield bytes;
  }
  if (size !== record.size) throw new BackupError("bad-hash", `the chunks of ${record.id} have ${size} bytes, not ${record.size}`);
  if (whole.digest() !== record.id) throw new BackupError("bad-hash", `the chunks of ${record.id} do not have the SHA-256 of its id`);
}
