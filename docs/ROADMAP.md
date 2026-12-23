# Roadmap

This file is the plan of backup. The Status page of the site reads it, and the tracker of the project mirrors it.

| ID | Item | Status | Summary |
| --- | --- | --- | --- |
| R1 | The core | done | `@mark1russell7/backup`: blobs by SHA-256, files as chunks, manifests, AES-256-GCM, a folder store, the verify check and the replication. |
| R2 | Retention and prune | done | Retention rules as data (keep hourly, daily, weekly, monthly and yearly snapshots in a time zone), and the removal of each blob that only the removed snapshots name. |
| R3 | The store of the S3 API | done | A byte store over the S3 API (Backblaze B2 first), with requests signed by `polite-crawler/api`. The tests use a model of a bucket that checks each signature. |
| R4 | The first npm release | open | The first publish of `@mark1russell7/backup`, so that other repositories use it with a caret range. |
| R5 | The blob store of media documents | open | The upload procedures of `@procedures/media` keep their files in a blob store of this package. |
| R6 | The demo site | open | Replace the first site with a live demo: a snapshot of files in the browser, a change of a byte, and the verify check that finds it. |
| R7 | A check against a real S3 server | open | A CI job starts a MinIO container and runs the tests of the S3 store against it, so the model of a bucket has a real reference. |
| R8 | Retries of the S3 store | open | A retry with backoff for an answer of 429, 500 or 503, from `@mark1russell7/service`. Today a caller starts the operation again. |
| R9 | The sweep of lost blobs | open | A copy that stops before its manifest leaves blobs that no manifest names. A sweep finds and removes them, when no copy is in progress. |
| R10 | The mirror to an SSH host | done | `sshBytes` keeps a store on an SSH host with no installed package. `mirrorBytes` copies a sealed store with no key, continues after a cut, reports each failure and checks the hashes of both sides. |
| R11 | The procedures | done | `@procedures/backup`: the list of the stores, the mirror and the hash check as typed calls, with a command line. The first npm publish is open. |
| R12 | A check against a real SSH server | open | A CI job starts an SSH server in a container and runs the tests of the SSH store against it. Today the tests start the program of the host in a local shell. |
| R13 | The speed and the capacity of a mirror | open | A speed gate of the hash and the copy in `rigor-bench`, and a mutation test job in CI. |
