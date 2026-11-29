/**
 * The ids of blobs. The id of a blob is the SHA-256 of its bytes, as 64 lowercase hex characters.
 * Thus two equal blobs have one id, a copy of a blob is free, and each reader can check the bytes.
 */

import { sha256Hex } from "@mark1russell7/rigor-generators";
import { BackupError } from "./errors.ts";

/** The form of a blob id: 64 lowercase hex characters. */
export const BLOB_ID: RegExp = /^[0-9a-f]{64}$/;

/** This function tells if a value is a blob id. */
export function isBlobId(value: unknown): value is string {
  return typeof value === "string" && BLOB_ID.test(value);
}

/** This function gives the blob id of the bytes: their SHA-256 as 64 lowercase hex characters. */
export function blobIdOf(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

/** This function causes a `BackupError` with the code `bad-id` when the value is not a blob id. */
export function assertBlobId(value: unknown): asserts value is string {
  if (!isBlobId(value)) throw new BackupError("bad-id", `${JSON.stringify(value)} is not a blob id: 64 lowercase hex characters`);
}
