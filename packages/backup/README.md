# @mark1russell7/backup

Content-addressed backups. The id of a blob is the SHA-256 of its bytes, so a copy of a blob is free and each reader can check it.

- A byte store keeps bytes under keys. This package has a store for a folder, a store in memory and a store for a bucket of the S3 API (Backblaze B2, Amazon S3, MinIO). The S3 store signs each request with AWS Signature Version 4.
- A blob store keeps blobs and refs over a byte store. The plain codec keeps the bytes as they are. The sealed codec encrypts each blob and each ref with AES-256-GCM.
- A file goes to a store as chunks of a fixed size. The id of the file is the SHA-256 of all its bytes.
- A snapshot keeps the files of a folder, then its manifest. Thus each manifest in a store has all its chunks.
- `snapshotBytes` opens a snapshot as a byte store that only reads, with no restore to a folder.
- Retention rules are data. The prune keeps the newest snapshot of each of the last hours, days, weeks, months and years, and removes the others.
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

## The retention

```ts
import { pruneSnapshots } from "@mark1russell7/backup";

const rules = { zone: "America/New_York", last: 24, daily: 7, weekly: 5, monthly: 12 };
const { kept, removed, blobs, unread } = await pruneSnapshots(local, { label: "data", rules });
```

- A snapshot stays when one count or more keeps it. The list `kept` tells which counts keep each snapshot.
- The newest snapshot always stays. A period with no snapshot does not use a unit of a count.
- The prune removes the snapshots first, then each blob that no other snapshot names. The snapshots of all sources count.
- A snapshot that does not open stops the prune: nothing goes, and `unread` has its name.
- `hold` keeps more snapshots by name. `dryRun` gives the result and removes nothing.
- Do not write to a store during its prune.
- `retentionPlan` gives the plan for a list of names and times, with no store.

The key of the sealed codec and the key of the bucket are inputs. The package does not make or keep a key.

## The gate of a target

A host with bad memory damages each copy that it gets. Give `replicate` or `snapshotFolder` a function `admit` that throws for such a host.

```ts
await replicate(local, remote, {
  admit: async (target) => {
    // Your check of the host of the store: it throws, or it returns nothing.
    await checkHost(target);
  },
});
```

The function gets the label of the store, one time, before the first read or write of the store. When it throws, the copy stops with that error and the store gets no byte.
