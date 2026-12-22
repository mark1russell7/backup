/**
 * The verify check and the replication of a store.
 * The verify check tells, for each copy, if each chunk of each manifest is there with the right SHA-256.
 * The replication copies the snapshots of one store to a second store: the chunks first, then the manifest.
 */

import type { AdmitTarget, BlobStore } from "./blobs.ts";
import { BackupError } from "./errors.ts";
import { type Manifest, listSnapshots, manifestBytes, readManifest } from "./manifest.ts";

/** One problem of a verify check. */
export interface VerifyProblem {
  /** The path of the file. */
  readonly path: string;
  /** The id of the chunk. */
  readonly chunk: string;
  /** `missing`: the store does not have the chunk. `bad`: the bytes do not have the SHA-256 of the id, or they do not open. */
  readonly state: "missing" | "bad";
}

/** The result of a verify check. */
export interface VerifyResult {
  readonly files: number;
  /** The count of different chunks that the check examined. */
  readonly chunks: number;
  readonly problems: readonly VerifyProblem[];
}

/** The input of `verifyManifest`. */
export interface VerifyOptions {
  /** True reads each chunk and checks its SHA-256. False only asks the store if it has each chunk. The default is true. */
  readonly deep?: boolean;
}

/** This function checks that the store has each chunk of the manifest. It examines each different chunk one time. */
export async function verifyManifest(store: BlobStore, manifest: Manifest, options: VerifyOptions = {}): Promise<VerifyResult> {
  const deep = options.deep ?? true;
  const seen = new Map<string, "ok" | "missing" | "bad">();
  const problems: VerifyProblem[] = [];
  for (const file of manifest.files) {
    for (const chunk of file.chunks) {
      let state = seen.get(chunk.id);
      if (state === undefined) {
        state = deep ? await store.check(chunk.id) : (await store.has(chunk.id)) ? "ok" : "missing";
        seen.set(chunk.id, state);
      }
      if (state !== "ok") problems.push({ path: file.path, chunk: chunk.id, state });
    }
  }
  return { files: manifest.files.length, chunks: seen.size, problems };
}

/** The input of `replicate`. */
export interface ReplicateOptions {
  /** The label of the source of the snapshots to copy. The default is each source. */
  readonly label?: string;
  /** The gate of the second store. When it throws, the store gets no byte. The default admits each store. */
  readonly admit?: AdmitTarget;
}

/** The result of a replication. */
export interface ReplicateResult {
  /** The names of the snapshots that the second store did not have. */
  readonly snapshots: readonly string[];
  readonly chunks: number;
  readonly bytes: number;
}

/**
 * This function copies each snapshot of `from` that `to` does not have: first each chunk that `to` does not have, then the manifest.
 * Thus a manifest in `to` always has its chunks, also after a stop in the middle. The stores can have different codecs.
 */
export async function replicate(from: BlobStore, to: BlobStore, options: ReplicateOptions = {}): Promise<ReplicateResult> {
  await options.admit?.(to.label);
  const have = new Set(await listSnapshots(to, options.label));
  const copied: string[] = [];
  let chunks = 0;
  let bytes = 0;
  for (const name of await listSnapshots(from, options.label)) {
    if (have.has(name)) continue;
    const manifest = await readManifest(from, name);
    for (const file of manifest.files) {
      for (const chunk of file.chunks) {
        if (await to.has(chunk.id)) continue;
        const data = await from.get(chunk.id);
        if (data === undefined) throw new BackupError("missing", `the chunk ${chunk.id} of ${name} is not in ${from.label}`);
        const { added } = await to.put(data);
        if (added) {
          chunks += 1;
          bytes += data.length;
        }
      }
    }
    await to.refs.put(name, manifestBytes(manifest));
    copied.push(name);
  }
  return { snapshots: copied, chunks, bytes };
}
