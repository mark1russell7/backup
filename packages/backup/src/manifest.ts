/**
 * The manifest of a snapshot: the time, the label of the source and each file with its relative path and its chunks.
 * A manifest is a ref of the blob store, in canonical JSON (RFC 8785), under `snapshots/<label>/<time>`.
 */

import { canonicalJson } from "@mark1russell7/rigor-generators";
import type { BlobStore } from "./blobs.ts";
import { isStoreKey } from "./bytes.ts";
import type { StoredBytes } from "./chunks.ts";
import { BackupError } from "./errors.ts";
import { isBlobId } from "./ids.ts";

/** The format of a manifest. */
export const MANIFEST_FORMAT = "backup-manifest/1";
/** The prefix of the refs of the manifests. */
export const SNAPSHOT_PREFIX = "snapshots/";

/** One file of a snapshot. */
export interface FileEntry extends StoredBytes {
  /** The path of the file under the root of the source, with `/` between the names. */
  readonly path: string;
}

/** The kinds of path that a snapshot does not hold. The kind `directory` is an empty folder, or a folder with only ignored files. */
export const LEFT_OUT_KINDS = ["symlink", "directory", "other"] as const;

/** One path that a snapshot left out. A restore does not make it. */
export interface LeftOutPath {
  /** The path under the root of the source, with `/` between the names. */
  readonly path: string;
  /** The kind. The value `other` is a socket, a device or a FIFO. */
  readonly kind: (typeof LEFT_OUT_KINDS)[number];
}

/** The manifest of one snapshot. */
export interface Manifest {
  readonly format: typeof MANIFEST_FORMAT;
  /** The ISO time of the snapshot. */
  readonly at: string;
  /** The label of the source, for example `app-files`. */
  readonly label: string;
  /** The files, sorted by path. */
  readonly files: readonly FileEntry[];
  /** The paths that the snapshot left out, sorted by path. A manifest with no such path does not have the field. */
  readonly leftOut?: readonly LeftOutPath[];
}

const LABEL = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** This function tells if a value is a good label of a source: 1 to 80 characters of `a-z`, `0-9`, `.`, `_` or `-`. */
export function isSourceLabel(value: unknown): value is string {
  return typeof value === "string" && LABEL.test(value);
}

/** This function tells if a value is a safe relative path of a file. A safe path has names with `/` between them, and no `.`, `..`, `\` or `:`. */
export function isEntryPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  return value.split("/").every((name) => name.length > 0 && name !== "." && name !== ".." && !/[\\:\0]/.test(name));
}

/**
 * This function tells if a value is a path under the root: names with `/` between them, and no `.` or `..`.
 * A name can have `\` or `:`, because no restore makes the path.
 */
export function isLeftOutPath(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") && value.split("/").every((name) => name !== "" && name !== "." && name !== "..");
}

/** This function gives the name of the ref of the manifest of a snapshot: `snapshots/<label>/<time with no : or ->`. */
export function snapshotName(label: string, at: string): string {
  if (!isSourceLabel(label)) throw new BackupError("bad-key", `${JSON.stringify(label)} is not a label of a source`);
  if (!ISO.test(at)) throw new BackupError("bad-key", `${JSON.stringify(at)} is not an ISO time in UTC`);
  return `${SNAPSHOT_PREFIX}${label}/${at.replace(/[-:]/g, "")}`;
}

const leftOutProblem = (value: unknown): string | undefined => {
  if (!Array.isArray(value)) return "has a leftOut that is not a list";
  let last = "";
  for (const [i, one] of (value as unknown[]).entries()) {
    const o = one as Record<string, unknown> | null;
    if (typeof o !== "object" || o === null || !isLeftOutPath(o["path"])) return `left-out path ${i} is not a path under the root`;
    if (o["path"] <= last) return `left-out path ${i} is not in the order of the paths`;
    last = o["path"];
    if (!(LEFT_OUT_KINDS as readonly unknown[]).includes(o["kind"])) return `left-out path ${i} has a bad kind`;
  }
  return undefined;
};

const problemOf = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null) return "is not an object";
  const m = value as Record<string, unknown>;
  if (m["format"] !== MANIFEST_FORMAT) return `has no format ${MANIFEST_FORMAT}`;
  if (typeof m["at"] !== "string" || !ISO.test(m["at"])) return "has no ISO time at";
  if (!isSourceLabel(m["label"])) return "has no good label";
  if (!Array.isArray(m["files"])) return "has no list of files";
  for (const [i, file] of (m["files"] as unknown[]).entries()) {
    const f = file as Record<string, unknown> | null;
    if (typeof f !== "object" || f === null) return `file ${i} is not an object`;
    if (!isEntryPath(f["path"])) return `file ${i} has a bad path`;
    if (!isBlobId(f["id"])) return `file ${i} has a bad id`;
    if (!Number.isSafeInteger(f["size"]) || (f["size"] as number) < 0) return `file ${i} has a bad size`;
    if (!Array.isArray(f["chunks"])) return `file ${i} has no list of chunks`;
    let sum = 0;
    for (const chunk of f["chunks"] as unknown[]) {
      const c = chunk as Record<string, unknown> | null;
      if (typeof c !== "object" || c === null || !isBlobId(c["id"]) || !Number.isSafeInteger(c["size"]) || (c["size"] as number) < 1) return `file ${i} has a bad chunk`;
      sum += c["size"] as number;
    }
    if (sum !== f["size"]) return `the chunks of file ${i} do not add up to its size`;
  }
  return m["leftOut"] === undefined ? undefined : leftOutProblem(m["leftOut"]);
};

/** This function gives the manifest in a value, or causes a `BackupError` with the code `bad-manifest`. */
export function parseManifest(value: unknown): Manifest {
  const problem = problemOf(value);
  if (problem !== undefined) throw new BackupError("bad-manifest", `the manifest ${problem}`);
  return value as Manifest;
}

/** This function gives the bytes of a manifest: its canonical JSON in UTF-8. */
export function manifestBytes(manifest: Manifest): Uint8Array {
  return new TextEncoder().encode(canonicalJson(parseManifest(manifest)));
}

/** This function reads the manifest of a ref. A missing ref causes a `BackupError` with the code `missing`. */
export async function readManifest(store: BlobStore, name: string): Promise<Manifest> {
  const bytes = await store.refs.get(name);
  if (bytes === undefined) throw new BackupError("missing", `the snapshot ${name} is not in ${store.label}`);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new BackupError("bad-manifest", `the snapshot ${name} is not JSON in UTF-8`);
  }
  return parseManifest(value);
}

/** This function gives the names of the snapshots of a store, the oldest first. With a label, it gives only the snapshots of that source. */
export async function listSnapshots(store: BlobStore, label?: string): Promise<string[]> {
  const prefix = label === undefined ? SNAPSHOT_PREFIX : `${SNAPSHOT_PREFIX}${label}/`;
  if (label !== undefined && !isStoreKey(`${prefix}x`)) throw new BackupError("bad-key", `${JSON.stringify(label)} is not a label of a source`);
  const names: string[] = [];
  for await (const name of store.refs.names(prefix)) names.push(name);
  return names.sort();
}

/** This function gives each chunk id of the manifests, one time each. */
export function chunkIds(manifests: Iterable<Manifest>): Set<string> {
  const ids = new Set<string>();
  for (const manifest of manifests) for (const file of manifest.files) for (const chunk of file.chunks) ids.add(chunk.id);
  return ids;
}
