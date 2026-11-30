import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const messageLimit = 64 * 1024;

export function endpoint(profile: string) {
  const hash = createHash("sha256").update(profile).digest("hex").slice(0, 12);
  return join(tmpdir(), "resonance-" + process.getuid?.() + "-" + hash, "control.sock");
}

function readMessage(socket: Socket, onMessage: (message: unknown) => void) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > messageLimit) return socket.destroy(new Error("Control message too large."));
    const end = buffer.indexOf("\n");
    if (end === -1) return;
    socket.removeAllListeners("data");
    try {
      onMessage(JSON.parse(buffer.slice(0, end)));
    } catch (error) {
      socket.destroy(error as Error);
    }
  });
}

export async function openControl(path: string, apply: (input: unknown) => Promise<unknown>) {
  const directory = dirname(path);
  await mkdir(directory, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("Could not secure the local MCP directory.");
  }
  const prior = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (prior) {
    if (!prior.isSocket() || prior.uid !== info.uid) throw new Error("Invalid local MCP socket.");
    await unlink(path);
  }
  const server = createServer(socket => {
    socket.on("error", () => {});
    socket.setTimeout(5_000, () => socket.destroy());
    readMessage(socket, input => {
      void apply(input).then(
        result => socket.end(JSON.stringify({ result }) + "\n"),
        error => socket.end(JSON.stringify({ error: (error as Error).message }) + "\n"),
      );
    });
  });
  server.maxConnections = 8;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", error => process.stderr.write(error.message + "\n"));
  try {
    await chmod(path, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  return server;
}

export async function callControl(path: string, request: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.on("error", reject);
    socket.on("end", () => reject(new Error("Resonance closed the connection.")));
    socket.setTimeout(5_000, () => socket.destroy(new Error("Resonance did not respond.")));
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
    readMessage(socket, message => {
      socket.end();
      if (!message || typeof message !== "object") throw new Error("Invalid Resonance response.");
      if ("error" in message) reject(new Error(String(message.error)));
      else if ("result" in message) resolve(message.result);
      else reject(new Error("Invalid Resonance response."));
    });
  });
}
