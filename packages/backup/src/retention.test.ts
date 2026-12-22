import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import {
  BackupError,
  blobIdOf,
  type BlobStore,
  blobStore,
  listSnapshots,
  MANIFEST_FORMAT,
  manifestBytes,
  memoryBytes,
  pruneSnapshots,
  putChunks,
  readManifest,
  retentionPlan,
  retentionProblems,
  type RetentionRules,
  type RetentionSnapshot,
  sealCodec,
  snapshotName,
  verifyManifest,
} from "./index.ts";

const HOUR = 3_600_000;
const NEW_YORK = "America/New_York";
const at = (...times: string[]): RetentionSnapshot[] => times.map((time) => ({ name: time, at: time }));
const names = (plan: { readonly kept: readonly { readonly name: string }[] }): string[] => plan.kept.map(({ name }) => name);

describe("the retention plan", () => {
  it("keeps the newest snapshot of each period, and tells which counts keep it", () => {
    const plan = retentionPlan(at("2026-10-31T09:00:00Z", "2026-11-30T09:00:00Z", "2026-12-21T08:00:00Z", "2026-12-21T20:00:00Z", "2026-12-22T08:00:00Z"), { zone: "UTC", daily: 2, monthly: 2 });
    expect(plan.kept).toEqual([
      { name: "2026-12-22T08:00:00Z", by: ["daily", "monthly"] },
      { name: "2026-12-21T20:00:00Z", by: ["daily"] },
      { name: "2026-11-30T09:00:00Z", by: ["monthly"] },
    ]);
    expect(plan.removed).toEqual(["2026-12-21T08:00:00Z", "2026-10-31T09:00:00Z"]);
  });

  it("reads the days and the months on the wall clock of the zone", () => {
    // 03:00Z on 1 December is 22:00 on 30 November in New York.
    const two = at("2026-11-30T12:00:00Z", "2026-12-01T03:00:00Z");
    expect(names(retentionPlan(two, { zone: NEW_YORK, monthly: 2 }))).toEqual(["2026-12-01T03:00:00Z"]);
    expect(names(retentionPlan(two, { zone: "UTC", monthly: 2 }))).toEqual(["2026-12-01T03:00:00Z", "2026-11-30T12:00:00Z"]);
  });

  it("starts a week on Monday, also before 1970", () => {
    // 20 December 2026 is a Sunday, and 28 December 1969 is a Sunday.
    expect(names(retentionPlan(at("2026-12-20T12:00:00Z", "2026-12-21T12:00:00Z", "2026-12-27T12:00:00Z"), { zone: "UTC", weekly: 5 }))).toEqual(["2026-12-27T12:00:00Z", "2026-12-20T12:00:00Z"]);
    expect(names(retentionPlan(at("1969-12-28T12:00:00Z", "1969-12-29T12:00:00Z", "1970-01-04T12:00:00Z"), { zone: "UTC", weekly: 5 }))).toEqual(["1970-01-04T12:00:00Z", "1969-12-28T12:00:00Z"]);
  });

  it("counts the two hours of a change back as two hours, and the day as one day", () => {
    // New York goes back at 06:00Z on 1 November 2026: 05:30Z and 06:30Z are 01:30 on the wall.
    const two = at("2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z");
    expect(names(retentionPlan(two, { zone: NEW_YORK, hourly: 5 }))).toHaveLength(2);
    expect(names(retentionPlan(two, { zone: NEW_YORK, daily: 5 }))).toEqual(["2026-11-01T06:30:00Z"]);
  });

  it("does not use a unit of a count for a period with no snapshot", () => {
    expect(names(retentionPlan(at("2024-01-05T00:00:00Z", "2025-06-05T00:00:00Z", "2026-12-05T00:00:00Z"), { zone: "UTC", monthly: 2 }))).toEqual(["2026-12-05T00:00:00Z", "2025-06-05T00:00:00Z"]);
  });

  it("refuses bad rules and bad times", () => {
    expect(retentionProblems({ zone: "UTC", daily: 1 })).toEqual([]);
    expect(retentionProblems({ zone: "Mars/Base" })).toEqual(['"Mars/Base" is not a time zone']);
    expect(retentionProblems({ zone: "UTC", daily: -1, monthly: 1.5 })).toEqual(["daily is not a whole number of 0 or more", "monthly is not a whole number of 0 or more"]);
    expect(retentionProblems({ zone: "UTC", daily: 0 })).toEqual(["the rules keep no snapshot"]);
    for (const [list, rules] of [[at("2026-12-05T00:00:00Z"), { zone: "UTC" }], [at("soon"), { zone: "UTC", last: 1 }]] as const) {
      expect(() => retentionPlan(list, rules)).toThrow(expect.objectContaining({ code: "bad-rule" }));
    }
  });

  it("holds its laws for random rules and times", () => {
    for (let seed = 0; seed < 60; seed += 1) {
      const next = random(seed);
      const pick = (max: number): number => next.int(0, max - 1);
      const rules: RetentionRules = { zone: ["UTC", NEW_YORK, "Asia/Kolkata", "Pacific/Apia"][pick(4)] as string, last: 1 + pick(4), hourly: pick(5), daily: pick(5), weekly: pick(4), monthly: pick(4), yearly: pick(3) };
      const list: RetentionSnapshot[] = [];
      let time = Date.parse("2025-09-01T00:00:00Z");
      for (let i = 0; i < 120; i += 1) {
        time += 1 + pick([HOUR, 12 * HOUR, 24 * 20 * HOUR][pick(3)] as number);
        const iso = new Date(time).toISOString();
        list.push({ name: iso, at: iso });
      }
      const whole = retentionPlan(list, rules);
      // Each snapshot is in one list, the newest stays, and no count keeps more than its number.
      expect([...names(whole), ...whole.removed].sort()).toEqual(list.map(({ name }) => name).sort());
      expect(whole.kept[0]?.name).toBe(list.at(-1)?.name);
      for (const count of ["last", "hourly", "daily", "weekly", "monthly", "yearly"] as const) expect(whole.kept.filter(({ by }) => by.includes(count)).length).toBeLessThanOrEqual(rules[count] ?? 0);
      // The order of the list has no effect.
      expect(retentionPlan([...list].reverse(), rules)).toEqual(whole);
      // A prune after each snapshot gives the same snapshots as one prune at the end.
      let left: RetentionSnapshot[] = [];
      for (const one of list) {
        const stays = new Set(names(retentionPlan([...left, one], rules)));
        left = [...left, one].filter(({ name }) => stays.has(name));
      }
      expect(left.map(({ name }) => name).reverse()).toEqual(names(whole));
    }
  });
});

describe("the prune of a store", () => {
  const keep = async (store: BlobStore, label: string, time: string, ...texts: string[]): Promise<string> => {
    const files = [];
    for (const [i, value] of texts.entries()) {
      const { id, size, chunks } = await putChunks(store, (async function* () { yield new TextEncoder().encode(value); })());
      files.push({ path: `f${i}`, id, size, chunks });
    }
    const name = snapshotName(label, time);
    await store.refs.put(name, manifestBytes({ format: MANIFEST_FORMAT, at: time, label, files }));
    return name;
  };
  const has = (store: BlobStore, value: string): Promise<boolean> => store.has(blobIdOf(new TextEncoder().encode(value)));
  const rules = { zone: "UTC", daily: 1 };

  it("removes the old snapshots of one source and only the blobs that no other snapshot names", async () => {
    const store = blobStore(memoryBytes(), await sealCodec(new Uint8Array(32).fill(7)));
    const old = await keep(store, "app", "2026-12-20T00:00:00Z", "only old", "in both", "in the other source");
    const other = await keep(store, "other", "2026-12-01T00:00:00Z", "in the other source");
    const last = await keep(store, "app", "2026-12-21T00:00:00Z", "in both", "only new");
    const plan = await pruneSnapshots(store, { label: "app", rules, dryRun: true });
    expect(plan).toEqual({ kept: [{ name: last, by: ["daily"] }], removed: [old], blobs: 1, unread: [] });
    expect(await listSnapshots(store)).toEqual([old, last, other]);
    expect(await has(store, "only old")).toBe(true);
    expect(await pruneSnapshots(store, { label: "app", rules })).toEqual(plan);
    expect(await listSnapshots(store)).toEqual([last, other]);
    expect(await has(store, "only old")).toBe(false);
    for (const name of [last, other]) expect((await verifyManifest(store, await readManifest(store, name))).problems).toEqual([]);
  });

  it("removes nothing when a snapshot of any source does not open", async () => {
    const bytes = memoryBytes();
    const store = blobStore(bytes);
    const old = await keep(store, "app", "2026-12-20T00:00:00Z", "a");
    const last = await keep(store, "app", "2026-12-21T00:00:00Z", "b");
    const broken = snapshotName("other", "2026-12-01T00:00:00Z");
    await store.refs.put(broken, new TextEncoder().encode("{"));
    expect(await pruneSnapshots(store, { label: "app", rules })).toEqual({ kept: [{ name: last, by: ["daily"] }, { name: old, by: [] }], removed: [], blobs: 0, unread: [broken] });
    expect(await listSnapshots(store)).toEqual([old, last, broken]);
    expect(await has(store, "a")).toBe(true);
  });

  it("keeps the snapshots of hold, and refuses a name that is not in the store", async () => {
    const store = blobStore(memoryBytes());
    const old = await keep(store, "app", "2026-12-20T00:00:00Z", "a");
    const last = await keep(store, "app", "2026-12-21T00:00:00Z", "b");
    expect(await pruneSnapshots(store, { label: "app", rules, hold: [old] })).toMatchObject({ kept: [{ name: last }, { name: old, by: [] }], removed: [] });
    await expect(pruneSnapshots(store, { label: "app", rules, hold: [`${old}x`] })).rejects.toThrow(BackupError);
    expect(await listSnapshots(store)).toEqual([old, last]);
  });

  it("gives a fault of the store to the caller, and leaves each remaining snapshot whole after a stop in the middle", async () => {
    const store = blobStore(memoryBytes());
    const old = await keep(store, "app", "2026-12-20T00:00:00Z", "a", "shared");
    const last = await keep(store, "app", "2026-12-21T00:00:00Z", "b", "shared");
    const down = new BackupError("store", "503");
    const noRead: BlobStore = { ...store, refs: { ...store.refs, get: async () => { throw down; } } };
    await expect(pruneSnapshots(noRead, { label: "app", rules })).rejects.toBe(down);
    expect(await listSnapshots(store)).toEqual([old, last]);
    await expect(pruneSnapshots({ ...store, delete: async () => { throw down; } }, { label: "app", rules })).rejects.toBe(down);
    expect(await listSnapshots(store)).toEqual([last]);
    expect((await verifyManifest(store, await readManifest(store, last))).problems).toEqual([]);
  });
});
