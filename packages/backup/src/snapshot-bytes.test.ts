import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BlobStore, blobStore, type ByteStore, folderBytes, isStoreKey, type Manifest, memoryBytes, readManifest, sealCodec, snapshotBytes, snapshotFolder } from "./index.ts";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const keysOf = async (store: ByteStore, prefix = ""): Promise<string[]> => {
  const out: string[] = [];
  for await (const key of store.keys(prefix)) out.push(key);
  return out;
};
const FILES: Readonly<Record<string, Uint8Array>> = {
  "refs/doc.json": text('{"a":1}'),
  "blobs/ab/large": Uint8Array.from({ length: 100 }, (_, i) => i),
  "blobs/ab/empty": new Uint8Array(0),
  "blobs/cd/x": text("x"),
};

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "backup-view-"));
  for (const [path, bytes] of Object.entries({ ...FILES, "a name with spaces.txt": text("hidden") })) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), bytes);
  }
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const snapshotOf = async (store: BlobStore): Promise<Manifest> => {
  const { name } = await snapshotFolder(store, { root: dir, label: "app-files", at: new Date("2026-12-01T03:00:00Z"), chunkBytes: 16 });
  return readManifest(store, name);
};

describe("a snapshot as a byte store", () => {
  it("gives the bytes and the keys that the byte store of the folder gives", async () => {
    const sealed = blobStore(memoryBytes("copy"), await sealCodec(new Uint8Array(32).fill(7)));
    for (const store of [blobStore(memoryBytes()), sealed]) {
      const view = snapshotBytes(store, await snapshotOf(store));
      const folder = folderBytes(dir);
      expect(await keysOf(view)).toEqual(Object.keys(FILES).sort());
      for (const prefix of ["", "blobs/", "blobs/ab/l", "refs/", "none/"]) expect(await keysOf(view, prefix), prefix).toEqual((await keysOf(folder, prefix)).filter(isStoreKey));
      for (const [path, bytes] of Object.entries(FILES)) {
        expect(await view.get(path), path).toEqual(bytes);
        expect(await view.has(path), path).toBe(true);
      }
      expect(await view.get("blobs/ab/none")).toBeUndefined();
      expect(await view.has("blobs/ab/none")).toBe(false);
      expect(view.label).toBe(`snapshot:app-files@2026-12-01T03:00:00.000Z:${store.label}`);
    }
  });

  it("refuses a write and a delete with the code read-only, and a bad key with the code bad-key", async () => {
    const store = blobStore(memoryBytes());
    const view = snapshotBytes(store, await snapshotOf(store));
    await expect(view.put("blobs/cd/x", text("y"))).rejects.toMatchObject({ name: "BackupError", code: "read-only" });
    await expect(view.put("new", text("y"))).rejects.toMatchObject({ code: "read-only" });
    await expect(view.delete("blobs/cd/x")).rejects.toMatchObject({ code: "read-only" });
    expect(await view.get("blobs/cd/x")).toEqual(text("x"));
    for (const bad of ["../x", "a name with spaces.txt", ""]) {
      for (const run of [() => view.get(bad), () => view.has(bad), () => view.put(bad, text("y")), () => view.delete(bad)]) await expect(run(), bad).rejects.toMatchObject({ code: "bad-key" });
    }
  });

  it("gives no bytes from a chunk that is missing or bad", async () => {
    const bytes = memoryBytes();
    const store = blobStore(bytes);
    const manifest = await snapshotOf(store);
    const [first, second] = manifest.files.find((file) => file.path === "blobs/ab/large")!.chunks;
    const view = snapshotBytes(store, manifest);
    await bytes.put(await store.keyOf(second!.id), text("changed"));
    await expect(view.get("blobs/ab/large")).rejects.toMatchObject({ code: "bad-hash" });
    await store.delete(first!.id);
    await expect(view.get("blobs/ab/large")).rejects.toMatchObject({ code: "missing" });
    expect(await view.get("blobs/cd/x")).toEqual(text("x"));
  });

  it("refuses a manifest of a bad form", () => {
    const bad = { format: "backup-manifest/1", at: "2026-12-01T03:00:00Z", label: "app-files", files: [{ path: "../x" }] } as unknown as Manifest;
    expect(() => snapshotBytes(blobStore(memoryBytes()), bad)).toThrow(expect.objectContaining({ code: "bad-manifest" }));
  });

  it("gives the bytes in an array of their own: a change of a result does not change the snapshot", async () => {
    const store = blobStore(memoryBytes());
    const view = snapshotBytes(store, await snapshotOf(store));
    (await view.get("blobs/cd/x"))!.fill(0);
    expect(await view.get("blobs/cd/x")).toEqual(text("x"));
  });
});
