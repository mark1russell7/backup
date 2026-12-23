/**
 * The mirror of a byte store: a copy byte for byte, with no key. A sealed store stays sealed, and the second host learns nothing.
 *
 * - The mirror lists the two stores first and copies only what the target does not have. Thus a new start continues after a stop.
 * - The blobs go first, then the other keys, and the manifests of the snapshots go last. When a blob fails, the other keys wait.
 *   Thus a manifest on the target always has its chunks.
 * - A fault of one key does not stop the mirror and does not hide: the report has each failure. The mirror stops only when the target
 *   does not answer, after many failures one after the other, or at the signal of the caller.
 * - At the end, the hash check compares the SHA-256 of each key on the two sides.
 *
 * `replicate` is the copy for two blob stores with different codecs. It opens each blob, so it needs the keys of the codecs.
 */

import { type AdmitTarget, BLOB_PREFIX, REF_PREFIX } from "./blobs.ts";
import type { ByteStore } from "./bytes.ts";
import { BackupError } from "./errors.ts";
import { blobIdOf } from "./ids.ts";
import { SNAPSHOT_PREFIX } from "./manifest.ts";
import { errorText, errorType, instruments, log, OBJECT_ATTRIBUTE, observed, OPERATION_ATTRIBUTE } from "./telemetry.ts";

/** The count of failed copies one after the other that stops a mirror, when the caller gives no count. */
export const MIRROR_STOP_AFTER = 10;

/** A side of a mirror or a hash check: the first store or the second store. */
export type MirrorSide = "from" | "to";

/** One key with a problem in a hash check. */
export interface CompareProblem {
  readonly key: string;
  /**
   * - `missing`: the store of `side` does not have the key, and the other store has it.
   * - `different`: the two stores have different bytes under the key.
   * - `bad`: the bytes on `side` do not have the SHA-256 that the name of the blob gives. Only a check with `plain` tells it.
   * - `unread`: the store of `side` gave an error for the key.
   */
  readonly state: "missing" | "different" | "bad" | "unread";
  /** The side with the problem. A difference has no side, because the names of a sealed store do not tell which bytes are right. */
  readonly side?: MirrorSide;
  /** The code and the text of the error of an `unread` key. */
  readonly code?: string;
  readonly message?: string;
}

/** The result of a hash check of two stores. */
export interface CompareReport {
  readonly from: string;
  readonly to: string;
  /** The count of the different keys that the check examined. */
  readonly keys: number;
  /** The count of the keys with the same SHA-256 on the two sides. */
  readonly same: number;
  readonly problems: readonly CompareProblem[];
  /** True when each key is on the two sides with the same SHA-256. */
  readonly ok: boolean;
}

/** The input of `compareBytes`. */
export interface CompareOptions {
  /** The keys to examine. The default is each key. */
  readonly select?: (key: string) => boolean;
  /** True accepts a key that only the second store has, for example a snapshot that a prune removed from the first store. The default is false. */
  readonly extra?: boolean;
  /** True for stores with the plain codec: the name of each blob is its SHA-256, so the check also tells which side is bad. The default is false. */
  readonly plain?: boolean;
  /** This signal stops the check with its reason. */
  readonly signal?: AbortSignal;
}

/** The step of a mirror that failed. */
export type MirrorStep = "list" | "read" | "write";

/** One failure of a mirror. */
export interface MirrorFailure {
  /** The key. It is empty for a failure of a list. */
  readonly key: string;
  readonly side: MirrorSide;
  readonly step: MirrorStep;
  /** The kind of the fault: the code of the error, for example `unreachable`, or the name of the error. */
  readonly code: string;
  readonly message: string;
}

/** The keys that the hash check of a mirror examines: each key, the keys that this run copied, or none. */
export type MirrorCheck = "all" | "copied" | "none";

/** The progress of a mirror after one key. */
export interface MirrorProgress {
  readonly key: string;
  readonly result: "copied" | "failed";
  /** The count of the keys that the mirror finished, and the count of the keys to copy at its start. */
  readonly done: number;
  readonly total: number;
  readonly copiedBytes: number;
}

/** The input of `mirrorBytes`. */
export interface MirrorOptions {
  /** The gate of the target. When it throws, the mirror stops with that error and the target gets no byte. The default admits each store. */
  readonly admit?: AdmitTarget;
  /** The keys to copy, for example a rule that leaves out open uploads. The default is each key. */
  readonly select?: (key: string) => boolean;
  /** The keys of the hash check. The default is `all`. */
  readonly check?: MirrorCheck;
  /** True for stores with the plain codec. The hash check then also compares each blob with its name. The default is false. */
  readonly plain?: boolean;
  /** The count of failed copies one after the other that stops the mirror. The default is 10. */
  readonly stopAfter?: number;
  /** This function gets the progress after each key that the mirror copies. */
  readonly onProgress?: (progress: MirrorProgress) => void;
  /** This signal stops the mirror. The report then has the keys that it copied. */
  readonly signal?: AbortSignal;
}

/** The report of a mirror. A mirror always gives it, also after a fault. */
export interface MirrorReport {
  readonly from: string;
  readonly to: string;
  /** The count of the selected keys of the first store. */
  readonly keys: number;
  /** The count of the keys that the target had before. */
  readonly present: number;
  /** The count of the selected keys that only the target has: old snapshots, or keys that the first store lost. */
  readonly extra: number;
  readonly copied: number;
  readonly copiedBytes: number;
  /** The keys that the mirror did not copy because a blob failed or the mirror stopped. */
  readonly held: readonly string[];
  readonly failures: readonly MirrorFailure[];
  /** The reason of a stop before the last key. */
  readonly stopped?: string;
  /** The hash check of the two sides. It is absent for `none`, and after a stop. */
  readonly check?: CompareReport;
  /** True when each key is on the target, no step failed and the hash check found no problem. */
  readonly ok: boolean;
}

const SNAPSHOTS = `${REF_PREFIX}${SNAPSHOT_PREFIX}`;
const isBlobKey = (key: string): boolean => key.startsWith(BLOB_PREFIX);
/** This function tells if the bytes of a key do not change at any time: the blobs and the manifests. The other refs can get new bytes. */
const isFixed = (key: string): boolean => isBlobKey(key) || key.startsWith(SNAPSHOTS);
const rank = (key: string): number => (isBlobKey(key) ? 0 : key.startsWith(SNAPSHOTS) ? 2 : 1);

async function listKeys(store: ByteStore, select: (key: string) => boolean): Promise<Set<string>> {
  const keys = new Set<string>();
  for await (const key of store.keys("")) if (select(key)) keys.add(key);
  return keys;
}

/** This function gives the SHA-256 of the bytes of a key, from the store when it can calculate it. */
async function hashOf(store: ByteStore, key: string): Promise<string | undefined> {
  if (store.sha256 !== undefined) return store.sha256(key);
  const bytes = await store.get(key);
  return bytes === undefined ? undefined : blobIdOf(bytes);
}

/** This function gives the problems of one key on the two sides. */
async function compareKey(from: ByteStore, to: ByteStore, key: string, options: CompareOptions): Promise<CompareProblem[]> {
  const read = async (store: ByteStore, side: MirrorSide): Promise<{ readonly hash?: string | undefined; readonly problem?: CompareProblem }> => {
    try {
      const hash = await hashOf(store, key);
      if (hash !== undefined && options.plain === true && isBlobKey(key) && hash !== key.slice(key.lastIndexOf("/") + 1)) return { hash, problem: { key, state: "bad", side } };
      return { hash };
    } catch (error) {
      return { problem: { key, state: "unread", side, code: errorType(error), message: errorText(error) } };
    }
  };
  const [first, second] = await Promise.all([read(from, "from"), read(to, "to")]);
  const problems = [first.problem, second.problem].filter((problem) => problem !== undefined);
  if (problems.length > 0) return problems;
  if (first.hash === second.hash) return [];
  if (second.hash === undefined) return [{ key, state: "missing", side: "to" }];
  if (first.hash === undefined) return options.extra === true ? [] : [{ key, state: "missing", side: "from" }];
  return [{ key, state: "different" }];
}

/** This function writes the log record of one problem of a hash check. */
function logProblem({ key, state, side, message }: CompareProblem): void {
  log.warn("the hash check found a problem", {
    [OPERATION_ATTRIBUTE]: "compare",
    [OBJECT_ATTRIBUTE]: key,
    "backup.state": state,
    ...(side === undefined ? {} : { "backup.side": side }),
    ...(message === undefined ? {} : { "error.message": message }),
  });
}

async function compareKeys(from: ByteStore, to: ByteStore, keys: readonly string[], options: CompareOptions): Promise<CompareReport> {
  const problems: CompareProblem[] = [];
  let same = 0;
  let silent: CompareProblem | undefined;
  for (const key of keys) {
    options.signal?.throwIfAborted();
    // A host that does not answer does not answer the next key either, and each question waits for all its tries.
    // The report has each of these keys, and the log has only the first one.
    if (silent !== undefined) {
      problems.push({ ...silent, key });
      continue;
    }
    const found = await compareKey(from, to, key, options);
    if (found.length === 0) same += 1;
    problems.push(...found);
    found.forEach(logProblem);
    silent = found.find(({ code }) => code === "unreachable");
  }
  return { from: from.label, to: to.label, keys: keys.length, same, problems, ok: problems.length === 0 };
}

/**
 * This function compares the SHA-256 of each key of two byte stores. It needs no key of a codec. A store with the method `sha256`
 * calculates the hash on its host. The check reads all the bytes of the other stores.
 *
 * @throws The error of a store that does not give its list, because then the check examined nothing.
 */
export async function compareBytes(from: ByteStore, to: ByteStore, options: CompareOptions = {}): Promise<CompareReport> {
  const attributes = { "backup.from": from.label, "backup.to": to.label };
  return observed({ operation: "compare", attributes }, async (span) => {
    const select = options.select ?? (() => true);
    const have = await listKeys(from, select);
    const keys = new Set(have);
    for (const key of await listKeys(to, select)) if (options.extra !== true || have.has(key)) keys.add(key);
    const report = await compareKeys(from, to, [...keys].sort(), options);
    const counts = { "backup.keys": report.keys, "backup.problems": report.problems.length, "backup.ok": report.ok };
    span.setAttributes(counts);
    if (report.ok) log.info("the two sides have the same bytes", { ...attributes, ...counts });
    else log.warn("the two sides do not have the same bytes", { ...attributes, ...counts });
    return report;
  });
}

/** The error of a copy, with the step that failed. */
interface CopyFault {
  readonly side: MirrorSide;
  readonly step: MirrorStep;
  readonly error: unknown;
}

/** This function copies one key. It gives the count of the bytes, or the fault. */
async function copyKey(from: ByteStore, to: ByteStore, key: string): Promise<number | CopyFault> {
  let fault: CopyFault | undefined;
  const part = async <T>(side: MirrorSide, step: MirrorStep, act: () => Promise<T>): Promise<T> => {
    try {
      return await act();
    } catch (error) {
      fault = { side, step, error };
      throw error;
    }
  };
  try {
    return await observed({ operation: "mirror.copy", attributes: { "backup.from": from.label, "backup.to": to.label, [OBJECT_ATTRIBUTE]: key } }, async (span) => {
      const bytes = await part("from", "read", async () => {
        const found = await from.get(key);
        if (found === undefined) throw new BackupError("missing", `${key} is no longer in ${from.label}`);
        return found;
      });
      await part("to", "write", () => to.put(key, bytes));
      span.setAttribute("backup.size", bytes.length);
      return bytes.length;
    });
  } catch (error) {
    return fault ?? { side: "to", step: "write", error };
  }
}

/**
 * This function copies each key of `from` that `to` does not have, byte for byte, and then checks the hashes of the two sides.
 * It gives a report for each fault of a store. It throws only the error of the gate `admit` and of `onProgress`.
 */
export async function mirrorBytes(from: ByteStore, to: ByteStore, options: MirrorOptions = {}): Promise<MirrorReport> {
  await options.admit?.(to.label);
  const attributes = { "backup.from": from.label, "backup.to": to.label };
  return observed({ operation: "mirror", attributes }, async (span) => {
    const select = options.select ?? (() => true);
    const stopAfter = options.stopAfter ?? MIRROR_STOP_AFTER;
    const failures: MirrorFailure[] = [];
    const held: string[] = [];
    const copied: string[] = [];
    let copiedBytes = 0;
    let present = 0;
    let stopped: string | undefined;
    const fail = (key: string, { side, step, error }: CopyFault): void => {
      failures.push({ key, side, step, code: errorType(error), message: errorText(error) });
    };
    const list = async (store: ByteStore, side: MirrorSide): Promise<Set<string> | undefined> => {
      try {
        return await listKeys(store, select);
      } catch (error) {
        fail("", { side, step: "list", error });
        log.error("mirror.list failed", error, { ...attributes, [OPERATION_ATTRIBUTE]: "mirror.list", "backup.side": side, "error.type": errorType(error) });
        stopped = `the list of ${store.label} failed`;
        return undefined;
      }
    };
    /** This function tells if the target already has the right bytes of a key. The bytes of a ref can change, so it compares their hash. */
    const isPresent = async (key: string, have: ReadonlySet<string>): Promise<boolean> => {
      if (!have.has(key)) return false;
      return isFixed(key) || (await compareKey(from, to, key, {})).length === 0;
    };

    const source = await list(from, "from");
    const target = source === undefined ? undefined : await list(to, "to");
    const keys = [...(source ?? [])].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
    if (target !== undefined) {
      const total = keys.filter((key) => !target.has(key) || !isFixed(key)).length;
      let done = 0;
      let inRow = 0;
      let blobFailed = false;
      for (const key of keys) {
        if (stopped === undefined && options.signal?.aborted === true) stopped = "the caller stopped the mirror";
        if (stopped !== undefined || (blobFailed && !isBlobKey(key))) {
          if (!target.has(key)) held.push(key);
          else present += 1;
          continue;
        }
        if (await isPresent(key, target)) {
          present += 1;
          continue;
        }
        const result = await copyKey(from, to, key);
        done += 1;
        if (typeof result === "number") {
          inRow = 0;
          copied.push(key);
          copiedBytes += result;
        } else {
          inRow += 1;
          blobFailed ||= isBlobKey(key);
          fail(key, result);
          if (errorType(result.error) === "unreachable") stopped = `${result.side === "to" ? to.label : from.label} does not answer`;
          else if (inRow >= stopAfter) stopped = `${inRow} copies failed one after the other`;
        }
        options.onProgress?.({ key, result: typeof result === "number" ? "copied" : "failed", done, total, copiedBytes });
      }
    }

    let check: CompareReport | undefined;
    const scope = options.check ?? "all";
    if (stopped === undefined && scope !== "none") {
      const examined = scope === "all" ? keys : copied;
      try {
        check = await compareKeys(from, to, [...examined].sort(), { plain: options.plain ?? false, ...(options.signal === undefined ? {} : { signal: options.signal }) });
      } catch {
        // The check gives each error of a store as a problem, so only the signal ends it.
        stopped = "the caller stopped the hash check";
      }
    }
    const report: MirrorReport = {
      from: from.label,
      to: to.label,
      keys: keys.length,
      present,
      extra: [...(target ?? [])].filter((key) => source?.has(key) !== true).length,
      copied: copied.length,
      copiedBytes,
      held,
      failures,
      ...(stopped === undefined ? {} : { stopped }),
      ...(check === undefined ? {} : { check }),
      ok: stopped === undefined && failures.length === 0 && held.length === 0 && check?.ok !== false,
    };
    const counts = {
      "backup.keys": report.keys,
      "backup.present": present,
      "backup.copied": copied.length,
      "backup.size": copiedBytes,
      "backup.held": held.length,
      "backup.failures": failures.length,
      "backup.problems": check?.problems.length ?? 0,
      "backup.ok": report.ok,
    };
    span.setAttributes(counts);
    const { keys: keyCounter, bytes: byteCounter } = instruments();
    byteCounter.add(copiedBytes, { [OPERATION_ATTRIBUTE]: "mirror" });
    for (const [result, count] of [["present", present], ["copied", copied.length], ["held", held.length], ["failed", failures.length]] as const) {
      if (count > 0) keyCounter.add(count, { [OPERATION_ATTRIBUTE]: "mirror", "backup.result": result });
    }
    if (report.ok) log.info("the mirror is complete", { ...attributes, ...counts });
    else log.warn("the mirror is not complete", { ...attributes, ...counts, ...(stopped === undefined ? {} : { "backup.stopped": stopped }) });
    return report;
  });
}
