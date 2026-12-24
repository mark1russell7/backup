# @procedures/backup

The mirror and the hash check of [`@mark1russell7/backup`](https://github.com/mark1russell7/backup/tree/main/packages/backup) as procedures of `@procedures/client`. One typed call operates in process, over HTTP, over WebSocket, from a CLI and as an MCP tool.

The package is not on npm at this time. In this repository, use it with `workspace:*`.

## The procedures

| Procedure | Input | Output |
| --- | --- | --- |
| `backup.stores` | Nothing | The name, the kind and the rules of each store of the host. It gives no path and no name of an SSH host. |
| `backup.mirror` | `from`, `to`, and an optional `check` and `stopAfter` | The report of the copy, with each failure: the value of `mirrorBytes`. |
| `backup.compare` | `from`, `to` and an optional `extra` | Each key that is missing, different, bad or unread: the value of `compareBytes`. |

- The host gives the stores, and a call has only their names. Thus a caller cannot reach a folder that the host did not name.
- A report with a problem is a result and not an error. Its fields `ok` and `success` are false.
- A name that the host does not have gives `VALIDATION_ERROR`.
- A hash check with no list of a store gives the error of the store, for example `unreachable`.

## A host

```ts
import { backupModule, storesOf } from "@procedures/backup";
import { createRegistry } from "@procedures/client";
import { spawnProgram } from "@procedures/shell/command";

const stores = storesOf(
  {
    laptop: { kind: "folder", path: "D:/backup" },
    replica: { kind: "ssh", host: "replica", root: "backups/laptop" },
  },
  { start: spawnProgram },
);
const registry = createRegistry(backupModule({ stores, admit: checkHost }));
```

`admit` is the gate of each target, as in `@mark1russell7/backup`. A host can also write its own entries with `open`, for example for a bucket with credentials.

| Field of a store | What it does |
| --- | --- |
| `path` | The folder of a store of the kind `folder`. |
| `host`, `root`, `args`, `tries` | The options of `sshBytes` for a store of the kind `ssh`. |
| `plain` | True for a store with the plain codec. When the two stores are plain, the check tells which side is bad. |
| `leaveOut` | The starts of the keys that the mirror and the check leave out, for example `refs/media/parts/`. |

The data has no field for a key, and the schema refuses a field that it does not know. Only the host writes `args`, because the SSH client can start programs from its options.

## The command line

Write the stores to a JSON file, and give its path in `BACKUP_STORES`:

```sh
BACKUP_STORES=stores.json backup-stores backup mirror --from laptop --to replica --json
BACKUP_STORES=stores.json backup-stores backup compare --from laptop --to replica
```

The exit code is 1 for an error and for a report with a problem. Thus a scheduled job fails when one copy loses a blob. A stop with a signal gives no report, and the next mirror continues.

## Telemetry

The client of the procedures makes the span of each call. `@mark1russell7/backup` gives the spans, the metrics and the log records below it. The propagation gate of `rigor-testkit` proves that the trace and the context go through a message port.

The package registers no provider. A host starts OpenTelemetry, for example with `@mark1russell7/otel-ts/node`. The command line exports no signal by itself.
