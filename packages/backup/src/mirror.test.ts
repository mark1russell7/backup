import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import { assertSpansEnded, captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanKind } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BACKUP_METRICS,
  BackupError,
  blobIdOf,
  blobStore,
  type ByteStore,
  compareBytes,
  folderBytes,
  listSnapshots,
  memoryBytes,
  mirrorBytes,
  putChunks,
  readManifest,
  sealCodec,
  snapshotFolder,
  sshBytes,
  verifyManifest,
} from "./index.ts";
import { localHost } from "./ssh-host.testkit.ts";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const collect = async (items: AsyncIterable<string>): Promise<string[]> => {
  const out: string[] = [];
  for await (const item of items) out.push(item);
  return out;
};
/** This function gives a store with some of its methods replaced. */
const with_ = (store: ByteStore, change: Partial<ByteStore>): ByteStore => ({ ...store, ...change });
const filled = async (keys: Record<string, string>, label = "from"): Promise<ByteStore> => {
  const store = memoryBytes(label);
  for (const [key, value] of Object.entries(keys)) await store.put(key, text(value));
  return store;
};
const KEYS = { "blobs/aa/1": "one", "blobs/bb/2": "two", "refs/head": "h", "refs/snapshots/x/1": "m" };

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "backup-mirror-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the mirror of a store", () => {
  it("copies a sealed store to an SSH host with no key, and the copy opens with the key", async () => {
    await writeFile(join(dir, "note.txt"), "a note");
    const codec = await sealCodec(new Uint8Array(32).fill(7));
    const from = folderBytes(join(dir, "sealed"));
    await snapshotFolder(blobStore(from, codec), { root: dir, label: "data", ignore: ["sealed/**"] });
    const to = sshBytes({ host: "replica", root: join(dir, "copy"), start: localHost(dir).start });
    try {
      const first = await mirrorBytes(from, to);
      expect(first).toMatchObject({ ok: true, present: 0, copied: first.keys, check: { ok: true } });
      const second = await mirrorBytes(from, to);
      expect(second).toMatchObject({ ok: true, present: first.keys, copied: 0, copiedBytes: 0 });
      const copy = blobStore(to, codec);
      const [name = ""] = await listSnapshots(copy);
      expect((await verifyManifest(copy, await readManifest(copy, name))).problems).toEqual([]);
    } finally {
      await to.close();
    }
  });

  it("puts the blobs first and the manifests last", async () => {
    const order: string[] = [];
    const to = memoryBytes("to");
    await mirrorBytes(await filled(KEYS), with_(to, { put: async (key, bytes) => (order.push(key), to.put(key, bytes)) }));
    expect(order).toEqual(["blobs/aa/1", "blobs/bb/2", "refs/head", "refs/snapshots/x/1"]);
  });

  it("reports the key that failed, holds the refs back, and copies the rest at the next run", async () => {
    const to = memoryBytes("to");
    const broken = with_(to, {
      put: async (key, bytes) => {
        if (key === "blobs/aa/1") throw new BackupError("store", "the disk is full");
        await to.put(key, bytes);
      },
    });
    const from = await filled(KEYS);
    const report = await mirrorBytes(from, broken);
    expect(report).toMatchObject({ ok: false, copied: 1, held: ["refs/head", "refs/snapshots/x/1"] });
    expect(report.failures).toEqual([{ key: "blobs/aa/1", side: "to", step: "write", code: "store", message: "the disk is full" }]);
    expect(report.check?.problems).toContainEqual({ key: "blobs/aa/1", state: "missing", side: "to" });
    expect(await mirrorBytes(from, to)).toMatchObject({ ok: true, present: 1, copied: 3 });
  });

  it("stops at a target that does not answer, and still gives its report", async () => {
    let tries = 0;
    const to = with_(memoryBytes("to"), {
      put: async () => {
        tries += 1;
        throw new BackupError("unreachable", "the connection ended");
      },
    });
    const report = await mirrorBytes(await filled(KEYS), to);
    expect(tries).toBe(1);
    expect(report).toMatchObject({ ok: false, stopped: "to does not answer", copied: 0, held: ["blobs/bb/2", "refs/head", "refs/snapshots/x/1"] });
    expect(report.check).toBeUndefined();
  });

  it("stops after a count of failures one after the other, at a failed list and at the signal", async () => {
    const many = await filled(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`blobs/aa/${i}`, String(i)])));
    const full = with_(memoryBytes("to"), { put: () => Promise.reject(new Error("full")) });
    expect(await mirrorBytes(many, full, { stopAfter: 3 })).toMatchObject({ ok: false, stopped: "3 copies failed one after the other", failures: { length: 3 }, held: { length: 6 } });
    const dark = with_(memoryBytes("to"), {
      // eslint-disable-next-line require-yield
      async *keys() {
        throw new BackupError("unreachable", "no host");
      },
    });
    expect(await mirrorBytes(many, dark)).toMatchObject({ ok: false, stopped: "the list of to failed", failures: [{ key: "", side: "to", step: "list", code: "unreachable" }] });
    const abort = new AbortController();
    const report = await mirrorBytes(many, memoryBytes("to"), { signal: abort.signal, onProgress: ({ done }) => done === 4 && abort.abort() });
    expect(report).toMatchObject({ ok: false, copied: 4, stopped: "the caller stopped the mirror", held: { length: 5 } });
  });

  it("copies a ref with new bytes again, and never writes over a blob: it reports the difference", async () => {
    const from = await filled(KEYS);
    const to = await filled({ ...KEYS, "refs/head": "old", "blobs/aa/1": "damaged" }, "to");
    const report = await mirrorBytes(from, to);
    expect(report).toMatchObject({ ok: false, copied: 1, present: 3 });
    expect(report.check?.problems).toEqual([{ key: "blobs/aa/1", state: "different" }]);
    expect(await to.get("refs/head")).toEqual(text("h"));
    expect(await to.get("blobs/aa/1")).toEqual(text("damaged"));
  });

  it("gives no byte to a target that the gate refuses", async () => {
    const to = memoryBytes("to");
    await expect(mirrorBytes(await filled(KEYS), to, { admit: () => Promise.reject(new Error("bad memory")) })).rejects.toThrow("bad memory");
    expect(await collect(to.keys(""))).toEqual([]);
  });

  it("ends with the same store after a run with random faults and a run without", async () => {
    const key = fc.tuple(fc.constantFrom("blobs/aa", "refs", "refs/snapshots/x"), fc.nat(9)).map(([folder, n]) => `${folder}/${n}`);
    await fc.assert(
      fc.asyncProperty(fc.dictionary(key, fc.string({ maxLength: 4 })), fc.array(fc.boolean(), { minLength: 30, maxLength: 30 }), async (keys, faults) => {
        const from = await filled(keys);
        const to = memoryBytes("to");
        let puts = 0;
        const report = await mirrorBytes(from, with_(to, { put: async (at, bytes) => (faults[puts++] === true ? Promise.reject(new Error("cut")) : to.put(at, bytes)) }));
        const have = await collect(to.keys(""));
        // The report names each key that is not on the target.
        expect([...report.failures.map((failure) => failure.key), ...report.held].sort()).toEqual(Object.keys(keys).filter((each) => !have.includes(each)).sort());
        // A manifest on the target has all its blobs.
        if (have.some((each) => each.startsWith("refs/"))) expect(have.filter((each) => each.startsWith("blobs/"))).toEqual(await collect(from.keys("blobs/")));
        expect(await mirrorBytes(from, to)).toMatchObject({ ok: true });
        expect((await compareBytes(from, to)).ok).toBe(true);
      }),
      { seed: seedOf("mirror with faults"), numRuns: 60 },
    );
  });
});

describe("the hash check of two copies", () => {
  /** The keys that a media store writes: complete files, and uploads in progress. */
  const isStored = (key: string): boolean => !/^refs\/media\/(owned|parts|uploads)\//.test(key);

  it("finds each blob of a media store in the two copies, and fails when one copy loses or damages a blob", async () => {
    const paths = { from: join(dir, "media"), to: join(dir, "copy") };
    const from = folderBytes(paths.from);
    const blobs = blobStore(from);
    const ids: string[] = [];
    for (const [i, name] of ["photo", "sound"].entries()) {
      const bytes = Uint8Array.from({ length: 5000 }, (_, at) => (at * (i + 1)) % 251);
      const stored = await putChunks(blobs, [bytes], 2048);
      ids.push(...stored.chunks.map(({ id }) => id));
      await blobs.refs.put(`media/files/${stored.id}`, text(JSON.stringify(stored)));
      await blobs.refs.put(`media/docs/${name}`, text(stored.id));
    }
    await blobs.refs.put("media/owned/x/me/upload", text("open"));
    const to = folderBytes(paths.to);
    const options = { select: isStored, plain: true };
    expect(await mirrorBytes(from, to, options)).toMatchObject({ ok: true, copied: 10 });
    expect(await collect(to.keys("refs/media/owned/"))).toEqual([]);
    expect(await compareBytes(from, to, options)).toMatchObject({ ok: true, keys: 10, same: 10 });

    const key = await blobs.keyOf(ids[0] ?? "");
    const good = (await from.get(key)) ?? text("");
    for (const side of ["from", "to"] as const) {
      await unlink(join(paths[side], key));
      expect(await compareBytes(from, to, options)).toMatchObject({ ok: false, problems: [{ key, state: "missing", side }] });
      await writeFile(join(paths[side], key), text("damaged"));
      expect(await compareBytes(from, to, options)).toMatchObject({ ok: false, problems: [{ key, state: "bad", side }] });
      await writeFile(join(paths[side], key), good);
    }
    expect((await compareBytes(from, to, options)).ok).toBe(true);
  });

  it("accepts an old key of the target only with extra", async () => {
    const from = await filled({ "blobs/aa/1": "one" });
    const to = await filled({ "blobs/aa/1": "one", "blobs/aa/0": "old" }, "to");
    expect((await compareBytes(from, to)).problems).toEqual([{ key: "blobs/aa/0", state: "missing", side: "from" }]);
    expect(await compareBytes(from, to, { extra: true })).toMatchObject({ ok: true, keys: 1 });
    expect(await mirrorBytes(from, to)).toMatchObject({ ok: true, extra: 1 });
  });

  it("asks a host that does not answer one time, and marks each later key as unread", async () => {
    let asked = 0;
    const to = with_(await filled(KEYS, "to"), {
      sha256: async () => {
        asked += 1;
        throw new BackupError("unreachable", "no host");
      },
    });
    const report = await compareBytes(await filled(KEYS), to);
    expect(asked).toBe(1);
    expect(report.problems.map(({ key, state, side }) => ({ key, state, side }))).toEqual(Object.keys(KEYS).map((key) => ({ key, state: "unread", side: "to" })));
  });

  it("uses the hash of the store and reads no bytes of it", async () => {
    const to = await filled(KEYS, "to");
    const hashed = with_(to, { sha256: async (key) => blobIdOf((await to.get(key)) ?? text("")), get: () => Promise.reject(new Error("read")) });
    expect((await compareBytes(await filled(KEYS), hashed)).ok).toBe(true);
  });
});

describe("the telemetry", () => {
  const capture = captureTelemetry();
  let unregister: () => void = () => undefined;
  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    unregister = capture.register();
  });
  afterAll(async () => {
    unregister();
    context.disable();
    await capture.shutdown();
  });
  beforeEach(() => capture.reset());

  it("gives one trace with a span for each copy and each call of the host, the metrics, and a record of the end", async () => {
    const to = sshBytes({ host: "replica", root: join(dir, "copy"), start: localHost(dir).start });
    await mirrorBytes(await filled(KEYS), to);
    await to.close();
    const spans = await capture.spans();
    const root = spans.find((span) => span.name === "backup mirror");
    expect(root?.attributes).toMatchObject({ "backup.copied": 4, "backup.ok": true });
    expect(new Set(spans.map((span) => span.spanContext().traceId)).size).toBe(1);
    const count = (name: string): number => spans.filter((span) => span.name === name).length;
    expect([count("backup mirror.copy"), count("backup ssh.put"), count("backup ssh.connect"), count("backup ssh.sha256")]).toEqual([4, 4, 1, 4]);
    expect(spans.find((span) => span.name === "backup ssh.put")?.kind).toBe(SpanKind.CLIENT);
    assertSpansEnded(capture);
    const points = await capture.metricPoints();
    for (const name of [BACKUP_METRICS.duration, BACKUP_METRICS.bytes, BACKUP_METRICS.keys]) expect(points.map((point) => point.name)).toContain(name);
    // No name of an object goes to a metric.
    expect(JSON.stringify(points)).not.toContain("blobs/");
    const [record] = await capture.logRecords();
    expect(record).toMatchObject({ body: "the mirror is complete" });
    expect(record?.spanContext?.traceId).toBe(root?.spanContext().traceId);
  });

  it("records each problem of a hash check one time, and a host that does not answer only one time", async () => {
    const from = await filled(KEYS);
    await compareBytes(from, await filled({ ...KEYS, "refs/head": "old" }, "to"));
    expect((await capture.logRecords()).map((record) => record.body)).toEqual(["the hash check found a problem", "the two sides do not have the same bytes"]);
    await capture.reset();
    const silent = with_(await filled(KEYS, "to"), { sha256: () => Promise.reject(new BackupError("unreachable", "no host")) });
    expect((await compareBytes(from, silent)).problems).toHaveLength(4);
    expect(await capture.logRecords()).toHaveLength(2);
  });

  it("records each new try and each failure in the trace", async () => {
    let starts = 0;
    const local = localHost(dir);
    const to = sshBytes({ host: "replica", root: "copy", backoffMs: 1, start: (command, args) => local.start(command, starts++ === 0 ? ["exit 255"] : args) });
    const from = with_(await filled(KEYS), { get: (key) => (key === "blobs/aa/1" ? Promise.reject(new Error("a bad sector")) : Promise.resolve(text("x"))) });
    const report = await mirrorBytes(from, to, { check: "none" });
    await to.close();
    expect(report.failures).toMatchObject([{ key: "blobs/aa/1", side: "from", step: "read", message: "a bad sector" }]);
    const bodies = (await capture.logRecords()).map((record) => record.body);
    expect(bodies).toEqual(["ssh.keys starts again after a fault", "mirror.copy failed", "the mirror is not complete"]);
    const points = await capture.metricPoints();
    expect(points.find((point) => point.name === BACKUP_METRICS.retries)?.attributes).toMatchObject({ "backup.operation": "ssh.keys", "error.type": "unreachable" });
    assertSpansEnded(capture);
  });
});
