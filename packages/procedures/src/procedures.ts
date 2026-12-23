/**
 * The procedures of the backup home: `backup.stores`, `backup.mirror` and `backup.compare`.
 *
 * - The host gives the stores, and a call has only their names.
 * - A mirror or a hash check with a problem is a result and not an error, because the caller needs the whole report.
 * - The client of the procedures makes the span of a call. The functions of `@mark1russell7/backup` give the spans, the metrics
 *   and the log records below it.
 */

import { type AdmitTarget, compareBytes, mirrorBytes } from "@mark1russell7/backup";
import { type AnyProcedure, createProcedure, definePackage, InvocationError, type ProcedureContext, type ProcedureModule } from "@procedures/client";
import {
  type CompareInput,
  compareInputSchema,
  type CompareOutput,
  compareOutputSchema,
  type MirrorInput,
  mirrorInputSchema,
  type MirrorOutput,
  mirrorOutputSchema,
  storesInputSchema,
  type StoresOutput,
  storesOutputSchema,
} from "./schemas.ts";
import type { OpenStore, StoreEntry, StoreSet } from "./stores.ts";

/** The resource of the effects: the stores of the host. */
export const STORES_RESOURCE = "backup-stores";

/** The options of the procedures. */
export interface BackupProceduresOptions {
  readonly stores: StoreSet;
  /** The gate of each target. When it throws, the target gets no byte. The default admits each store. */
  readonly admit?: AdmitTarget;
}

/** The two open stores of a call, and the rules that they share. */
interface Pair {
  readonly from: OpenStore;
  readonly to: OpenStore;
  readonly plain: boolean;
  readonly select: (key: string) => boolean;
}

/** This function gives the procedures for the stores of a host. */
export function backupProcedures({ stores, admit }: BackupProceduresOptions): readonly AnyProcedure[] {
  const entryOf = (name: string, path: readonly string[]): StoreEntry => {
    const entry = Object.hasOwn(stores, name) ? stores[name] : undefined;
    if (entry === undefined) throw new InvocationError("VALIDATION_ERROR", `the host has no store with the name ${name}`, [...path]);
    return entry;
  };

  /** This function opens the two stores of a call, and closes them at its end. */
  const withPair = async <T>(input: { readonly from: string; readonly to: string }, context: ProcedureContext, run: (pair: Pair) => Promise<T>): Promise<T> => {
    const { path, signal } = context;
    if (input.from === input.to) throw new InvocationError("VALIDATION_ERROR", "the two stores need different names", [...path]);
    const entries = [entryOf(input.from, path), entryOf(input.to, path)] as const;
    const leaveOut = entries.flatMap((entry) => entry.leaveOut ?? []);
    const opened: OpenStore[] = [];
    const open = (entry: StoreEntry): OpenStore => {
      const store = entry.open(signal);
      opened.push(store);
      return store;
    };
    try {
      return await run({
        from: open(entries[0]),
        to: open(entries[1]),
        plain: entries.every((entry) => entry.plain === true),
        select: (key) => !leaveOut.some((start) => key.startsWith(start)),
      });
    } finally {
      for (const store of opened) await store.close?.();
    }
  };

  return [
    createProcedure()
      .path(["backup", "stores"])
      .input(storesInputSchema)
      .output(storesOutputSchema)
      .meta({ description: "List the stores of this host by name", output: "json", effects: { reads: [], writes: [], idempotent: true, destructive: false } })
      .handler(
        async (): Promise<StoresOutput> => ({
          stores: Object.entries(stores).map(([name, { kind, plain = false, leaveOut = [] }]) => ({ name, kind, plain, leaveOut: [...leaveOut] })),
        }),
      )
      .build(),
    createProcedure()
      .path(["backup", "mirror"])
      .input(mirrorInputSchema)
      .output(mirrorOutputSchema)
      .meta({
        description: "Copy a store to a second store byte for byte, and compare the hashes of the two sides. A new call continues after a stop",
        output: "json",
        // A mirror writes a changed ref again, so it can overwrite data of the target.
        effects: { reads: [STORES_RESOURCE], writes: [STORES_RESOURCE], idempotent: true, destructive: true },
      })
      .handler(
        async (input: MirrorInput, context: ProcedureContext): Promise<MirrorOutput> =>
          withPair(input, context, async ({ from, to, plain, select }) => {
            const { check, stopAfter } = input;
            const report = await mirrorBytes(from, to, {
              plain,
              select,
              ...(admit && { admit }),
              ...(check && { check }),
              ...(stopAfter && { stopAfter }),
              ...(context.signal && { signal: context.signal }),
            });
            return { ...report, success: report.ok };
          }),
      )
      .build(),
    createProcedure()
      .path(["backup", "compare"])
      .input(compareInputSchema)
      .output(compareOutputSchema)
      .meta({
        description: "Compare the SHA-256 of each key of two stores, and name each key that is missing, different, bad or unread",
        output: "json",
        effects: { reads: [STORES_RESOURCE], writes: [], idempotent: true, destructive: false },
      })
      .handler(
        async (input: CompareInput, context: ProcedureContext): Promise<CompareOutput> =>
          withPair(input, context, async ({ from, to, plain, select }) => {
            const report = await compareBytes(from, to, { plain, select, extra: input.extra ?? false, ...(context.signal && { signal: context.signal }) });
            return { ...report, success: report.ok };
          }),
      )
      .build(),
  ];
}

/** This function gives the module of the procedures. A host gives it to `createRegistry`. */
export function backupModule(options: BackupProceduresOptions): ProcedureModule {
  return definePackage("@procedures/backup", [...backupProcedures(options)]).module;
}
