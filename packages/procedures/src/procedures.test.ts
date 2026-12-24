import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackupError, type ByteStore, compareBytes, folderBytes, memoryBytes, mirrorBytes } from "@mark1russell7/backup";
import { createRegistry, invokePath, outputValue } from "@procedures/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupModule, type BackupProceduresOptions, type StoreEntry, storesOf } from "./index.ts";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const start = (): never => {
  throw new Error("no program starts in this test");
};
/** This function gives a caller of the procedures. Each value goes through JSON, as a call over a wire does. */
const callerOf = (options: BackupProceduresOptions) => {
  const registry = createRegistry(backupModule(options));
  return async (name: string, input: unknown): Promise<unknown> => {
    const path = ["backup", name];
    return JSON.parse(JSON.stringify(await outputValue(await invokePath(path, input, { registry }), path))) as unknown;
  };
};
/** This function gives an entry for an open store, and counts its opens and closes. */
const entry = (store: ByteStore, more: Partial<StoreEntry> = {}) => {
  const counts = { opened: 0, closed: 0 };
  const open = (): ByteStore & { close(): Promise<void> } => {
    counts.opened += 1;
    return { ...store, close: async () => void (counts.closed += 1) };
  };
  return { counts, entry: { kind: "memory", ...more, open } satisfies StoreEntry };
};
const filled = async (keys: Record<string, string>, label: string): Promise<ByteStore> => {
  const store = memoryBytes(label);
  for (const [key, value] of Object.entries(keys)) await store.put(key, text(value));
  return store;
};

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "backup-procedures-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the procedures of the backup home", () => {
  it("lists the stores by name, with no path and no host", async () => {
    const stores = storesOf(
      { laptop: { kind: "folder", path: "/secret/place", leaveOut: ["refs/open/"] }, replica: { kind: "ssh", host: "me@hidden", root: "copy", plain: true } },
      { start },
    );
    const out = await callerOf({ stores })("stores", {});
    expect(out).toEqual({
      stores: [
        { name: "laptop", kind: "folder", plain: false, leaveOut: ["refs/open/"] },
        { name: "replica", kind: "ssh", plain: true, leaveOut: [] },
      ],
    });
    expect(JSON.stringify(out)).not.toMatch(/secret|hidden/);
  });

  it("mirrors a store, finds a lost blob, and closes each store that it opened", async () => {
    const from = folderBytes(join(dir, "from"));
    await from.put("blobs/aa/1", text("one"));
    await from.put("refs/open/x", text("open"));
    await from.put("refs/head", text("h"));
    const a = entry(from, { leaveOut: ["refs/open/"] });
    const b = entry(folderBytes(join(dir, "to")));
    const call = callerOf({ stores: { a: a.entry, b: b.entry } });
    expect(await call("mirror", { from: "a", to: "b" })).toMatchObject({ keys: 2, copied: 2, ok: true, success: true, check: { same: 2 } });
    expect(await call("compare", { from: "a", to: "b" })).toMatchObject({ keys: 2, ok: true, success: true });
    await unlink(join(dir, "to", "blobs/aa/1"));
    expect(await call("compare", { from: "a", to: "b" })).toMatchObject({ ok: false, success: false, problems: [{ key: "blobs/aa/1", state: "missing", side: "to" }] });
    expect([a.counts, b.counts]).toEqual([{ opened: 3, closed: 3 }, { opened: 3, closed: 3 }]);
  });

  it("tells which side is bad only when the two stores are plain", async () => {
    const stores = async (plain: boolean) => ({
      a: entry(await filled({ "blobs/aa/1": "one" }, "a"), { plain: true }).entry,
      b: entry(await filled({ "blobs/aa/1": "one" }, "b"), { plain }).entry,
    });
    expect(await callerOf({ stores: await stores(false) })("compare", { from: "a", to: "b" })).toMatchObject({ ok: true });
    expect(await callerOf({ stores: await stores(true) })("compare", { from: "a", to: "b" })).toMatchObject({ problems: [{ state: "bad", side: "from" }, { state: "bad", side: "to" }] });
  });

  it("gives the values of the plain functions", async () => {
    const keys = fc.dictionary(fc.constantFrom("blobs/aa/1", "blobs/aa/2", "refs/a", "refs/snapshots/x/1"), fc.constantFrom("x", "y"));
    await fc.assert(
      fc.asyncProperty(keys, keys, fc.boolean(), async (left, right, extra) => {
        const pair = async () => [await filled(left, "a"), await filled(right, "b")] as const;
        const [a, b] = await pair();
        const call = callerOf({ stores: { a: entry(a).entry, b: entry(b).entry } });
        const { ok, ...compared } = await compareBytes(a, b, { extra });
        expect(await call("compare", { from: "a", to: "b", extra })).toEqual({ ...compared, ok, success: ok });
        const report = await mirrorBytes(...(await pair()));
        expect(await call("mirror", { from: "a", to: "b" })).toEqual({ ...report, success: report.ok });
      }),
      { seed: 1222, numRuns: 60 },
    );
  });

  it("refuses a name that the host does not have, one store for the two sides, and a field that it does not know", async () => {
    const a = entry(memoryBytes("a"));
    const call = callerOf({ stores: { a: a.entry } });
    for (const input of [{ from: "a", to: "c" }, { from: "a", to: "constructor" }, { from: "a", to: "../x" }, { from: "a", to: "a" }, { from: "a", to: "a", path: "/etc" }]) {
      await expect(call("mirror", input)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      await expect(call("compare", input)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(a.counts.opened).toBe(0);
  });

  it("gives no byte to a target that the gate refuses, and closes the stores", async () => {
    const a = entry(await filled({ "blobs/aa/1": "one" }, "a"));
    const target = memoryBytes("b");
    const b = entry(target);
    const call = callerOf({ stores: { a: a.entry, b: b.entry }, admit: (label) => Promise.reject(new Error(`${label} has bad memory`)) });
    await expect(call("mirror", { from: "a", to: "b" })).rejects.toThrow("b has bad memory");
    expect(await target.has("blobs/aa/1")).toBe(false);
    expect([a.counts.closed, b.counts.closed]).toEqual([1, 1]);
  });

  it("gives a report with success false for a host that does not answer, and an error for a check with no list", async () => {
    const a = entry(await filled({ "blobs/aa/1": "one" }, "a"));
    const dark = entry({
      ...memoryBytes("b"),
      // eslint-disable-next-line require-yield
      async *keys() {
        throw new BackupError("unreachable", "no host");
      },
    });
    const call = callerOf({ stores: { a: a.entry, b: dark.entry } });
    expect(await call("mirror", { from: "a", to: "b" })).toMatchObject({ success: false, stopped: "the list of b failed", failures: [{ side: "to", step: "list", code: "unreachable" }] });
    await expect(call("compare", { from: "a", to: "b" })).rejects.toMatchObject({ code: "unreachable" });
    expect(dark.counts).toEqual({ opened: 2, closed: 2 });
  });
});

describe("the stores as data", () => {
  it.each([
    ["a kind that it does not know", { a: { kind: "ftp", path: "/x" } }],
    ["a field that it does not know, for example a key", { a: { kind: "folder", path: "/x", key: "k" } }],
    ["a name with a capital letter or a dot", { "A.b": { kind: "folder", path: "/x" } }],
    ["an SSH host with no folder", { a: { kind: "ssh", host: "h" } }],
  ])("refuses %s", (_name, config) => {
    expect(() => storesOf(config, { start })).toThrow();
  });
});
