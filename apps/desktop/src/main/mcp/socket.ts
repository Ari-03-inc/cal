import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  type Stats,
  writeSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { McpScope } from "@cal/intents";
import { handleMcpMessage, type McpServer } from "@cal/mcp-server";
import { isObject, lineReader, MAX_LINE_BYTES, SOCKET_NAME, TOKEN_NAME } from "../../mcp/wire";

/*
 * The door assistants on this Mac come through: a Unix socket only this user can open, in a
 * directory only this user can enter. A caller first sends the token of this launch, which it
 * can read only as this user, and then JSON-RPC, a message per line.
 */

export const MCP_LIMITS = {
  lineBytes: MAX_LINE_BYTES,
  connections: 16,
  authMs: 5_000,
  // Requests one connection may have under way before it is read no further.
  pending: 32,
  // Requests one connection may have sent in all, under way or still to be started, before it
  // is hung up on. Reading stops at `pending`, but one read can bring many more.
  unanswered: 512,
};
// The longest path macOS takes for a socket.
const PATH_MAX = 103;

export interface McpSocketOptions {
  dir: string;
  // Asked for each message. The signal aborts when whoever sent it is hung up on: the server
  // stopped, or another account signed in.
  server: (signal: AbortSignal) => McpServer;
  // Asked for each message.
  scopes: () => readonly McpScope[];
  // The server closed without being told to.
  onLost?: (error: Error) => void;
  // Hears of failures that no caller is told of.
  onError?: (error: unknown) => void;
  limits?: Partial<typeof MCP_LIMITS>;
}

const lookAt = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });

// Makes `dir` this user's alone. A link there, or someone else's directory, is refused.
function ownDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY } = constants;
  let fd: number;
  try {
    fd = openSync(dir, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
  } catch {
    throw new Error("The folder for Local MCP isn't a folder of yours.");
  }
  try {
    const found = fstatSync(fd);
    if (!found.isDirectory() || found.uid !== process.getuid?.())
      throw new Error("The folder for Local MCP isn't a folder of yours.");
    if ((found.mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

// Whether Cal could have made what is at a path: exact expected type and owned by this user.
const isOurs = (found: Stats, expected: "file" | "socket") =>
  (expected === "file" ? found.isFile() : found.isSocket()) && found.uid === process.getuid?.();

// Clears what an earlier launch left at `path`. Anything it wouldn't have left is refused.
function clear(path: string, expected: "file" | "socket") {
  const found = lookAt(path);
  if (!found) return;
  if (!isOurs(found, expected)) throw new Error("Something else is in the folder for Local MCP.");
  rmSync(path, { force: true });
}

// `clear` for closing down, which nothing may stop: what isn't Cal's stays where it is.
function clearOurs(path: string, expected: "file" | "socket") {
  const found = lookAt(path);
  if (found && isOurs(found, expected)) rmSync(path, { force: true });
}

// Writes the token in one step, so nobody reads half of one.
function writeToken(path: string, token: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;
  const file = openSync(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    try {
      // Whatever the umask or an inherited ACL made of the mode above.
      fchmodSync(file, 0o600);
      writeSync(file, token);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function isAuth(line: string, token: string) {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return false;
  }
  if (!isObject(message) || message.type !== "auth" || typeof message.token !== "string")
    return false;
  const [given, wanted] = [Buffer.from(message.token), Buffer.from(token)];
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export function createMcpSocket({
  dir,
  server,
  scopes,
  onLost,
  onError = () => {},
  limits,
}: McpSocketOptions) {
  const { lineBytes, connections, authMs, pending, unanswered } = { ...MCP_LIMITS, ...limits };
  const socketPath = join(dir, SOCKET_NAME);
  const tokenPath = join(dir, TOKEN_NAME);
  const open = new Set<Socket>();
  let listening: Server | undefined;
  // Of the connections there are now. Never used again once aborted.
  let session = new AbortController();

  // Hangs up on everyone, and ends what they had under way.
  function disconnect() {
    session.abort();
    session = new AbortController();
    for (const socket of open) socket.destroy();
  }

  function serve(socket: Socket, token: string) {
    // Ones let in and ones still to say who they are count alike.
    if (open.size >= connections) {
      socket.destroy();
      return;
    }
    open.add(socket);
    const { signal } = session;
    let known = false;
    let running = 0;
    // Lines read and not started, oldest first.
    let queued: string[] = [];
    const timer = setTimeout(() => socket.destroy(), authMs);
    // Stops reading from a caller that asks faster than it is answered, or doesn't read.
    const pace = () => {
      if (running >= pending || queued.length > 0 || socket.writableNeedDrain) socket.pause();
      else socket.resume();
    };
    const answer = (response: object | undefined) => {
      if (response && !signal.aborted && !socket.destroyed)
        socket.write(`${JSON.stringify(response)}\n`);
    };
    const run = async (line: string) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        answer({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      answer(await handleMcpMessage(server(signal), message, { scopes: scopes() }));
    };
    // Starts as many as may run at once, and the next whenever one is answered.
    const pump = () => {
      while (!socket.destroyed && running < pending && !socket.writableNeedDrain) {
        const line = queued.shift();
        if (line === undefined) break;
        running++;
        run(line)
          .catch(onError)
          .finally(() => {
            running--;
            pump();
          });
      }
      if (!socket.destroyed) pace();
    };
    const onLine = (line: string) => {
      // The rest of a chunk whose first line got its sender thrown out.
      if (socket.destroyed) return;
      if (!known) {
        if (!isAuth(line, token)) {
          socket.destroy();
          return;
        }
        known = true;
        clearTimeout(timer);
        return;
      }
      if (running + queued.length >= unanswered) {
        socket.destroy();
        return;
      }
      queued.push(line);
      pump();
    };
    socket.on(
      "data",
      lineReader(lineBytes, onLine, () => socket.destroy()),
    );
    socket.on("drain", pump);
    // A caller that went away; "close" follows.
    socket.on("error", () => undefined);
    socket.on("close", () => {
      clearTimeout(timer);
      queued = [];
      open.delete(socket);
    });
  }

  function stop() {
    const running = listening;
    listening = undefined;
    disconnect();
    if (!running) return;
    // Closing the server removes its socket too, but not until later.
    running.close();
    clearOurs(tokenPath, "file");
    clearOurs(socketPath, "socket");
  }

  return {
    // Whether callers can connect.
    running: () => listening !== undefined,

    // Starts listening, with a token of its own. Rejects with what is in the way.
    async start() {
      if (listening) return;
      if (Buffer.byteLength(socketPath) > PATH_MAX)
        throw new Error("The path to Cal's data folder is too long for Local MCP.");
      ownDirectory(dir);
      clear(tokenPath, "file");
      clear(socketPath, "socket");
      const token = randomBytes(32).toString("hex");
      const created = createServer((socket) => {
        // One let in as it closed.
        if (listening === created) serve(socket, token);
        else socket.destroy();
      });
      // Set at once, so a `stop` while it starts still finds it.
      listening = created;
      try {
        writeToken(tokenPath, token);
        await new Promise<void>((resolve, reject) => {
          created.once("error", reject);
          created.once("close", () => reject(new Error("Local MCP was turned off.")));
          created.listen(socketPath, resolve);
        });
        // The directory keeps others out until this is done.
        if (listening === created) chmodSync(socketPath, 0o600);
      } catch (error) {
        if (listening === created) stop();
        throw error;
      }
      created.on("error", (error) => {
        if (listening !== created) return;
        stop();
        onLost?.(error);
      });
    },

    // Hangs up on everyone and removes the socket and the token. Done when it returns.
    stop,

    // Hangs up on everyone, but goes on listening.
    disconnect,

    // Removes what a launch that crashed left behind.
    tidy() {
      const found = lookAt(dir);
      if (listening || !found?.isDirectory() || found.uid !== process.getuid?.()) return;
      clear(tokenPath, "file");
      clear(socketPath, "socket");
    },
  };
}
