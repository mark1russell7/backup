/**
 * The snapshot of a folder and its restore. A snapshot keeps each file of the folder as chunks in a blob store,
 * and then the manifest under `snapshots/<label>/<time>`. The manifest comes last, so each manifest in a store has all its chunks.
 */

import { createReadStream } from "node:fs";
import { mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findEntriesAsync, findFilesAsync, type FindOptions } from "@mark1russell7/files";
import type { AdmitTarget, BlobStore } from "./blobs.ts";
import { DEFAULT_CHUNK_BYTES, putChunks, readChunks } from "./chunks.ts";
import { BackupError } from "./errors.ts";
import { type FileEntry, isEntryPath, isLeftOutPath, type LeftOutPath, type Manifest, MANIFEST_FORMAT, manifestBytes, snapshotName } from "./manifest.ts";
import { observed } from "./telemetry.ts";

/** The input of `snapshotFolder`. */
export interface SnapshotOptions {
  /** The folder to copy. */
  readonly root: string;
  /** The label of the source, for example `app-files`. */
  readonly label: string;
  /** The globs of the files to copy, relative to the root. The default is each file, also in `.git` and `node_modules`. */
  readonly include?: readonly string[];
  /** The globs of the files to leave out. The manifest does not name these files. */
  readonly ignore?: readonly string[];
  /** The time of the snapshot. The default is the time of the call. */
  readonly at?: Date;
  /** The size of a chunk. The default is 8 MiB. */
  readonly chunkBytes?: number;
  /** The gate of the store. When it throws, the store gets no byte. The default admits each store. */
  readonly admit?: AdmitTarget;
}

/** The result of a snapshot. */
export interface SnapshotResult {
  /** The name of the ref of the manifest. */
  readonly name: string;
  readonly manifest: Manifest;
  /** The count of bytes of all the files. */
  readonly bytes: number;
  /** The chunks that the store did not have before, and their bytes. */
  readonly addedChunks: number;
  readonly addedBytes: number;
}

/** This function compares two paths by their code units. */
const byPath = (a: { readonly path: string }, b: { readonly path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** This function gives a glob relative to the root. An absolute glob then has the same meaning for the root and for the folder that a root link names. */
function relativeGlob(root: string, glob: string): string {
  return isAbsolute(glob) ? relative(resolve(root), glob).split(sep).join("/") : glob;
}

/** This function gives each path that the globs select and that is not a file: links, special files and folders. */
async function otherPaths(find: FindOptions): Promise<LeftOutPath[]> {
  // This walk does not enter a root that is a link
  const root = await realpath(find.root);
  const others: LeftOutPath[] = [];
  for (const entry of await findEntriesAsync({ ...find, root })) {
    const path = relative(root, entry.path).split(sep).join("/");
    if (entry.kind === "file" || path === "") continue;
    if (!isLeftOutPath(path)) throw new BackupError("bad-key", `the path ${entry.path} is not under the root of the snapshot`);
    others.push({ path, kind: entry.kind });
  }
  return others;
}

/** This function removes the paths that the snapshot holds: a link that a glob names, and each folder with a path below it. */
function leftOutOf(others: readonly LeftOutPath[], files: readonly string[]): LeftOutPath[] {
  const held = new Set(files);
  for (const path of [...files, ...others.map((other) => other.path)]) {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) held.add(path.slice(0, end));
  }
  return others.filter(({ path }) => !held.has(path)).sort(byPath);
}

/**
 * This function copies the files of a folder into the store, and keeps the manifest last. The manifest names each link,
 * each special file and each empty folder that the snapshot left out. A folder that the system does not let the function
 * read rejects the promise, and the store then gets no manifest. The two lists show the folder at the start of the call.
 */
export function snapshotFolder(store: BlobStore, options: SnapshotOptions): Promise<SnapshotResult> {
  return observed({ operation: "snapshot", attributes: { "backup.label": options.label, "backup.to": store.label } }, async (span) => {
    const result = await takeSnapshot(store, options);
    const { files, leftOut = [] } = result.manifest;
    span.setAttributes({ "backup.files": files.length, "backup.left_out": leftOut.length });
    return result;
  });
}

async function takeSnapshot(store: BlobStore, options: SnapshotOptions): Promise<SnapshotResult> {
  const at = (options.at ?? new Date()).toISOString();
  const name = snapshotName(options.label, at);
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  await options.admit?.(store.label);
  const globs = (list: readonly string[]): string[] => list.map((glob) => relativeGlob(options.root, glob));
  const find: FindOptions = { root: options.root, include: globs(options.include ?? ["**/*"]), ignore: globs(options.ignore ?? []), dot: true, skip: [] };
  // The two walks come before the first upload. The files come last: a file that is made between the walks is in the snapshot
  const others = await otherPaths(find);
  const paths = await findFilesAsync(find);
  const files: FileEntry[] = [];
  let bytes = 0;
  let addedChunks = 0;
  let addedBytes = 0;
  for (const path of paths) {
    const entryPath = relative(options.root, path).split(sep).join("/");
    if (!isEntryPath(entryPath)) throw new BackupError("bad-key", `the file ${path} has a name that a manifest cannot hold`);
    const put = await putChunks(store, createReadStream(path, { highWaterMark: Math.min(chunkBytes, 1024 * 1024) }), chunkBytes);
    files.push({ path: entryPath, id: put.id, size: put.size, chunks: put.chunks });
    bytes += put.size;
    addedChunks += put.addedChunks;
    addedBytes += put.addedBytes;
  }
  files.sort(byPath);
  const leftOut = leftOutOf(others, files.map((file) => file.path));
  const manifest: Manifest = { format: MANIFEST_FORMAT, at, label: options.label, files, ...(leftOut.length === 0 ? {} : { leftOut }) };
  await store.refs.put(name, manifestBytes(manifest));
  return { name, manifest, bytes, addedChunks, addedBytes };
}

/** The input of `restoreFiles`. */
export interface RestoreOptions {
  /** The folder of the files. The function makes it when it does not exist. */
  readonly folder: string;
  /** This function selects the files to restore. The default is each file. */
  readonly select?: (file: FileEntry) => boolean;
}

/** This function writes the files of a manifest into a folder, and gives the count of files. Each file is checked before its rename. */
export async function restoreFiles(store: BlobStore, manifest: Manifest, options: RestoreOptions): Promise<number> {
  let count = 0;
  for (const file of manifest.files) {
    if (options.select !== undefined && !options.select(file)) continue;
    if (!isEntryPath(file.path)) throw new BackupError("bad-manifest", `the path ${JSON.stringify(file.path)} is not a safe relative path`);
    const target = join(options.folder, ...file.path.split("/"));
    const temp = join(dirname(target), `.${randomUUID()}.restore`);
    await mkdir(dirname(target), { recursive: true });
    const handle = await open(temp, "w");
    try {
      for await (const chunk of readChunks(store, file)) await handle.write(chunk);
      await handle.sync();
    } catch (error) {
      await handle.close();
      await rm(temp, { force: true });
      throw error;
    }
    await handle.close();
    await rename(temp, target);
    count += 1;
  }
  return count;
}
