/**
 * The byte store of a local folder. Each key is a relative path under the folder.
 * A put writes a temporary file in `<folder>/.tmp/` and renames it, so a reader does not see a part of the bytes.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { findFilesAsync } from "@mark1russell7/files";
import { assertStoreKey, type ByteStore } from "./bytes.ts";

/** The folder of the temporary files of a put, under the root. A key cannot start with it. */
export const FOLDER_TEMP = ".tmp";

const isMissing = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "ENOENT";

/** This function makes the byte store of the folder `root`. The folder is made at the first put. */
export function folderBytes(root: string): ByteStore {
  const pathOf = (key: string): string => {
    assertStoreKey(key);
    return join(root, ...key.split("/"));
  };
  return {
    label: `folder:${root}`,
    async get(key) {
      try {
        return new Uint8Array(await readFile(pathOf(key)));
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    },
    async put(key, bytes) {
      const path = pathOf(key);
      const temp = join(root, FOLDER_TEMP, `${randomUUID()}.part`);
      await mkdir(dirname(temp), { recursive: true });
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temp, bytes, { flush: true });
      try {
        await rename(temp, path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
    async has(key) {
      try {
        return (await stat(pathOf(key))).isFile();
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
    async delete(key) {
      try {
        await unlink(pathOf(key));
        return true;
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
    async *keys(prefix) {
      // The walk starts at the last whole folder of the prefix, so a prefix that ends inside a name also works.
      const cut = prefix.lastIndexOf("/");
      const base = cut < 0 ? root : join(root, ...prefix.slice(0, cut).split("/"));
      let files: string[];
      try {
        files = await findFilesAsync({ root: base, include: ["**/*"], ignore: [`${FOLDER_TEMP}/**`], dot: true });
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
      const keys = files
        .map((file) => relative(root, file).split(sep).join("/"))
        .filter((key) => key.startsWith(prefix) && !key.startsWith(`${FOLDER_TEMP}/`))
        .sort();
      yield* keys;
    },
  };
}
