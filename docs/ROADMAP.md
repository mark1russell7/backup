# Roadmap

This file is the plan of backup. The Status page of the site reads it, and the tracker of the project mirrors it.

| ID | Item | Status | Summary |
| --- | --- | --- | --- |
| R1 | The core | done | `@mark1russell7/backup`: blobs by SHA-256, files as chunks, manifests, AES-256-GCM, a folder store, the verify check and the replication. |
| R2 | Retention and prune | open | Retention rules as data (keep daily, weekly and monthly snapshots in a time zone), and the removal of each blob that no kept manifest names. |
| R3 | The store of the S3 API | open | A byte store over the S3 API (Backblaze B2 first), with signed requests through `polite-crawler/api`, and a local S3 test server for the tests. |
| R4 | The first npm release | open | The first publish of `@mark1russell7/backup`, so that other repositories use it with a caret range. |
| R5 | The blob store of media documents | open | The upload procedures of `@procedures/media` keep their files in a blob store of this package. |
| R6 | The demo site | open | Replace the first site with a live demo: a snapshot of files in the browser, a change of a byte, and the verify check that finds it. |
