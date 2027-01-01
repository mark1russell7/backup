# @mark1russell7/backup

## 0.2.1

### Patch Changes

- 53856c9: A put of `sshBytes` does not send a finished blob two times. A cut of the connection can take only the answer of the host. Before, the next try then sent all the bytes again. Now it asks first if the host has the bytes under the key. When the host still works on them, it waits for that work, at most 30 seconds.

## 0.2.0

### Minor Changes

- 364d0f3: A snapshot takes each file of a folder, as its documentation tells. Before, `snapshotFolder` left out each folder with the name `.git` or `node_modules`, with no word. To leave them out, give `ignore` the globs `**/.git/**` and `**/node_modules/**`.
  
  The manifest has the new optional list `leftOut`. It names each link, each special file and each empty folder that the snapshot does not hold. A manifest with no such path has the same bytes as before.
  
  `snapshotFolder` gives the span `backup snapshot`, with the count of the files and of the left-out paths.

## 0.1.1

### Patch Changes

- 3bf1ed7: `replicate` and `snapshotFolder` have the option `admit`: a gate of the target store. When the gate throws, the store gets no byte.
- bd4ef89: The package uses version 0.8 of `polite-crawler`. The API is the same.
- 851f167: The examples and tests use neutral app names.
- a35bf53: The release train: the ranges of @mark1russell7/files change to a version outside the old range.
- bb0a0d4: The release train: the ranges of @mark1russell7/files change to a version outside the old range.
- cf3dfc9: Retention rules as data: `retentionPlan` tells which snapshots stay, and `pruneSnapshots` removes the others with the blobs that only they name.
- fed267c: `snapshotBytes(store, manifest)` opens a snapshot as a byte store that only reads. The key of a file is its path in the manifest. Each read checks the SHA-256 of each chunk and of the whole file. A write causes a `BackupError` with the new code `read-only`.
- d7999f4: A mirror to an SSH host. `sshBytes` is a byte store over the SSH client of the system, with new tries after a cut. `mirrorBytes` copies a store byte for byte with no key, and gives a report of each failure. `compareBytes` compares the SHA-256 of each key on the two sides. The new error code `unreachable` tells that a host does not answer. The operations give OpenTelemetry spans, metrics and log records.
