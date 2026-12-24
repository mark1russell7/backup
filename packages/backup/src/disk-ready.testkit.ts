/**
 * The setup of the test run. A put of the SSH store calls `sync` on the host, and the hosts of the tests use this disk.
 * After an install, the disk has much to write, so the first put waits for that work and not for its own bytes.
 * This setup lets the disk finish before the first test, so each test measures only the store.
 */

import { spawnSync } from "node:child_process";

/** This function waits until the disk has written the data of the programs that came before the tests. */
export default function setup(): void {
  spawnSync("sync", { stdio: "ignore" });
}
