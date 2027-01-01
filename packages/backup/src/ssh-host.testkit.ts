/**
 * The hosts of the SSH store for the tests. No host uses the network of the machine or a key of the user.
 * - `localHost` starts the command of the host in a local shell, as an SSH server does.
 * - `tcpHost` does the same behind a TCP port, so the fault proxy of `rigor-proxy` can stand between the store and the host.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import type { HostProcess, StartProgram } from "./ssh.ts";

/** The arguments of the SSH client of one start. */
export interface Started {
  readonly command: string;
  readonly args: readonly string[];
  readonly process: HostProcess;
}

/** This function starts the last argument of an SSH client in a local shell, in the folder `home`. */
export function localHost(home: string, env: Record<string, string> = {}): { readonly start: StartProgram; readonly starts: Started[] } {
  const starts: Started[] = [];
  return {
    starts,
    start: (command, args) => {
      const process = spawn("sh", ["-c", args.at(-1) ?? ""], { cwd: home, env: { PATH: globalThis.process.env["PATH"], ...env } });
      starts.push({ command, args, process });
      return process;
    },
  };
}

/**
 * This function makes a TCP server that starts the command of its first line, and a client that connects to a port.
 * The server starts only a command that a client of this function gave to it. It closes a connection with each other text.
 * The folder `bin` has programs that the host finds before the programs of the system.
 */
export async function tcpHost(home: string, bin?: string): Promise<{ readonly port: number; startOn(port: number): StartProgram; close(): Promise<void> }> {
  const children = new Set<ChildProcess>();
  const sockets = new Set<Socket>();
  const commands = new Map<string, string>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let head = Buffer.alloc(0);
    const read = (data: Buffer): void => {
      head = Buffer.concat([head, data]);
      const at = head.indexOf(0);
      if (at < 0) return;
      socket.off("data", read);
      const command = commands.get(head.toString("utf8", 0, at));
      if (command === undefined) return void socket.destroy();
      const child = spawn("sh", ["-c", command], { cwd: home, stdio: ["pipe", "pipe", "ignore"], env: { PATH: [...(bin === undefined ? [] : [bin]), globalThis.process.env["PATH"]].join(":") } });
      children.add(child);
      child.on("close", () => children.delete(child));
      child.stdin.on("error", () => {});
      child.stdin.write(head.subarray(at + 1));
      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
    };
    socket.on("data", read);
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      for (const child of children) if (child.stdin?.destroyed !== true) child.stdin?.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  return {
    port: address.port,
    startOn: (port) => (_command, args) => {
      const command = args.at(-1) ?? "";
      commands.set(command, command);
      const socket = connect(port, "127.0.0.1");
      const events = new EventEmitter();
      socket.write(`${command}\0`);
      socket.on("close", () => events.emit("close", 255, null));
      return Object.assign(events, { stdin: socket, stdout: socket, stderr: null, kill: () => socket.destroy() }) as unknown as HostProcess;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      for (const child of children) child.kill();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
