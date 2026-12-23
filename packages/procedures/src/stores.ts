/**
 * The stores of the procedures. The host gives each store a name, and a call has only names. Thus a caller cannot reach a folder
 * or an SSH host that the host did not name.
 */

import { type ByteStore, folderBytes, sshBytes, type StartProgram } from "@mark1russell7/backup";
import { z } from "zod";

/** A byte store that a call opened. A store with a connection has `close`. */
export type OpenStore = ByteStore & { close?(): Promise<void> };

/** One store of the host. */
export interface StoreEntry {
  /** The kind of the store for a reader, for example `folder` or `ssh`. */
  readonly kind: string;
  /** True for a store with the plain codec: the name of each blob is its SHA-256. The default is false. */
  readonly plain?: boolean;
  /** The starts of the keys that the mirror and the hash check leave out, for example uploads in progress. */
  readonly leaveOut?: readonly string[];
  /** This function opens the store for one call. The signal is the signal of the call. The call closes the store at its end. */
  readonly open: (signal?: AbortSignal) => OpenStore;
}

/** The stores of a host, by name. */
export type StoreSet = Readonly<Record<string, StoreEntry>>;

/** The schema of the name of a store. */
export const storeNameSchema: z.ZodString = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a name has small letters, digits and hyphens");

/** The rules of a store as data. */
export interface StoreRules {
  readonly plain?: boolean | undefined;
  readonly leaveOut?: readonly string[] | undefined;
}

/** A store in a folder of this computer. */
export interface FolderStoreConfig extends StoreRules {
  readonly kind: "folder";
  readonly path: string;
}

/** A store in a folder of an SSH host. The fields are the options of `sshBytes`. */
export interface SshStoreConfig extends StoreRules {
  readonly kind: "ssh";
  readonly host: string;
  readonly root: string;
  readonly args?: readonly string[] | undefined;
  readonly tries?: number | undefined;
}

/** The stores as data, by name. */
export type StoresConfig = Record<string, FolderStoreConfig | SshStoreConfig>;

const rules = { plain: z.boolean().optional(), leaveOut: z.array(z.string().min(1)).optional() };

/** The schema of the stores as data. It has no field for a key, and it refuses a field that it does not know. */
export const storesSchema: z.ZodType<StoresConfig> = z.record(
  storeNameSchema,
  z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("folder"), path: z.string().min(1), ...rules }),
    z.strictObject({
      kind: z.literal("ssh"),
      host: z.string().min(1),
      root: z.string().min(1),
      args: z.array(z.string()).optional(),
      tries: z.int().min(1).max(20).optional(),
      ...rules,
    }),
  ]),
);

/**
 * This function makes the stores of a host from data. The caller gives the function that starts the SSH client.
 *
 * @throws ZodError for data that does not agree with `storesSchema`.
 */
export function storesOf(config: unknown, options: { readonly start: StartProgram }): StoreSet {
  const set: Record<string, StoreEntry> = {};
  for (const [name, store] of Object.entries(storesSchema.parse(config))) {
    const { kind, plain = false, leaveOut = [] } = store;
    set[name] = {
      kind,
      plain,
      leaveOut,
      open: (signal) => {
        if (store.kind === "folder") return folderBytes(store.path);
        const { host, root, args, tries } = store;
        return sshBytes({ host, root, start: options.start, ...(args && { args }), ...(tries && { tries }), ...(signal && { signal }) });
      },
    };
  }
  return set;
}
