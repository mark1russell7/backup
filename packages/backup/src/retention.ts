/**
 * The retention of snapshots: rules as data, the plan that they give for a list of snapshots, and the prune of a store.
 * The rules keep the newest snapshot of each of the last hours, days, weeks, months and years in a time zone.
 * The plan is a pure function. The prune removes the other snapshots, and each blob that only those snapshots name.
 */

import { dateOf, dayNumber } from "@mark1russell7/algebra/clock";
import type { BlobStore } from "./blobs.ts";
import { BackupError } from "./errors.ts";
import { chunkIds, isSourceLabel, listSnapshots, type Manifest, readManifest } from "./manifest.ts";

/** The counts of the rules, in the order in which a plan reads them. */
export const RETENTION_COUNTS = ["last", "hourly", "daily", "weekly", "monthly", "yearly"] as const;
/** The name of one count of the rules. */
export type RetentionCount = (typeof RETENTION_COUNTS)[number];

/**
 * The rules of the retention, as data. A snapshot stays when one count or more keeps it. An absent count keeps nothing.
 * A period with no snapshot does not use a unit of a count. Thus a computer that was off for a month loses no older snapshot.
 */
export interface RetentionRules {
  /** The IANA name of the time zone of the days, weeks, months and years, for example `America/New_York`. */
  readonly zone: string;
  /** The count of the newest snapshots that stay. */
  readonly last?: number | undefined;
  /** The count of the hours of UTC that keep their newest snapshot. */
  readonly hourly?: number | undefined;
  /** The count of the days that keep their newest snapshot. */
  readonly daily?: number | undefined;
  /** The count of the weeks that keep their newest snapshot. A week starts on Monday. */
  readonly weekly?: number | undefined;
  /** The count of the months that keep their newest snapshot. */
  readonly monthly?: number | undefined;
  /** The count of the years that keep their newest snapshot. */
  readonly yearly?: number | undefined;
}

/** One snapshot of a plan: its name and its ISO time. */
export interface RetentionSnapshot {
  readonly name: string;
  readonly at: string;
}

/** The plan of a retention: each snapshot is in one of the two lists, the newest first. */
export interface RetentionPlan {
  /** The snapshots that stay, each with the counts that keep it. */
  readonly kept: readonly { readonly name: string; readonly by: readonly RetentionCount[] }[];
  /** The names of the snapshots that no count keeps. */
  readonly removed: readonly string[];
}

/** This function gives the problems of retention rules. A good set of rules gives no problem. */
export function retentionProblems(rules: RetentionRules): string[] {
  const problems: string[] = [];
  if (typeof rules.zone !== "string" || dateOf(0, rules.zone) === undefined) problems.push(`${JSON.stringify(rules.zone)} is not a time zone`);
  let sum = 0;
  for (const count of RETENTION_COUNTS) {
    const value = rules[count];
    if (value === undefined) continue;
    if (Number.isSafeInteger(value) && value >= 0) sum += value;
    else problems.push(`${count} is not a whole number of 0 or more`);
  }
  if (sum === 0 && problems.length === 0) problems.push("the rules keep no snapshot");
  return problems;
}

/** The id of the period of a count that holds an instant. Two instants of one period have the same id. */
const periodOf = (count: RetentionCount, instant: number, zone: string): number | string => {
  if (count === "hourly") return Math.floor(instant / 3_600_000);
  const date = dateOf(instant, zone);
  if (date === undefined) throw new BackupError("bad-rule", `the time ${instant} has no date in ${zone}`);
  if (count === "yearly") return date.slice(0, 4);
  if (count === "monthly") return date.slice(0, 7);
  // Day 0 is a Thursday, thus the week of day 0 starts 3 days before it.
  return count === "weekly" ? Math.floor(((dayNumber(date) ?? Number.NaN) + 3) / 7) : date;
};

/** The snapshots with their instants, the newest first. Two snapshots of one time are in the order of their names. */
const newestFirst = (snapshots: readonly RetentionSnapshot[]): { name: string; instant: number }[] =>
  snapshots.map(({ name, at }) => ({ name, instant: Date.parse(at) })).sort((a, b) => b.instant - a.instant || (a.name < b.name ? 1 : -1));

/**
 * This function gives the plan of the rules for the snapshots of one source. The order of the list has no effect.
 * The newest snapshot always stays. A bad rule or a bad time causes a `BackupError` with the code `bad-rule`.
 *
 * A snapshot that a plan removes has no use in a later plan. Thus a prune each hour and one prune at the end keep the same
 * snapshots, when each new snapshot is newer than the others.
 */
export function retentionPlan(snapshots: readonly RetentionSnapshot[], rules: RetentionRules): RetentionPlan {
  const problems = retentionProblems(rules);
  if (problems.length > 0) throw new BackupError("bad-rule", `the retention rules are not good: ${problems.join(", ")}`);
  const sorted = newestFirst(snapshots);
  const bad = sorted.find(({ instant }) => Number.isNaN(instant));
  if (bad !== undefined) throw new BackupError("bad-rule", `the snapshot ${bad.name} has no good time`);
  const by = new Map<string, RetentionCount[]>(sorted.map(({ name }) => [name, []]));
  for (const count of RETENTION_COUNTS) {
    const limit = rules[count] ?? 0;
    const seen = new Set<number | string>();
    for (const [index, { name, instant }] of sorted.entries()) {
      if (seen.size >= limit) break;
      const period = count === "last" ? index : periodOf(count, instant, rules.zone);
      if (seen.has(period)) continue;
      seen.add(period);
      by.get(name)?.push(count);
    }
  }
  const kept: { name: string; by: RetentionCount[] }[] = [];
  const removed: string[] = [];
  for (const [name, counts] of by) {
    if (counts.length > 0) kept.push({ name, by: counts });
    else removed.push(name);
  }
  return { kept, removed };
}

/** The options of a prune. */
export interface PruneOptions {
  /** The label of the source. The prune removes no snapshot of a different source. */
  readonly label: string;
  /** The rules that tell which snapshots stay. */
  readonly rules: RetentionRules;
  /** The names of more snapshots of this source that stay, for example a snapshot that a person holds. A name that is not in the store is an error. */
  readonly hold?: readonly string[] | undefined;
  /** True gives the plan and removes nothing. */
  readonly dryRun?: boolean | undefined;
}

/** The result of a prune. */
export interface PruneResult {
  /** The snapshots that stay, the newest first. A snapshot that only `hold` keeps has an empty list `by`. */
  readonly kept: RetentionPlan["kept"];
  /** The snapshots that the prune removed. With `dryRun`, these are the snapshots that a prune removes. */
  readonly removed: readonly string[];
  /** The count of the blobs that the prune removed. With `dryRun`, this is the count that a prune removes. */
  readonly blobs: number;
  /** The snapshots of all sources that did not open. With one name here, the prune removed nothing. */
  readonly unread: readonly string[];
}

/**
 * This function removes the snapshots of a source that the rules do not keep, and each blob that only those snapshots name.
 *
 * - The snapshots go before the blobs. Thus each snapshot in the store has all its chunks, also after a stop in the middle.
 * - A snapshot that does not open can name each blob. The prune then removes nothing, and `unread` has its name.
 * - No other program can write to the store during a prune: a new snapshot can use a blob that the prune removes.
 */
export async function pruneSnapshots(store: BlobStore, options: PruneOptions): Promise<PruneResult> {
  const { label, rules, hold = [], dryRun = false } = options;
  if (!isSourceLabel(label)) throw new BackupError("bad-key", `${JSON.stringify(label)} is not a label of a source`);
  const own = new Set(await listSnapshots(store, label));
  const absent = hold.find((name) => !own.has(name));
  if (absent !== undefined) throw new BackupError("missing", `the snapshot ${absent} of hold is not in ${store.label}`);
  const manifests = new Map<string, Manifest>();
  const unread: string[] = [];
  for (const name of await listSnapshots(store)) {
    try {
      manifests.set(name, await readManifest(store, name));
    } catch (error) {
      if (!(error instanceof BackupError) || error.code === "store") throw error;
      unread.push(name);
    }
  }
  const mine = [...manifests].filter(([name]) => own.has(name)).map(([name, { at }]) => ({ name, at }));
  const plan = retentionPlan(mine, rules);
  const by = new Map(plan.kept.map((one) => [one.name, one.by]));
  const stays = new Set([...by.keys(), ...hold, ...(unread.length > 0 ? own : [])]);
  const kept = newestFirst(mine).filter(({ name }) => stays.has(name)).map(({ name }) => ({ name, by: by.get(name) ?? [] }));
  const removed = plan.removed.filter((name) => !stays.has(name));
  const gone = new Set(removed);
  const used = chunkIds([...manifests].filter(([name]) => !gone.has(name)).map(([, manifest]) => manifest));
  const free = [...chunkIds(removed.map((name) => manifests.get(name) as Manifest))].filter((id) => !used.has(id));
  if (!dryRun) {
    for (const name of removed) await store.refs.delete(name);
    for (const id of free) await store.delete(id);
  }
  return { kept, removed, blobs: free.length, unread };
}
