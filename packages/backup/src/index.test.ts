import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSpansEnded, captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BackupError,
  blobIdOf,
  blobStore,
  type ByteStore,
  chunkIds,
  fixedChunks,
  folderBytes,
  isBlobId,
  isEntryPath,
  isStoreKey,
  listSnapshots,
  manifestBytes,
  memoryBytes,
  parseManifest,
  putChunks,
  readChunks,
  parseListAnswer,
  readManifest,
  replicate,
  restoreFiles,
  s3Bytes,
  sealCodec,
  sshBytes,
  snapshotFolder,
  snapshotName,
  verifyManifest,
} from "./index.ts";
import { s3Model } from "./s3-model.testkit.ts";
import { localHost } from "./ssh-host.testkit.ts";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const collect = async <T>(items: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};
const secret = (seed: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => (seed * 31 + i) & 0xff);
// The SHA-256 of "abc" (FIPS 180-2).
const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

let dir = "";
/** The stores with a connection: each test closes its own. */
const connected: { close(): Promise<void> }[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "backup-test-"));
});
afterEach(async () => {
  for (const store of connected.splice(0)) await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("the ids and the keys", () => {
  it("gives the SHA-256 of the bytes as the id, and reads only the form of an id", () => {
    expect(blobIdOf(text("abc"))).toBe(ABC);
    expect(isBlobId(ABC)).toBe(true);
    expect(isBlobId(ABC.toUpperCase())).toBe(false);
    expect(isBlobId(ABC.slice(1))).toBe(false);
  });

  it("takes only keys that are safe relative paths and safe object keys", () => {
    expect(isStoreKey("blobs/ab/abc")).toBe(true);
    for (const bad of ["", "a//b", "../a", "a/./b", "a\\b", "C:/a", "a b", "/a", "a/", "a:b"]) expect(isStoreKey(bad), bad).toBe(false);
  });
});

const S3 = { endpoint: "https://s3.example.test", bucket: "backup-test", region: "us-west-004", credentials: { accessKeyId: "AKIDTEST", secretAccessKey: "secret-test" } };
const s3Store = (pageSize = 1000): ByteStore => {
  const model = s3Model(S3.endpoint, S3.bucket, S3.region, S3.credentials);
  return s3Bytes({ ...S3, fetch: model.fetch, now: () => Date.UTC(2026, 10, 29, 3, 0, 0), pageSize, prefix: "app/files" });
};

const sshStore = (): ByteStore => {
  const store = sshBytes({ host: "replica", root: join(dir, "store"), start: localHost(dir).start });
  connected.push(store);
  return store;
};

const byteStores: [string, () => ByteStore][] = [
  ["memory", () => memoryBytes()],
  ["folder", () => folderBytes(join(dir, "store"))],
  ["S3 API (a model of a bucket, pages of 1 key)", () => s3Store(1)],
  ["SSH host (a local shell)", sshStore],
];

describe.each(byteStores)("the byte store of the %s", (_, make) => {
  it("keeps, gives, lists and removes bytes by key", async () => {
    const store = make();
    expect(await store.get("refs/a")).toBeUndefined();
    expect(await collect(store.keys("refs/"))).toEqual([]);
    await store.put("refs/b", text("2"));
    await store.put("refs/a", text("1"));
    await store.put("blobs/ab/abc", text("3"));
    await store.put("refs/a", text("one"));
    expect(await store.get("refs/a")).toEqual(text("one"));
    expect(await store.has("refs/b")).toBe(true);
    expect(await collect(store.keys("refs/"))).toEqual(["refs/a", "refs/b"]);
    // A prefix that ends inside a name.
    expect(await collect(store.keys("blobs/a"))).toEqual(["blobs/ab/abc"]);
    expect(await store.delete("refs/a")).toBe(true);
    expect(await store.delete("refs/a")).toBe(false);
    expect(await store.has("refs/a")).toBe(false);
  });

  it("refuses a bad key with the code bad-key", async () => {
    const store = make();
    await expect(store.put("../x", text("1"))).rejects.toMatchObject({ code: "bad-key" });
    await expect(store.get("a//b")).rejects.toBeInstanceOf(BackupError);
  });
});

describe("the byte store of a folder", () => {
  it("lists no temporary file of a put", async () => {
    const root = join(dir, "store");
    const store = folderBytes(root);
    await store.put("refs/a", text("1"));
    await mkdir(join(root, ".tmp"), { recursive: true });
    await writeFile(join(root, ".tmp", "x.part"), "part");
    expect(await collect(store.keys(""))).toEqual(["refs/a"]);
  });
});

describe("the blob store", () => {
  it("keeps a blob one time, gives it back and checks it", async () => {
    const bytes = memoryBytes();
    const store = blobStore(bytes);
    expect(await store.put(text("abc"))).toEqual({ id: ABC, added: true });
    expect(await store.put(text("abc"))).toEqual({ id: ABC, added: false });
    expect(await store.keyOf(ABC)).toBe(`blobs/ba/${ABC}`);
    expect(await store.get(ABC)).toEqual(text("abc"));
    expect(await store.check(ABC)).toBe("ok");
    expect(await collect(store.blobKeys())).toEqual([`blobs/ba/${ABC}`]);
    await bytes.put(`blobs/ba/${ABC}`, text("abd"));
    expect(await store.check(ABC)).toBe("bad");
    await expect(store.get(ABC)).rejects.toMatchObject({ code: "bad-hash" });
    expect(await store.delete(ABC)).toBe(true);
    expect(await store.check(ABC)).toBe("missing");
    await expect(store.has("not-an-id")).rejects.toMatchObject({ code: "bad-id" });
  });

  it("keeps refs by name", async () => {
    const store = blobStore(memoryBytes());
    await store.refs.put("snapshots/x/1", text("m1"));
    await store.refs.put("snapshots/y/2", text("m2"));
    expect(await store.refs.get("snapshots/x/1")).toEqual(text("m1"));
    expect(await collect(store.refs.names("snapshots/x/"))).toEqual(["snapshots/x/1"]);
    expect(await store.refs.delete("snapshots/x/1")).toBe(true);
  });
});

describe("the sealed codec", () => {
  it("keeps no plain byte and no id on the byte store, and opens only with its key", async () => {
    const bytes = memoryBytes();
    const store = blobStore(bytes, await sealCodec(secret(1)));
    const plain = text("the uploaded file of a person");
    const { id } = await store.put(plain);
    await store.refs.put("snapshots/x/1", text("manifest"));
    const keys = await collect(bytes.keys(""));
    expect(keys.some((key) => key.includes(id))).toBe(false);
    const sealed = await bytes.get(await store.keyOf(id));
    expect(sealed).toBeDefined();
    expect(Buffer.from(sealed!).includes(Buffer.from(plain))).toBe(false);
    expect([...sealed!.subarray(0, 4)]).toEqual([0x42, 0x4b, 0x53, 0x31]);
    expect(sealed!.length).toBe(plain.length + 4 + 12 + 16);
    expect(await store.get(id)).toEqual(plain);
    expect(await store.refs.get("snapshots/x/1")).toEqual(text("manifest"));

    // The same bytes under another key: the additional data does not match.
    await bytes.put("refs/snapshots/x/2", (await bytes.get("refs/snapshots/x/1"))!);
    await expect(store.refs.get("snapshots/x/2")).rejects.toMatchObject({ code: "bad-seal" });

    // Another key reads other names, and sealed bytes do not open under it.
    const other = blobStore(bytes, await sealCodec(secret(2)));
    expect(await other.has(id)).toBe(false);
    await expect(other.refs.get("snapshots/x/1")).rejects.toMatchObject({ code: "bad-seal" });

    // A changed byte.
    const changed = sealed!.slice();
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
    await bytes.put(await store.keyOf(id), changed);
    expect(await store.check(id)).toBe("bad");
    await bytes.put(await store.keyOf(id), text("short"));
    expect(await store.check(id)).toBe("bad");
  });

  it("refuses a key that does not have 32 bytes", async () => {
    await expect(sealCodec(new Uint8Array(16))).rejects.toMatchObject({ code: "bad-secret" });
  });
});

describe("the chunks of a file", () => {
  it("cuts parts of any size into chunks of the fixed size", async () => {
    const all = Uint8Array.from({ length: 23 }, (_, i) => i);
    for (const cuts of [[23], [1, 22], [5, 5, 5, 8], [0, 10, 0, 13], [7, 7, 7, 2]]) {
      const parts: Uint8Array[] = [];
      let at = 0;
      for (const n of cuts) {
        parts.push(all.subarray(at, at + n));
        at += n;
      }
      const chunks = await collect(fixedChunks(parts, 7));
      expect(chunks.map((c) => c.length), String(cuts)).toEqual([7, 7, 7, 2]);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(all));
    }
    expect(await collect(fixedChunks([], 7))).toEqual([]);
    await expect(collect(fixedChunks([all], 0))).rejects.toBeInstanceOf(RangeError);
  });

  it("keeps a file as chunks with the SHA-256 of all its bytes, and reads it back with a check", async () => {
    const store = blobStore(memoryBytes());
    const data = Uint8Array.from({ length: 50 }, (_, i) => i % 10);
    const put = await putChunks(store, [data], 10);
    expect(put.id).toBe(blobIdOf(data));
    expect(put.chunks.length).toBe(5);
    // The 5 chunks have equal bytes, so the store keeps one blob.
    expect(put.addedChunks).toBe(1);
    expect(Buffer.concat(await collect(readChunks(store, put)))).toEqual(Buffer.from(data));
    await expect(collect(readChunks(store, { ...put, id: ABC }))).rejects.toMatchObject({ code: "bad-hash" });
    await expect(collect(readChunks(store, { ...put, size: 49 }))).rejects.toMatchObject({ code: "bad-hash" });
    await store.delete(put.chunks[0]!.id);
    await expect(collect(readChunks(store, put))).rejects.toMatchObject({ code: "missing" });

    const empty = await putChunks(store, [], 10);
    expect(empty).toMatchObject({ id: blobIdOf(new Uint8Array(0)), size: 0, chunks: [] });
    expect(await collect(readChunks(store, empty))).toEqual([]);
  });
});

describe("the manifest", () => {
  it("names a snapshot by its label and its time, with no character that a folder refuses", () => {
    expect(snapshotName("app-files", "2026-11-28T03:00:00.000Z")).toBe("snapshots/app-files/20261128T030000.000Z");
    expect(() => snapshotName("Bad Label", "2026-11-28T03:00:00Z")).toThrow(BackupError);
    expect(() => snapshotName("ok", "yesterday")).toThrow(BackupError);
  });

  it("refuses a manifest of a bad form, and an unsafe path", () => {
    const good = { format: "backup-manifest/1", at: "2026-11-28T03:00:00Z", label: "x", files: [{ path: "a/b.txt", id: ABC, size: 3, chunks: [{ id: ABC, size: 3 }] }] };
    expect(parseManifest(good)).toBe(good);
    for (const bad of [
      null,
      { ...good, format: "other" },
      { ...good, at: "now" },
      { ...good, files: [{ ...good.files[0], path: "../x" }] },
      { ...good, files: [{ ...good.files[0], size: 4 }] },
      { ...good, files: [{ ...good.files[0], chunks: [{ id: "x", size: 3 }] }] },
    ]) {
      expect(() => parseManifest(bad)).toThrow(BackupError);
    }
    for (const path of ["a", "a/b", ".hidden/x"]) expect(isEntryPath(path)).toBe(true);
    for (const path of ["", "/a", "a/../b", "a\\b", "C:/x", "a//b"]) expect(isEntryPath(path), path).toBe(false);
  });
});

describe("a snapshot of a folder", () => {
  const source = async (): Promise<string> => {
    const root = join(dir, "source");
    await mkdir(join(root, "sub"), { recursive: true });
    await writeFile(join(root, "a.txt"), "alpha");
    await writeFile(join(root, "sub", "b.bin"), Buffer.alloc(25, 7));
    await writeFile(join(root, "empty"), "");
    return root;
  };
  /** Each path under a folder, from a directory read of the test. It follows no link. */
  const pathsOf = async (folder: string, prefix = ""): Promise<string[]> => {
    const lists = (await readdir(folder, { withFileTypes: true })).map(async (entry) => [prefix + entry.name, ...(entry.isDirectory() ? await pathsOf(join(folder, entry.name), `${prefix}${entry.name}/`) : [])]);
    return (await Promise.all(lists)).flat();
  };

  it("copies each file, checks the copy, and restores the same bytes", async () => {
    const root = await source();
    const store = blobStore(folderBytes(join(dir, "store")));
    const first = await snapshotFolder(store, { root, label: "site", at: new Date("2026-11-28T03:00:00Z"), chunkBytes: 10 });
    expect(first.name).toBe("snapshots/site/20261128T030000.000Z");
    expect(first.manifest.files.map((f) => f.path)).toEqual(["a.txt", "empty", "sub/b.bin"]);
    expect(first.bytes).toBe(30);
    expect(await readManifest(store, first.name)).toEqual(first.manifest);
    expect(await verifyManifest(store, first.manifest)).toMatchObject({ files: 3, problems: [] });

    // A second snapshot of the same files adds no chunk.
    const second = await snapshotFolder(store, { root, label: "site", at: new Date("2026-11-29T03:00:00Z"), chunkBytes: 10 });
    expect(second.addedChunks).toBe(0);
    expect(await listSnapshots(store, "site")).toEqual([first.name, second.name]);
    expect(chunkIds([first.manifest, second.manifest]).size).toBe(first.manifest.files.flatMap((f) => f.chunks).length - 1);

    const out = join(dir, "out");
    expect(await restoreFiles(store, first.manifest, { folder: out })).toBe(3);
    expect(await readFile(join(out, "a.txt"), "utf8")).toBe("alpha");
    expect(await readFile(join(out, "sub", "b.bin"))).toEqual(Buffer.alloc(25, 7));
    expect(await readFile(join(out, "empty"))).toEqual(Buffer.alloc(0));
    expect(await restoreFiles(store, first.manifest, { folder: join(dir, "one"), select: (f) => f.path === "a.txt" })).toBe(1);
  });

  it("copies each file of .git and node_modules, and names each path that it leaves out", async () => {
    const root = await source();
    for (const folder of [".git/refs/heads", "node_modules/p", "sub/.git", "sub/node_modules/q", "none/below"]) await mkdir(join(root, folder), { recursive: true });
    for (const file of [".git/HEAD", "node_modules/p/i.js", "sub/.git/config", "sub/node_modules/q/i.js"]) await writeFile(join(root, file), file);
    // A junction needs no special right on Windows
    await symlink(join(root, "sub"), join(root, "node_modules", "link"), "junction");
    const store = blobStore(folderBytes(join(dir, "store")));
    const { name, manifest } = await snapshotFolder(store, { root, label: "site" });
    expect(manifest.files.map((f) => f.path)).toEqual([".git/HEAD", "a.txt", "empty", "node_modules/p/i.js", "sub/.git/config", "sub/b.bin", "sub/node_modules/q/i.js"]);
    expect(manifest.leftOut).toEqual([
      { path: ".git/refs/heads", kind: "directory" },
      { path: "node_modules/link", kind: "symlink" },
      { path: "none/below", kind: "directory" },
    ]);
    // The record is in the store, and each path of the folder is in one of the two lists
    expect((await readManifest(store, name)).leftOut).toEqual(manifest.leftOut);
    const named = [...manifest.files, ...manifest.leftOut!].map((one) => one.path);
    const all = await pathsOf(root);
    expect(all).toHaveLength(19);
    for (const path of all) {
      expect([path, named.some((one) => one === path || one.startsWith(`${path}/`))]).toEqual([path, true]);
    }
  });

  it("leaves out the files of ignore, and names a link also when the root is a link", async () => {
    const root = await source();
    await mkdir(join(root, "node_modules"));
    await writeFile(join(root, "node_modules", "i.js"), "x");
    await symlink(join(root, "sub"), join(root, "link"), "junction");
    await symlink(root, join(dir, "root-link"), "junction");
    const store = blobStore(folderBytes(join(dir, "store")));
    const { manifest } = await snapshotFolder(store, { root: join(dir, "root-link"), label: "site", ignore: ["**/node_modules/**"] });
    expect(manifest.files.map((f) => f.path)).toEqual(["a.txt", "empty", "sub/b.bin"]);
    expect(manifest.leftOut).toEqual([{ path: "link", kind: "symlink" }]);
  });

  it("reads an absolute glob in the same way for the files and for the left-out paths, also with a root link", async () => {
    const root = await source();
    await mkdir(join(root, "skip"));
    await symlink(join(root, "sub"), join(root, "skip", "link"), "junction");
    await symlink(join(root, "sub"), join(root, "sub", "link"), "junction");
    const linked = join(dir, "root-link");
    await symlink(root, linked, "junction");
    const store = blobStore(folderBytes(join(dir, "store")));
    const { manifest } = await snapshotFolder(store, { root: linked, label: "site", include: [join(linked, "**/*")], ignore: [join(linked, "skip/**")] });
    expect(manifest.files.map((f) => f.path)).toEqual(["a.txt", "empty", "sub/b.bin"]);
    expect(manifest.leftOut).toEqual([{ path: "sub/link", kind: "symlink" }]);
  });

  it("names a folder with only ignored files, and leaves a path of a later moment out of the two lists", async () => {
    const root = await source();
    await mkdir(join(root, "logs"));
    await writeFile(join(root, "logs", "x.log"), "x");
    const bytes = folderBytes(join(dir, "store"));
    let late = false;
    const slow: ByteStore = {
      ...bytes,
      put: async (key, value) => {
        if (!late) await symlink(join(root, "sub"), join(root, "late"), "junction");
        late = true;
        return bytes.put(key, value);
      },
    };
    const { manifest } = await snapshotFolder(blobStore(slow), { root, label: "site", ignore: ["**/*.log"] });
    expect(late).toBe(true);
    expect(manifest.files.map((f) => f.path)).toEqual(["a.txt", "empty", "sub/b.bin"]);
    expect(manifest.leftOut).toEqual([{ path: "logs", kind: "directory" }]);
  });

  it.skipIf(process.platform === "win32")("names a socket, and a link with a name that no file of a manifest can have", async () => {
    const root = await source();
    await symlink("a.txt", join(root, "a:b"));
    const server = createServer();
    await new Promise<void>((done) => server.listen(join(root, "s"), done));
    try {
      const { manifest } = await snapshotFolder(blobStore(folderBytes(join(dir, "store"))), { root, label: "site" });
      expect(manifest.leftOut).toEqual([
        { path: "a:b", kind: "symlink" },
        { path: "s", kind: "other" },
      ]);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("gives a span with the count of the files and of the left-out paths", async () => {
    const capture = captureTelemetry();
    const unregister = capture.register();
    try {
      const root = await source();
      await mkdir(join(root, "none"));
      await snapshotFolder(blobStore(folderBytes(join(dir, "store"))), { root, label: "site" });
      const span = (await capture.spans()).find((one) => one.name === "backup snapshot");
      expect(span?.attributes).toMatchObject({ "backup.label": "site", "backup.files": 3, "backup.left_out": 1 });
      assertSpansEnded(capture);
    } finally {
      unregister();
      await capture.shutdown();
    }
  });

  it("gives a manifest with no leftOut field for a folder of files, and refuses a bad list", async () => {
    const store = blobStore(folderBytes(join(dir, "store")));
    const { manifest } = await snapshotFolder(store, { root: await source(), label: "site" });
    expect(Object.keys(manifest).sort()).toEqual(["at", "files", "format", "label"]);
    expect(parseManifest({ ...manifest, leftOut: [{ path: "l", kind: "symlink" }] })).toMatchObject({ leftOut: [{ path: "l" }] });
    for (const leftOut of [null, {}, [null], [{ kind: "symlink" }], [{ path: "", kind: "symlink" }], [{ path: "../l", kind: "symlink" }], [{ path: "/l", kind: "symlink" }], [{ path: "l", kind: "file" }], [{ path: "l", kind: "other" }, { path: "l", kind: "other" }], [{ path: "m", kind: "other" }, { path: "l", kind: "other" }]]) expect(() => parseManifest({ ...manifest, leftOut })).toThrow(BackupError);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("stops at a folder that is not readable, and keeps no manifest", async () => {
    const root = await source();
    const store = blobStore(folderBytes(join(dir, "store")));
    await chmod(join(root, "sub"), 0);
    try {
      await expect(snapshotFolder(store, { root, label: "site" })).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(join(root, "sub"), 0o700);
    }
    expect(await listSnapshots(store)).toEqual([]);
  });

  it("tells each chunk that is missing or bad, and restores no file from a bad chunk", async () => {
    const root = await source();
    const bytes = folderBytes(join(dir, "store"));
    const store = blobStore(bytes);
    const { manifest } = await snapshotFolder(store, { root, label: "site", chunkBytes: 10 });
    const alpha = manifest.files.find((f) => f.path === "a.txt")!.chunks[0]!.id;
    const seven = manifest.files.find((f) => f.path === "sub/b.bin")!.chunks[0]!.id;
    await bytes.put(await store.keyOf(alpha), text("alpha!"));
    await store.delete(seven);
    const shallow = await verifyManifest(store, manifest, { deep: false });
    expect(shallow.problems).toEqual([
      { path: "sub/b.bin", chunk: seven, state: "missing" },
      { path: "sub/b.bin", chunk: seven, state: "missing" },
    ]);
    const deep = await verifyManifest(store, manifest);
    expect(deep.problems.map((p) => [p.path, p.state])).toEqual([["a.txt", "bad"], ["sub/b.bin", "missing"], ["sub/b.bin", "missing"]]);
    const out = join(dir, "out");
    await expect(restoreFiles(store, manifest, { folder: out, select: (f) => f.path === "a.txt" })).rejects.toMatchObject({ code: "bad-hash" });
    await expect(readFile(join(out, "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("the replication to a second store", () => {
  it("copies the chunks and then the manifests to a sealed store, one time", async () => {
    const root = join(dir, "source");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "f"), "file one");
    const local = blobStore(folderBytes(join(dir, "local")));
    const remoteBytes = memoryBytes("remote");
    const remote = blobStore(remoteBytes, await sealCodec(secret(3)));
    const first = await snapshotFolder(local, { root, label: "site", at: new Date("2026-11-28T03:00:00Z") });
    expect(await replicate(local, remote)).toEqual({ snapshots: [first.name], chunks: 1, bytes: 8 });
    expect(await replicate(local, remote)).toEqual({ snapshots: [], chunks: 0, bytes: 0 });

    await writeFile(join(root, "g"), "file two");
    const second = await snapshotFolder(local, { root, label: "site", at: new Date("2026-11-29T03:00:00Z") });
    expect(await replicate(local, remote, { label: "site" })).toEqual({ snapshots: [second.name], chunks: 1, bytes: 8 });

    const manifest = await readManifest(remote, second.name);
    expect(manifestBytes(manifest)).toEqual(manifestBytes(second.manifest));
    expect(await verifyManifest(remote, manifest)).toMatchObject({ problems: [] });
    expect(await restoreFiles(remote, manifest, { folder: join(dir, "back") })).toBe(2);
    expect(await readFile(join(dir, "back", "g"), "utf8")).toBe("file two");
  });

  it("stops with the code missing when the first store lacks a chunk, and copies no manifest of it", async () => {
    const root = join(dir, "source");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "f"), "file one");
    const local = blobStore(memoryBytes());
    const remote = blobStore(memoryBytes());
    const { manifest, name } = await snapshotFolder(local, { root, label: "site" });
    await local.delete(manifest.files[0]!.chunks[0]!.id);
    await expect(replicate(local, remote)).rejects.toMatchObject({ code: "missing" });
    expect(await listSnapshots(remote)).toEqual([]);
    expect(await remote.refs.get(name)).toBeUndefined();
  });
});

describe("the gate of a target store", () => {
  /** A store that records each call of a method of its byte store. */
  const watched = (label: string): { readonly calls: string[]; readonly bytes: ByteStore } => {
    const calls: string[] = [];
    const bytes = new Proxy(memoryBytes(label), {
      get(target, name) {
        const value: unknown = Reflect.get(target, name);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          calls.push(String(name));
          return Reflect.apply(value, target, args);
        };
      },
    });
    return { calls, bytes };
  };
  const refused = Object.assign(new Error("the host has machine check lines"), { code: "HOST_REFUSED" });

  it("copies nothing to a refused store, does not read it, and gives the error of the gate", async () => {
    const root = join(dir, "source");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "f"), "file one");
    const local = blobStore(memoryBytes());
    await snapshotFolder(local, { root, label: "site" });
    const { calls, bytes } = watched("host-b");
    const target = blobStore(bytes);
    const asked: string[] = [];
    const admit = async (name: string): Promise<void> => {
      asked.push(name);
      throw refused;
    };
    await expect(replicate(local, target, { admit })).rejects.toBe(refused);
    await expect(snapshotFolder(target, { root, label: "site", admit })).rejects.toBe(refused);
    expect(calls).toEqual([]);
    expect(asked).toEqual(["plain:host-b", "plain:host-b"]);
  });

  it("asks one time for each copy, and copies to a store that passes", async () => {
    const root = join(dir, "source");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "f"), "file one");
    await writeFile(join(root, "g"), "file two");
    const asked: string[] = [];
    const admit = (name: string): void => void asked.push(name);
    const local = blobStore(memoryBytes("host-a"));
    const { name } = await snapshotFolder(local, { root, label: "site", admit });
    expect(await replicate(local, blobStore(memoryBytes("host-b")), { admit })).toEqual({ snapshots: [name], chunks: 2, bytes: 16 });
    expect(asked).toEqual(["plain:host-a", "plain:host-b"]);
  });
});

describe("the byte store of the S3 API", () => {
  const make = () => {
    const model = s3Model(S3.endpoint, S3.bucket, S3.region, S3.credentials);
    const store = s3Bytes({ ...S3, fetch: model.fetch, now: () => Date.UTC(2026, 10, 29, 3, 0, 0), prefix: "app/files" });
    return { model, store };
  };

  it("keeps each key under the prefix, with a path-style address and a signature that the bucket accepts", async () => {
    const { model, store } = make();
    await store.put("blobs/ab/a+b", text("1"));
    expect([...model.objects.keys()]).toEqual(["app/files/blobs/ab/a+b"]);
    expect(model.requests[0]).toEqual({ method: "PUT", url: "https://s3.example.test/backup-test/app/files/blobs/ab/a%2Bb" });
    expect(await store.get("blobs/ab/a+b")).toEqual(text("1"));
    expect(store.label).toBe("s3:s3.example.test/backup-test/app/files");
  });

  it("gives the code store for a signature that the bucket refuses, and for an error of the server", async () => {
    const model = s3Model(S3.endpoint, S3.bucket, S3.region, S3.credentials);
    const wrong = s3Bytes({ ...S3, credentials: { accessKeyId: "AKIDTEST", secretAccessKey: "other" }, fetch: model.fetch });
    await expect(wrong.put("refs/a", text("1"))).rejects.toMatchObject({ code: "store", message: expect.stringContaining("HTTP 403 SignatureDoesNotMatch") });
    const { model: down, store } = make();
    down.failWith = 500;
    await expect(store.get("refs/a")).rejects.toMatchObject({ code: "store", message: expect.stringContaining("HTTP 500 InternalError") });
    await expect(collect(store.keys(""))).rejects.toMatchObject({ code: "store" });
  });

  it("leaves out the keys outside the prefix and the keys that are not keys of a byte store", async () => {
    const { model, store } = make();
    model.objects.set("other/x", text("1"));
    model.objects.set("app/files/a b", text("2"));
    model.objects.set("app/files/refs/a", text("3"));
    expect(await collect(store.keys(""))).toEqual(["refs/a"]);
  });

  it("refuses a bad bucket, prefix, endpoint or page size with the code bad-key", () => {
    for (const bad of [{ bucket: "A" }, { prefix: "../x" }, { endpoint: "ftp://x" }, { endpoint: "no address" }, { pageSize: 0 }]) {
      expect(() => s3Bytes({ ...S3, ...bad }), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: "bad-key" }));
    }
  });

  it("reads the keys, the truncation and the token of a list answer, with XML entities", () => {
    const xmlAnswer = "<ListBucketResult><Contents><Key>a&amp;b</Key></Contents><Contents><Key>c</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>t&lt;1</NextContinuationToken></ListBucketResult>";
    expect(parseListAnswer(xmlAnswer)).toEqual({ keys: ["a&b", "c"], next: "t<1" });
    expect(parseListAnswer("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>")).toEqual({ keys: [], next: undefined });
    // An open tag with no close gives no key, and the keys before it stay.
    expect(parseListAnswer("<Contents><Key>a</Key></Contents><Contents><Key>b</Key>").keys).toEqual(["a"]);
  });

  it("reads a hostile answer and a prefix of many slashes in linear time (the class of CodeQL js/polynomial-redos)", async () => {
    const started = performance.now();
    expect(parseListAnswer("<Contents>a".repeat(200_000)).keys).toEqual([]);
    const store = s3Bytes({ ...S3, prefix: `app${"/".repeat(200_000)}` });
    expect(store.label).toBe("s3:s3.example.test/backup-test/app");
    expect(s3Bytes({ ...S3, endpoint: `https://s3.example.test${"/".repeat(200_000)}` }).label).toBe("s3:s3.example.test/backup-test");
    // A quadratic scan of 200 000 open tags takes minutes. A linear one takes milliseconds: the bound is wide for a slow runner.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("keeps a sealed snapshot in the bucket and verifies it", async () => {
    const { store } = make();
    const root = join(dir, "source");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "f"), "file one");
    const remote = blobStore(store, await sealCodec(secret(5)));
    const { manifest } = await snapshotFolder(remote, { root, label: "site", at: new Date("2026-11-29T03:00:00Z") });
    expect(await verifyManifest(remote, manifest)).toMatchObject({ problems: [] });
    expect(await listSnapshots(remote, "site")).toEqual(["snapshots/site/20261129T030000.000Z"]);
  });
});
