# @mark1russell7/backup

Content-addressed backups. The id of a blob is the SHA-256 of its bytes, so a copy of a blob is free and each reader can check it.

- A byte store keeps bytes under keys. This package has a store for a folder and a store in memory. A store for the S3 API comes next.
- A blob store keeps blobs and refs over a byte store. The plain codec keeps the bytes as they are. The sealed codec encrypts each blob and each ref with AES-256-GCM.
- A file goes to a store as chunks of a fixed size. The id of the file is the SHA-256 of all its bytes.
- A snapshot keeps the files of a folder, then its manifest. Thus each manifest in a store has all its chunks.
- The verify check tells each chunk that is missing or bad. The replication copies the snapshots to a second store.

```ts
import { blobStore, folderBytes, memoryBytes, replicate, sealCodec, snapshotFolder, verifyManifest } from "@mark1russell7/backup";

const local = blobStore(folderBytes("D:/backup"));
const { manifest } = await snapshotFolder(local, { root: "D:/data", label: "data" });
const remote = blobStore(memoryBytes(), await sealCodec(key)); // key: 32 bytes, an input
await replicate(local, remote);
const { problems } = await verifyManifest(remote, manifest);
```

The key of the sealed codec is an input. The package does not make, keep or send a key.
