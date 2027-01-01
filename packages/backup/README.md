# @mark1russell7/backup

Content-addressed backups. The id of a blob is the SHA-256 of its bytes, so a copy of a blob is free and each reader can check it.

- A byte store keeps bytes under keys. This package has a store for a folder, for the memory, for a folder on an SSH host and for a bucket of the S3 API. Backblaze B2, Amazon S3 and MinIO have that API. The S3 store signs each request with AWS Signature Version 4.
- A blob store keeps blobs and refs over a byte store. The plain codec keeps the bytes as they are. The sealed codec encrypts each blob and each ref with AES-256-GCM.
- A file goes to a store as chunks of a fixed size. The id of the file is the SHA-256 of all its bytes.
- A snapshot keeps the files of a folder, then its manifest. Thus each manifest in a store has all its chunks.
- A snapshot takes each file, also in `.git` and `node_modules`. Give `ignore` the globs of the files that you do not want, for example `**/node_modules/**`.
- A snapshot does not hold links, special files and empty folders. The list `leftOut` of the manifest names each one, and a restore does not make it.
- A folder that is not readable stops the snapshot with the error of the system. The store then gets no manifest.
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

## The mirror to an SSH host

`mirrorBytes` copies the bytes of a store as they are, so it needs no key. A sealed store stays sealed on the second host.

```ts
import { folderBytes, mirrorBytes, sshBytes } from "@mark1russell7/backup";
import { spawnProgram } from "@procedures/shell/command";

const replica = sshBytes({ host: "replica", root: "backups/laptop", start: spawnProgram });
try {
  const report = await mirrorBytes(folderBytes("D:/backup"), replica);
  if (!report.ok) console.error(report.stopped, report.failures, report.check?.problems);
} finally {
  await replica.close();
}
```

- **The host.** `sshBytes` starts the SSH client of the system one time. The host needs a POSIX shell, `sha256sum`, `head` and `find`, and no installed package.
- **The keys.** The SSH client finds its own keys and its own config. The package does not read them, and the client asks no question.
- **A put.** The host reads the bytes again from its disk. The bytes get their name only when their SHA-256 is right.
- **A cut.** The store connects again and starts the operation again, 6 times by default. Then the error has the code `unreachable`. It does not send a blob again that the host already finished.
- **A new start.** `mirrorBytes` and `replicate` copy only what the target does not have. Thus the next run continues after a stop.
- **The order.** The blobs go first and the manifests go last. When a blob fails, the refs and the manifests wait, and `held` has their names.
- **The report.** `mirrorBytes` always gives its report, also after a fault. `failures` has the key, the side, the step and the reason of each fault.
- **The hash check.** At the end, the mirror compares the SHA-256 of each key on the two sides. The SSH host calculates its own hashes.

`compareBytes` does only the hash check. Its result `problems` names each key that is missing, different, bad or unread, with its side.

- `plain: true` is for stores with the plain codec. The check then also compares each blob with its name, so it tells which side is bad.
- `select` gives the keys to copy and to examine. For a store of media documents, leave out the uploads in progress:

```ts
const select = (key: string) => !/^refs\/media\/(owned|parts|uploads)\//.test(key);
await mirrorBytes(media, replica, { select, plain: true });
const { ok, problems } = await compareBytes(media, replica, { select, plain: true });
```

## The telemetry

The folder snapshot, the mirror, the hash check and the SSH store use the OpenTelemetry API. The program registers the providers. With no provider, each signal does nothing.

| Signal | Name | What it tells |
| --- | --- | --- |
| Span | `backup snapshot` | One snapshot of a folder. The attributes `backup.files` and `backup.left_out` have the counts. |
| Span | `backup mirror`, `backup mirror.copy`, `backup compare`, `backup ssh.put` and the other SSH operations | One operation. The attribute `backup.object` has the key. |
| Histogram | `backup.operation.duration` | The seconds of an operation, with `error.type` for a fault. |
| Counter | `backup.bytes`, `backup.keys`, `backup.retries` | The bytes that moved, the keys by result, and the new tries by type of error. |
| Log record | The scope `@mark1russell7/backup` | The end of a mirror, each failure, each new try and each problem of a hash check. |

No metric has the name of a key.
