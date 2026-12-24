/**
 * The errors of the backup core. Each error has a code, so a caller can act on the kind of the fault.
 */

/** The kinds of the faults of the backup core. */
export type BackupErrorCode =
  /** A key of a byte store or a name of a ref has a bad form. */
  | "bad-key"
  /** A blob id is not 64 lowercase hex characters. */
  | "bad-id"
  /** The bytes of a blob do not have the SHA-256 of its id. */
  | "bad-hash"
  /** A sealed blob does not open: a wrong key, a changed byte or a bad format. */
  | "bad-seal"
  /** A manifest does not have the form of `backup-manifest/1`. */
  | "bad-manifest"
  /** A blob or a ref that the operation needs is not in the store. */
  | "missing"
  /** A key for encryption does not have 32 bytes. */
  | "bad-secret"
  /** A write to a store that only reads, for example the view of a snapshot. */
  | "read-only"
  /** The retention rules or the time of a snapshot are not good. */
  | "bad-rule"
  /** A remote store gave an error answer, for example an HTTP status of 403 or 500 from the S3 API. */
  | "store"
  /** The host of a store did not answer, or the connection ended, on each try. */
  | "unreachable";

/** The error of the backup core. */
export class BackupError extends Error {
  /** The kind of the fault. */
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = "BackupError";
    this.code = code;
  }
}
