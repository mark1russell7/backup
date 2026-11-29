// The core of content-addressed backups: blobs by SHA-256, files as chunks, snapshots as manifests, encryption, the verify check
// and the replication to a second store. The adapters of the stores give one interface: a folder and the memory here, the S3 API next.

export { BackupError, type BackupErrorCode } from "./errors.ts";
export { assertBlobId, BLOB_ID, blobIdOf, isBlobId } from "./ids.ts";
export { assertStoreKey, type ByteStore, isStoreKey, memoryBytes } from "./bytes.ts";
export { FOLDER_TEMP, folderBytes } from "./folder.ts";
export { BLOB_PREFIX, type BlobCheck, type BlobCodec, type BlobStore, blobStore, plainCodec, REF_PREFIX, type RefStore } from "./blobs.ts";
export { SEAL_MAGIC, SEAL_NONCE_BYTES, SEAL_SECRET_BYTES, SEAL_TAG_BYTES, sealCodec } from "./seal.ts";
export { type ChunkRef, DEFAULT_CHUNK_BYTES, fixedChunks, putChunks, type PutResult, readChunks, type StoredBytes } from "./chunks.ts";
export {
  chunkIds,
  type FileEntry,
  isEntryPath,
  isSourceLabel,
  listSnapshots,
  type Manifest,
  MANIFEST_FORMAT,
  manifestBytes,
  parseManifest,
  readManifest,
  SNAPSHOT_PREFIX,
  snapshotName,
} from "./manifest.ts";
export { type RestoreOptions, restoreFiles, type SnapshotOptions, type SnapshotResult, snapshotFolder } from "./snapshot.ts";
export { replicate, type ReplicateOptions, type ReplicateResult, type VerifyOptions, type VerifyProblem, type VerifyResult, verifyManifest } from "./verify.ts";
