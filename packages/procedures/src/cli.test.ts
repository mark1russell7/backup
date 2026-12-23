/** The command line as a program: it reads the file of the stores, starts the SSH client of `PATH` and gives an exit code. */
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { folderBytes } from "@mark1russell7/backup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("cli.ts", import.meta.url));
let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "backup-cli-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const run = (...args: string[]) => {
  const env = { PATH: `${join(dir, "bin")}${delimiter}${process.env["PATH"]}`, BACKUP_STORES: join(dir, "stores.json") };
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
  return { status, stdout, stderr };
};

describe.skipIf(process.platform === "win32")("the command line", () => {
  it("mirrors a folder to an SSH host, and gives exit code 1 when a copy loses a blob", async () => {
    // The SSH client of this test starts the command of the host in a local shell. It uses no network and no key.
    await mkdir(join(dir, "bin"));
    await writeFile(join(dir, "bin", "ssh"), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n');
    await chmod(join(dir, "bin", "ssh"), 0o755);
    const stores = { laptop: { kind: "folder", path: join(dir, "from") }, replica: { kind: "ssh", host: "replica", root: "copy" } };
    await writeFile(join(dir, "stores.json"), JSON.stringify(stores));
    await folderBytes(join(dir, "from")).put("blobs/aa/1", Uint8Array.of(1, 2, 3));

    const mirror = run("backup", "mirror", "--from", "laptop", "--to", "replica", "--json");
    expect(mirror.stderr).toBe("");
    expect(JSON.parse(mirror.stdout)).toMatchObject({ copied: 1, ok: true, check: { same: 1 } });
    expect(mirror.status).toBe(0);
    expect(await readdir(join(dir, "copy", "blobs", "aa"))).toEqual(["1"]);

    await rm(join(dir, "copy", "blobs", "aa", "1"));
    const compare = run("backup", "compare", "--from", "laptop", "--to", "replica", "--json");
    expect(compare.stdout).toContain('"missing"');
    expect(compare.status).toBe(1);
  }, 60_000);
});
