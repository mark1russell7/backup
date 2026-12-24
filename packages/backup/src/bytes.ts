/**
 * A byte store keeps bytes under keys. It does no check of the bytes: the blob stores over it do the checks.
 * Each adapter (a folder, the memory, the S3 API) gives this one interface.
 *
 * A key has segments with `/` between them. Each segment has 1 to 200 characters of `a-z`, `A-Z`, `0-9`, `.`, `_`, `-` or `+`.
 * A segment cannot be `.` or `..`. Thus a key is also a safe relative path and a safe object key.
 */

import { BackupError } from "./errors.ts";

/** The interface of a byte store. */
export interface ByteStore {
  /** A short name of the store for the records, for example `folder:D:/backup`. */
  readonly label: string;
  /** This method gives the bytes of the key, or `undefined` when the key has no bytes. */
  get(key: string): Promise<Uint8Array | undefined>;
  /** This method keeps the bytes under the key. A later reader sees all the bytes or the old bytes, not a part. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** This method tells if the key has bytes. */
  has(key: string): Promise<boolean>;
  /** This method removes the bytes of the key. It gives `false` when the key had no bytes. */
  delete(key: string): Promise<boolean>;
  /** This method gives each key that starts with the prefix, in sorted order. */
  keys(prefix: string): AsyncIterable<string>;
  /**
   * This method gives the SHA-256 of the bytes of the key, or `undefined` when the key has no bytes. A store on a different host
   * calculates it there, so the bytes do not go over the network. For a store without the method, the caller reads the bytes.
   */
  sha256?(key: string): Promise<string | undefined>;
}

const SEGMENT = /^[A-Za-z0-9._+-]{1,200}$/;

/** This function tells if a value is a good key of a byte store. */
export function isStoreKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  return value.split("/").every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

/** This function causes a `BackupError` with the code `bad-key` when the value is not a good key. */
export function assertStoreKey(value: unknown): asserts value is string {
  if (!isStoreKey(value)) throw new BackupError("bad-key", `${JSON.stringify(value)} is not a key of a byte store: segments of A-Z a-z 0-9 . _ + - with / between them`);
}

/** This function makes a byte store in the memory of the process. The tests and the small tools use it. */
export function memoryBytes(label = "memory"): ByteStore {
  const map = new Map<string, Uint8Array>();
  return {
    label,
    async get(key) {
      assertStoreKey(key);
      const bytes = map.get(key);
      return bytes === undefined ? undefined : bytes.slice();
    },
    async put(key, bytes) {
      assertStoreKey(key);
      map.set(key, bytes.slice());
    },
    async has(key) {
      assertStoreKey(key);
      return map.has(key);
    },
    async delete(key) {
      assertStoreKey(key);
      return map.delete(key);
    },
    async *keys(prefix) {
      const found = [...map.keys()].filter((key) => key.startsWith(prefix)).sort();
      yield* found;
    },
  };
}
