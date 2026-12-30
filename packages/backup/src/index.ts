// The core of content-addressed backups: blobs by SHA-256, files as chunks, snapshots as manifests, encryption, the verify check
// and the replication to a second store. The adapters of the stores give one interface: a folder, the memory, the S3 API and an SSH host.

export { BackupError, type BackupErrorCode } from "./errors.ts";
export { assertBlobId, BLOB_ID, blobIdOf, isBlobId } from "./ids.ts";
export { assertStoreKey, type ByteStore, isStoreKey, memoryBytes } from "./bytes.ts";
export { FOLDER_TEMP, folderBytes } from "./folder.ts";
export { parseListAnswer, type S3Answer, type S3Fetch, s3Bytes, type S3Options, type S3Request } from "./s3.ts";
export { type HostProcess, sshBytes, type SshByteStore, type SshOptions, type StartProgram } from "./ssh.ts";
export { type AdmitTarget, BLOB_PREFIX, type BlobCheck, type BlobCodec, type BlobStore, blobStore, plainCodec, REF_PREFIX, type RefStore } from "./blobs.ts";
export { SEAL_MAGIC, SEAL_NONCE_BYTES, SEAL_SECRET_BYTES, SEAL_TAG_BYTES, sealCodec } from "./seal.ts";
export { type ChunkRef, DEFAULT_CHUNK_BYTES, fixedChunks, putChunks, type PutResult, readChunks, type StoredBytes } from "./chunks.ts";
export {
  chunkIds,
  type FileEntry,
  isEntryPath,
  isSourceLabel,
  listSnapshots,
  LEFT_OUT_KINDS,
  type LeftOutPath,
  type Manifest,
  MANIFEST_FORMAT,
  manifestBytes,
  parseManifest,
  readManifest,
  SNAPSHOT_PREFIX,
  snapshotName,
} from "./manifest.ts";
export { type RestoreOptions, restoreFiles, type SnapshotOptions, type SnapshotResult, snapshotFolder } from "./snapshot.ts";
export { snapshotBytes } from "./snapshot-bytes.ts";
export {
  type PruneOptions,
  type PruneResult,
  pruneSnapshots,
  RETENTION_COUNTS,
  type RetentionCount,
  type RetentionPlan,
  retentionPlan,
  retentionProblems,
  type RetentionRules,
  type RetentionSnapshot,
} from "./retention.ts";
export { replicate, type ReplicateOptions, type ReplicateResult, type VerifyOptions, type VerifyProblem, type VerifyResult, verifyManifest } from "./verify.ts";
export {
  compareBytes,
  type CompareOptions,
  type CompareProblem,
  type CompareReport,
  MIRROR_STOP_AFTER,
  mirrorBytes,
  type MirrorCheck,
  type MirrorFailure,
  type MirrorOptions,
  type MirrorProgress,
  type MirrorReport,
  type MirrorSide,
  type MirrorStep,
} from "./mirror.ts";
export { BACKUP_METRICS, BACKUP_SCOPE } from "./telemetry.ts";
