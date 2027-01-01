/**
 * The byte store of a folder on an SSH host. One connection of the SSH client of the system carries each operation.
 * The host needs a POSIX shell and `head`, `sha256sum`, `find` and `sed`. It needs no installed package (`ssh-script.ts`).
 *
 * - The start of the program is an input, for example `spawnProgram` of `@procedures/shell/command`. This package starts no program.
 * - A put is complete only after the host read the bytes again from its disk and got the same SHA-256. Then the bytes get their key.
 * - A cut of the connection does not lose an operation: the store connects again and starts the operation again. Each operation gives
 *   the same result two times. A put that starts again does not send bytes that the host already has under the key. After the last try, the caller gets a `BackupError` with the code `unreachable`.
 * - Each stream of the program has an error listener. Thus a write to a closed connection is a fault of one try, and not a crash.
 */

import type { Readable, Writable } from "node:stream";
import { type Clock, realClock } from "@mark1russell7/algebra/clock";
import { type Jitter, retry } from "@mark1russell7/service";
import type { Span } from "@opentelemetry/api";
import { assertStoreKey, type ByteStore, isStoreKey } from "./bytes.ts";
import { BackupError } from "./errors.ts";
import { FOLDER_TEMP } from "./folder.ts";
import { blobIdOf, isBlobId } from "./ids.ts";
import { HOST_READY, hostCommand } from "./ssh-script.ts";
import { errorText, errorType, instruments, log, OBJECT_ATTRIBUTE, observed, OPERATION_ATTRIBUTE } from "./telemetry.ts";

/** A started program with its three streams, as the store uses it. A `ChildProcess` of Node has this form. */
export interface HostProcess {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null, signal: string | null) => void): unknown;
  kill(): unknown;
}

/** A function that starts a program with an argument list and no shell, for example `spawnProgram` of `@procedures/shell/command`. */
export type StartProgram = (command: string, args: readonly string[]) => HostProcess;

/** The options of the SSH byte store. */
export interface SshOptions {
  /** The host, as the SSH client takes it: a name of its config, `host` or `user@host`. */
  readonly host: string;
  /** The folder of the store on the host. A relative folder starts at the home folder of the user. The first put makes it. */
  readonly root: string;
  /** The start of the SSH client. */
  readonly start: StartProgram;
  /** The name or the path of the SSH client. The default is `ssh`. */
  readonly program?: string;
  /** More arguments of the SSH client, for example `["-p", "2222"]`. They come before the defaults, so they win. */
  readonly args?: readonly string[];
  /** The most tries of one operation, the first try included. The default is 6. */
  readonly tries?: number;
  /** The wait before the second try, in milliseconds. Each later wait is two times as long, to 30 s. The default is 500. */
  readonly backoffMs?: number;
  /** The most time with no byte in and no byte out during an operation, in milliseconds. Then the try is a fault. The default is 120000. */
  readonly idleMs?: number;
  /** This signal stops the operation in progress and each later one. */
  readonly signal?: AbortSignal;
  /** The clock of the waits. The default is the real clock. */
  readonly clock?: Clock;
  /** This function gives a number from 0 to less than 1 for the jitter of the waits. The default is `Math.random`. */
  readonly random?: () => number;
}

/** The byte store of an SSH host. It holds a connection, so the caller closes it. */
export interface SshByteStore extends ByteStore {
  sha256(key: string): Promise<string | undefined>;
  /** This method ends the connection after the operations in progress. The store refuses each later operation. */
  close(): Promise<void>;
}

/** A name of a host with no `-` at its start, so the SSH client cannot read it as an option. */
const HOST = /^[A-Za-z0-9_][A-Za-z0-9._@:%-]{0,254}$/;
/** The defaults of the SSH client: no question to a person, no terminal, and an end for a connection that is quiet for 60 s. */
const CLIENT_ARGS = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
/** The bytes of one write. Each write that ends shows that the connection moves. */
const WRITE_BYTES = 256 * 1024;
/** The most bytes of one line of the host. */
const LINE_BYTES = 64 * 1024;
/** The last characters of the error output of the client that a fault names. */
const ERROR_CHARS = 2000;
/** The time for the client to end by itself at a close, in milliseconds. */
const CLOSE_MS = 5000;
const JITTER: Jitter = { kind: "subtract", fraction: 0.5 };
const LINE_END = 10;

/** A fault of one try. A new connection can cure it, but not when `final` is true. */
class TryFault extends Error {
  readonly code: "unreachable" | "bad-hash";
  readonly final: boolean;
  constructor(message: string, options: { readonly code?: "unreachable" | "bad-hash"; readonly final?: boolean } = {}) {
    super(message);
    this.name = "TryFault";
    this.code = options.code ?? "unreachable";
    this.final = options.final ?? false;
  }
}

/** One answer of the host: its first word and the rest of its line. */
interface Answer {
  readonly word: string;
  readonly rest: string;
}

/** This function reads one answer line of the host. The answer `fail` is an error of the store, for example a full disk. */
function answerOf(line: string): Answer {
  const cut = line.indexOf(" ");
  const word = cut < 0 ? line : line.slice(0, cut);
  const rest = cut < 0 ? "" : line.slice(cut + 1);
  if (word === "fail") throw new BackupError("store", `the host refused the operation: ${rest}`);
  return { word, rest };
}

const strange = (line: string): TryFault => new TryFault(`the host gave an answer that the store does not know: ${JSON.stringify(line.slice(0, 80))}`);

/** This function gives `true` for the answer `ok` and `false` for the answer `none`. Each other answer is a fault of the try. */
function isFound({ word, rest }: Answer): boolean {
  if (word === "ok") return true;
  if (word === "none") return false;
  throw strange(`${word} ${rest}`);
}

/** One connection: the started program, and the reads and writes of one operation at a time. */
class Connection {
  readonly #process: HostProcess;
  readonly #stdin: Writable;
  readonly #chunks: AsyncIterator<Buffer>;
  readonly #clock: Clock;
  readonly #idleMs: number;
  readonly #closed: Promise<void>;
  #rest: Buffer = Buffer.alloc(0);
  #errors = "";
  #fault: Error | undefined;
  #reject: ((error: Error) => void) | undefined;
  #moved = 0;

  constructor(process: HostProcess, clock: Clock, idleMs: number) {
    const { stdin, stdout, stderr } = process;
    if (stdin === null || stdout === null) throw new TryFault("the SSH client has no input or no output", { final: true });
    this.#process = process;
    this.#stdin = stdin;
    this.#clock = clock;
    this.#idleMs = idleMs;
    // The write that fails gives the fault to its own caller. Without these listeners, an error event stops the whole process.
    stdin.on("error", () => {});
    stdout.on("error", () => {});
    stderr?.on("error", () => {});
    stderr?.on("data", (data: Buffer) => {
      this.#errors = (this.#errors + data.toString("utf8")).slice(-ERROR_CHARS);
    });
    this.#chunks = stdout[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    this.#closed = new Promise((resolve) => {
      process.on("error", (error) => {
        this.end(new TryFault(`the SSH client did not start: ${error.message}`, { final: (error as { code?: unknown }).code === "ENOENT" }));
        resolve();
      });
      process.on("close", (code, signal) => {
        const text = this.#errors.trim();
        this.end(new TryFault(`the connection ended (${signal ?? `exit ${code}`})${text === "" ? "" : `: ${text}`}`));
        resolve();
      });
    });
  }

  /** This flag tells if the connection ended. */
  get ended(): boolean {
    return this.#fault !== undefined;
  }

  /** This method ends the connection with a fault. The first fault stays. */
  end(fault: Error): void {
    if (this.#fault !== undefined) return;
    this.#fault = fault;
    this.#reject?.(fault);
    this.#stdin.destroy();
    this.#process.kill();
  }

  /** This method ends the input, so the program on the host stops by itself. It stops the client that does not end in time. */
  async close(): Promise<void> {
    const cancel = this.#clock.after(CLOSE_MS, () => this.end(new TryFault("the client did not stop")));
    this.#stdin.end();
    // The client ends only after a read of its last output.
    void this.#drain();
    await this.#closed;
    cancel();
  }

  async #drain(): Promise<void> {
    try {
      while ((await this.#chunks.next()).done !== true);
    } catch {
      // An error of the output also ends it.
    }
  }

  /** This method starts the idle watch of an operation, and gives the function that stops it. */
  watch(): () => void {
    this.#moved = this.#clock.now();
    let cancel: () => void = () => {};
    const arm = (ms: number): void => {
      cancel = this.#clock.after(ms, () => {
        const quiet = this.#clock.now() - this.#moved;
        if (quiet >= this.#idleMs) this.end(new TryFault(`no byte moved in ${this.#idleMs} ms`));
        else arm(this.#idleMs - quiet);
      });
    };
    arm(this.#idleMs);
    return () => cancel();
  }

  /** This method waits for a step of a stream, or for the end of the connection. Only one step waits at a time. */
  #step<T>(start: (resolve: (value: T) => void, reject: (error: Error) => void) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.#fault !== undefined) return reject(this.#fault);
      this.#reject = reject;
      start((value) => {
        this.#moved = this.#clock.now();
        resolve(value);
      }, reject);
    });
  }

  /** This method writes the bytes. After a failed write it stops with no error, because the host can have an answer with the reason. */
  async #write(bytes: Uint8Array): Promise<void> {
    for (let at = 0; at < bytes.length; at += WRITE_BYTES) {
      const part = bytes.subarray(at, at + WRITE_BYTES);
      const good = await this.#step<boolean>((resolve) => this.#stdin.write(part, (error) => resolve(error === null || error === undefined)));
      if (!good) return;
    }
  }

  async #more(): Promise<void> {
    const next = await this.#step<IteratorResult<Buffer>>((resolve, reject) => {
      this.#chunks.next().then(resolve, (error: unknown) => reject(new TryFault(errorText(error))));
    });
    // The output ended. The close event has the exit code and the error output, so the fault comes from it.
    if (next.done === true) return this.#step<void>(() => {});
    this.#rest = this.#rest.length === 0 ? next.value : Buffer.concat([this.#rest, next.value]);
  }

  /** This method reads one line of the host. */
  async line(): Promise<string> {
    for (let from = 0; ; ) {
      const at = this.#rest.indexOf(LINE_END, from);
      if (at >= 0) {
        const line = this.#rest.toString("utf8", 0, at);
        this.#rest = this.#rest.subarray(at + 1);
        return line;
      }
      if (this.#rest.length > LINE_BYTES) throw new TryFault("the host gave a line that is too long");
      from = this.#rest.length;
      await this.#more();
    }
  }

  /** This method reads `size` bytes of the host. */
  async bytes(size: number): Promise<Uint8Array> {
    const out = new Uint8Array(size);
    for (let have = 0; ; ) {
      const part = this.#rest.subarray(0, size - have);
      out.set(part, have);
      have += part.length;
      this.#rest = this.#rest.subarray(part.length);
      if (have === size) return out;
      await this.#more();
    }
  }

  /** This method sends the line of a command, and the bytes of a put. */
  async send(command: string, body?: Uint8Array): Promise<void> {
    await this.#write(Buffer.from(`${command}\n`, "utf8"));
    if (body !== undefined) await this.#write(body);
  }

  /** This method sends a command and gives the answer. */
  async ask(command: string, body?: Uint8Array): Promise<Answer> {
    await this.send(command, body);
    return answerOf(await this.line());
  }
}

/** This function tells if a new try can cure the error. */
const canRetry = (error: unknown): boolean => error instanceof TryFault && !error.final;

/** This function tells if a text has a control character, for example a line end. */
const hasControl = (text: string): boolean => [...text].some((char) => char < " ");

/**
 * This function makes the byte store of a folder on an SSH host. It connects at the first operation.
 * It causes a `BackupError` with the code `bad-key` for a bad name of a host or a bad folder.
 */
export function sshBytes(options: SshOptions): SshByteStore {
  const { host, root, signal } = options;
  if (!HOST.test(host)) throw new BackupError("bad-key", `${JSON.stringify(host)} is not a name of an SSH host`);
  // A control character in a folder breaks the line of the host.
  if (root === "" || root.startsWith("-") || hasControl(root)) throw new BackupError("bad-key", `${JSON.stringify(root)} is not a folder of an SSH host`);
  const clock = options.clock ?? realClock;
  const idleMs = options.idleMs ?? 120_000;
  const tries = options.tries ?? 6;
  const label = `ssh:${host}:${root}`;
  const address = { "server.address": host };
  const args = [...(options.args ?? []), ...CLIENT_ARGS, "--", host, hostCommand(root)];
  let current: Connection | undefined;
  let closed = false;
  let lane: Promise<unknown> = Promise.resolve();

  const abort = (): void => current?.end(new TryFault("the caller stopped the operation", { final: true }));
  signal?.addEventListener("abort", abort, { once: true });

  /** This function gives the open connection, or connects. The host is ready after its first line. */
  const connect = async (): Promise<Connection> => {
    if (current !== undefined && !current.ended) return current;
    return observed({ operation: "ssh.connect", attributes: address, outside: true, record: false }, async () => {
      let process: HostProcess;
      try {
        process = options.start(options.program ?? "ssh", args);
      } catch (error) {
        throw new TryFault(`the SSH client did not start: ${errorText(error)}`, { final: true });
      }
      const connection = new Connection(process, clock, idleMs);
      current = connection;
      const stop = connection.watch();
      try {
        for (let read = 0; read <= LINE_BYTES; ) {
          const line = await connection.line();
          if (line === HOST_READY) return connection;
          answerOf(line);
          read += line.length + 1;
        }
        throw new TryFault("the host did not start the program of the store");
      } finally {
        stop();
      }
    });
  };

  /** This function starts one try. A try that fails ends its connection, so no later operation reads a part of its answer. */
  const once = async <T>(act: (connection: Connection) => Promise<T>): Promise<T> => {
    try {
      const connection = await connect();
      const stop = connection.watch();
      try {
        return await act(connection);
      } finally {
        stop();
      }
    } catch (error) {
      current?.end(error instanceof Error ? error : new TryFault(String(error)));
      current = undefined;
      throw error;
    }
  };

  /** This function puts one operation in the lane: with its span, its metrics and its tries. */
  const run = <T>(name: string, key: string, act: (connection: Connection, span: Span) => Promise<T>): Promise<T> => {
    const operation = `ssh.${name}`;
    const work = (span: Span) => async (attempt: number): Promise<T> => {
      signal?.throwIfAborted();
      try {
        return await once((connection) => act(connection, span));
      } catch (error) {
        if (canRetry(error) && attempt < tries && signal?.aborted !== true) {
          const attributes = { [OPERATION_ATTRIBUTE]: operation, "error.type": errorType(error) };
          instruments().retries.add(1, attributes);
          span.addEvent("retry", { "backup.attempt": attempt, "error.message": errorText(error) });
          log.warn(`${operation} starts again after a fault`, { ...attributes, ...address, "backup.attempt": attempt, "error.message": errorText(error) });
        }
        throw error;
      }
    };
    const result = lane.then(() =>
      observed({ operation, attributes: { ...address, [OBJECT_ATTRIBUTE]: key }, outside: true, record: false }, async (span) => {
        if (closed) throw new BackupError("store", `${label} is closed`);
        try {
          return await retry(work(span), { tries, base: options.backoffMs ?? 500, cap: 30_000, jitter: JITTER, clock, random: options.random, signal, retryable: canRetry });
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof TryFault) throw new BackupError(error.code, `${operation} ${key} on ${label}: ${error.message}${error.final ? "" : ` (${tries} tries)`}`);
          throw error;
        }
      }),
    );
    lane = result.catch(() => {});
    return result;
  };

  const moved = (name: string, bytes: number, span: Span): void => {
    instruments().bytes.add(bytes, { [OPERATION_ATTRIBUTE]: `ssh.${name}` });
    span.setAttribute("backup.size", bytes);
  };

  return {
    label,
    async get(key) {
      assertStoreKey(key);
      return run("get", key, async (connection, span) => {
        const answer = await connection.ask(`get ${key}`);
        if (!isFound(answer)) return undefined;
        const size = Number(answer.rest);
        if (!/^\d+$/.test(answer.rest) || !Number.isSafeInteger(size)) throw strange(answer.rest);
        const bytes = await connection.bytes(size);
        // The mark after the bytes shows that the host sent all of them, and nothing more.
        const mark = `${await connection.line()}${await connection.line()}`;
        if (mark !== "end") throw strange(mark);
        moved("get", size, span);
        return bytes;
      });
    },
    async put(key, bytes) {
      assertStoreKey(key);
      const hash = blobIdOf(bytes);
      // A cut can take only the answer of a complete put. Thus each later try asks for the hash first, and does not send finished bytes again.
      let sent = false;
      await run("put", key, async (connection, span) => {
        if (sent) {
          const found = await connection.ask(`sum ${key}`);
          if (isFound(found) && found.rest === hash) return moved("put", bytes.length, span);
        }
        sent = true;
        const { word, rest } = await connection.ask(`put ${bytes.length} ${hash} ${key}`, bytes);
        if (word === "bad") throw new TryFault(`the host has the SHA-256 ${rest} for the bytes, and not ${hash}`, { code: "bad-hash" });
        if (word !== "ok") throw strange(`${word} ${rest}`);
        moved("put", bytes.length, span);
      });
    },
    async has(key) {
      assertStoreKey(key);
      return run("has", key, async (connection) => isFound(await connection.ask(`has ${key}`)));
    },
    async delete(key) {
      assertStoreKey(key);
      // A try after a cut can find no bytes, because an earlier try removed them. The first try tells if the key had bytes.
      let had: boolean | undefined;
      return run("delete", key, async (connection) => {
        had ??= isFound(await connection.ask(`has ${key}`));
        if (had) isFound(await connection.ask(`del ${key}`));
        return had;
      });
    },
    async sha256(key) {
      assertStoreKey(key);
      return run("sha256", key, async (connection) => {
        const answer = await connection.ask(`sum ${key}`);
        if (!isFound(answer)) return undefined;
        if (!isBlobId(answer.rest)) throw strange(answer.rest);
        return answer.rest;
      });
    },
    async *keys(prefix) {
      // The list starts at the last whole folder of the prefix, so a prefix that ends inside a name also works.
      const folder = prefix.slice(0, Math.max(0, prefix.lastIndexOf("/")));
      if (folder !== "" && !isStoreKey(folder)) return;
      const found = await run("keys", prefix, async (connection) => {
        await connection.send(`keys ${folder}`);
        const keys: string[] = [];
        for (;;) {
          const line = await connection.line();
          if (!line.startsWith("+")) {
            if (isFound(answerOf(line))) return keys;
            throw strange(line);
          }
          if (line === "+!") throw new BackupError("store", `the host cannot list the folder ${JSON.stringify(folder)}`);
          const key = line.slice(1).replace(/^\.\/+/, "");
          if (key.startsWith(prefix) && !key.startsWith(`${FOLDER_TEMP}/`) && isStoreKey(key)) keys.push(key);
        }
      });
      yield* found.sort();
    },
    async close() {
      closed = true;
      signal?.removeEventListener("abort", abort);
      await lane;
      const connection = current;
      current = undefined;
      await connection?.close();
    },
  };
}
