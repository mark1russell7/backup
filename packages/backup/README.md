# @mark1russell7/backup

Content-addressed backups. The id of a blob is the SHA-256 of its bytes, so a copy of a blob is free and each reader can check it.

- A byte store keeps bytes under keys. This package has a store for a folder, a store in memory and a store for a bucket of the S3 API (Backblaze B2, Amazon S3, MinIO). The S3 store signs each request with AWS Signature Version 4.
- A blob store keeps blobs and refs over a byte store. The plain codec keeps the bytes as they are. The sealed codec encrypts each blob and each ref with AES-256-GCM.
- A file goes to a store as chunks of a fixed size. The id of the file is the SHA-256 of all its bytes.
- A snapshot keeps the files of a folder, then its manifest. Thus each manifest in a store has all its chunks.
- `snapshotBytes` opens a snapshot as a byte store that only reads, with no restore to a folder.
- The verify check tells each chunk that is missing or bad. The replication copies the snapshots to a second store.

```ts
import { blobStore, folderBytes, replicate, s3Bytes, sealCodec, snapshotFolder, verifyManifest } from "@mark1russell7/backup";

const local = blobStore(folderBytes("D:/backup"));
const { manifest } = await snapshotFolder(local, { root: "D:/data", label: "data" });
const bucket = s3Bytes({ endpoint, bucket: "my-backups", region, credentials }); // credentials: an input
const remote = blobStore(bucket, await sealCodec(key)); // key: 32 bytes, an input
await replicate(local, remote);
const { problems } = await verifyManifest(remote, manifest);
```

A snapshot is also a byte store. The key of a file is its path in the manifest:

```ts
import { readManifest, snapshotBytes } from "@mark1russell7/backup";

const files = snapshotBytes(remote, await readManifest(remote, name));
const bytes = await files.get("photos/2026/a.png"); // each chunk and the whole file are checked
```

`put` and `delete` cause a `BackupError` with the code `read-only`. A path that is not a key of a byte store, for example a path with a space, is not in the view.

The key of the sealed codec and the key of the bucket are inputs. The package does not make or keep a key.
