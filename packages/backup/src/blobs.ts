/**
 * A blob store keeps blobs by their id (the SHA-256 of their bytes) and small named documents (refs) over a byte store.
 * A codec gives the key of each blob and the bytes on the store. The plain codec keeps the bytes as they are.
 * The sealed codec (`seal.ts`) encrypts them. Each read checks the SHA-256 of the bytes against the id.
 *
 * The keys on the byte store are `blobs/<two characters>/<name>` and `refs/<ref name>`. The two characters are the start of the name,
 * so no folder of a folder store holds more than a small part of the blobs.
 */

import { assertStoreKey, type ByteStore } from "./bytes.ts";
import { BackupError } from "./errors.ts";
import { assertBlobId, blobIdOf } from "./ids.ts";

/** The prefix of the keys of the blobs on a byte store. */
export const BLOB_PREFIX = "blobs/";
/** The prefix of the keys of the refs on a byte store. */
export const REF_PREFIX = "refs/";

/** The change of the bytes of a blob store on their way to the byte store and back. */
export interface BlobCodec {
  /** The kind of the codec, for the label of the store: `plain` or `sealed`. */
  readonly kind: string;
  /** This method gives the name of a blob on the byte store: 64 lowercase hex characters. */
  name(id: string): Promise<string>;
  /** This method changes the bytes before they go to the byte store under the key. */
  encode(bytes: Uint8Array, key: string): Promise<Uint8Array>;
  /** This method changes the bytes from the byte store back. It causes a `BackupError` when the bytes do not open. */
  decode(bytes: Uint8Array, key: string): Promise<Uint8Array>;
}

/** The codec that keeps the bytes as they are. The name of a blob is its id. */
export const plainCodec: BlobCodec = {
  kind: "plain",
  name: async (id) => id,
  encode: async (bytes) => bytes,
  decode: async (bytes) => bytes,
};

/** The result of a check of one blob. */
export type BlobCheck = "ok" | "missing" | "bad";

/** The named documents of a blob store, for example the manifests of the snapshots. */
export interface RefStore {
  /** This method gives the bytes of the ref, or `undefined`. */
  get(name: string): Promise<Uint8Array | undefined>;
  /** This method keeps the bytes under the name of the ref. */
  put(name: string, bytes: Uint8Array): Promise<void>;
  /** This method removes the ref. It gives `false` when the ref did not exist. */
  delete(name: string): Promise<boolean>;
  /** This method gives the name of each ref that starts with the prefix, in sorted order. */
  names(prefix: string): AsyncIterable<string>;
}

/** The interface of a blob store. */
export interface BlobStore {
  /** A short name of the store for the records, for example `sealed:folder:D:/backup`. */
  readonly label: string;
  /** This method tells if the store has the blob. It does not read the bytes. */
  has(id: string): Promise<boolean>;
  /** This method gives the bytes of the blob, or `undefined`. It causes a `BackupError` with the code `bad-hash` when the bytes do not have the SHA-256 of the id. */
  get(id: string): Promise<Uint8Array | undefined>;
  /** This method keeps the bytes, and gives their id. `added` is `false` when the store had the blob, and then the store writes nothing. */
  put(bytes: Uint8Array): Promise<{ readonly id: string; readonly added: boolean }>;
  /** This method removes the blob. It gives `false` when the store did not have it. */
  delete(id: string): Promise<boolean>;
  /** This method reads the blob and tells if it is there with the right SHA-256. */
  check(id: string): Promise<BlobCheck>;
  /** This method gives the key of the blob on the byte store. */
  keyOf(id: string): Promise<string>;
  /** This method gives the key of each blob on the byte store, in sorted order. A sealed store cannot give the ids, only the keys. */
  blobKeys(): AsyncIterable<string>;
  /** The refs of the store. */
  readonly refs: RefStore;
}

/**
 * The gate of a target store. The copy functions call it one time with the label of the store, before they read or write the store.
 * When it throws or rejects, the copy stops with that error and the store gets no byte. For example, it refuses a host with bad memory.
 */
export type AdmitTarget = (target: string) => void | Promise<void>;

/** This function makes a blob store over the byte store, with the codec. The default codec keeps the bytes as they are. */
export function blobStore(bytes: ByteStore, codec: BlobCodec = plainCodec): BlobStore {
  const keyOf = async (id: string): Promise<string> => {
    assertBlobId(id);
    const name = await codec.name(id);
    return `${BLOB_PREFIX}${name.slice(0, 2)}/${name}`;
  };
  const refKey = (name: string): string => {
    const key = `${REF_PREFIX}${name}`;
    assertStoreKey(key);
    return key;
  };
  const read = async (id: string): Promise<Uint8Array | undefined> => {
    const key = await keyOf(id);
    const stored = await bytes.get(key);
    if (stored === undefined) return undefined;
    const plain = await codec.decode(stored, key);
    if (blobIdOf(plain) !== id) throw new BackupError("bad-hash", `the blob ${id} on ${bytes.label} does not have the SHA-256 of its id`);
    return plain;
  };
  return {
    label: `${codec.kind}:${bytes.label}`,
    has: async (id) => bytes.has(await keyOf(id)),
    get: read,
    async put(plain) {
      const id = blobIdOf(plain);
      const key = await keyOf(id);
      if (await bytes.has(key)) return { id, added: false };
      await bytes.put(key, await codec.encode(plain, key));
      return { id, added: true };
    },
    delete: async (id) => bytes.delete(await keyOf(id)),
    async check(id) {
      try {
        return (await read(id)) === undefined ? "missing" : "ok";
      } catch (error) {
        if (error instanceof BackupError && (error.code === "bad-hash" || error.code === "bad-seal")) return "bad";
        throw error;
      }
    },
    keyOf,
    blobKeys: () => bytes.keys(BLOB_PREFIX),
    refs: {
      async get(name) {
        const key = refKey(name);
        const stored = await bytes.get(key);
        return stored === undefined ? undefined : codec.decode(stored, key);
      },
      async put(name, plain) {
        const key = refKey(name);
        await bytes.put(key, await codec.encode(plain, key));
      },
      delete: async (name) => bytes.delete(refKey(name)),
      async *names(prefix) {
        for await (const key of bytes.keys(`${REF_PREFIX}${prefix}`)) yield key.slice(REF_PREFIX.length);
      },
    },
  };
}
