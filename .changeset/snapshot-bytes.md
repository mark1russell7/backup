---
"@mark1russell7/backup": patch
---

`snapshotBytes(store, manifest)` opens a snapshot as a byte store that only reads. The key of a file is its path in the manifest. Each read checks the SHA-256 of each chunk and of the whole file. A write causes a `BackupError` with the new code `read-only`.
