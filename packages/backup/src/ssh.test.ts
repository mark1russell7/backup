import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fakeClock } from "@mark1russell7/algebra/clock";
import { faultPlanOf, sweepPoints } from "@mark1russell7/rigor-chaos";
import { startFaultProxy } from "@mark1russell7/rigor-proxy";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BackupError,
  blobIdOf,
  blobStore,
  type ByteStore,
  listSnapshots,
  memoryBytes,
  mirrorBytes,
  readManifest,
  replicate,
  sealCodec,
  snapshotFolder,
  sshBytes,
  type SshOptions,
  type StartProgram,
  verifyManifest,
} from "./index.ts";
import { HOST_READY } from "./ssh-script.ts";
import { localHost, tcpHost } from "./ssh-host.testkit.ts";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const collect = async (items: AsyncIterable<string>): Promise<string[]> => {
  const out: string[] = [];
  for await (const item of items) out.push(item);
  return out;
};
const pattern = (size: number, step = 7): Uint8Array => Uint8Array.from({ length: size }, (_, i) => (i * step + (i >> 8)) & 0xff);

let home = "";
const open: { close(): Promise<void> }[] = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "backup-ssh-"));
});
afterEach(async () => {
  for (const each of open.splice(0).reverse()) await each.close();
  await rm(home, { recursive: true, force: true });
});
const storeOf = (options: Omit<SshOptions, "host" | "root"> & { root?: string }) => {
  const store = sshBytes({ host: "replica", root: "store", backoffMs: 1, ...options });
  open.push(store);
  return store;
};

/** One put that a client sent: its key, and if the host already had the same bytes under the key at that moment. */
interface Sent {
  readonly key: string;
  readonly finished: boolean;
}
/** This function records each put command that the store writes to its client. `folder` is the folder of the store on the host. */
const watchPuts = (start: StartProgram, folder: string): { readonly start: StartProgram; readonly sent: Sent[] } => {
  const sent: Sent[] = [];
  return {
    sent,
    start: (command, args) => {
      const client = start(command, args);
      const stdin = client.stdin;
      if (stdin === null) throw new Error("the client has no input");
      const write = stdin.write.bind(stdin) as (...given: unknown[]) => boolean;
      stdin.write = ((...given: unknown[]) => {
        const [, hash = "", key = ""] = /^put \d+ ([0-9a-f]{64}) (\S+)\n$/.exec(Buffer.from(given[0] as Uint8Array).toString("latin1")) ?? [];
        const path = join(folder, key);
        if (key !== "") sent.push({ key, finished: existsSync(path) && blobIdOf(readFileSync(path)) === hash });
        return write(...given);
      }) as typeof stdin.write;
      return client;
    },
  };
};
/** The bytes that the host answers before the first operation that is not a list: its first line, and the `ok` of an empty list. */
const ANSWERS_START = `${HOST_READY}\nok\n`.length;

describe("the program on the host", () => {
  it("keeps binary bytes, also an empty value and one that looks like commands, and gives their SHA-256", async () => {
    const store = storeOf({ start: localHost(home).start });
    const values = [new Uint8Array(0), text("put 3 x y\nkeys \nfail\n"), pattern(700_001), Uint8Array.of(0, 10, 13, 255)];
    for (const [i, value] of values.entries()) {
      await store.put(`blobs/aa/${i}`, value);
      expect(Buffer.compare((await store.get(`blobs/aa/${i}`)) ?? text("?"), value)).toBe(0);
      expect(await store.sha256(`blobs/aa/${i}`)).toBe(blobIdOf(value));
    }
    expect(await store.sha256("blobs/aa/9")).toBeUndefined();
    expect(await collect(store.keys(""))).toEqual(["blobs/aa/0", "blobs/aa/1", "blobs/aa/2", "blobs/aa/3"]);
    expect(await readdir(join(home, "store", ".tmp"))).toEqual([]);
  });

  it("is the same as the store in memory for each sequence of operations", async () => {
    const key = fc.constantFrom("refs/a", "refs/b", "blobs/ab/abc", "blobs/ab/-x");
    const step = fc.oneof(
      fc.record({ do: fc.constant("put" as const), key, bytes: fc.uint8Array({ maxLength: 64 }) }),
      fc.record({ do: fc.constantFrom("get" as const, "has" as const, "delete" as const, "keys" as const), key }),
    );
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
        const model = memoryBytes();
        const store = sshBytes({ host: "replica", root: `run-${run++}`, start: localHost(home).start });
        const act = async (on: ByteStore, each: (typeof steps)[number]): Promise<unknown> => {
          if (each.do === "put") return on.put(each.key, each.bytes);
          return each.do === "keys" ? collect(on.keys(each.key.slice(0, 7))) : on[each.do](each.key);
        };
        try {
          for (const each of steps) expect(await act(store, each)).toEqual(await act(model, each));
        } finally {
          await store.close();
        }
      }),
      { seed: seedOf("ssh store and memory store"), numRuns: 25 },
    );
  });

  it("takes a folder with spaces, quotes and shell signs as one name", async () => {
    const root = `a 'b' "c" $(touch hacked) ; d`;
    const store = storeOf({ start: localHost(home).start, root });
    await store.put("refs/a", text("1"));
    expect((await readdir(home)).sort()).toEqual([root]);
    expect(await readFile(join(home, root, "refs", "a"), "utf8")).toBe("1");
  });

  it("skips the text of a login file before its first line, and the names that are not keys", async () => {
    await mkdir(join(home, "store", ".tmp"), { recursive: true });
    await writeFile(join(home, "store", ".tmp", "9.part"), "part");
    await writeFile(join(home, "store", "bad name"), "x");
    await writeFile(join(home, "store", "line\nok"), "x");
    await writeFile(join(home, "store", "good"), "x");
    const local = localHost(home);
    const store = storeOf({ start: (command, args) => local.start(command, [`echo Welcome; ${args.at(-1)}`]) });
    expect(await collect(store.keys(""))).toEqual(["good"]);
  });
});

describe("the SSH client", () => {
  it("gets no question, no option from a name, and the arguments of the caller first", async () => {
    const local = localHost(home);
    const store = storeOf({ start: local.start, args: ["-p", "2222"] });
    await store.has("refs/a");
    await store.has("refs/b");
    expect(local.starts).toHaveLength(1);
    expect(local.starts[0]?.command).toBe("ssh");
    expect(local.starts[0]?.args.slice(0, 5)).toEqual(["-p", "2222", "-T", "-o", "BatchMode=yes"]);
    expect(local.starts[0]?.args.slice(-3, -1)).toEqual(["--", "replica"]);
    for (const host of ["-oProxyCommand=x", "", "a b"]) expect(() => sshBytes({ host, root: "x", start: local.start })).toThrow(BackupError);
    for (const root of ["", "-", "a\nb"]) expect(() => sshBytes({ host: "a", root, start: local.start })).toThrow(BackupError);
  });

  it("gives unreachable at once for a missing client, and after each try for a host that refuses", async () => {
    let starts = 0;
    const missing = storeOf({ start: localHost(join(home, "no-folder")).start });
    await expect(missing.has("refs/a")).rejects.toMatchObject({ code: "unreachable" });
    const store = storeOf({
      tries: 3,
      start: (command) => {
        starts += 1;
        return localHost(home).start(command, ["echo Permission denied >&2; exit 255"]);
      },
    });
    const error: unknown = await store.has("refs/a").catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "unreachable" });
    expect(String(error)).toMatch(/exit 255.*Permission denied.*3 tries/);
    expect(starts).toBe(3);
  });

  it("gives the reason of a host that cannot write, and does not try again", async () => {
    await writeFile(join(home, "store"), "a file in place of the folder");
    const local = localHost(home);
    const store = storeOf({ start: local.start });
    // The host stops before it reads the bytes, so the write of the store gets a closed pipe. That was a crash with a raw stream.
    await expect(store.put("blobs/aa/x", pattern(3_000_000))).rejects.toMatchObject({ code: "store", message: expect.stringContaining("folder of the store") });
    expect(local.starts).toHaveLength(1);
  });

  it("stops a try when no byte moves, on its clock", async () => {
    const clock = fakeClock();
    const store = storeOf({ start: (command) => localHost(home).start(command, ["exec sleep 60"]), clock, idleMs: 1000, tries: 1 });
    const result = store.has("refs/a").catch((cause: unknown) => cause);
    await clock.advance(999);
    await clock.advance(1);
    expect(await result).toMatchObject({ code: "unreachable", message: expect.stringContaining("no byte moved in 1000 ms") });
  });

  it("stops at the signal of the caller with its reason", async () => {
    const abort = new AbortController();
    const store = storeOf({ start: (command) => localHost(home).start(command, ["exec sleep 60"]), signal: abort.signal });
    const result = store.has("refs/a").catch((cause: unknown) => cause);
    setTimeout(() => abort.abort(new Error("enough")), 20);
    expect(await result).toMatchObject({ message: "enough" });
  });

  it("refuses an operation after its close", async () => {
    const store = storeOf({ start: localHost(home).start });
    await store.put("refs/a", text("1"));
    await store.close();
    await expect(store.get("refs/a")).rejects.toMatchObject({ code: "store" });
  });
});

describe("the faults of the network", () => {
  it("lives after a write error of the client, connects again and completes the put", async () => {
    const local = localHost(home);
    let starts = 0;
    let written = 0;
    const store = storeOf({
      start: (command, args) => {
        starts += 1;
        if (starts > 1) return local.start(command, args);
        // A client whose connection ended: the second write gives EPIPE, and the client closes later.
        const client = new EventEmitter();
        const stdout = new PassThrough();
        const stdin = new Writable({
          write(_part, _encoding, done) {
            written += 1;
            if (written === 1) return done();
            done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
            setTimeout(() => client.emit("close", 255, null), 20);
          },
        });
        stdout.write(`${HOST_READY}\n`);
        return Object.assign(client, { stdin, stdout, stderr: null, kill: () => true });
      },
    });
    await store.put("blobs/aa/1", pattern(600_000));
    expect([starts, written]).toEqual([2, 2]);
    expect(await store.sha256("blobs/aa/1")).toBe(blobIdOf(pattern(600_000)));
  });

  const SIZE = 40_000;
  const from = memoryBytes("laptop");
  const keys = Array.from({ length: 5 }, (_, i) => `blobs/aa/${i}`);
  /** The bytes of the first connection to the host: the program, then the commands and the bytes of the puts. */
  const LENGTH = 5 * SIZE;

  const drill = async (kind: "cut" | "reset", direction: "up" | "down", byte: number): Promise<void> => {
    for (const [i, key] of keys.entries()) await from.put(key, pattern(SIZE, i + 1));
    const host = await tcpHost(home);
    open.push(host);
    const plan = faultPlanOf([{ connection: 0, direction, at: { byte }, kind }]);
    const proxy = await startFaultProxy({ target: { port: host.port }, plan, protocol: "tcp" });
    open.push(proxy);
    const root = `store-${kind}-${direction}-${byte}`;
    const watched = watchPuts(host.startOn(proxy.port), join(home, root));
    const store = storeOf({ start: watched.start, root });
    const report = await mirrorBytes(from, store);
    expect(proxy.records, `${kind} ${direction} at ${byte}`).toHaveLength(1);
    expect(report).toMatchObject({ ok: true, keys: 5, copied: 5, failures: [], check: { ok: true, same: 5 } });
    expect(new Set(watched.sent.map(({ key }) => key))).toEqual(new Set(keys));
    expect(watched.sent.filter(({ finished }) => finished)).toEqual([]);
  };

  it.each(sweepPoints(LENGTH, 4, "ssh cut up"))("copies each key after a cut of the stream to the host at byte %i", (byte) => drill("cut", "up", byte));
  it.each(sweepPoints(LENGTH, 2, "ssh reset up"))("copies each key after a reset of the stream to the host at byte %i", (byte) => drill("reset", "up", byte));
  it.each(sweepPoints(30, 2, "ssh cut down"))("copies each key after a cut of the answers of the host at byte %i", (byte) => drill("cut", "down", byte));
  // The host has the bytes, and the cut is inside its `ok`. Each `ok` has 3 bytes with its line end.
  it.each([0, 4].map((put) => ANSWERS_START + put * 3 + 1))("does not send a finished blob again when the cut takes the answer of its put, at byte %i", (byte) => drill("cut", "down", byte));
});

describe("a second try of a put", () => {
  const KEY = "refs/head";
  const bytes = pattern(60_000);

  it("waits for the program of the first connection when it still works on the bytes, and does not send them again", async () => {
    // A disk that is slow: the host has each byte, and the cut comes before the bytes get their key.
    const bin = join(home, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "sync"), "#!/bin/sh\n: >>\"$(dirname \"$0\")/started\"\nsleep 1\n");
    await chmod(join(bin, "sync"), 0o755);
    const host = await tcpHost(home, bin);
    open.push(host);
    const watched = watchPuts(host.startOn(host.port), join(home, "store"));
    let starts = 0;
    const store = storeOf({
      start: (command, args) => {
        const client = watched.start(command, args);
        starts += 1;
        if (starts === 1) {
          const timer = setInterval(() => {
            if (!existsSync(join(bin, "started"))) return;
            clearInterval(timer);
            expect(existsSync(join(home, "store", KEY))).toBe(false);
            client.kill();
          }, 5);
        }
        return client;
      },
    });
    await store.put(KEY, bytes);
    expect(starts).toBe(2);
    expect(watched.sent).toEqual([{ key: KEY, finished: false }]);
    expect(await store.sha256(KEY)).toBe(blobIdOf(bytes));
  });

  it.each([
    ["has other bytes", 0o600],
    ["does not open", 0o000],
  ])("sends the bytes again over a key that %s, also with an old part of a process that lives", async (_name, mode) => {
    await mkdir(join(home, "store", "refs"), { recursive: true });
    await mkdir(join(home, "store", ".tmp"));
    await writeFile(join(home, "store", KEY), "old bytes");
    await chmod(join(home, "store", KEY), mode);
    await writeFile(join(home, "store", ".tmp", `${blobIdOf(bytes)}.${process.pid}.part`), "a part");
    const host = await tcpHost(home);
    open.push(host);
    const proxy = await startFaultProxy({ target: { port: host.port }, plan: faultPlanOf([{ connection: 0, direction: "up", at: { byte: 30_000 }, kind: "cut" }]), protocol: "tcp" });
    open.push(proxy);
    const watched = watchPuts(host.startOn(proxy.port), join(home, "other"));
    const store = storeOf({ start: watched.start, tries: 2 });
    await store.put(KEY, bytes);
    expect(proxy.records).toHaveLength(1);
    expect(watched.sent).toHaveLength(2);
    expect(await store.sha256(KEY)).toBe(blobIdOf(bytes));
  });
});

describe("replicate to an SSH host", () => {
  const CHUNKS = 3;
  /** The answers for one chunk: two times `none` for the questions of `replicate` and of the blob store, then the `ok` of the put. */
  const answersOf = (chunk: number): number => ANSWERS_START + chunk * "none\nnone\nok\n".length;
  const OK_AT = "none\nnone\n".length + 1;
  /** A cut inside the `ok` of each chunk, and inside the `ok` of the manifest. */
  const OK_CUTS = [...Array.from({ length: CHUNKS }, (_, i) => answersOf(i) + OK_AT), answersOf(CHUNKS) + 1];

  /** This function makes a sealed store with one snapshot of three chunks, and a sealed store on an SSH host behind a proxy with one cut. */
  const sealedPair = async (direction: "up" | "down", byte: number, tries: number) => {
    await mkdir(join(home, "data"));
    await writeFile(join(home, "data", "file"), pattern(CHUNKS * 20_000, 3));
    const codec = await sealCodec(new Uint8Array(32).fill(7));
    const first = blobStore(memoryBytes("laptop"), codec);
    const { name, manifest } = await snapshotFolder(first, { root: join(home, "data"), label: "data", chunkBytes: 20_000 });
    const host = await tcpHost(home);
    open.push(host);
    const proxy = await startFaultProxy({ target: { port: host.port }, plan: faultPlanOf([{ connection: 0, direction, at: { byte }, kind: "cut" }]), protocol: "tcp" });
    open.push(proxy);
    const watched = watchPuts(host.startOn(proxy.port), join(home, "copy"));
    const second = blobStore(storeOf({ start: watched.start, root: "copy", tries }), codec);
    return { first, second, name, manifest, proxy, sent: watched.sent };
  };

  it.each(OK_CUTS)("sends each blob one time when a cut takes the answer of its put, at byte %i", async (byte) => {
    const { first, second, name, proxy, sent } = await sealedPair("down", byte, 6);
    expect(await replicate(first, second)).toMatchObject({ snapshots: [name], chunks: CHUNKS, bytes: CHUNKS * 20_000 });
    expect(proxy.records).toHaveLength(1);
    expect(sent.map(({ finished }) => finished)).toEqual([false, false, false, false]);
    expect(new Set(sent.map(({ key }) => key)).size).toBe(CHUNKS + 1);
  });

  it.each(sweepPoints(60_000, 3, "ssh replicate cut up"))("completes the copy after a cut of the bytes at byte %i, and the two sides have each hash", async (byte) => {
    const { first, second, name, manifest, proxy, sent } = await sealedPair("up", byte, 6);
    expect((await replicate(first, second)).snapshots).toEqual([name]);
    expect(proxy.records).toHaveLength(1);
    expect(sent.filter(({ finished }) => finished)).toEqual([]);
    expect(await readManifest(second, name)).toEqual(manifest);
    for (const side of [first, second]) expect(await verifyManifest(side, manifest)).toEqual({ files: 1, chunks: CHUNKS, problems: [] });
    const chunk = manifest.files[0]?.chunks[1]?.id ?? "";
    await writeFile(join(home, "copy", await second.keyOf(chunk)), "damaged");
    expect((await verifyManifest(second, manifest)).problems).toEqual([{ path: "file", chunk, state: "bad" }]);
  });

  it("gives one error for a cut with no more tries, and a new start sends no finished blob again", async () => {
    const { first, second, name, sent } = await sealedPair("down", OK_CUTS[1] ?? 0, 1);
    await expect(replicate(first, second)).rejects.toMatchObject({ code: "unreachable", message: expect.stringContaining("ssh.put blobs/") });
    expect(await listSnapshots(second)).toEqual([]);
    expect(sent).toHaveLength(2);
    expect(await replicate(first, second)).toMatchObject({ snapshots: [name], chunks: 1 });
    expect(sent.map(({ finished }) => finished)).toEqual([false, false, false, false]);
  });
});
