/**
 * The backup home as procedures: the list of the stores, the mirror to a second store and the hash check of both sides.
 * The import registers nothing. A host gives its stores to `backupModule`, and the module to its registry.
 */
export { backupModule, backupProcedures, type BackupProceduresOptions, STORES_RESOURCE } from "./procedures.ts";
export {
  type CompareInput,
  compareInputSchema,
  type CompareOutput,
  compareOutputSchema,
  type MirrorInput,
  mirrorInputSchema,
  type MirrorOutput,
  mirrorOutputSchema,
  type StoreRow,
  type StoresInput,
  storesInputSchema,
  type StoresOutput,
  storesOutputSchema,
  type Success,
} from "./schemas.ts";
export {
  type FolderStoreConfig,
  type OpenStore,
  type SshStoreConfig,
  type StoreEntry,
  storeNameSchema,
  type StoreRules,
  type StoresConfig,
  type StoreSet,
  storesOf,
  storesSchema,
} from "./stores.ts";
