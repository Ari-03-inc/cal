#!/usr/bin/env node
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import {
  isObject,
  lineReader,
  MAX_LINE_BYTES,
  SOCKET_NAME,
  TOKEN_BYTES,
  TOKEN_FORMAT,
  TOKEN_NAME,
  UNAVAILABLE,
} from "./wire";

/*
 * Cal's MCP server for an assistant that starts one over stdio. It holds nothing itself: each
 * line goes to the Cal running on this Mac over its private socket, and the answers come
 * back. It connects when there is something to send, so Cal can be opened, quit or restarted
 * at any time. Stdout carries JSON-RPC only; everything else goes to stderr.
 */

const NOT_RUNNING =
  'Cal is not running or Local MCP is turned off. Open Cal -> Settings -> Connected apps and turn on "Let apps on this Mac use Cal".';
const CUT_OFF =
  "Cal closed the connection before it answered. If this was a change, check whether it was made before trying again.";
// Answers can be longer than requests, but not without end.
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const CONNECT_MS = 5_000;
// How long answers on their way are waited for once the assistant has hung up.
const DRAIN_MS = 10_000;

// Resolved, since a trailing slash would have a link at `dir` followed.
const dir = resolvePath(
  process.env.CAL_MCP_DIR || join(homedir(), "Library/Application Support/Cal/mcp"),
);

type Id = string | number | null;

const log = (message: string) => process.stderr.write(`cal-mcp: ${message}\n`);
const send = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const fail = (id: Id, code: number, message: string) =>
  send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));

// Requests sent to Cal and not answered yet.
const waiting = new Set<string | number>();
let connection: Promise<Socket> | undefined;
// The socket `connection` is, or will be.
let current: Socket | undefined;
let hungUp = false;

// Refuses what someone else could have made or could change: they'd get the assistant's
// requests, and answer them.
function checkOwn(what: string, isKind: boolean, { uid, mode }: Stats) {
  if (!isKind) throw new Error(`${what} isn't what Cal makes there`);
  if (uid !== process.getuid?.()) throw new Error(`${what} belongs to someone else`);
  if ((mode & 0o077) !== 0) throw new Error(`${what} is open to other users`);
}

// Checked before every connection, links not followed. The folder comes first: once only this
// user can enter it, nobody else can swap what is inside.
function checkEndpoint() {
  const folder = lstatSync(dir);
  checkOwn("the folder for Local MCP", folder.isDirectory(), folder);
  const socket = lstatSync(join(dir, SOCKET_NAME));
  checkOwn("the socket", socket.isSocket(), socket);
}

function readToken() {
  const file = openSync(join(dir, TOKEN_NAME), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const found = fstatSync(file);
    checkOwn("the token", found.isFile(), found);
    const token = found.size === TOKEN_BYTES ? readFileSync(file, "utf8") : "";
    if (!TOKEN_FORMAT.test(token)) throw new Error("the token isn't one of Cal's");
    return token;
  } finally {
    closeSync(file);
  }
}

function open(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    checkEndpoint();
    // Read each time: every launch of Cal makes a new one.
    const token = readToken();
    const socket = connect(join(dir, SOCKET_NAME));
    current = socket;
    const timer = setTimeout(() => socket.destroy(new Error("no answer from Cal")), CONNECT_MS);
    const read = lineReader(MAX_ANSWER_BYTES, receive, () =>
      socket.destroy(new Error("an answer was too long")),
    );
    socket.on("data", read);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.write(`${JSON.stringify({ type: "auth", token })}\n`);
      resolve(socket);
    });
    socket.on("error", (error) => {
      log(error.message);
      reject(error);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      lost(socket);
    });
  });
}

// Gives up on `socket` and whatever it still had to answer. The next message connects again.
function lost(socket: Socket) {
  // It may close late, with another in its place.
  if (current !== socket) return;
  current = undefined;
  connection = undefined;
  for (const id of waiting) fail(id, UNAVAILABLE, CUT_OFF);
  waiting.clear();
  finish();
}

// A socket that can be written to. One that Cal has hung up on, but that hasn't told of its
// close yet, is replaced once.
async function connected() {
  for (let tries = 0; tries < 2; tries++) {
    connection ??= open();
    const socket = await connection;
    if (!socket.destroyed && socket.writable) return socket;
    lost(socket);
    socket.destroy();
  }
  throw new Error("Cal closed the connection");
}

function receive(line: string) {
  try {
    const message: unknown = JSON.parse(line);
    if (isObject(message) && !("method" in message)) {
      const { id } = message;
      if (typeof id === "string" || typeof id === "number") waiting.delete(id);
    }
  } catch {
    log("Cal sent something that isn't JSON");
    return;
  }
  send(line);
  finish();
}

// Forwards one line. In turn, so messages reach Cal in the order they came.
async function forward(line: string) {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    fail(null, -32700, "Parse error");
    return;
  }
  const id = isObject(message) && "method" in message ? message.id : undefined;
  const request = typeof id === "string" || typeof id === "number" ? id : undefined;
  let socket: Socket;
  try {
    socket = await connected();
  } catch (error) {
    connection = undefined;
    log(error instanceof Error ? error.message : String(error));
    if (request !== undefined) fail(request, UNAVAILABLE, NOT_RUNNING);
    return;
  }
  if (request !== undefined) waiting.add(request);
  socket.write(`${line}\n`);
}

// Once the assistant has hung up and has its answers, there is nothing left to do.
function finish() {
  if (hungUp && waiting.size === 0) {
    // One that couldn't connect has nothing to close.
    void connection?.then(
      (socket) => socket.end(),
      () => undefined,
    );
  }
}

let queue = Promise.resolve();
const inTurn = (work: () => Promise<void> | void) => {
  queue = queue.then(work);
};
process.stdin.on(
  "data",
  lineReader(
    MAX_LINE_BYTES,
    (line) => inTurn(() => forward(line)),
    () => inTurn(() => fail(null, -32600, "Request too long")),
  ),
);
process.stdin.on("end", () =>
  inTurn(() => {
    hungUp = true;
    setTimeout(() => process.exit(0), DRAIN_MS).unref();
    finish();
  }),
);
// The assistant is gone.
process.stdout.on("error", () => process.exit(0));
