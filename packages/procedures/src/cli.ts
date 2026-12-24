#!/usr/bin/env node
/// <reference types="node" />
/**
 * The command line of the procedures. The environment variable `BACKUP_STORES` has the path of a JSON file with the stores.
 * The exit code is 1 for a report with a problem, so a scheduled job sees it.
 */

import { readFileSync } from "node:fs";
import { createProcedureCli } from "@procedures/cli-kit";
import { createRegistry } from "@procedures/client";
import { spawnProgram } from "@procedures/shell/command";
import { backupModule, storesOf } from "./index.ts";

/** This function gives the stores of the file. Without a file, the program has no store, and its help still operates. */
function readStores(path: string | undefined): unknown {
  return path === undefined || path === "" ? {} : JSON.parse(readFileSync(path, "utf8"));
}

const stores = storesOf(readStores(process.env["BACKUP_STORES"]), { start: spawnProgram });
const stop = new AbortController();
// The first signal stops the call, with no report. The next mirror continues, because it copies only the keys that the target does not have.
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
const cli = createProcedureCli({
  name: "backup-stores",
  description: "mirrors of backup stores and their hash checks",
  procedures: createRegistry(backupModule({ stores })),
});
process.exitCode = await cli.run(process.argv.slice(2), { signal: stop.signal });
