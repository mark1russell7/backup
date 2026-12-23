/** The input and the output of each procedure as schemas. */

import type { CompareReport, MirrorCheck, MirrorReport } from "@mark1russell7/backup";
import { z } from "zod";
import { storeNameSchema } from "./stores.ts";

/** The input of `backup.stores`. */
export type StoresInput = Record<string, never>;

/** One store in the list of a host. It has no path and no name of a host. */
export interface StoreRow {
  readonly name: string;
  readonly kind: string;
  readonly plain: boolean;
  readonly leaveOut: readonly string[];
}

/** The output of `backup.stores`. */
export interface StoresOutput {
  readonly stores: readonly StoreRow[];
}

/** The input of `backup.compare`. */
export interface CompareInput {
  readonly from: string;
  readonly to: string;
  readonly extra?: boolean | undefined;
}

/** The input of `backup.mirror`. */
export interface MirrorInput {
  readonly from: string;
  readonly to: string;
  readonly check?: MirrorCheck | undefined;
  readonly stopAfter?: number | undefined;
}

/** The field `success` is the field `ok` again: a command line gives exit code 1 for the value false. */
export interface Success {
  readonly success: boolean;
}

/** The output of `backup.compare`: the value of `compareBytes`. */
export type CompareOutput = CompareReport & Success;

/** The output of `backup.mirror`: the value of `mirrorBytes`. */
export type MirrorOutput = MirrorReport & Success;

const side = z.enum(["from", "to"]);
const count = z.int().min(0);
const pair = {
  from: storeNameSchema.describe("The name of the first store"),
  to: storeNameSchema.describe("The name of the second store"),
};

export const storesInputSchema: z.ZodType<StoresInput> = z.strictObject({});
export const storesOutputSchema: z.ZodType<StoresOutput> = z.object({
  stores: z.array(z.object({ name: z.string(), kind: z.string(), plain: z.boolean(), leaveOut: z.array(z.string()) })),
});

export const compareInputSchema: z.ZodType<CompareInput> = z.strictObject({
  ...pair,
  extra: z.boolean().optional().describe("Accept a key that only the second store has"),
});
const problem = z.object({
  key: z.string(),
  state: z.enum(["missing", "different", "bad", "unread"]),
  side: side.exactOptional(),
  code: z.string().exactOptional(),
  message: z.string().exactOptional(),
});
const compareReport = z.object({ from: z.string(), to: z.string(), keys: count, same: count, problems: z.array(problem), ok: z.boolean() });
export const compareOutputSchema: z.ZodType<CompareOutput> = compareReport.extend({ success: z.boolean() });

export const mirrorInputSchema: z.ZodType<MirrorInput> = z.strictObject({
  ...pair,
  check: z.enum(["all", "copied", "none"]).optional().describe("The keys of the hash check at the end. The default is all"),
  stopAfter: z.int().min(1).optional().describe("The count of failed copies one after the other that stops the mirror. The default is 10"),
});
export const mirrorOutputSchema: z.ZodType<MirrorOutput> = z.object({
  from: z.string(),
  to: z.string(),
  keys: count,
  present: count,
  extra: count,
  copied: count,
  copiedBytes: count,
  held: z.array(z.string()),
  failures: z.array(z.object({ key: z.string(), side, step: z.enum(["list", "read", "write"]), code: z.string(), message: z.string() })),
  stopped: z.string().exactOptional(),
  check: compareReport.exactOptional(),
  ok: z.boolean(),
  success: z.boolean(),
});
